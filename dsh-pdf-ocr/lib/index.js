// dsh-pdf-ocr 宿主半部分: cordis 插件入口, 注册四个模型可见工具。
// 无浏览器半部分 (无 dsh.client), 工具在宿主进程内直接读写本地 PDF。
import Schema from '@deepseek-ai/schemastery';
import { pdfInfo, extractText, renderPage, ocrPage, ocrSettingsInfo, writeOcrFile, readOcrFile, setOcrPluginConfig, ocrConfigPath } from './pdf-core.js';

/**
 * 插件配置（DSH 设置 → 插件 → dsh-pdf-ocr 自动生成表单）。
 * 改任意字段会重启本插件，新的配置立即生效。
 */
export const Config = Schema.object({
  ocrEnabled: Schema.boolean().default(true)
    .description('启用外部 OCR 服务（关闭后 pdf_ocr 不再可用，pdf_extract_text 照常工作）'),
  ocrUrl: Schema.string().default('')
    .description('OCR 服务端点，例如 http://192.168.1.50:8080/api/ocr'),
  ocrKey: Schema.string().default('').role('secret')
    .description('Bearer token（可选；没有鉴权就留空）'),
  ocrMode: Schema.union(['json', 'openai', 'multipart']).default('json')
    .description('请求协议：json = POST base64；openai = 视觉模型；multipart = 表单上传'),
  ocrModel: Schema.string().default('')
    .description('openai 模式使用的模型名（留空则用设置界面里填的值）'),
  ocrLang: Schema.string().default('ch')
    .description('语言提示，部分服务用它选字典'),
  ocrJsonField: Schema.string().default('image')
    .description('json 模式中承载 base64 图片的字段名'),
  ocrMultipartField: Schema.string().default('file')
    .description('multipart 模式的上传字段名'),
  ocrTimeoutMs: Schema.natural().default(60000)
    .description('单页 OCR 请求超时（毫秒）'),
  ocrCleanup: Schema.boolean().default(true)
    .description('清洗 OCR 输出中的 <|...|> 特殊 token 与 HTML 残片（DeepSeek-OCR 等模型会产生）'),
});

/** 稳定 cordis 插件名。 */
export const name = "pdf-ocr";
/** 所需服务: tools(工具注册) + systemPrompt(agent 公告)。 */
export const inject = ["tools", "systemPrompt"];

/** 单个文本内容块 (这些工具唯一的 render 形态)。 */
function text(value) {
  return [{ type: "text", text: String(value) }];
}

/** 模型可见公告: 插件能力与限制。 */
const PDF_GUIDANCE = "本机已安装 dsh-pdf-ocr 插件（DSH PDF 解析）：提供 pdf_info / pdf_extract_text / pdf_render_page / pdf_ocr / pdf_ocr_settings 五个工具。能力：pdf_info 读取页数、页面尺寸、元数据、字体列表及是否内嵌；pdf_extract_text 提取文字（可按页、可带坐标，中文 PDF 依赖 cmaps 解码）；pdf_render_page 把页面渲染成 PNG 并返回本地路径（默认 auto：绝大多数 PDF 走 pdfjs 引擎；仅当检测到未内嵌的 CJK 字体时才切换自研系统字体引擎，适配嘉立创EDA导出的原理图；任一引擎失败会自动回退到另一个）；pdf_ocr 把页面渲成 PNG 后交给外部 OCR 服务识别，用于扫描件/图片型 PDF；pdf_ocr_settings 用于查看/设置/测试 OCR 服务（action=get|set|clear|test，配置持久化到 ~/.dsh/plugins-data/dsh-pdf-ocr/config.json）。限制：pdf_extract_text 不识别图片型扫描件（无文字层则提不到文字），这类文件改用 pdf_ocr（先用 pdf_ocr_settings action=set url=... 配置服务）；产物为本地 PNG 文件；超大 PDF 解析耗时较长。用户提到「PDF / 原理图 / 解析 PDF / 提取 PDF 文字 / 渲染 PDF 页面 / 扫描件 OCR」时即指本插件，请据此协作。";

const TEXT_TIMEOUT_MS = 180000;
const RENDER_TIMEOUT_MS = 180000;
// OCR 要渲染 + 联网，多页时按页累加，给足总预算
const OCR_TIMEOUT_MS = 300000;

