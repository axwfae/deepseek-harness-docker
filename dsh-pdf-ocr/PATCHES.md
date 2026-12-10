# 本 fork 的修改记录（基于上游 v0.1.1）

上游仓库 `zhtx2024/dsh-pdf` 最后一次提交在 4 个月前，8 个 issue 全部处于 open 状态、
无一被回复。本目录是本地修补版（版本号提升到 **0.1.2**），修掉其中会影响
Linux/Docker 环境与常规 PDF 的问题。

改动全部集中在 `lib/pdf-core.js`，另有一处 `lib/index.js` 的提示文本同步。

---

## 1. pnpm hoisted 布局下模块加载失败（上游 issue #5 / #7）

**现象**：`ERR_MODULE_NOT_FOUND`，插件 `failed to import`，三个工具全部不可见。

**原因**：`PDFJS_URL` / `CMAPS_DIR` / `STDFONTS_DIR` 写死为
`PKG_ROOT/node_modules/pdfjs-dist/...`。pnpm 的 `nodeLinker: hoisted` 把依赖平铺到
profile 根目录，插件包内并没有 `node_modules/`。

**修法**：新增 `findPdfjsRoot()`，从插件目录逐级向上查找 `node_modules/pdfjs-dist`，
兼容 npm 嵌套 / pnpm hoisted / `link:` 开发三种布局。找不到时抛出带安装提示的错误。

## 2. 宿主 pdfjs 的 worker 版本冲突（上游 issue #2 / #8）

**现象**：`The API version "4.10.38" does not match the Worker version "..."`。

**原因**：DSH 宿主自己也打包了 pdfjs，并把 `WorkerMessageHandler` 挂在
`globalThis.pdfjsWorker`；pdf.js 会优先复用这个全局 handler。

**修法**：`loadDoc()` 里把 `GlobalWorkerOptions.workerSrc` 钉到本插件自带的构建，
并在调用期间临时 `delete globalThis.pdfjsWorker`，`finally` 中还原，不污染宿主。

## 3. 引擎判定把几乎所有真实 PDF 判给自研引擎（上游 issue #1 / #8）

**现象**：`pdf_extract_text` 返回空串，`pdf_render_page` 输出近乎空白。

**原因**（三处叠加）：
- `embeddedAll = fonts.every(f => f.embedded)`：Base-14 标准字体（Helvetica /
  Times / Courier / Symbol）按 PDF 规范**永远不内嵌**，只要出现一个就整篇误判。
- 同一个字体会在多个对象里重复出现（有 `FontFile` 的和没有的各一条），
  按条目判断会误判；IEEE 标准实测 2038 条记录其实只对应 45 个字体名。
- `fonts.length === 0` 的真实语义是「自研扫描器没读懂」（对象流 / xref 流 PDF），
  却被当成「字体没内嵌」。

**修法**：
- 新增 `normalizeFontName()`：去子集前缀、解 PostScript `#XX` 转义、去分隔符后小写。
  这样 `Noto#20Sans#20SC#20Regular` 与 `NotoSansSC-Regular` 归一为同一键。
- 新增 `isBase14Font()`：按 Base-14 规范名**精确**匹配。`TimesNewRoman` 不算
  `Times-Roman`（原正则 `^times` 会误伤，导致真正未内嵌的 PDF 走错引擎）。
- 新增 `needsSysfont()`：先按归一化名字合并内嵌状态，只有「真正缺内嵌且不是
  Base-14」的字体才判定需要 sysfont；`fonts` 为空时返回 false，交给 pdfjs 先试。
- `extractText()`：普通 PDF 先走 pdfjs，抽不到字再回退自研；明确判定为 sysfont
  场景时直接走自研，自研报错再回退 pdfjs。
- `renderPage()`：任一引擎抛错时自动回退到另一个，不再直接失败。

## 4. sysfont 引擎在 Linux 上是死代码（上游 issue #3）

**现象**：渲染输出整页纯白。

