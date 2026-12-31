# dsh-pdf-ocr

> [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) 的 PDF 解析工具集 — 提供 `pdf_info` / `pdf_extract_text` / `pdf_render_page` / `pdf_ocr` / `pdf_ocr_settings` 五个模型可见工具，双引擎渲染，未内嵌中文字体的 PDF（如嘉立创 EDA / EasyEDA 导出的原理图）自动切换系统字体渲染；扫描件可接入外部 OCR 服务。

[English](README.md) | [中文](README.zh.md)

**标签:** `dsh-plugin` · `pdf` · `pdfjs` · `canvas` · `schematic` · `tools`

## 安装

```sh
dsh plugin --profile web add dsh-pdf-ocr
```

开发期可从本地源码安装：

```sh
dsh plugin --profile web add link:<路径>
```

重启 DSH（或开新会话）后生效，同时注入中文协作公告。

## 工具

| 工具 | 能力 |
|---|---|
| `pdf_info` | 页数、**聚合后的**页面尺寸（相同尺寸只报一次）、文档元数据、**去重后的**字体列表及每项 `embedded` 内嵌标记与出现次数。 |
| `pdf_extract_text` | 按页提取文字；可选 `page` 与 `withPosition`（每行 x/y 坐标 + 字号）。 |
| `pdf_render_page` | 把一页渲染为本地 PNG；`scale`/`outDir` 可配；渲染引擎自动选择。 |
| `pdf_ocr` | 把页面渲成 PNG 后交给**外部 OCR 服务**识别，用于扫描件/图片型 PDF。 |
| `pdf_ocr_settings` | 查看 / 设置 / 清空 / 测试 OCR 服务配置（`action=get|set|clear|test`），持久化到配置文件。 |

### `pdf_info` 的输出是聚合过的

上游实现逐页列出尺寸、逐条列出字体，172 页的 IEEE 标准会输出 40KB 以上——其中 172 行
是完全相同的 `612 x 735 pt`，2038 条字体记录实际只对应 45 个唯一字体（每页资源字典
各存一份，且同一字体常有"内嵌的 CIDFontType2 + 未内嵌的 Type0 包装"两条记录）。

现在：

- 页面尺寸按 `(width, height)` 聚合，相同时合并成一行并标出页数；页数 ≤ 20 时仍附逐页明细
- 字体按归一化名合并（去子集前缀、解 PostScript `#XX` 转义、忽略分隔符），`embedded`
  取任一为真，`count` 表示该字体被引用多少次
- 另给 `fontRecords` 表示合并前的原始记录数，便于对照

同一份 IEEE 标准的输出从 40KB+ 降到 **约 2.2KB**，信息反而更完整。

## 为什么需要自研渲染器

pdfjs-dist 无法渲染「字体未内嵌且无 ToUnicode 映射」的 PDF 文字 —— 典型就是
**嘉立创 EDA / EasyEDA 导出的原理图**（SimSun/SimHei `Type0` 字体、
`UniGB-UCS2-H` 编码）：pdfjs 会报 `translateFont failed` 并丢字。

dsh-pdf-ocr 用双引擎解决：

- **pdfjs 引擎** — 字体全部内嵌时使用（常规 PDF）。
- **sysfont 引擎** — 自研内容流渲染器：自己解析文本算子
  （`BT/ET`、`Tf`、`Tm`、`Td`、`Tj`、`TJ`），把 `UniGB-UCS2-H`/UTF-16BE
  串解码为 Unicode，再经 `@napi-rs/canvas` 用**系统字体**（宋体、黑体、
  微软雅黑……）绘制。

文字提取同样自动选择：字体全内嵌 → pdfjs 文本层；存在未内嵌字体 →
自研解码器（正确还原 pdfjs 会丢失的中文）。

## 示例

```text
pdf_info("D:/Downloads/SCH_SA-V11A.pdf")
→ 3 页、A3 横向、jsPDF 生成、6 个字体（全部未内嵌）

pdf_extract_text("D:/Downloads/SCH_SA-V11A.pdf", { page: 1 })
→ 网络名、引脚号、中文标签（"主控板"、"嘉立创"……）

pdf_render_page("D:/Downloads/SCH_SA-V11A.pdf", { page: 1, scale: 2 })
→ D:/Downloads/SCH_SA-V11A-pages/page-1.png （2396×1698，engine: sysfont）
```

## 架构