// ---------- 工具定义 (原生对象 + JSON Schema, 无需 @deepseek-ai/dsh-tools) ----------
const pdfInfoTool = {
  name: "pdf_info",
  description: "Read PDF metadata: page count, page sizes, document info, and the font list with an embedded flag for each font. Triggers: PDF info, inspect PDF, check PDF fonts, page count.",
  parameters: {
    type: "object",
    properties: {
      path: { type: "string", description: "Absolute path of the local PDF file." }
    },
    required: ["path"]
  },
  output: {
    schema: {
      type: "object",
      properties: {
        path: { type: "string" },
        pageCount: { type: "integer" },
        pageSizes: {
          type: "array",
          items: {
            type: "object",
            properties: {
              width: { type: "number" },
              height: { type: "number" },
              count: { type: "integer" },
              pages: { type: "array", items: { type: "integer" } }
            }
          }
        },
        pages: {
          type: "array",
          items: {
            type: "object",
            properties: {
              num: { type: "integer" },
              width: { type: "number" },
              height: { type: "number" }
            }
          }
        },
        metadata: { type: "object" },
        fonts: {
          type: "array",
          items: {
            type: "object",
            properties: {
              name: { type: "string" },
              subtype: { type: "string" },
              encoding: { type: "string" },
              embedded: { type: "boolean" },
              count: { type: "integer" }
            }
          }
        },
        fontRecords: { type: "integer" },
        error: { type: "string" }
      }
    },
    render: (_args, value) => {
      if (value.error) return text('error: ' + value.error);
      const lines = [`path: ${value.path}`, `pages: ${value.pageCount}`];

      // 页面尺寸：相同尺寸只报一次
      const sizes = value.pageSizes || [];
      if (sizes.length === 1) {
        const s = sizes[0];
        lines.push(`  size: ${s.width} x ${s.height} pt (all ${s.count} pages)`);
      } else {
        for (const s of sizes) lines.push(`  size: ${s.width} x ${s.height} pt x ${s.count} page(s)`);
      }
      // 小文档仍列逐页明细，大文档只给聚合
      if (Array.isArray(value.pages) && value.pageCount <= 20) {
        for (const p of value.pages) lines.push(`  page ${p.num}: ${p.width} x ${p.height} pt`);
      }

      const meta = Object.entries(value.metadata || {})
        .filter(([, v]) => v !== null && v !== undefined)
        .map(([k, v]) => `${k}=${v}`)
        .join(', ');
      lines.push(`metadata: ${meta || '(none)'}`);

      // 字体：已按归一化名去重，括号里标原始记录数
      const fonts = value.fonts || [];
      const raw = value.fontRecords;
      lines.push(`fonts: ${fonts.length} unique${typeof raw === 'number' && raw !== fonts.length ? ` (${raw} raw records)` : ''}`);
      for (const f of fonts) {
        const enc = f.encoding && f.encoding !== '?' ? `, ${f.encoding}` : '';
        const dup = f.count > 1 ? ` x${f.count}` : '';
        lines.push(`  ${f.name} (${f.subtype}${enc}) embedded=${f.embedded}${dup}`);
      }
      return text(lines.join('\n'));
    }
  },
  timeoutMs: 60000,
  async execute(args) {
    try {
      const info = await pdfInfo(args.path);
      return { path: args.path, ...info };
    } catch (err) {
      return { path: args.path, error: String(err && err.message || err) };
    }
  }
};

const pdfExtractTextTool = {
  name: "pdf_extract_text",
  description: "Extract text from a local PDF. By default returns one entry per page with the page text; withPosition also returns per-line coordinates (y/x in PDF units, y up from the page bottom). Triggers: PDF text, read PDF, extract PDF content, parse PDF.",
  parameters: {
    type: "object",
    properties: {
      path: { type: "string", description: "Absolute path of the local PDF file." },
      page: { type: "integer", description: "Optional 1-based page number; default: all pages." },
      withPosition: { type: "boolean", description: "Also return per-line x/y coordinates and font size." }
    },
    required: ["path"]
  },
  output: {
    schema: {
      type: "object",
      properties: {
        pages: {
          type: "array",
          items: {
            type: "object",
            properties: {
              num: { type: "integer" },
              text: { type: "string" },
              rows: {
                type: "array",
                items: {
                  type: "object",
                  properties: {
                    y: { type: "number" },
                    text: { type: "string" },
                    lines: {
                      type: "array",
                      items: {
                        type: "object",
                        properties: {
                          text: { type: "string" },
                          x: { type: "number" },
                          y: { type: "number" },
                          size: { type: "number" }
                        }
                      }
                    }
                  }
                }
              }
            }
          }
        },
        error: { type: "string" }
      }
    },
    render: (_args, value) => {
      if (value.error) return text('error: ' + value.error);
      return text((value.pages || []).map(p => `========== PAGE ${p.num} ==========\n${p.text}`).join('\n'));
    }
  },
  timeoutMs: TEXT_TIMEOUT_MS,
  async execute(args) {
    try {
      return await extractText(args.path, { page: args.page ?? null, withPosition: !!args.withPosition });
    } catch (err) {
      return { error: String(err && err.message || err) };
    }
  }
};