**原因**：`FONT_FILES` 全是 `C:/Windows/Fonts/*`，Linux 上 `existsSync` 全部为 false，
`REGISTERED` 为空，所有文字回落到硬编码的 `'Arial'`，而 canvas 里并无此字体。

**修法**：补 macOS 与 Linux 字体路径（Noto CJK / DejaVu / Liberation）；
`pdfFontToFamily()` 的首选字体没注册成功时回落到「任意一个已注册字体」，
而不是硬编码 `'Arial'`。

## 5. pdfjs 与 @napi-rs/canvas 0.1.68 的 DOMMatrix 不兼容（本次新发现）

**现象**：带剪裁/变换分组的矢量页（如 IEEE 标准封面）渲染抛
`Cannot destructure property 'a' of 'ctx.getTransform(...).invertSelf(...)'`，
随后整页被回退成空白；部分场景还会触发 V8 fatal error
`Check failed: static_cast<int64_t>(amount_before) >= -delta`。

**原因**：pdfjs 4.x 依赖标准 DOMMatrix 语义，而 `@napi-rs/canvas@0.1.68` 的
`invertSelf()` 既不求逆也不返回自身（返回 `undefined`），`globalThis.DOMMatrix`
也不存在（第 13405 行 `new DOMMatrix(...)` 会直接 ReferenceError）。

**修法**：新增纯 JS 的仿射矩阵求逆 / 相乘实现，在 `NodeCanvasFactory.create()`
里包装 `context.getTransform()`，把返回的矩阵补成标准行为；并在
`globalThis.DOMMatrix` 缺失时补一个最小实现（不覆盖宿主已有的）。

## 6. 抽取文本顺序错乱、逐字符带空格（本次新发现）

**现象**：IEEE 封面抽成 `S D I E E E S t a n d a r d ... R A A P h m y e s n i c d a m l`。

**原因**：
- 封面竖排的 "STANDARDS"（旋转 90°）被按 y 排序混进了横排正文。
- Word/WPS 导出的 PDF 常把每个字母单独定位，一律用 `' '` 连接会得到
  `E l e c t ro m ag n e t i c`，既难读又让 token 数翻两三倍。

**修法**：
- `groupRows()` 按 `transform` 算出的旋转角分流：旋转文本单独成行追加到页末，
  不再污染正文。
- 新增 `joinRowItems()`：按相邻片段的 `x + width` 判断间距，字符间距小就直接相连，
  词间距大才补空格（阈值 0.32 em）。

实测 IEEE 首页从 1127 字（大量冗余空格）降到 589 字，行序正确。

## 7. 未修复（需要样本或更多工作量）

- **WPS 导出 PDF 的 UTF-8/GBK 乱码**（上游 issue #7 问题二）：需要 iconv-lite 之类
  的 GBK 编码器才能做「乱码回写 → UTF-8 重解」，Node 内置 `Buffer` 不支持 GBK 编码，
  `TextEncoder` 也只有 UTF-8。本机没有该样本，未改动。
- **安装后 DSH Desktop 启动失败**（上游 issue #6）：未能复现，未处理。
- **扫描件/图片型 PDF**：无文字层就是抽不出文字，需要 OCR，不在本插件范围内。

---

## 验证结果

`node test/basic.test.mjs` 6/6 通过。真实文件（Linux 容器，Node 24.22.3）：

| 文件 | pdf_info | extract_text | render_page |
|---|---|---|---|
| IEEE Std 802.3da-2026.pdf（172 页） | ✅ | ✅ 589 字/首页，行序正确 | ✅ pdfjs 1224×1470 |
| 10BASE-T1S PoDL端接设计报告.pdf（中文，10 页） | ✅ | ✅ 378 字，中文完好 | ✅ pdfjs 1190×1684 |
| _and90410.pdf（onsemi，5 页） | ✅ | ✅ 981 字 | ✅ pdfjs 1224×1584 |

另在模拟的 pnpm hoisted 布局（插件目录内无 `node_modules`）下验证可正常加载。


---