- `lib/index.js` — cordis 插件入口（`name`、`inject`、`apply`）；以原生工具
  对象注册三个工具（标准 JSON-Schema `parameters`/`output`，无需依赖
  `@deepseek-ai/dsh-tools`），并注入中文协作公告（`systemPrompt.section`，
  order 160）。
- `lib/pdf-core.js` — 自包含引擎：PDF 对象解析器、字体扫描、基于 fs 的
  `CMapReaderFactory`/`StandardFontDataFactory` 加载 pdfjs（Node 24 全局
  `fetch` 不支持 `file://`）、自研文本提取器、sysfont 渲染器。
- `cordis.patch.yml` — `dsh.bundle.patch` 插入行。

## 外部 OCR 接入

`pdf_extract_text` 依赖 PDF 的文字层，扫描件、拍照转存的 PDF 抽不到任何内容。
这类文件用 `pdf_ocr`：它先把页面渲染成 PNG，再 POST 给外部 OCR 服务，返回识别文本。
本插件不自带 OCR 模型，也不下载任何模型文件——只做客户端。

### 怎么设置（三种方式，优先级从高到低）

1. **单次调用参数** —— `pdf_ocr(path=..., endpoint="http://...")`，只影响这一次
2. **配置文件** —— `~/.dsh/plugins-data/dsh-pdf-ocr/config.json`，可用 `pdf_ocr_settings` 工具写入：

```text
pdf_ocr_settings(action="set", url="http://192.168.1.50:8080/api/ocr", mode="json", key="...")
pdf_ocr_settings(action="set", enabled=false)   # 关闭外部 OCR（pdf_ocr 会直接报错）
pdf_ocr_settings(action="get")     # 看当前生效值（key 打码）
pdf_ocr_settings(action="test", path="/work/scan.pdf", page=1)   # 真发一页验证
pdf_ocr_settings(action="clear")   # 清掉已保存的值
```

配置文件形如：

```json
{
  "enabled": true,
  "url": "http://192.168.1.50:8080/api/ocr",
  "key": "your-token",
  "mode": "json",
  "lang": "ch",
  "cleanup": true,
  "timeoutMs": 60000
}
```

文件权限为 `0600`。也可以直接手改，改完无需重启（每次调用重新读取）。

3. **环境变量** —— 适合容器启动时注入：

| 变量 | 说明 |
|---|---|
| `DSH_PDF_OCR_URL` | 服务端点 |
| `DSH_PDF_OCR_KEY` | Bearer token |
| `DSH_PDF_OCR_MODE` | `json` / `openai` / `multipart` |
| `DSH_PDF_OCR_MODEL` | 仅 openai 模式 |
| `DSH_PDF_OCR_LANG` | 语言提示，默认 `ch` |
| `DSH_PDF_OCR_JSON_FIELD` | json 模式的图片字段名，默认 `image` |
| `DSH_PDF_OCR_FIELD` | multipart 上传字段名，默认 `file` |
| `DSH_PDF_OCR_TIMEOUT_MS` | 单页超时，默认 `60000` |

### 环境变量详表

| 变量 | 必填 | 默认 | 说明 |
|---|---|---|---|
| `DSH_PDF_OCR_URL` | ✅ | — | OCR 服务端点，如 `http://ocr.internal:8080/api/ocr` |
| `DSH_PDF_OCR_KEY` | | — | 鉴权 token，发送 `Authorization: Bearer <token>` |
| `DSH_PDF_OCR_MODE` | | `json` | `json` / `openai` / `multipart` |
| `DSH_PDF_OCR_MODEL` | | `gpt-4o-mini` | 仅 `openai` 模式使用 |
| `DSH_PDF_OCR_LANG` | | `ch` | 语言提示，部分服务用它选字典 |
| `DSH_PDF_OCR_JSON_FIELD` | | `image` | `json` 模式下承载 base64 图片的字段名 |
| `DSH_PDF_OCR_FIELD` | | `file` | `multipart` 模式的上传字段名 |
| `DSH_PDF_OCR_TIMEOUT_MS` | | `60000` | 单页请求超时 |

以上参数都可以在单次调用 `pdf_ocr` 时用同名参数（`endpoint` / `mode` / `apiKey` /
`lang` / `jsonField`）临时覆盖，不必重启。

### 三种协议

**`json`（默认）** —— 最通用，自建服务按这个写最省事：