const pdfRenderPageTool = {
  name: "pdf_render_page",
  description: "Render one page of a local PDF to a PNG file and return its local path. Engine auto-selects: pdfjs when all fonts are embedded, otherwise a system-font renderer (for PDFs with non-embedded fonts, e.g. EasyEDA exports). Triggers: render PDF page, PDF to image, view PDF page.",
  parameters: {
    type: "object",
    properties: {
      path: { type: "string", description: "Absolute path of the local PDF file." },
      page: { type: "integer", description: "1-based page number, default 1." },
      scale: { type: "number", description: "Render scale relative to the PDF page size, default 2." },
      outDir: { type: "string", description: "Output directory; default: <pdf-dir>/<basename>-pages/." },
      engine: { type: "string", enum: ["auto", "pdfjs", "sysfont"], description: "Force a render engine; default auto." }
    },
    required: ["path"]
  },
  output: {
    schema: {
      type: "object",
      properties: {
        page: { type: "integer" },
        path: { type: "string" },
        width: { type: "integer" },
        height: { type: "integer" },
        engine: { type: "string" },
        error: { type: "string" }
      }
    },
    render: (_args, value) => {
      if (value.error) return text('error: ' + value.error);
      return text(`page ${value.page}: ${value.width}x${value.height} (${value.engine}) -> ${value.path}`);
    }
  },
  timeoutMs: RENDER_TIMEOUT_MS,
  async execute(args) {
    try {
      return await renderPage(args.path, {
        page: args.page ?? 1,
        scale: typeof args.scale === 'number' && args.scale > 0 ? args.scale : 2,
        outDir: args.outDir ?? null,
        engine: args.engine ?? 'auto'
      });
    } catch (err) {
      return { error: String(err && err.message || err) };
    }
  }
};

const pdfOcrTool = {
  name: "pdf_ocr",
  description: "OCR a local PDF page through an external OCR service: render the page to PNG, POST it to the configured endpoint, return the recognized text. Use for scanned/image-only PDFs where pdf_extract_text returns nothing. Requires DSH_PDF_OCR_URL (or endpoint argument). Modes: json (POST {image: base64}), openai (OpenAI-compatible vision endpoint), multipart (form upload). Triggers: OCR PDF, scanned PDF, image-only PDF, 扫描件识别.",
  parameters: {
    type: "object",
    properties: {
      path: { type: "string", description: "Absolute path of the local PDF file." },
      page: { type: "integer", description: "1-based page number, default 1. Ignored when pages is given." },
      pages: {
        type: "array",
        items: { type: "integer" },
        description: "Several 1-based page numbers to OCR in one call (results are concatenated)."
      },
      dpi: { type: "integer", description: "Render DPI before OCR, default 200. Higher helps small print, costs bandwidth." },
      endpoint: { type: "string", description: "OCR service URL; overrides DSH_PDF_OCR_URL for this call." },
      mode: { type: "string", enum: ["json", "openai", "multipart"], description: "Request protocol; overrides DSH_PDF_OCR_MODE (default json)." },
      apiKey: { type: "string", description: "Bearer token; overrides DSH_PDF_OCR_KEY. Omit to use the environment." },
      lang: { type: "string", description: "Language hint passed to the service, default ch." },
      jsonField: { type: "string", description: "Field name that carries the base64 image in json mode, default image." },
      prompt: { type: "string", description: "Instruction text for openai mode; a transcription-only prompt is used by default." },
      cleanup: { type: "boolean", description: "Clean OCR artifacts such as <|box_start|> tokens and HTML fragments (default: true)." }
    },
    required: ["path"]
  },
  output: {
    schema: {
      type: "object",
      properties: {
        text: { type: "string" },
        pages: {
          type: "array",
          items: {
            type: "object",
            properties: {
              page: { type: "integer" },
              text: { type: "string" },
              ms: { type: "integer" },
              error: { type: "string" }
            }
          }
        },
        error: { type: "string" }
      }
    },
    render: (_args, value) => {
      if (value.error) return text('error: ' + value.error);
      const pages = value.pages || [];
      const chars = pages.reduce((n, p) => n + (p.text || '').length, 0);
      return text(`OCR done: ${pages.length} page(s), ${chars} chars -> ${pages.map((p) => 'p' + p.page).join(', ')}`);
    }
  },
  timeoutMs: OCR_TIMEOUT_MS,
  async execute(args) {
    try {
      const targets = Array.isArray(args.pages) && args.pages.length ? args.pages : [args.page ?? 1];
      const results = [];
      for (const page of targets) {
        try {
          results.push(await ocrPage(args.path, {
            page,
            dpi: args.dpi ?? 200,
            endpoint: args.endpoint,
            mode: args.mode,
            apiKey: args.apiKey,
            lang: args.lang,
            jsonField: args.jsonField,
            prompt: args.prompt,
            cleanup: args.cleanup
          }));
        } catch (pageError) {
          results.push({ page, text: '', ms: 0, error: String(pageError && pageError.message || pageError) });
        }
      }
      const text_ = results
        .map((r) => `--- page ${r.page} ---\n${r.text || ''}${r.error ? `\n[error] ${r.error}` : ''}`)
        .join('\n\n');
      const firstError = results.find((r) => r.error);
      return {
        text: text_,
        pages: results,
        ...(firstError && results.every((r) => r.error) ? { error: firstError.error } : {})
      };
    } catch (err) {
      return { error: String(err && err.message || err) };
    }
  }
};