## 8. 改名 `dsh-pdf-ocr`，与上游并存不冲突

为了让本地修补版能和 npm 上的 `@zhtx2026/dsh-pdf` 共存/区分，包名改为
**`dsh-pdf-ocr`**，cordis rowId 改为 `pdf-ocr`，插件名改为 `pdf-ocr`。
工具名（`pdf_info` / `pdf_extract_text` / `pdf_render_page` / `pdf_ocr`）保持不变，
所以已有提示词和习惯不受影响。

装新包前请先卸掉旧包，否则两个插件会同时注册同名工具：

```bash
dsh plugin --profile web remove @zhtx2026/dsh-pdf
dsh plugin --profile web add ./dsh-pdf-ocr-0.2.0.tgz
```

## 9. 新增 `pdf_ocr`：接入外部 OCR 服务

上游完全没有 OCR 能力，扫描件就是死路。新增第四个工具 `pdf_ocr`：
渲染页面为 PNG → POST 给外部 OCR 服务 → 返回识别文本。**不打包任何模型，
也不下载权重**，纯客户端。

支持三种协议（`json` / `openai` / `multipart`），配置全部走环境变量，
单次调用可用同名参数覆盖：

| 变量 | 默认 | 说明 |
|---|---|---|
| `DSH_PDF_OCR_URL` | （必填） | 服务端点 |
| `DSH_PDF_OCR_KEY` | — | Bearer token |
| `DSH_PDF_OCR_MODE` | `json` | 协议类型 |
| `DSH_PDF_OCR_MODEL` | `gpt-4o-mini` | 仅 openai 模式 |
| `DSH_PDF_OCR_LANG` | `ch` | 语言提示 |
| `DSH_PDF_OCR_JSON_FIELD` | `image` | json 模式的图片字段名 |
| `DSH_PDF_OCR_FIELD` | `file` | multipart 上传字段名 |
| `DSH_PDF_OCR_TIMEOUT_MS` | `60000` | 单页超时 |

响应解析做了宽松收口：`text` / `result` / `content` / `markdown` / OpenAI
`choices[0].message.content` / 嵌套 `data.results[]` / 纯文本，都能认。

已用本地 mock 服务验证三种协议与纯文本响应全部通过；未配置端点时给出
明确错误提示，网络失败时把端点和底层原因（如 ECONNREFUSED）一并列出。

---

## 10. 0.4.x：可配置的设置卡片（照 dsh-lightpanda-cdp 的架构）

DSH 的插件配置页**只渲染插件自己注册的卡片**，导出 `Config` 不会自动长出表单。
因此补上两个半区：

- **host**：`ctx.inject(['webServer'])` 注册 JSON 路由 `/dsh-pdf-ocr/config`
  （GET 快照 / POST 保存 / POST `action:"test"` 真发一页）
- **client**：`client.js` 通过 `window.__ModuleLoader__` 懒加载，注册到
  `plugins.bundle.config` slot（key = 包名），渲染开关与字段

挂载方式必须与参考实现一致：先 `ctx.inject(['slots'], scope => …)` 动态等依赖，
再探测路由是否 404，最后才 `scope.slots.register`。直接读 `ctx.slots` 会拿到
`undefined`（client 插件的 `inject` 声明为空时 cordis 不会先等 slots 就绪）。

## 11. 0.4.2：修设置界面改不动的字段

**现象**：在卡片里改模型名/协议/语言，保存后不生效。

**原因**：schemastery 会给 `Config` 填上非空默认值（`gpt-4o-mini` / `json` / `ch` …），
而读取顺序是 `参数 > 插件 Config > config.json > 环境变量`——界面写入的 config.json
被默认值盖掉了。

**修法**：顺序改为 `单次调用参数 > config.json（设置界面） > 插件 Config（默认值） > 环境变量`；
`Config.ocrModel` 的默认值清空，避免误填。

## 12. 0.4.2：openai 模式自动补全端点

只写到 `/v1` 的基址会自动补成 `/v1/chat/completions`，否则会 POST 到 `/v1` 拿到 404。
`json` / `multipart` 模式不做补全。

