// pdf-core.js — dsh-pdf-ocr 插件引擎: PDF 信息 / 文本提取 / 页面渲染
// 自包含: 仅依赖插件自带 node_modules 里的 pdfjs-dist 与 @napi-rs/canvas。
// 渲染引擎自动选择:
//   - 所有字体均已内嵌 -> pdfjs 引擎 (标准渲染, 完整支持内嵌子集字体)
//   - 存在未内嵌字体  -> sysfont 引擎 (自研内容流渲染 + 系统字体画文字,
//     适配嘉立创EDA等未内嵌字体导出; 假设 Type0 字体 CID == Unicode)
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { pathToFileURL, fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PKG_ROOT = path.dirname(HERE);

// 依赖定位: 兼容三种布局
//   npm 嵌套  -> <插件>/node_modules/pdfjs-dist
//   pnpm hoisted / profile 平铺 -> <profile>/node_modules/pdfjs-dist (插件目录内没有 node_modules)
//   link: 开发检出 -> 同 npm
// 原先写死 PKG_ROOT/node_modules 的做法在 pnpm hoisted 下直接 ERR_MODULE_NOT_FOUND
// (上游 issue #5 / #7)，这里改为逐级向上查找。
function findPdfjsRoot(startDir) {
  const marker = path.join('legacy', 'build', 'pdf.mjs');
  let dir = startDir;
  for (let i = 0; i < 16; i++) {
    const candidate = path.join(dir, 'node_modules', 'pdfjs-dist');
    if (fs.existsSync(path.join(candidate, marker))) return candidate;
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  throw new Error(
    `[dsh-pdf-ocr] 找不到 pdfjs-dist(从 ${startDir} 向上查找)。` +
    `请确认插件依赖已安装: dsh plugin --profile <profile> add dsh-pdf-ocr`
  );
}
const PDFJS_ROOT = findPdfjsRoot(PKG_ROOT);
const PDFJS_URL = pathToFileURL(path.join(PDFJS_ROOT, 'legacy', 'build', 'pdf.mjs')).href;
const PDFJS_WORKER_URL = pathToFileURL(path.join(PDFJS_ROOT, 'legacy', 'build', 'pdf.worker.mjs')).href;
const CMAPS_DIR = path.join(PDFJS_ROOT, 'cmaps') + path.sep;
const STDFONTS_DIR = path.join(PDFJS_ROOT, 'standard_fonts') + path.sep;

const pdfjs = await import(PDFJS_URL);
const canvasMod = await import('@napi-rs/canvas');
const { createCanvas, loadImage, GlobalFonts } = canvasMod;

// ---------- 系统字体 ----------
const FONT_FILES = [
  // Windows
  'C:/Windows/Fonts/simsun.ttc',
  'C:/Windows/Fonts/simhei.ttf',
  'C:/Windows/Fonts/msyh.ttc',
  'C:/Windows/Fonts/simkai.ttf',
  'C:/Windows/Fonts/simfang.ttf',
  'C:/Windows/Fonts/arial.ttf',
  'C:/Windows/Fonts/times.ttf',
  'C:/Windows/Fonts/cour.ttf',
  // macOS
  '/System/Library/Fonts/PingFang.ttc',
  '/System/Library/Fonts/Supplemental/Songti.ttc',
  '/System/Library/Fonts/Supplemental/Arial.ttf',
  // Linux (Debian/Ubuntu 容器常见位置)。缺这一组时 sysfont 引擎
  // 在 Linux 上一个字体都注册不到，渲染结果是整页空白 (上游 issue #3)。
  '/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc',
  '/usr/share/fonts/opentype/noto/NotoSansCJK-Bold.ttc',
  '/usr/share/fonts/opentype/noto/NotoSerifCJK-Regular.ttc',
  '/usr/share/fonts/truetype/noto/NotoSansCJK-Regular.ttc',
  '/usr/share/fonts/opentype/noto/NotoSansCJKsc-Regular.otf',
  '/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf',
  '/usr/share/fonts/truetype/liberation/LiberationSans-Regular.ttf',
];
const REGISTERED = new Set();
if (GlobalFonts) {
  for (const f of FONT_FILES) {
    if (!fs.existsSync(f)) continue;
    try {
      for (const fam of GlobalFonts.registerFromPath(f)) {
        if (fam && fam.family) REGISTERED.add(fam.family);
      }
    } catch { /* 跳过 */ }
  }
}

function pdfFontToFamily(baseFont) {
  const n = (baseFont || '').replace(/[+#,]/g, ' ').trim().toLowerCase();
  const map = [
    [/simsun|song|宋体|sun/, ['SimSun', '宋体']],
    [/simhei|hei|黑体/, ['SimHei', '黑体']],
    [/yahei|microsoft yahei|msyh/, ['Microsoft YaHei', '微软雅黑']],
    [/kaiti|kai/, ['KaiTi', '楷体']],
    [/fangsong/, ['FangSong', '仿宋']],
    [/times|serif/, ['Times New Roman']],
    [/courier|mono/, ['Courier New']],
    [/arial|helvetica|sans/, ['Arial']],
  ];
  // 首选字体没注册成功时(典型: Linux 容器里没有 SimSun/SimHei)，
  // 回落到任意一个真正注册成功的字体，否则 fillText 画不出任何字形。
  const fallback = () => (REGISTERED.size ? [...REGISTERED][0] : 'Arial');
  for (const [re, candidates] of map) {
    if (re.test(n)) {
      for (const c of candidates) {
        for (const reg of REGISTERED) {
          if (reg.toLowerCase() === c.toLowerCase() || reg.toLowerCase().startsWith(c.toLowerCase() + ' ')) return reg;
        }
      }
      return fallback();
    }
  }
  return fallback();
}

// ---------- pdfjs 工厂 (Node 24 全局 fetch 不支持 file://) ----------
class FsCMapReaderFactory {
  constructor({ baseUrl, isCompressed = true }) {
    this.baseUrl = baseUrl;
    this.isCompressed = isCompressed;
  }
  async fetch({ name }) {
    const file = this.baseUrl + name + (this.isCompressed ? '.bcmap' : '');
    return new Uint8Array(await fs.promises.readFile(file));
  }
}
class FsStandardFontDataFactory {
  constructor({ baseUrl }) { this.baseUrl = baseUrl; }
  async fetch({ filename }) {
    return new Uint8Array(await fs.promises.readFile(this.baseUrl + filename));
  }
}
// ---------- @napi-rs/canvas × pdfjs 兼容补丁 ----------
// pdfjs 4.x 依赖标准 DOMMatrix 语义:
//   ctx.getTransform().invertSelf()              应原地求逆并返回自身
//   new DOMMatrix(t).invertSelf().multiplySelf() 同上
// @napi-rs/canvas 0.1.68 的 invertSelf() 既不求逆也不返回值，globalThis.DOMMatrix
// 也不存在。后果是任何带剪裁/变换分组的矢量页(例如 IEEE 标准首页)渲染直接抛
//   Cannot destructure property 'a' of 'ctx.getTransform(...).invertSelf(...)'
// 然后整页被回退成空白。这里补齐这两个缺口。
function invertAffine(m) {
  const { a, b, c, d, e, f } = m;
  const det = a * d - b * c;
  if (!det) {
    m.a = 1; m.b = 0; m.c = 0; m.d = 1; m.e = 0; m.f = 0;
    return m;
  }
  m.a = d / det;
  m.b = -b / det;
  m.c = -c / det;
  m.d = a / det;
  m.e = (c * f - d * e) / det;
  m.f = (b * e - a * f) / det;
  return m;
}

function multiplyAffine(target, other) {
  const o = other || {};
  const oa = o.a ?? 1, ob = o.b ?? 0, oc = o.c ?? 0, od = o.d ?? 1, oe = o.e ?? 0, of = o.f ?? 0;
  const { a, b, c, d, e, f } = target;
  target.a = a * oa + c * ob;
  target.b = b * oa + d * ob;
  target.c = a * oc + c * od;
  target.d = b * oc + d * od;
  target.e = a * oe + c * of + e;
  target.f = b * oe + d * of + f;
  return target;
}

function patchMatrix(m) {
  if (!m || typeof m !== 'object' || m.__dshPdfPatched) return m;
  try {
    Object.defineProperty(m, '__dshPdfPatched', { value: true, enumerable: false });
    m.invertSelf = function invertSelf() { return invertAffine(this); };
    m.multiplySelf = function multiplySelf(other) { return multiplyAffine(this, other); };
    m.translateSelf = function translateSelf(x = 0, y = 0) { return multiplyAffine(this, { a: 1, b: 0, c: 0, d: 1, e: x, f: y }); };
    m.scaleSelf = function scaleSelf(x = 1, y = x) { return multiplyAffine(this, { a: x, b: 0, c: 0, d: y, e: 0, f: 0 }); };
  } catch { /* 冻结对象保持原样 */ }
  return m;
}

// 全局 DOMMatrix: 仅在本进程没有时补一个最小实现，不覆盖宿主已有的。
if (typeof globalThis.DOMMatrix === 'undefined') {
  class DshPdfDOMMatrix {
    constructor(init) {
      this.a = 1; this.b = 0; this.c = 0; this.d = 1; this.e = 0; this.f = 0;
      this.is2D = true;
      if (Array.isArray(init)) {
        [this.a, this.b, this.c, this.d, this.e, this.f] = init;
      } else if (init && typeof init === 'object') {
        this.a = init.a ?? 1; this.b = init.b ?? 0; this.c = init.c ?? 0;
        this.d = init.d ?? 1; this.e = init.e ?? 0; this.f = init.f ?? 0;
      }
    }
    invertSelf() { return invertAffine(this); }
    multiplySelf(other) { return multiplyAffine(this, other); }
    translateSelf(x = 0, y = 0) { return multiplyAffine(this, { a: 1, b: 0, c: 0, d: 1, e: x, f: y }); }
    scaleSelf(x = 1, y = x) { return multiplyAffine(this, { a: x, b: 0, c: 0, d: y, e: 0, f: 0 }); }
  }
  globalThis.DOMMatrix = DshPdfDOMMatrix;
}

class NodeCanvasFactory {
  create(width, height) {
    const canvas = createCanvas(width, height);
    const context = canvas.getContext('2d');
    // 每次取 transform 都把返回的矩阵补成标准 DOMMatrix 行为
    const originalGetTransform = context.getTransform.bind(context);
    context.getTransform = function getTransform() { return patchMatrix(originalGetTransform()); };
    return { canvas, context };
  }
  reset(canvasAndContext, width, height) {
    canvasAndContext.canvas.width = width;
    canvasAndContext.canvas.height = height;
  }
  destroy(canvasAndContext) {
    canvasAndContext.canvas.width = 0;
    canvasAndContext.canvas.height = 0;
  }
}

// ---------- 轻量 PDF 对象解析 (用于字体扫描与 sysfont 渲染) ----------
function parsePdfObjects(buf) {
  const ascii = buf.toString('latin1');
  const objs = new Map();
  const re = /(\d+)\s+(\d+)\s+obj\b/g;
  let m;
  while ((m = re.exec(ascii)) !== null) objs.set(parseInt(m[1], 10), { num: parseInt(m[1], 10), gen: parseInt(m[2], 10), start: m.index });
  const starts = [...objs.values()].map(o => o.start).sort((a, b) => a - b);
  for (const o of objs.values()) {
    const next = starts.find(s => s > o.start);
    const end = next !== undefined ? next : ascii.indexOf('%%EOF', o.start);
    o.raw = ascii.slice(o.start, end === -1 ? undefined : end);
  }
  const objBody = (o) => o.raw.slice(o.raw.indexOf('obj') + 3);
  function parseDict(raw, startIdx) {
    let i = startIdx;
    const LIMIT = raw.length;
    const skipWS = () => { while (i < LIMIT && /\s/.test(raw[i])) i++; };
    const parseValue = (depth) => {
      if (depth > 30) return null;
      skipWS();
      if (i >= LIMIT) return null;
      if (raw[i] === '/') {
        let j = i + 1;
        while (j < LIMIT && !/[\s/<>\[\](){}]/.test(raw[j])) j++;
        const name = raw.slice(i + 1, j);
        i = j;
        return name;
      }
      if (raw[i] === '(') {
        let j = i + 1, depth2 = 1, out = '';
        while (j < LIMIT && depth2 > 0) {
          const c = raw[j];
          if (c === '\\') {
            const n = raw[j + 1];
            if (n === 'n') out += '\n'; else if (n === 'r') out += '\r'; else if (n === 't') out += '\t';
            else if (n === '(') out += '('; else if (n === ')') out += ')'; else if (n === '\\') out += '\\';
            else if (n >= '0' && n <= '7') { out += String.fromCharCode(parseInt(raw.slice(j + 1, j + 4), 8)); j += 2; }
            else out += n;
            j += 2;
          } else if (c === '(') { depth2++; out += c; j++; }
          else if (c === ')') { depth2--; if (depth2 > 0) out += c; j++; }
          else { out += c; j++; }
        }
        i = j;
        return out;
      }
      if (raw[i] === '<') {
        if (raw[i + 1] === '<') {
          let j = i + 2, d = 1, out = '';
          while (j < LIMIT && d > 0) {
            if (raw[j] === '<' && raw[j + 1] === '<') { d++; out += '<<'; j += 2; }
            else if (raw[j] === '>' && raw[j + 1] === '>') { d--; if (d > 0) out += '>>'; j += 2; }
            else { out += raw[j]; j++; }
          }
          i = j;
          return parseDict(out, 0);
        }
        let j = i + 1, out = '';
        while (j < LIMIT && raw[j] !== '>') { out += raw[j]; j++; }
        i = j + 1;
        return { __hex: out };
      }
      if (raw[i] === '[') {
        i++;
        const arr = [];
        let guard = 0;
        while (guard++ < 10000) {
          skipWS();
          if (i >= LIMIT) break;
          if (raw[i] === ']') { i++; break; }
          arr.push(parseValue(depth + 1));
        }
        return arr;
      }
      if (raw.startsWith('true', i)) { i += 4; return true; }
      if (raw.startsWith('false', i)) { i += 5; return false; }
      if (raw.startsWith('null', i)) { i += 4; return null; }
      let j = i;
      while (j < LIMIT && /[-+0-9.eE]/.test(raw[j])) j++;
      if (j > i) {
        const start = i;
        i = j;
        const n = parseFloat(raw.slice(start, j));
        return Number.isFinite(n) ? n : n;
      }
      let k = i;
      while (k < LIMIT && !/\s/.test(raw[k])) k++;
      const tok = raw.slice(i, k);
      i = Math.max(k, i + 1);
      return tok;
    };
    skipWS();
    if (raw[i] === '<' && raw[i + 1] === '<') i += 2;
    const dict = {};
    let guard = 0;
    while (i < LIMIT && guard++ < 5000) {
      skipWS();
      if (i >= LIMIT) break;
      if (raw[i] === '>' && raw[i + 1] === '>') { i += 2; break; }
      if (raw[i] === '/') {
        const name = parseValue(0);
        const val = parseValue(1);
        if (name !== null) dict[name] = val;
      } else {
        parseValue(1);
        if (i >= LIMIT) break;
      }
    }
    return dict;
  }
  function enrichDict(d) {
    if (!d || typeof d !== 'object') return d;
    for (const [k, v] of Object.entries(d)) {
      if (Array.isArray(v)) {
        for (let i = 0; i < v.length; i++) {
          if ((typeof v[i] === 'string' || typeof v[i] === 'number') && v[i + 1] === 0 && v[i + 2] === 'R') {
            v[i] = { __num: String(v[i]) };
            v.splice(i + 1, 2);
          }
          if (v[i] && typeof v[i] === 'object') enrichDict(v[i]);
        }
      } else if (v && typeof v === 'object') enrichDict(v);
    }
    return d;
  }
  const resolveRef = (v) => {
    if (v && typeof v === 'object') {
      if (v.__num) return objs.get(parseInt(v.__num, 10)) || null;
      return null;
    }
    if (v !== undefined && v !== null && (typeof v === 'string' || typeof v === 'number') && /^\d+$/.test(String(v))) return objs.get(parseInt(v, 10)) || null;
    return null;
  };
  function streamData(o) {
    const sIdx = o.raw.indexOf('stream');
    if (sIdx < 0) return null;
    let start = sIdx + 6;
    if (o.raw[start] === '\r') start++;
    if (o.raw[start] === '\n') start++;
    const eIdx = o.raw.lastIndexOf('endstream');
    if (eIdx < 0) return null;
    let end = eIdx;
    while (end > start && (o.raw[end - 1] === '\n' || o.raw[end - 1] === '\r' || o.raw[end - 1] === ' ')) end--;
    let data = Buffer.from(o.raw.slice(start, end), 'latin1');
    const d = enrichDict(parseDict(objBody(o).slice(0, sIdx), 0));
    if (d.Filter === 'FlateDecode' || (Array.isArray(d.Filter) && d.Filter[0] === 'FlateDecode')) {
      try { data = zlib.inflateSync(data); } catch { /* 保持原样 */ }
    }
    return { data, dict: d };
  }
  function buildToUnicode(mapObj) {
    const so = resolveRef(mapObj);
    if (!so) return null;
    const sd = streamData(so);
    if (!sd || !sd.data) return null;
    const text = sd.data.toString('latin1');
    const out = {};
    let m;
    const bf = /beginbfchar([\s\S]*?)endbfchar/g;
    while ((m = bf.exec(text)) !== null) {
      const pairs = m[1].match(/<([0-9a-fA-F]+)>\s*<([0-9a-fA-F]+)>/g) || [];
      for (const p of pairs) {
        const pm = /<([0-9a-fA-F]+)>\s*<([0-9a-fA-F]+)>/.exec(p);
        if (pm) out[pm[1].toLowerCase()] = String.fromCodePoint(parseInt(pm[2], 16));
      }
    }
    const br = /beginbfrange([\s\S]*?)endbfrange/g;
    while ((m = br.exec(text)) !== null) {
      const lines = m[1].match(/<([0-9a-fA-F]+)>\s*<([0-9a-fA-F]+)>\s*<([0-9a-fA-F]+)>/g) || [];
      for (const l of lines) {
        const lm = /<([0-9a-fA-F]+)>\s*<([0-9a-fA-F]+)>\s*<([0-9a-fA-F]+)>/.exec(l);
        if (lm) {
          const a = parseInt(lm[1], 16), b = parseInt(lm[2], 16), c = parseInt(lm[3], 16);
          for (let k = a; k <= b && k - a < 512; k++) out[k.toString(16)] = String.fromCodePoint(c + (k - a));
        }
      }
    }
    return out;
  }
  function decodeTextString(str, font) {
    let b;
    if (str && typeof str === 'object' && str.__hex) {
      let h = str.__hex;
      if (h.length % 2) h = '0' + h;
      b = Buffer.from(h, 'hex');
    } else if (typeof str === 'string') {
      b = Buffer.from(str, 'latin1');
    } else return '';
    const tu = font && font.toUnicode;
    if (tu) {
      let out = '';
      let hits = 0;
      for (let i = 0; i + 1 < b.length; i += 2) {
        const key = ((b[i] << 8) | b[i + 1]).toString(16);
        const ch = tu[key];
        if (ch !== undefined) { out += ch; hits++; }
      }
      if (hits === 0 && b.length >= 1) {
        for (let i = 0; i < b.length; i++) {
          const ch = tu[b[i].toString(16)];
          if (ch !== undefined) { out += ch; hits++; }
        }
      }
      if (hits > 0) return out;
    }
    const encName = font && typeof font.encoding === 'string' ? font.encoding : '';
    const isType0 = font && font.subtype === 'Type0';
    if ((encName === 'UniGB-UCS2-H' || isType0) && b.length >= 2 && b.length % 2 === 0) {
      let be = '';
      for (let i = 0; i < b.length; i += 2) be += String.fromCharCode((b[i] << 8) | b[i + 1]);
      const printable = [...be].filter(c => c.charCodeAt(0) > 31).length;
      if (printable >= be.length * 0.7) return be;
    }
    return b.toString('latin1');
  }
  // 页面树
  let pagesRef = null;
  const tm = /\/Root\s+(\d+)\s+\d+\s+R/.exec(ascii);
  if (tm) {
    const rootObj = objs.get(parseInt(tm[1], 10));
    if (rootObj) {
      const m2 = /\/Pages\s+(\d+)\s+\d+\s+R/.exec(rootObj.raw);
      if (m2) pagesRef = m2[1];
    }
  }
  const getPagesTree = (refNum, acc) => {
    const o = objs.get(parseInt(refNum, 10));
    if (!o) return acc;
    const d = enrichDict(parseDict(objBody(o), 0));
    if (d.Type === 'Pages') {
      const kids = Array.isArray(d.Kids) ? d.Kids : [d.Kids];
      for (const k of kids) {
        const ko = resolveRef(k);
        if (ko) {
          const kd = enrichDict(parseDict(objBody(ko), 0));
          if (kd.Type === 'Pages') getPagesTree(ko.num, acc);
          else if (kd.Type === 'Page') acc.push({ num: ko.num, dict: kd });
        }
      }
    } else if (d.Type === 'Page') {
      acc.push({ num: o.num, dict: d });
    }
    return acc;
  };
  return { objs, objBody, parseDict, enrichDict, resolveRef, streamData, buildToUnicode, decodeTextString, getPages: () => (pagesRef ? getPagesTree(pagesRef, []) : []), ascii };
}

// 扫描字体: 名称/子类型/编码/是否内嵌
function scanFonts(pdf) {
  const fonts = [];
  for (const o of pdf.objs.values()) {
    let d;
    try { d = pdf.enrichDict(pdf.parseDict(pdf.objBody(o), 0)); } catch { continue; }
    if (d.Type !== 'Font') continue;
    let embedded = false;
    const checkDesc = (descRef) => {
      const descObj = pdf.resolveRef(descRef);
      if (!descObj) return;
      const dd = pdf.enrichDict(pdf.parseDict(pdf.objBody(descObj), 0));
      embedded = embedded || !!dd.FontFile || !!dd.FontFile2 || !!dd.FontFile3;
    };
    if (d.FontDescriptor) checkDesc(d.FontDescriptor);
    if (Array.isArray(d.DescendantFonts)) {
      for (const df of d.DescendantFonts) {
        const dfo = pdf.resolveRef(df);
        if (!dfo) continue;
        const dfd = pdf.enrichDict(pdf.parseDict(pdf.objBody(dfo), 0));
        if (dfd.FontDescriptor) checkDesc(dfd.FontDescriptor);
      }
    }
    fonts.push({
      name: d.BaseFont || '?',
      subtype: d.Subtype || '?',
      encoding: typeof d.Encoding === 'string' ? d.Encoding : '?',
      embedded
    });
  }
  return fonts;
}

// ---------- pdfjs 文档加载 ----------
async function loadDoc(buf) {
  // 把 worker 钉死到本插件自带的构建。
  // DSH 宿主自己也打包了一版 pdfjs，并把 WorkerMessageHandler 挂在
  // globalThis.pdfjsWorker 上；pdf.js 会优先复用这个全局 handler，
  // 导致 "API version does not match the Worker version" 直接抛错
  // (上游 issue #2 / #8)。调用期间临时隐藏它，结束后原样还原，
  // 避免反过来污染宿主自己的文档预览。
  const hostWorker = globalThis.pdfjsWorker;
  try {
    pdfjs.GlobalWorkerOptions.workerSrc = PDFJS_WORKER_URL;
    try { delete globalThis.pdfjsWorker; } catch { /* 只读属性则保持原样 */ }
    return await pdfjs.getDocument({
      data: new Uint8Array(buf),
      isEvalSupported: false,
      verbosity: 0,
      useSystemFonts: true,
      cMapUrl: CMAPS_DIR,
      cMapPacked: true,
      CMapReaderFactory: FsCMapReaderFactory,
      standardFontDataUrl: STDFONTS_DIR,
      StandardFontDataFactory: FsStandardFontDataFactory,
      canvasFactory: new NodeCanvasFactory(),
    }).promise;
  } finally {
    try {
      if (hostWorker === undefined) delete globalThis.pdfjsWorker;
      else globalThis.pdfjsWorker = hostWorker;
    } catch { /* 无法还原时不影响主流程 */ }
  }
}

// Base-14 标准字体按 PDF 规范就不该内嵌，它们靠查看器内置度量渲染，
// 不能因为「没内嵌」就判给 sysfont 引擎 (上游 issue #1)。
// 注意必须按规范名精确匹配：TimesNewRoman 不是 Base-14 的 Times-Roman，
// 它是普通可内嵌字体，误判会让真正的未内嵌 PDF 走错引擎。
const BASE14_FAMILIES = new Set(['helvetica', 'times', 'courier', 'symbol', 'zapfdingbats']);

// 符号字体（Symbol / Wingdings / Dingbats / MT Extra …）未内嵌是常态：
// 它们只用于特殊符号，正文并不依赖它们。若因为这一类字体就把整篇判给
// sysfont，会连带让正文也走自研渲染器（实测 OA PLCA 测试套件、beruto 论文
// 因此渲染成整页空白、文本抽取返回 0 字）。
const SYMBOL_FONT_RE = /symbol|wingding|webding|dingbat|marlett|mtextra/i;
function isSymbolFont(font) {
  return SYMBOL_FONT_RE.test(String(font?.name || ''));
}

// 字体名归一化: 去掉子集前缀(ABCDEF+)、解开 PostScript #XX 转义(#20 = 空格)、
// 去掉分隔符并小写。Noto#20Sans#20SC#20Regular 与 NotoSansSC-Regular 归一后同名。
function normalizeFontName(name) {
  return (name || '')
    .replace(/^[A-Z]{6}\+/, '')
    .replace(/#([0-9A-Fa-f]{2})/g, (_, h) => String.fromCharCode(parseInt(h, 16)))
    .replace(/[^0-9A-Za-z\u4e00-\u9fff]/g, '')
    .toLowerCase();
}

function isBase14Font(font) {
  const n = normalizeFontName(font?.name);
  const stripped = n.replace(/(bold|italic|oblique|bolditalic|boldoblique|roman|regular)$/, '');
  return BASE14_FAMILIES.has(n) || BASE14_FAMILIES.has(stripped);
}

// 真正需要 sysfont 引擎的只有一种情况：存在「未内嵌、且不是 Base-14」的字体
// (嘉立创 EDA / EasyEDA 导出的 Type0 + UniGB-UCS2-H 就是这类，pdfjs 会丢字形)。
// 两个要点:
//  1. fonts 为空数组的语义是「自研扫描器没读懂」(对象流 / xref 流 PDF)，
//     不等于「字体没内嵌」，此时应交给 pdfjs 先试 (上游 issue #8)。
//  2. 同一个字体会在多个对象里重复出现(有的带 FontFile 有的不带)，
//     必须按归一化名字合并后再判断，否则 IEEE 标准这类 2038 条记录会被误判。
function needsSysfont(fonts) {
  if (!Array.isArray(fonts) || fonts.length === 0) return false;
  const embedded = new Set();
  const pending = [];
  for (const f of fonts) {
    const key = normalizeFontName(f?.name);
    if (!key) continue;
    if (f.embedded) embedded.add(key);
    else if (!pending.includes(key)) pending.push(key);
  }
  return pending.some((key) => !embedded.has(key) && !isBase14Font({ name: key }) && !isSymbolFont({ name: key }));
}

// ---------- 对外功能 ----------
export async function pdfInfo(file) {
  const buf = fs.readFileSync(file);
  const pdf = parsePdfObjects(buf);
  const doc = await loadDoc(buf);
  try {
    // 页面尺寸聚合：同一尺寸只报一次。原实现逐页列出，172 页的 IEEE 标准
    // 会输出 172 行完全相同的 "612 x 735 pt"，既撑爆上下文又没有信息量。
    const bySize = new Map();
    for (let i = 1; i <= doc.numPages; i++) {
      const page = await doc.getPage(i);
      const vp = page.getViewport({ scale: 1 });
      const width = Math.round(vp.width * 100) / 100;
      const height = Math.round(vp.height * 100) / 100;
      const key = `${width}x${height}`;
      if (!bySize.has(key)) bySize.set(key, { width, height, count: 0, pages: [] });
      const entry = bySize.get(key);
      entry.count += 1;
      if (entry.pages.length < 20) entry.pages.push(i); // 只保留前 20 个页码示例
    }
    const pageSizes = [...bySize.values()];

    const meta = await doc.getMetadata();
    const info = meta.info || {};

    // 字体去重：同一个字体对象在每页的资源字典里各存一份，直接列会得到
    // 2038 条记录（IEEE 标准实测）而实际只有 45 个唯一字体。按归一化名合并，
    // embedded 取任一为真（同一字体常有"内嵌的 CIDFontType2 + 未内嵌的 Type0 包装"
    // 两条记录，后者不代表字体缺失）。
    const rawFonts = scanFonts(pdf);
    const merged = new Map();
    for (const font of rawFonts) {
      const key = normalizeFontName(font.name) || String(font.name || '?');
      const current = merged.get(key);
      if (current === undefined) {
        merged.set(key, {
          name: font.name,
          subtype: font.subtype,
          encoding: font.encoding,
          embedded: font.embedded,
          count: 1,
        });
      } else {
        current.count += 1;
        current.embedded = current.embedded || font.embedded;
      }
    }
    const fonts = [...merged.values()];

    return {
      pageCount: doc.numPages,
      pageSizes,
      // 页数不多时仍给逐页明细，方便按页取；大文档只给聚合，避免输出爆炸
      ...(doc.numPages <= 20
        ? { pages: pageSizes.flatMap((s) => s.pages.map((num) => ({ num, width: s.width, height: s.height }))) }
        : {}),
      metadata: {
        title: info.Title || null,
        author: info.Author || null,
        subject: info.Subject || null,
        creator: info.Creator || null,
        producer: info.Producer || null,
        creationDate: info.CreationDate || null,
        modDate: info.ModDate || null
      },
      fonts,
      fontRecords: rawFonts.length,
    };
  } finally {
    await doc.destroy();
  }
}

// 行分组: 把带坐标的文本行按 y 聚合为阅读行
// 按 x 间距拼一行：字符间距小就直接相连，词间距大才补空格。
// Word/WPS 导出的 PDF 常把每个字母单独定位(大量 TJ 调整)，一律用 ' ' 连接会得到
// "E l e c t ro m ag n e t i c"，既难读又让 token 数翻两三倍。
function joinRowItems(items) {
  const sorted = [...items].sort((a, b) => a.x - b.x);
  let out = '';
  let prev = null;
  for (const it of sorted) {
    if (!it.text) continue;
    if (prev) {
      const prevEnd = prev.x + (typeof prev.w === 'number' ? prev.w : 0);
      const gap = it.x - prevEnd;
      const tol = Math.max(prev.size || 0, it.size || 0, 4) * 0.32;
      if (gap > tol && !/\s$/.test(out) && !/^\s/.test(it.text)) out += ' ';
    }
    out += it.text;
    prev = it;
  }
  return out;
}

function groupRows(lines, withPosition) {
  // 旋转文本(封面竖排 "STANDARDS"、水印、侧边标签)不参与横排正文行分组，
  // 否则会被 y 排序混进正文，产生 "S D I E E E ... R A A P h m y e s" 这种乱码行。
  const rotated = lines.filter((l) => Math.abs(l.rot || 0) > 0.05);
  const straight = lines.filter((l) => Math.abs(l.rot || 0) <= 0.05);
  straight.sort((a, b) => b.y - a.y || a.x - b.x);
  const rows = [];
  let lastY = null;
  let row = [];
  const flush = () => {
    if (row.length) {
      row.sort((a, b) => a.x - b.x);
      rows.push({ y: row[0].y, text: joinRowItems(row), lines: row });
      row = [];
    }
  };
  for (const l of straight) {
    if (lastY !== null && Math.abs(l.y - lastY) > Math.max(l.size, 6) * 0.6) flush();
    row.push(l);
    lastY = l.y;
  }
  flush();
  // 旋转文本按阅读顺序(先上后下、先左后右)追加到末尾，信息不丢但不再污染正文
  if (rotated.length) {
    rotated.sort((a, b) => b.y - a.y || a.x - b.x);
    const text = rotated.map((r) => r.text).join(' ');
    if (text.trim()) rows.push({ y: null, text, rotated: true, lines: rotated });
  }
  return { text: rows.map((r) => r.text).join('\n'), ...withPosition ? { rows } : {} };
}

// pdfjs 文字提取 (内嵌字体 PDF 首选)
async function extractTextPdfjs(buf, page, withPosition) {
  const doc = await loadDoc(buf);
  try {
    const targets = page ? [page] : Array.from({ length: doc.numPages }, (_, i) => i + 1);
    const pages = [];
    for (const p of targets) {
      const pdfPage = await doc.getPage(p);
      const content = await pdfPage.getTextContent();
      const lines = [];
      for (const item of content.items) {
        if (!item.str) continue;
        const [ta, tb] = item.transform;
        const x = item.transform[4];
        const y = item.transform[5];
        lines.push({
          text: item.str,
          x: Math.round(x * 100) / 100,
          y: Math.round(y * 100) / 100,
          size: Math.round(item.height * 100) / 100,
          // 旋转角(弧度)，用于把竖排文字从正文行里分流出去
          rot: Math.atan2(tb, ta),
          // 原文宽度，用于判断相邻片段之间该不该补空格
          w: typeof item.width === 'number' ? item.width : 0,
        });
      }
      pages.push({ num: p, ...groupRows(lines, withPosition) });
    }
    return { pages };
  } finally {
    await doc.destroy();
  }
}

// 自研内容流文字提取 (未内嵌字体 PDF 用; pdfjs 会把这类文件的 CJK 文本解成空串)
function extractTextOwn(buf, page = null, withPosition = false) {
  const pdf = parsePdfObjects(buf);
  const pages = pdf.getPages();
  if (!pages.length) throw new Error('no pages found (unsupported page tree)');
  const targets = page ? pages.filter(p => pages.indexOf(p) + 1 === page) : pages;
  const out = [];
  for (const pg of targets) {
    const pd = pg.dict;
    let resources = pd.Resources;
    if (resources !== undefined && resources !== null && typeof resources !== 'object') {
      const ro = pdf.resolveRef(resources);
      if (ro) resources = pdf.enrichDict(pdf.parseDict(pdf.objBody(ro), 0));
    }
    const fonts = {};
    if (resources && resources.Font) {
      for (const [name, ref] of Object.entries(resources.Font)) {
        const fo = pdf.resolveRef(ref);
        if (!fo) continue;
        const fd = pdf.enrichDict(pdf.parseDict(pdf.objBody(fo), 0));
        fonts[name] = {
          baseFont: fd.BaseFont,
          encoding: fd.Encoding,
          subtype: fd.Subtype,
          toUnicode: fd.ToUnicode ? pdf.buildToUnicode(fd.ToUnicode) : null
        };
      }
    }
    const contentList = Array.isArray(pd.Contents) ? pd.Contents : [pd.Contents];
    const lines = [];
    for (const cRef of contentList) {
      const co = pdf.resolveRef(cRef);
      if (!co) continue;
      const sd = pdf.streamData(co);
      if (!sd || !sd.data) continue;
      const content = sd.data.toString('latin1');
      let s = 0;
      let gstate = { font: null, size: 12, tlm: [0, 0] };
      let x = null, y = null;
      while (s < content.length) {
        const bt = content.indexOf('BT', s);
        if (bt < 0) break;
        const et = content.indexOf('ET', bt + 2);
        if (et < 0) break;
        const block = content.slice(bt + 2, et);
        const tokens = block.trim().split(/\s+/);
        let i2 = 0;
        while (i2 < tokens.length) {
          const t = tokens[i2];
          if (t === 'Tf') {
            const fn = tokens[i2 - 2];
            if (fn && fn.startsWith('/')) gstate.font = fonts[fn.slice(1)] || null;
            const sz = parseFloat(tokens[i2 - 1]);
            if (Number.isFinite(sz)) gstate.size = sz;
          } else if (t === 'Tm') {
            const a = tokens.slice(i2 - 6, i2).map(parseFloat);
            if (a.length === 6 && a.every(Number.isFinite)) {
              x = a[4]; y = a[5];
              gstate.tlm = [a[4], a[5]];
            }
          } else if (t === 'Td' || t === 'TD') {
            const dx = parseFloat(tokens[i2 - 2]), dy = parseFloat(tokens[i2 - 1]);
            if (Number.isFinite(dx) && Number.isFinite(dy)) {
              gstate.tlm[0] += dx; gstate.tlm[1] += dy; x = gstate.tlm[0]; y = gstate.tlm[1];
            }
          } else if (t === 'T*') {
            gstate.tlm[1] -= gstate.size * 1.2; x = gstate.tlm[0]; y = gstate.tlm[1];
          } else if (t === 'Tj') {
            const arg = tokens[i2 - 1];
            if (arg && (arg.startsWith('(') || arg.startsWith('<'))) {
              const txt = pdf.decodeTextString(arg.startsWith('<') ? { __hex: arg.slice(1, -1) } : arg.slice(1, -1), gstate.font || {});
              if (txt && x !== null) lines.push({ x, y, size: gstate.size, text: txt });
            }
          } else if (t === 'TJ') {
            let parts = [];
            for (let k = i2 - 1; k >= 0; k--) {
              parts.unshift(tokens[k]);
              if (tokens[k].includes('[')) break;
            }
            const joined = parts.join(' ');
            const arrIdx = joined.indexOf('[');
            if (arrIdx >= 0) {
              const arrStr = joined.slice(arrIdx + 1, joined.lastIndexOf(']') >= 0 ? joined.lastIndexOf(']') : joined.length);
              let outText = '';
              const pm = arrStr.match(/\((?:\\.|[^)])*\)|<[0-9a-fA-F]*>|-\d+(?:\.\d+)?/g) || [];
              for (const p of pm) {
                if (p.startsWith('(')) outText += pdf.decodeTextString(p.slice(1, -1), gstate.font || {});
                else if (p.startsWith('<')) outText += pdf.decodeTextString({ __hex: p.slice(1, -1) }, gstate.font || {});
              }
              if (outText && x !== null) lines.push({ x, y, size: gstate.size, text: outText });
            }
          }
          i2++;
        }
        s = et + 2;
      }
    }
    const num = pages.indexOf(pg) + 1;
    out.push({ num, ...groupRows(lines, withPosition) });
  }
  return { pages: out };
}

// 提取入口: 字体全内嵌走 pdfjs, 否则走自研解析器
export async function extractText(file, { page = null, withPosition = false } = {}) {
  const buf = fs.readFileSync(file);
  const fonts = scanFonts(parsePdfObjects(buf));
  const pdfjsFirst = !needsSysfont(fonts);
  // 两类文件分别走最优路径，但都保留对方兜底：
  //  - 普通 PDF: pdfjs 先抽（含对象流/xref 流），抽不到字再换自研
  //  - 未内嵌 CJK (EasyEDA 那类): 直接用自研，pdfjs 会把文字解成空串
  if (pdfjsFirst) {
    try {
      const viaPdfjs = await extractTextPdfjs(buf, page, withPosition);
      const gotText = (viaPdfjs.pages || []).some((p) => (p.text || '').trim().length > 0);
      if (gotText) return viaPdfjs;
    } catch { /* 继续尝试自研 */ }
  }
  try {
    const own = await extractTextOwn(buf, page, withPosition);
    const gotOwn = (own.pages || []).some((p) => (p.text || '').trim().length > 0);
    if (gotOwn) return own;
    // 自研解码器"成功"但抽不到字，同样要回退 pdfjs 再试一次
    const viaPdfjs = await extractTextPdfjs(buf, page, withPosition);
    const gotText = (viaPdfjs.pages || []).some((p) => (p.text || '').trim().length > 0);
    return gotText ? viaPdfjs : own;
  } catch (ownError) {
    if (!pdfjsFirst) {
      const viaPdfjs = await extractTextPdfjs(buf, page, withPosition);
      const gotText = (viaPdfjs.pages || []).some((p) => (p.text || '').trim().length > 0);
      if (gotText) return viaPdfjs;
    }
    throw ownError;
  }
}

// pdfjs 引擎渲染
async function renderPdfjs(buf, pageNum, scale, W, H) {
  const doc = await loadDoc(buf);
  try {
    const page = await doc.getPage(pageNum);
    const viewport = page.getViewport({ scale });
    const factory = new NodeCanvasFactory();
    const { canvas, context } = factory.create(Math.round(viewport.width), Math.round(viewport.height));
    await page.render({ canvasContext: context, viewport, canvasFactory: factory }).promise;
    const png = canvas.toBuffer('image/png');
    const { width, height } = canvas;
    factory.destroy({ canvas, context });
    return { png, width, height };
  } finally {
    await doc.destroy();
  }
}

// sysfont 引擎渲染 (自研内容流渲染 + 系统字体文字)
function renderSysfont(buf, pageNum, scale) {
  const pdf = parsePdfObjects(buf);
  const pages = pdf.getPages();
  const page = pages[pageNum - 1];
  if (!page) throw new Error(`page ${pageNum} not found`);
  const pd = page.dict;
  const mb = Array.isArray(pd.MediaBox) ? pd.MediaBox : [0, 0, 1198.4, 848.4];
  const W = mb[2], H = mb[3];
  const canvas = createCanvas(Math.round(W * scale), Math.round(H * scale));
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, canvas.width, canvas.height);

  let resources = pd.Resources;
  if (resources !== undefined && resources !== null && typeof resources !== 'object') {
    const ro = pdf.resolveRef(resources);
    if (ro) resources = pdf.enrichDict(pdf.parseDict(pdf.objBody(ro), 0));
  }
  const fonts = {};
  if (resources && resources.Font) {
    for (const [name, ref] of Object.entries(resources.Font)) {
      const fo = pdf.resolveRef(ref);
      if (!fo) continue;
      const fd = pdf.enrichDict(pdf.parseDict(pdf.objBody(fo), 0));
      fonts[name] = { baseFont: fd.BaseFont, encoding: fd.Encoding, subtype: fd.Subtype, toUnicode: fd.ToUnicode ? pdf.buildToUnicode(fd.ToUnicode) : null, family: pdfFontToFamily(fd.BaseFont) };
    }
  }

  const color2style = (c) => `rgb(${Math.round(c[0] * 255)},${Math.round(c[1] * 255)},${Math.round(c[2] * 255)})`;
  const drawText = (text, x, y, size, family, fillC) => {
    ctx.save();
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.fillStyle = color2style(fillC);
    const px = size * scale;
    ctx.font = `${px}px "${family}", "Arial", sans-serif`;
    ctx.textBaseline = 'alphabetic';
    ctx.fillText(text, x * scale, (H - y) * scale);
    ctx.restore();
  };

  ctx.setTransform(scale, 0, 0, -scale, 0, H * scale);
  ctx.lineWidth = 1 / 30;
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';
  let fillC = [0, 0, 0], strokeC = [0, 0, 0];
  ctx.fillStyle = color2style(fillC);
  ctx.strokeStyle = color2style(strokeC);
  let inText = false;
  let tFont = null, tSize = 12;
  let tX = 0, tY = 0, tLine = [0, 0];
  let skipImg = false;

  const contentList = Array.isArray(pd.Contents) ? pd.Contents : [pd.Contents];
  for (const cRef of contentList) {
    const co = pdf.resolveRef(cRef);
    if (!co) continue;
    const sd = pdf.streamData(co);
    if (!sd || !sd.data) continue;
    const tokens = sd.data.toString('latin1').trim().split(/\s+/);
    let i = 0;
    const num = (n) => parseFloat(tokens[i + n]);
    while (i < tokens.length) {
      const t = tokens[i];
      if (skipImg) {
        if (t === 'EI') skipImg = false;
        i++;
        continue;
      }
      if (inText) {
        if (t === 'ET') { inText = false; i++; continue; }
        if (t === 'Tf') {
          const fn = tokens[i - 2];
          if (fn && fn.startsWith('/')) tFont = fonts[fn.slice(1)] || null;
          const sz = parseFloat(tokens[i - 1]);
          if (Number.isFinite(sz)) tSize = sz;
        } else if (t === 'Tm') {
          const a = [num(-6), num(-5), num(-4), num(-3), num(-2), num(-1)];
          if (a.every(Number.isFinite)) { tX = a[4]; tY = a[5]; tLine = [a[4], a[5]]; }
        } else if (t === 'Td' || t === 'TD') {
          const dx = num(-2), dy = num(-1);
          if (Number.isFinite(dx) && Number.isFinite(dy)) { tLine[0] += dx; tLine[1] += dy; tX = tLine[0]; tY = tLine[1]; }
        } else if (t === 'T*') {
          tLine[1] -= tSize * 1.2; tX = tLine[0]; tY = tLine[1];
        } else if (t === 'Tj') {
          const arg = tokens[i - 1];
          if (arg && (arg.startsWith('(') || arg.startsWith('<'))) {
            const txt = pdf.decodeTextString(arg.startsWith('<') ? { __hex: arg.slice(1, -1) } : arg.slice(1, -1), tFont || {});
            if (txt) drawText(txt, tX, tY, tSize, tFont ? tFont.family : 'Arial', fillC);
          }
        } else if (t === 'TJ') {
          let parts = [];
          for (let k = i - 1; k >= 0; k--) {
            parts.unshift(tokens[k]);
            if (tokens[k].includes('[')) break;
          }
          const joined = parts.join(' ');
          const a0 = joined.indexOf('[');
          if (a0 >= 0) {
            const a1 = joined.lastIndexOf(']');
            const arrStr = joined.slice(a0 + 1, a1 >= 0 ? a1 : joined.length);
            let out = '';
            const pm = arrStr.match(/\((?:\\.|[^)])*\)|<[0-9a-fA-F]*>|-\d+(?:\.\d+)?/g) || [];
            for (const p of pm) {
              if (p.startsWith('(')) out += pdf.decodeTextString(p.slice(1, -1), tFont || {});
              else if (p.startsWith('<')) out += pdf.decodeTextString({ __hex: p.slice(1, -1) }, tFont || {});
            }
            if (out) drawText(out, tX, tY, tSize, tFont ? tFont.family : 'Arial', fillC);
          }
        }
        i++;
        continue;
      }
      switch (t) {
        case 'BT': inText = true; break;
        case 'BI': skipImg = true; break;
        case 'q': ctx.save(); break;
        case 'Q': ctx.restore(); break;
        case 'cm': {
          const a = [num(-6), num(-5), num(-4), num(-3), num(-2), num(-1)];
          if (a.every(Number.isFinite)) ctx.transform(a[0], a[1], a[2], a[3], a[4], a[5]);
          break;
        }
        case 'w': { const w = num(-1); if (Number.isFinite(w) && w >= 0) ctx.lineWidth = w; break; }
        case 'G': { const g = num(-1); if (Number.isFinite(g)) { strokeC = [g, g, g]; ctx.strokeStyle = color2style(strokeC); } break; }
        case 'g': { const g = num(-1); if (Number.isFinite(g)) { fillC = [g, g, g]; ctx.fillStyle = color2style(fillC); } break; }
        case 'RG': { const c = [num(-3), num(-2), num(-1)]; if (c.every(Number.isFinite)) { strokeC = c; ctx.strokeStyle = color2style(c); } break; }
        case 'rg': { const c = [num(-3), num(-2), num(-1)]; if (c.every(Number.isFinite)) { fillC = c; ctx.fillStyle = color2style(c); } break; }
        case 'm': { const x = num(-2), y = num(-1); if (Number.isFinite(x)) ctx.moveTo(x, y); break; }
        case 'l': { const x = num(-2), y = num(-1); if (Number.isFinite(x)) ctx.lineTo(x, y); break; }
        case 'c': {
          const a = [num(-6), num(-5), num(-4), num(-3), num(-2), num(-1)];
          if (a.every(Number.isFinite)) ctx.bezierCurveTo(a[0], a[1], a[2], a[3], a[4], a[5]);
          break;
        }
        case 'v': { const a = [num(-4), num(-3), num(-2), num(-1)]; if (a.every(Number.isFinite)) ctx.quadraticCurveTo(a[0], a[1], a[2], a[3]); break; }
        case 'y': { const a = [num(-4), num(-3), num(-2), num(-1)]; if (a.every(Number.isFinite)) ctx.quadraticCurveTo(a[0], a[1], a[2], a[3]); break; }
        case 'h': ctx.closePath(); break;
        case 're': {
          const a = [num(-4), num(-3), num(-2), num(-1)];
          if (a.every(Number.isFinite)) ctx.rect(a[0], a[1], a[2], a[3]);
          break;
        }
        case 'S': ctx.stroke(); break;
        case 's': ctx.closePath(); ctx.stroke(); break;
        case 'f': case 'F': ctx.fill(); break;
        case 'f*': ctx.fill('evenodd'); break;
        case 'B': case 'B*': ctx.fill(); ctx.stroke(); break;
        case 'n': ctx.beginPath(); break;
        case 'W': ctx.clip(); break;
        case 'W*': ctx.clip('evenodd'); break;
        default: break;
      }
      i++;
    }
  }
  return { png: canvas.toBuffer('image/png'), width: canvas.width, height: canvas.height };
}

// 渲染入口: 自动选择引擎
/**
 * 判断渲染结果是否整页纯白。sysfont 引擎在 Linux 上画不出字形时不会抛错，
 * 而是安静地输出一张空白图——这种"成功"比失败更危险，必须识别出来并换引擎重试。
 */
async function isBlankPng(png) {
  try {
    const img = await loadImage(png);
    const w = Math.max(1, Math.min(img.width, 320));
    const h = Math.max(1, Math.min(img.height, 320));
    const canvas = createCanvas(w, h);
    const ctx = canvas.getContext('2d');
    ctx.drawImage(img, 0, 0, w, h);
    const data = ctx.getImageData(0, 0, w, h).data;
    for (let i = 0; i < data.length; i += 4) {
      if (data[i] < 245 || data[i + 1] < 245 || data[i + 2] < 245) return false;
    }
    return true;
  } catch {
    return false; // 检测失败就按"有内容"处理，不影响主流程
  }
}

export async function renderPage(file, { page = 1, scale = 2, outDir = null, engine = 'auto' } = {}) {
  const buf = fs.readFileSync(file);
  const fonts = scanFonts(parsePdfObjects(buf));
  let useEngine = engine;
  if (useEngine === 'auto') useEngine = needsSysfont(fonts) ? 'sysfont' : 'pdfjs';

  const run = (eng) => (eng === 'pdfjs' ? renderPdfjs(buf, page, scale) : renderSysfont(buf, page, scale));
  let rendered;
  try {
    rendered = await run(useEngine);
  } catch (primaryError) {
    // 引擎回退：自研解析器啃不动复杂页树 / pdfjs 缺字形时互相兜底，
    // 避免直接抛 "page N not found" 或输出空白图。
    const alt = useEngine === 'pdfjs' ? 'sysfont' : 'pdfjs';
    try {
      rendered = await run(alt);
      useEngine = alt;
    } catch {
      throw primaryError;
    }
  }

  // sysfont 输出空白图时回退 pdfjs：它不会抛错，只会安静地画不出来
  if (useEngine === 'sysfont' && await isBlankPng(rendered.png)) {
    try {
      const fallback = await renderPdfjs(buf, page, scale);
      if (!(await isBlankPng(fallback.png))) {
        rendered = fallback;
        useEngine = 'pdfjs';
      }
    } catch { /* pdfjs 也失败就保留原结果 */ }
  }

  const { png, width, height } = rendered;

  const base = path.basename(file, path.extname(file));
  const dir = outDir ? path.resolve(outDir) : path.join(path.dirname(file), base + '-pages');
  fs.mkdirSync(dir, { recursive: true });
  const outPath = path.join(dir, `page-${page}.png`);
  fs.writeFileSync(outPath, png);
  return { page, path: outPath, width, height, engine: useEngine };
}

// ---------- 外部 OCR 接入 ----------
// 扫描件 / 图片型 PDF 没有文字层，pdfjs 与自研解码器都抽不出内容。
// 这里把页面渲成 PNG，交给外部 OCR 服务，支持三种常见协议：
//   json      POST application/json      {"image":"<base64>","lang":"ch"}  ->  {"text"|"result"|...}
//   openai    OpenAI 兼容 /v1/chat/completions（视觉模型）
//   multipart multipart/form-data 上传文件字段（PaddleOCR 服务、自建 OCR 等）
//
// 配置优先级: 调用参数 > DSH 设置界面(插件 Config) > ~/.dsh/plugins-data/dsh-pdf-ocr/config.json > 环境变量。
// 配置文件可用 pdf_ocr_settings 工具读写，也可以手改。环境变量：
//   DSH_PDF_OCR_URL         必填，OCR 服务端点
//   DSH_PDF_OCR_KEY         可选，鉴权 token（发 Authorization: Bearer）
//   DSH_PDF_OCR_MODE        json | openai | multipart，默认 json
//   DSH_PDF_OCR_MODEL       openai 模式的模型名，默认 gpt-4o-mini
//   DSH_PDF_OCR_LANG        语言提示，默认 ch
//   DSH_PDF_OCR_FIELD       multipart 的文件字段名，默认 file
//   DSH_PDF_OCR_JSON_FIELD  json 模式的图片字段名，默认 image
//   DSH_PDF_OCR_TIMEOUT_MS  默认 60000

export const OCR_ENV_KEYS = [
  'DSH_PDF_OCR_URL',
  'DSH_PDF_OCR_KEY',
  'DSH_PDF_OCR_MODE',
  'DSH_PDF_OCR_MODEL',
  'DSH_PDF_OCR_LANG',
  'DSH_PDF_OCR_FIELD',
  'DSH_PDF_OCR_JSON_FIELD',
  'DSH_PDF_OCR_TIMEOUT_MS',
];

/**
 * 端点归一化。openai 模式下把只写到 /v1 的基址自动补成
 * /v1/chat/completions —— 否则会 POST 到 /v1 拿到 404。
 */
function normalizeOcrEndpoint(endpoint, mode) {
  const url = String(endpoint || '').trim();
  if (!url || mode !== 'openai') return url;
  if (/\/chat\/completions\/?$/.test(url)) return url;
  if (/\/v\d+\/?$/.test(url)) return url.replace(/\/$/, '') + '/chat/completions';
  return url;
}

const OCR_DEFAULT_PROMPT =
  '请逐行转写这张图片中的全部文字，保持原有阅读顺序与换行；表格用 Markdown 表格输出；'
  + '不要翻译、不要总结、不要添加解释，只输出文字本身。';

// ---------- OCR 配置持久化 ----------
// 与 DSH 其他插件一致的落点: $DSH_HOME/plugins-data/dsh-pdf-ocr/config.json
// 优先级: 单次调用参数 > 配置文件 > 环境变量 > 内置默认
export function ocrConfigPath() {
  const home = process.env.DSH_HOME || path.join(os.homedir(), '.dsh');
  return path.join(home, 'plugins-data', 'dsh-pdf-ocr', 'config.json');
}

export function readOcrFile() {
  try {
    const obj = JSON.parse(fs.readFileSync(ocrConfigPath(), 'utf8'));
    return obj && typeof obj === 'object' ? obj : {};
  } catch {
    return {};
  }
}

/** 合并写入配置；值为 null / undefined / 空串表示删除该键。 */
export function writeOcrFile(patch = {}) {
  const target = ocrConfigPath();
  const next = { ...readOcrFile() };
  for (const [key, value] of Object.entries(patch)) {
    if (value === null || value === undefined || value === '') delete next[key];
    else next[key] = value;
  }
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, JSON.stringify(next, null, 2) + '\n', { mode: 0o600 });
  return next;
}

// 由 index.js 在 apply 时注入插件配置（来自 DSH 设置界面的 Config）
let ocrPluginConfig = {};
export function setOcrPluginConfig(cfg) {
  ocrPluginConfig = (cfg && typeof cfg === 'object') ? cfg : {};
}

function ocrSettings(overrides = {}) {
  const file = readOcrFile();
  const plug = ocrPluginConfig;
  const env = process.env;
  const pick = (...values) => {
    for (const v of values) if (v !== undefined && v !== null && v !== '') return v;
    return undefined;
  };
  return {
    enabled: (() => {
      const v = pick(overrides.enabled, file.enabled, plug.ocrEnabled);
      if (v === undefined) return true;
      return v === true || v === 'true' || v === 1;
    })(),
    // 优先级: 单次调用参数 > 设置界面写入的 config.json > 插件 Config(默认值) > 环境变量。
    // file 必须排在 plug 之前：schemastery 会给 Config 填上非空默认值
    // (gpt-4o-mini / json / ch ...)，排在前面会把界面上改的值全部盖掉。
    endpoint: String(pick(overrides.endpoint, file.url, plug.ocrUrl, env.DSH_PDF_OCR_URL) ?? ''),
    apiKey: String(pick(overrides.apiKey, file.key, plug.ocrKey, env.DSH_PDF_OCR_KEY) ?? ''),
    mode: String(pick(overrides.mode, file.mode, plug.ocrMode, env.DSH_PDF_OCR_MODE) ?? 'json').toLowerCase(),
    model: String(pick(overrides.model, file.model, plug.ocrModel, env.DSH_PDF_OCR_MODEL) ?? ''),
    lang: String(pick(overrides.lang, file.lang, plug.ocrLang, env.DSH_PDF_OCR_LANG) ?? 'ch'),
    field: String(pick(overrides.field, file.field, plug.ocrMultipartField, env.DSH_PDF_OCR_FIELD) ?? 'file'),
    jsonField: String(pick(overrides.jsonField, file.jsonField, plug.ocrJsonField, env.DSH_PDF_OCR_JSON_FIELD) ?? 'image'),
    timeoutMs: Number(pick(overrides.timeoutMs, file.timeoutMs, plug.ocrTimeoutMs, env.DSH_PDF_OCR_TIMEOUT_MS) ?? 60000) || 60000,
    // 清洗 OCR 输出里的 <|...|> token 与 HTML 残片；默认开启，可用 config.json 的 cleanup=false 关闭
    cleanup: (() => {
      const v = pick(overrides.cleanup, file.cleanup, plug.ocrCleanup);
      if (v === undefined) return true;
      return v === true || v === 'true' || v === 1;
    })(),
    prompt: String(pick(overrides.prompt) ?? OCR_DEFAULT_PROMPT),
  };
}

/** 当前生效的 OCR 配置（key 已打码），供 pdf_ocr_settings 的 get 用。 */
export function ocrSettingsInfo() {
  const cfg = ocrSettings();
  const file = readOcrFile();
  const mask = (v) => (v ? `****${String(v).slice(-4)}` : null);
  return {
    enabled: cfg.enabled,
    configured: !!cfg.endpoint,
    configPath: ocrConfigPath(),
    endpoint: cfg.endpoint || null,
    apiKey: mask(cfg.apiKey),
    mode: cfg.mode,
    model: cfg.model,
    lang: cfg.lang,
    jsonField: cfg.jsonField,
    multipartField: cfg.field,
    timeoutMs: cfg.timeoutMs,
    cleanup: cfg.cleanup,
    savedKeys: Object.keys(file),
  };
}

// 各种 OCR 服务返回结构差异很大，这里做一次宽松的收口：
// 依次尝试 text / result / content / markdown、OpenAI choices、以及嵌套的 data / results。
function ocrPickText(payload, depth = 0) {
  if (typeof payload === 'string') return payload;
  if (!payload || typeof payload !== 'object' || depth > 4) return '';
  for (const key of ['text', 'result', 'content', 'ocr_text', 'markdown', 'full_text']) {
    const v = payload[key];
    if (typeof v === 'string' && v.trim()) return v;
  }
  const choice = Array.isArray(payload.choices) ? payload.choices[0] : null;
  if (choice) {
    const c = choice.message?.content ?? choice.text;
    if (typeof c === 'string') return c;
    if (Array.isArray(c)) {
      const joined = c.map((x) => (typeof x === 'string' ? x : x?.text || '')).filter(Boolean).join('\n');
      if (joined.trim()) return joined;
    }
  }
  for (const key of ['data', 'result', 'results', 'pages', 'lines', 'blocks']) {
    const v = payload[key];
    if (typeof v === 'string' && v.trim()) return v;
    if (Array.isArray(v)) {
      const joined = v.map((x) => ocrPickText(x, depth + 1)).filter((s) => s && s.trim()).join('\n');
      if (joined.trim()) return joined;
    } else if (v && typeof v === 'object') {
      const t = ocrPickText(v, depth + 1);
      if (t.trim()) return t;
    }
  }
  return '';
}

// DeepSeek-OCR 等带 grounding 的模型会在正文里夹带 <|box_start|> / <|ref_start|> /
// <|md_start|> 这类特殊 token，以及 </p> <br> 之类的 HTML 残片，还有 prompt 模板残留的
// 开头 } / >。这里做一层保守清洗：只删明确的 token 与标签，不改动正文。
function cleanOcrText(input) {
  let s = String(input ?? '');
  if (!s) return '';
  // 先删 box / ref 配对结构：它们夹带的是 grounding 的标签文字（如 "text"），不是正文
  s = s.replace(/<\|box_start\|>[\s\S]*?<\|box_end\|>/g, '');
  s = s.replace(/<\|ref_start\|>[\s\S]*?<\|ref_end\|>/g, '');
  s = s.replace(/<\|ref\|>[\s\S]*?<\|<\/ref\|>/g, '');
  s = s.replace(/<\|[^|>]*\|>/g, '');                    // 剩余特殊 token
  s = s.replace(/<br\s*\/?>/gi, '\n');                    // 换行
  s = s.replace(/<\/?(?:p|div|article|section|h[1-6]|ul|ol|li|tr|blockquote|pre|table)\b[^>]*>/gi, '\n');
  s = s.replace(/<\/?(?:span|b|i|strong|em|code|td|th|thead|tbody|a|img)\b[^>]*>/gi, '');
  while (/^["']?[}>]/.test(s)) s = s.replace(/^["']?[}>]\s*/, '');  // 开头模板残片
  return s.replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
}

/**
 * 用外部 OCR 服务识别 PDF 的单页（先渲图，再 POST 给服务）。
 */
export async function ocrPage(file, opts = {}) {
  const cfg = ocrSettings(opts);
  if (!cfg.enabled) {
    throw new Error('外部 OCR 已关闭。请在「设置 → 插件 → dsh-pdf-ocr」里打开 OCR 开关，或调用 pdf_ocr_settings action=set enabled=true。');
  }
  if (cfg.mode === 'openai' && !cfg.model) {
    throw new Error('openai 模式需要模型名：请在「设置 → 插件 → dsh-pdf-ocr」里填写，或调用时传 model。');
  }
  if (!cfg.endpoint) {
    throw new Error(
      `未配置外部 OCR 服务。请设置环境变量 DSH_PDF_OCR_URL`
      + `（可选 ${OCR_ENV_KEYS.slice(1).join(' / ')}），`
      + `或在调用 pdf_ocr 时直接传 endpoint / mode / apiKey。`
    );
  }
  cfg.endpoint = normalizeOcrEndpoint(cfg.endpoint, cfg.mode);
  const page = opts.page ?? 1;
  const dpi = Number(opts.dpi ?? 200);
  const scale = Math.max(0.5, Math.min(6, (Number.isFinite(dpi) && dpi > 0 ? dpi : 200) / 72));
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-pdf-ocr-'));
  const started = Date.now();
  try {
    const rendered = await renderPage(file, { page, scale, outDir: tmpDir });
    const png = fs.readFileSync(rendered.path);
    const b64 = png.toString('base64');
    const headers = {};
    if (cfg.apiKey) headers.authorization = `Bearer ${cfg.apiKey}`;
    let body;

    if (cfg.mode === 'openai') {
      headers['content-type'] = 'application/json';
      body = JSON.stringify({
        model: cfg.model,
        temperature: 0,
        messages: [{
          role: 'user',
          content: [
            { type: 'text', text: cfg.prompt },
            { type: 'image_url', image_url: { url: `data:image/png;base64,${b64}` } },
          ],
        }],
      });
    } else if (cfg.mode === 'multipart') {
      const form = new FormData();
      form.append(cfg.field, new Blob([png], { type: 'image/png' }), `page-${page}.png`);
      form.append('lang', cfg.lang);
      body = form;
    } else {
      headers['content-type'] = 'application/json';
      // 默认只发 image 一个字段（base64 已让体积膨胀 ~33%，双字段会再翻倍）。
      // 服务端要别的字段名时用 DSH_PDF_OCR_JSON_FIELD 或调用参数 jsonField 指定。
      body = JSON.stringify({ [cfg.jsonField]: b64, lang: cfg.lang, format: 'text' });
    }

    let res;
    try {
      res = await fetch(cfg.endpoint, {
        method: 'POST',
        headers,
        body,
        signal: AbortSignal.timeout(cfg.timeoutMs),
      });
    } catch (fetchError) {
      // fetch 自己只抛 "fetch failed"，把端点与底层原因(ECONNREFUSED/超时等)补出来
      const cause = fetchError?.cause;
      const detail = cause?.code || cause?.message || fetchError?.name || '';
      throw new Error(`OCR 服务请求失败 ${cfg.endpoint}${detail ? ` (${detail})` : ''}: ${fetchError?.message || fetchError}`);
    }
    const raw = await res.text();
    if (!res.ok) {
      throw new Error(`OCR 服务返回 HTTP ${res.status}: ${raw.slice(0, 400)}`);
    }
    let text;
    try {
      text = ocrPickText(JSON.parse(raw));
    } catch {
      text = raw;
    }
    return {
      page,
      text: cfg.cleanup ? cleanOcrText(text) : String(text || '').trim(),
      mode: cfg.mode,
      endpoint: cfg.endpoint,
      width: rendered.width,
      height: rendered.height,
      ms: Date.now() - started,
    };
  } finally {
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* 清理失败不影响结果 */ }
  }
}

export { REGISTERED, parsePdfObjects, scanFonts };