// ocrSettingsInfo() 在未配置时把 endpoint / apiKey 返回成 null，但本工具的 output schema
// 声明它们为 string，直接透传会触发输出校验失败（"value.endpoint" must be a string）。
// 在工具边界统一转成空串。
function settingsResult(action, info) {
  return {
    action,
    ...info,
    endpoint: info.endpoint ?? '',
    apiKey: info.apiKey ?? '',
  };
}

const pdfOcrSettingsTool = {
  name: "pdf_ocr_settings",
  description: "Show, change, clear or test the external OCR service used by pdf_ocr. Config persists to ~/.dsh/plugins-data/dsh-pdf-ocr/config.json and takes precedence over DSH_PDF_OCR_* environment variables. action=get shows the effective settings (API key masked); set writes enabled/url/key/mode/model/lang; clear removes saved values; test sends one real page to the service and returns recognized text. Triggers: configure OCR server, OCR 设置, 设置 OCR 服務器, test OCR.",
  parameters: {
    type: "object",
    properties: {
      action: { type: "string", enum: ["get", "set", "clear", "test"], description: "get | set | clear | test." },
      enabled: { type: "boolean", description: "Enable or disable the external OCR service (set)." },
      url: { type: "string", description: "OCR endpoint URL (set)." },
      key: { type: "string", description: "Bearer token (set). Pass empty string to remove." },
      mode: { type: "string", enum: ["json", "openai", "multipart"], description: "Protocol (set)." },
      model: { type: "string", description: "Model name for openai mode (set)." },
      lang: { type: "string", description: "Language hint (set)." },
      jsonField: { type: "string", description: "JSON body field carrying base64 image (set)." },
      multipartField: { type: "string", description: "Multipart upload field name (set)." },
      timeoutMs: { type: "integer", description: "Per-page request timeout in ms (set)." },
      path: { type: "string", description: "PDF path used by action=test." },
      page: { type: "integer", description: "Page for action=test, default 1." },
      dpi: { type: "integer", description: "Render DPI for action=test, default 200." }
    },
    required: ["action"]
  },
  output: {
    schema: {
      type: "object",
      properties: {
        action: { type: "string" },
        ok: { type: "boolean" },
        configured: { type: "boolean" },
        configPath: { type: "string" },
        endpoint: { type: "string" },
        apiKey: { type: "string" },
        mode: { type: "string" },
        model: { type: "string" },
        lang: { type: "string" },
        text: { type: "string" },
        ms: { type: "integer" },
        error: { type: "string" }
      }
    },
    render: (_args, value) => {
      if (value.error) return text('error: ' + value.error);
      if (value.action === 'test') {
        return text(`OCR test ${value.ok ? 'OK' : 'FAILED'}: ${value.ms}ms, ${(value.text || '').length} chars`);
      }
      if (!value.configured) {
        return text(`未配置 OCR 服务（配置文件 ${value.configPath}）。用 pdf_ocr_settings action=set url=... 设置。`);
      }
      return text(`OCR: ${value.endpoint} | mode=${value.mode} | model=${value.model} | lang=${value.lang}`);
    }
  },
  timeoutMs: OCR_TIMEOUT_MS,
  async execute(args) {
    const action = String(args.action || 'get').toLowerCase();
    try {
      if (action === 'get') {
        return settingsResult(action, ocrSettingsInfo());
      }
      if (action === 'clear') {
        writeOcrFile({
          url: null, key: null, mode: null, model: null, lang: null,
          jsonField: null, field: null, timeoutMs: null
        });
        return settingsResult(action, ocrSettingsInfo());
      }
      if (action === 'set') {
        const patch = {};
        if (args.url !== undefined) patch.url = args.url.trim();
        if (args.key !== undefined) patch.key = args.key.trim();
        if (args.mode !== undefined) patch.mode = String(args.mode).toLowerCase();
        if (args.model !== undefined) patch.model = args.model.trim();
        if (args.lang !== undefined) patch.lang = args.lang.trim();
        if (args.jsonField !== undefined) patch.jsonField = args.jsonField.trim();
        if (args.multipartField !== undefined) patch.field = args.multipartField.trim();
        if (args.timeoutMs !== undefined) patch.timeoutMs = args.timeoutMs;
        if (args.enabled !== undefined) patch.enabled = args.enabled === true;
        if (!Object.keys(patch).length) {
          return { action, error: '没有可写入的字段：至少传 enabled / url / key / mode / model / lang 之一。' };
        }
        writeOcrFile(patch);
        return settingsResult(action, { ...ocrSettingsInfo(), savedKeys: Object.keys(readOcrFile()) });
      }
      if (action === 'test') {
        if (!args.path) {
          return { action, error: 'action=test 需要 path：给一个本地 PDF 路径，会用第 page 页真实请求一次 OCR 服务。' };
        }
        const started = Date.now();
        try {
          const result = await ocrPage(args.path, { page: args.page ?? 1, dpi: args.dpi ?? 200 });
          return {
            action, ok: true, endpoint: result.endpoint, mode: result.mode,
            text: (result.text || '').slice(0, 2000), ms: Date.now() - started
          };
        } catch (testError) {
          return { action, ok: false, ms: Date.now() - started, error: String(testError && testError.message || testError) };
        }
      }
      return { action, error: `未知 action: ${action}（支持 get / set / clear / test）` };
    } catch (err) {
      return { action, error: String(err && err.message || err) };
    }
  }
};