---

## 13. 0.6.0：`pdf_info` 输出聚合，避免上下文爆炸

**现象**：对 172 页的 IEEE Std 802.3da-2026 调 `pdf_info`，工具输出 40KB 以上，
结果被 DSH 截断/落盘，模型读一次要吃几万 token，其中绝大部分是重复噪音。

**两处根因**（都是上游设计遗留）：

1. **逐页列尺寸**：172 行 `page N: 612 x 735 pt`，而这份文档每页尺寸完全一致。
2. **字体逐条列**：PDF 每页的资源字典各存一份字体对象，扫描得到 2038 条记录；
   实际只有 45 个唯一字体名。而且同一字体常有两条记录（内嵌的 `CIDFontType2`
   + 未内嵌的 `Type0` 包装），直接看会误以为"字体没内嵌"。

**修法**：

- 页面尺寸按 `(width, height)` 聚合为 `pageSizes: [{ width, height, count, pages }]`，
  `pages` 最多保留前 20 个页码；页数 ≤ 20 时仍附逐页 `pages` 明细
- 字体按 `normalizeFontName()`（去子集前缀、解 `#XX` 转义、忽略分隔符）合并，
  `embedded` 取任一为真，新增 `count` 表示引用次数
- 新增 `fontRecords` 字段报告合并前的原始记录数
- 工具 `render` 改为聚合输出：单一尺寸合并成一行，字体标注 `xN` 重复次数

**效果**（实测 IEEE 172 页）：

| 指标 | 改造前 | 改造后 |
|---|---|---|
| 工具输出 | 40KB+（被截断） | **2.2KB / 50 行** |
| 返回 JSON | ~40KB | **4.3KB** |
| 字体条目 | 2038 条 | **45 条**（附 `2038 raw records` 标注） |
| 页面尺寸行 | 172 行 | **1 行** |

小文档（≤ 20 页）行为不变，仍保留逐页明细。

---

## 14. 0.6.1：符号字体误触发 sysfont，导致合法 PDF 渲染空白

**现象**：全量扫描本机 73 个 PDF 时发现，两个完全合法的文档
（`OA_10BASE-T1S_PLCA-Conformance-Test-Suite_v1.4.pdf` 46 页、
`beruto_3da_01_110420.pdf` 22 页）文本抽取返回 **0 字**，渲染输出**整页纯白**。

**根因一**：`needsSysfont()` 把「存在任何未内嵌字体」判为需要 sysfont。但这两份文档里
未内嵌的只有 `SymbolMT` / `Wingdings-Regular` 这类**符号字体**——它们按设计就不内嵌，
只用于特殊符号，正文完全不依赖。结果整篇文档被交给自研渲染器。

**根因二**：sysfont 在 Linux 上画不出字形时**不抛错**，而是安静地输出一张空白图。
`renderPage` 的引擎回退只捕获异常，所以这种"假成功"直接返回给了调用方——比报错更危险。

**修法**：

1. `needsSysfont()` 排除符号字体（`symbol|wingding|webding|dingbat|marlett|mtextra`）
2. `renderPage()` 对 sysfont 结果做**空白图检测**（缩放采样像素，全白则判定失败），
   空白时自动回退 pdfjs
3. `extractText()` 对自研解码器"成功但抽不到字"的情况同样回退 pdfjs

**效果**（73 个 PDF 全量扫描）：

| 指标 | 修复前 | 修复后 |
|---|---|---|
| 走 sysfont 的文档 | 3 | **1**（仅剩测试样本 `four-channel-nonembedded.pdf`） |
| 抽取 0 字的正常文档 | 2 | **0** |
| 两份问题文档 | 0 字 + 纯白图 | p2 分别 1616 / 512 字，渲染 155KB / 140KB |

注：扫描中另外 14 个"失败"的文件经 `file` 检查确认是 **HTML 网页被改名成 .pdf**
（下载失败时保存的错误页），不属于插件问题。