```http
POST <DSH_PDF_OCR_URL>
Content-Type: application/json
Authorization: Bearer <key>

{"image": "<base64 PNG>", "lang": "ch", "format": "text"}
```

响应只要是 `{"text": "..."}`、`{"result": "..."}`、`{"data": {"results": [...]}}`、
OpenAI 的 `choices[0].message.content`，或者干脆是纯文本，都能被解析出来。

**`openai`** —— 任何 OpenAI 兼容的视觉模型端点：

```http
POST https://<host>/v1/chat/completions
{"model":"gpt-4o-mini","temperature":0,"messages":[{"role":"user","content":[
  {"type":"text","text":"请逐行转写…"},
  {"type":"image_url","image_url":{"url":"data:image/png;base64,..."}}]}]}
```

**`multipart`** —— PaddleOCR 服务、自建 Flask/FastAPI OCR 常见形态：

```http
POST <DSH_PDF_OCR_URL>
Content-Type: multipart/form-data
file=@page-1.png  lang=ch
```

### 常见服务怎么填

| 你的 OCR 服务 | 建议配置 |
|---|---|
| 自建 PaddleOCR / PaddleOCR-json HTTP 服务 | `MODE=multipart`（若接口收表单）或 `json`（若接口收 base64），按它的字段名设 `FIELD` / `JSON_FIELD` |
| MinerU 自托管 | `MODE=json`，`URL` 指向它的解析端点；也可直接用市场上的 `dsh-pdf-mineru` 插件 |
| OpenAI / 通义 / 豆包等视觉模型 | `MODE=openai`，`URL` 填 `/v1/chat/completions`，`MODEL` 填模型名，`KEY` 填 API key |
| 云厂商 OCR（百度/阿里/腾讯） | 它们的签名鉴权不是 Bearer，建议自建一层薄代理转成上面的 `json` 协议，再把 `URL` 指向代理 |
| 局域网另一台机器上的 OCR | 直接填 `http://<ip>:<port>/...`；容器里的 DSH 能出网即可 |

### 调用示例

```text
pdf_ocr(path="/work/scan.pdf", pages=[1,2,3], dpi=300)
→ --- page 1 ---
   （识别文本）
  --- page 2 ---
   ...
```

`dpi` 默认 200。扫描小字号或表格时调到 300 更稳，代价是上传体积变大
（A4 页面 200dpi 约 200–270KB，300dpi 约翻倍）。多页结果会带 `--- page N ---` 分隔。

未配置端点时，`pdf_ocr` 会直接报错并列出需要设置的环境变量，不会静默失败。

## 限制

- 扫描件/纯图片 PDF 无文字层，`pdf_extract_text` 提取不到文字（渲染仍可用，等同原图）；
  这类文件请改用 `pdf_ocr`，但需要自备外部 OCR 服务。
- sysfont 渲染器假设 `Type0` 的 CID 即 Unicode 码点（`UniGB-UCS2-H` 导出
  成立）；特殊 CID 字体回退 pdfjs。
- **符号字体（Symbol / Wingdings / Dingbats）未内嵌不会触发 sysfont**——它们只用于
  特殊符号，不应把整篇交给自研渲染器；sysfont 若画出整页空白，会自动回退 pdfjs。
- 大文件整份读入内存解析。

## 更新记录

### 0.6.4

- 设置界面的 OCR 卡片新增「清洗 OCR 输出」开关（默认开启），并附说明：为什么加入、何时需要开启。
- 后端配置路由与 `Config` 同步支持 `cleanup` 字段，保存后立即生效；`reset` 会把它恢复为默认开启。

### 0.6.3

- `pdf_ocr` 默认清洗 OCR 输出：删除 `<|box_start|>` / `<|ref_start|>` / `<|md_start|>` 等特殊 token、HTML 残片（`</p>`、`<br>` 等）以及 prompt 模板残留的开头 `}` / `>`；可用 `pdf_ocr` 的 `cleanup=false` 或配置文件 `"cleanup": false` 关闭。

### 0.6.2

- `pdf_ocr_settings` 新增 `enabled` 参数：`action="set", enabled=true|false` 可直接开关外部 OCR，无需再手改配置文件。
- 修复未配置 OCR 服务时 `action="get"` 报 `returned invalid output: "value.endpoint" must be a string` 的问题：`endpoint` / `apiKey` 为空时统一返回空串，而不是 `null`。

## 许可证

[MIT](LICENSE)