// ---------- 插件配置页 HTTP 路由 ----------
// DSH 的插件配置页只渲染插件自己注册的卡片，导出一个 Config 并不会自动长出表单。
// 所以 host 半区把 OCR 配置开成 JSON 路由 /dsh-pdf-ocr/config，
// 由 client.js 的卡片负责显示与编辑（注册到 plugins.bundle.config slot）。
function buildConfigRoute() {
  const snap = () => {
    const info = ocrSettingsInfo();
    const file = readOcrFile();
    return {
      enabled: info.enabled,
      url: info.endpoint || '',
      key: info.apiKey || '',
      hasKey: !!info.apiKey,
      mode: info.mode,
      model: info.model,
      lang: info.lang,
      jsonField: info.jsonField,
      multipartField: info.multipartField,
      timeoutMs: info.timeoutMs,
      cleanup: info.cleanup,
      configPath: ocrConfigPath(),
      savedKeys: Object.keys(file),
    };
  };

  return {
    name: 'dsh-pdf-ocr-config',
    kind: 'exact',
    path: '/dsh-pdf-ocr/config',
    handler: async (req, res) => {
      const send = (status, body) => {
        res.writeHead(status, {
          'content-type': 'application/json; charset=utf-8',
          'cache-control': 'no-store',
        });
        res.end(JSON.stringify(body));
      };

      if (req.method === 'GET') {
        try { send(200, snap()); } catch (err) { send(500, { error: String(err?.message ?? err) }); }
        return;
      }
      if (req.method !== 'POST') { res.writeHead(405).end(); return; }

      const chunks = [];
      let total = 0;
      for await (const chunk of req) {
        total += chunk.length;
        if (total > 16_384) { send(413, { error: '请求体过大' }); return; }
        chunks.push(chunk);
      }
      let payload;
      try { payload = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'); }
      catch { send(400, { error: 'body 必须是 JSON' }); return; }

      // 连通性测试：真发一页过去
      if (payload.action === 'test') {
        const target = String(payload.path || '').trim();
        if (!target) { send(400, { error: '测试需要一个本地 PDF 路径 (path)' }); return; }
        const started = Date.now();
        try {
          const result = await ocrPage(target, { page: payload.page ?? 1, dpi: payload.dpi ?? 200 });
          send(200, {
            ok: true,
            endpoint: result.endpoint,
            mode: result.mode,
            text: String(result.text || '').slice(0, 2000),
            chars: String(result.text || '').length,
            ms: Date.now() - started,
          });
        } catch (err) {
          send(200, { ok: false, ms: Date.now() - started, error: String(err?.message ?? err) });
        }
        return;
      }

      try {
        const patch = {};
        if (payload.enabled !== undefined) patch.enabled = payload.enabled === true || payload.enabled === 'true';
        if (payload.url !== undefined) patch.url = String(payload.url).trim();
        if (payload.key !== undefined) {
          const key = String(payload.key).trim();
          // 前端回显的是打码值，原样提交时不要覆盖真实 key
          if (!key.startsWith('****')) patch.key = key;
        }
        if (payload.mode !== undefined) {
          const mode = String(payload.mode).toLowerCase();
          if (!['json', 'openai', 'multipart'].includes(mode)) throw new Error('mode 只能是 json / openai / multipart');
          patch.mode = mode;
        }
        if (payload.model !== undefined) patch.model = String(payload.model).trim();
        if (payload.lang !== undefined) patch.lang = String(payload.lang).trim();
        if (payload.jsonField !== undefined) patch.jsonField = String(payload.jsonField).trim();
        if (payload.multipartField !== undefined) patch.field = String(payload.multipartField).trim();
        if (payload.timeoutMs !== undefined) {
          const timeoutMs = Number(payload.timeoutMs);
          if (!Number.isFinite(timeoutMs) || timeoutMs < 1000) throw new Error('timeoutMs 至少 1000');
          patch.timeoutMs = timeoutMs;
        }
        if (payload.cleanup !== undefined) patch.cleanup = payload.cleanup === true || payload.cleanup === 'true';
        if (payload.reset === true) {
          writeOcrFile({ enabled: null, url: null, key: null, mode: null, model: null, lang: null, jsonField: null, field: null, timeoutMs: null, cleanup: null });
        } else if (Object.keys(patch).length === 0) {
          throw new Error('没有可保存的字段');
        } else {
          writeOcrFile(patch);
        }
        send(200, snap());
      } catch (err) {
        send(400, { error: String(err?.message ?? err) });
      }
    },
  };
}

/**
 * 挂载 PDF 工具与 agent 公告。
 * @param ctx - 宿主插件上下文, 携带 tools / systemPrompt 服务。
 */
export function apply(ctx, config) {
  const cfg = Config(config || {});
  // 把设置界面的值注入 OCR 配置链（优先级高于配置文件与环境变量）
  setOcrPluginConfig(cfg);
  // 工具一律注册；OCR 开关在 ocrPage 运行时判断，这样设置界面改完立即生效，不用重启。
  const tools = [pdfInfoTool, pdfExtractTextTool, pdfRenderPageTool, pdfOcrTool, pdfOcrSettingsTool];
  ctx.effect(() => {
    const disposers = tools.map((tool) => ctx.tools.register(tool));
    return () => {
      for (const dispose of disposers) dispose();
    };
  }, "dsh-pdf-ocr: tools");
  ctx.effect(() => ctx.systemPrompt.section({
    name: "plugin:dsh-pdf-ocr",
    order: 160,
    text: PDF_GUIDANCE
  }), "dsh-pdf-ocr: guidance");

  // 配置页路由：只在有 webServer 的宿主里注册（scoped inject，
  // 无 web 服务的宿主不会因此整插件失败）
  if (typeof ctx.inject === 'function') {
    ctx.inject(['webServer'], (scope) => {
      scope.effect(
        () => scope.webServer.register(buildConfigRoute()),
        'dsh-pdf-ocr: config page route',
      );
    });
  }
}
