/**
 * dsh-pdf-ocr 的浏览器半区：插件页上的 OCR 配置卡片。
 *
 * 为什么需要它：DSH 的插件配置页只渲染插件自己注册的卡片，
 * 导出 Config 并不会自动长出表单。host 半区把 OCR 配置开成
 * JSON 路由 /dsh-pdf-ocr/config，这张卡片注册到
 * `plugins.bundle.config`（以包名为 key）负责显示与编辑。
 *
 * 写法沿用 DSH 的懒加载 CJS bundle 协议（window.__ModuleLoader__.load
 * + 返回 cordis 插件导出），不需要构建步骤，也不 import 任何 dsh client 包。
 */
window.__ModuleLoader__.load({
  id: 'dsh-pdf-ocr',
  factory: (require) => {
    var module = { exports: {} }
    var exports = module.exports

    var react = require('react')
    var h = react.createElement
    var useState = react.useState
    var useEffect = react.useEffect

    /** 与 package.json 的 name 一致；也是 plugins.bundle.config 的 key。 */
    var PACKAGE_NAME = 'dsh-pdf-ocr'
    var ROUTE = '/dsh-pdf-ocr/config'

    var LABELS = {
      title: 'PDF · OCR 服务',
      subtitle: '扫描件/图片型 PDF 没有文字层，启用 OCR 后可用 pdf_ocr 识别。保存后立即生效，无需重启。',
      enabled: '启用 OCR',
      enabledHint: '关闭后 pdf_ocr 会直接报错，pdf_extract_text 与渲染不受影响。',
      url: '服务端点',
      urlHint: '例如 http://192.168.1.50:8080/api/ocr',
      key: 'Token',
      keyHint: '可选。填写后以 Authorization: Bearer 发送；留空表示无鉴权。',
      mode: '协议',
      modeHint: 'json：POST base64；openai：视觉模型；multipart：表单上传。',
      model: '模型',
      modelHint: '仅 openai 模式使用。',
      lang: '语言',
      jsonField: 'JSON 字段名',
      multipartField: '表单字段名',
      timeoutMs: '超时 (ms)',
      cleanup: '清洗 OCR 输出',
      cleanupHint: '为什么加：DeepSeek-OCR 等模型会在正文里夹带 <|box_start|>、<|ref_start|>、<|md_start|> 等标记，以及 <br>、</p> 之类的 HTML 残片，不清洗会直接混进识别结果；开启后自动删掉这些标记，只保留文字。\n何时需要开启：用 DeepSeek-OCR 或其他会输出 grounding 标记 / HTML 残片的模型时开启（默认开启）；若你的服务返回的 HTML / Markdown 结构需要原样保留，或要排查模型原始输出，再关闭。',
      save: '保存',
      reset: '恢复默认',
      testPath: '测试用 PDF 路径',
      testPathHint: '填一个本地 PDF 路径，点「测试」会用第 1 页真实请求一次。',
      test: '测试连接',
      testing: '测试中…',
      saving: '保存中…',
      loading: '加载中…',
      saved: '已保存',
      unsaved: '有未保存的修改',
      needReload: '读取配置失败',
      resultTitle: '测试结果',
    }

    function api(payload) {
      var init = {
        method: payload === undefined ? 'GET' : 'POST',
        headers: { accept: 'application/json' },
        credentials: 'same-origin',
      }
      if (payload !== undefined) {
        init.headers['content-type'] = 'application/json'
        init.body = JSON.stringify(payload)
      }
      return fetch(ROUTE, init).then(function (response) {
        return response.json().then(function (body) {
          if (!response.ok) {
            throw new Error(body && body.error ? body.error : 'HTTP ' + response.status)
          }
          return body
        })
      })
    }

    function draftOf(snapshot) {
      return {
        enabled: snapshot ? snapshot.enabled !== false : true,
        url: String((snapshot && snapshot.url) || ''),
        key: String((snapshot && snapshot.key) || ''),
        mode: String((snapshot && snapshot.mode) || 'json'),
        model: String((snapshot && snapshot.model) || 'gpt-4o-mini'),
        lang: String((snapshot && snapshot.lang) || 'ch'),
        jsonField: String((snapshot && snapshot.jsonField) || 'image'),
        multipartField: String((snapshot && snapshot.multipartField) || 'file'),
        timeoutMs: Number((snapshot && snapshot.timeoutMs) || 60000),
        cleanup: snapshot ? snapshot.cleanup !== false : true,
      }
    }

    var styles = {
      card: {
        border: '1px solid rgba(127,127,127,.28)',
        borderRadius: 10,
        padding: '14px 16px',
        margin: '10px 0',
        display: 'flex',
        flexDirection: 'column',
        gap: 10,
        color: 'inherit',
      },
      head: { display: 'flex', alignItems: 'baseline', justifyContent: 'space-between', gap: 12 },
      title: { fontSize: 14, fontWeight: 600 },
      badge: { fontSize: 12, opacity: 0.7 },
      subtitle: { fontSize: 12, opacity: 0.72, lineHeight: 1.5 },
      row: { display: 'flex', alignItems: 'center', gap: 8 },
      label: { fontSize: 12, minWidth: 92, opacity: 0.85 },
      input: {
        flex: 1,
        minWidth: 0,
        padding: '6px 8px',
        fontSize: 12,
        borderRadius: 6,
        border: '1px solid rgba(127,127,127,.35)',
        background: 'transparent',
        color: 'inherit',
        fontFamily: 'inherit',
      },
      hint: { fontSize: 11, opacity: 0.55, marginTop: -4, marginLeft: 100, whiteSpace: 'pre-line' },
      actions: { display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' },
      button: {
        padding: '6px 12px',
        fontSize: 12,
        borderRadius: 6,
        border: '1px solid rgba(127,127,127,.35)',
        background: 'rgba(127,127,127,.12)',
        color: 'inherit',
        cursor: 'pointer',
        fontFamily: 'inherit',
      },
      primary: {
        padding: '6px 12px',
        fontSize: 12,
        borderRadius: 6,
        border: '1px solid rgba(127,127,127,.45)',
        background: 'rgba(127,127,127,.26)',
        color: 'inherit',
        cursor: 'pointer',
        fontFamily: 'inherit',
      },
      ok: { fontSize: 12, color: '#1a7f37' },
      error: { fontSize: 12, color: '#cf222e', whiteSpace: 'pre-wrap', wordBreak: 'break-word' },
      pre: {
        fontSize: 12,
        whiteSpace: 'pre-wrap',
        wordBreak: 'break-word',
        margin: 0,
        padding: 10,
        borderRadius: 8,
        background: 'rgba(127,127,127,.10)',
        maxHeight: 220,
        overflow: 'auto',
      },
    }

    function field(labelNode, control, hint, key) {
      return h(
        'div',
        { key: key, style: { display: 'flex', flexDirection: 'column', gap: 4 } },
        h('div', { style: styles.row }, h('span', { style: styles.label }, labelNode), control),
        hint ? h('div', { style: styles.hint }, hint) : null,
      )
    }

    function OcrCard() {
      var stateHook = useState({
        loading: true,
        saving: false,
        testing: false,
        snapshot: null,
        draft: draftOf(null),
        error: null,
        notice: null,
        probe: null,
        testPath: '',
      })
      var s = stateHook[0]
      var set = stateHook[1]

      function patch(next) {
        set(Object.assign({}, s, next))
      }

      function applySnapshot(snapshot, extra) {
        set(Object.assign({}, s, {
          loading: false,
          saving: false,
          snapshot: snapshot,
          draft: draftOf(snapshot),
          error: null,
        }, extra || {}))
      }

      function load() {
        patch({ loading: true, error: null })
        api()
          .then(function (snapshot) { applySnapshot(snapshot) })
          .catch(function (err) { patch({ loading: false, error: String(err && err.message || err) }) })
      }

      useEffect(function () { load() }, [])

      function save() {
        patch({ saving: true, error: null, notice: null })
        var body = {
          enabled: s.draft.enabled,
          url: s.draft.url,
          key: s.draft.key,
          mode: s.draft.mode,
          model: s.draft.model,
          lang: s.draft.lang,
          jsonField: s.draft.jsonField,
          multipartField: s.draft.multipartField,
          timeoutMs: s.draft.timeoutMs,
          cleanup: s.draft.cleanup,
        }
        api(body)
          .then(function (snapshot) { applySnapshot(snapshot, { notice: LABELS.saved }) })
          .catch(function (err) { patch({ saving: false, error: String(err && err.message || err) }) })
      }

      function reset() {
        patch({ saving: true, error: null, notice: null })
        api({ reset: true })
          .then(function (snapshot) { applySnapshot(snapshot, { notice: LABELS.saved }) })
          .catch(function (err) { patch({ saving: false, error: String(err && err.message || err) }) })
      }

      function runTest() {
        var target = String(s.testPath || '').trim()
        if (!target) {
          patch({ error: '先填一个本地 PDF 路径再测试' })
          return
        }
        patch({ testing: true, error: null, notice: null, probe: null })
        api({ action: 'test', path: target, page: 1 })
          .then(function (result) {
            set(Object.assign({}, s, { testing: false, probe: result }))
          })
          .catch(function (err) {
            set(Object.assign({}, s, { testing: false, error: String(err && err.message || err) }))
          })
      }

      function edit(name, value) {
        var draft = Object.assign({}, s.draft)
        draft[name] = value
        patch({ draft: draft, notice: null })
      }

      var disabled = s.loading || s.saving
      var modeOptions = ['json', 'openai', 'multipart'].map(function (value) {
        return h('option', { key: value, value: value }, value)
      })

      var header = h(
        'div',
        { style: styles.head },
        h('span', { style: styles.title }, LABELS.title),
        h('span', { style: styles.badge }, s.loading ? LABELS.loading : (s.notice || (s.snapshot && s.snapshot.configPath) || '')),
      )

      var toggle = h(
        'input',
        {
          type: 'checkbox',
          checked: !!s.draft.enabled,
          disabled: disabled,
          onChange: function (e) { edit('enabled', e.target.checked) },
        },
        null,
      )

      return h(
        'div',
        { style: styles.card },
        header,
        h('div', { style: styles.subtitle }, LABELS.subtitle),
        h(
          'div',
          { style: styles.row },
          h('span', { style: styles.label }, LABELS.enabled),
          toggle,
          h('span', { style: { fontSize: 12, opacity: 0.7 } }, s.draft.enabled ? '开启' : '关闭'),
        ),
        h('div', { style: styles.hint }, LABELS.enabledHint),
        field(
          LABELS.url,
          h('input', {
            style: styles.input,
            value: s.draft.url,
            placeholder: 'http://host:port/path',
            disabled: disabled,
            onChange: function (e) { edit('url', e.target.value) },
          }),
          LABELS.urlHint,
          'url',
        ),
        field(
          LABELS.key,
          h('input', {
            style: styles.input,
            type: 'password',
            value: s.draft.key,
            placeholder: '（无鉴权留空）',
            disabled: disabled,
            onChange: function (e) { edit('key', e.target.value) },
          }),
          LABELS.keyHint,
          'key',
        ),
        field(
          LABELS.mode,
          h('select', {
            style: styles.input,
            value: s.draft.mode,
            disabled: disabled,
            onChange: function (e) { edit('mode', e.target.value) },
          }, modeOptions),
          LABELS.modeHint,
          'mode',
        ),
        field(
          LABELS.model,
          h('input', {
            style: styles.input,
            value: s.draft.model,
            disabled: disabled,
            onChange: function (e) { edit('model', e.target.value) },
          }),
          LABELS.modelHint,
          'model',
        ),
        field(LABELS.lang, h('input', {
          style: styles.input,
          value: s.draft.lang,
          disabled: disabled,
          onChange: function (e) { edit('lang', e.target.value) },
        }), null, 'lang'),
        field(LABELS.jsonField, h('input', {
          style: styles.input,
          value: s.draft.jsonField,
          disabled: disabled,
          onChange: function (e) { edit('jsonField', e.target.value) },
        }), null, 'jsonField'),
        field(LABELS.multipartField, h('input', {
          style: styles.input,
          value: s.draft.multipartField,
          disabled: disabled,
          onChange: function (e) { edit('multipartField', e.target.value) },
        }), null, 'multipartField'),
        field(LABELS.timeoutMs, h('input', {
          style: styles.input,
          type: 'number',
          value: s.draft.timeoutMs,
          disabled: disabled,
          onChange: function (e) { edit('timeoutMs', Number(e.target.value)) },
        }), null, 'timeoutMs'),
        h(
          'div',
          { style: styles.row },
          h('span', { style: styles.label }, LABELS.cleanup),
          h('input', {
            type: 'checkbox',
            checked: !!s.draft.cleanup,
            disabled: disabled,
            onChange: function (e) { edit('cleanup', e.target.checked) },
          }, null),
          h('span', { style: { fontSize: 12, opacity: 0.7 } }, s.draft.cleanup ? '开启' : '关闭'),
        ),
        h('div', { style: styles.hint }, LABELS.cleanupHint),
        h(
          'div',
          { style: styles.actions },
          h('button', { style: styles.primary, disabled: disabled, onClick: save }, s.saving ? LABELS.saving : LABELS.save),
          h('button', { style: styles.button, disabled: disabled, onClick: reset }, LABELS.reset),
          h('button', { style: styles.button, disabled: disabled, onClick: load }, '重新读取'),
          s.error ? h('span', { style: styles.error }, s.error) : null,
        ),
        h(
          'div',
          { style: { borderTop: '1px solid rgba(127,127,127,.2)', paddingTop: 10, display: 'flex', flexDirection: 'column', gap: 8 } },
          field(
            LABELS.testPath,
            h('input', {
              style: styles.input,
              value: s.testPath,
              placeholder: '/path/to/scan.pdf',
              onChange: function (e) { patch({ testPath: e.target.value }) },
            }),
            LABELS.testPathHint,
            'testPath',
          ),
          h(
            'div',
            { style: styles.actions },
            h('button', { style: styles.button, disabled: s.testing, onClick: runTest }, s.testing ? LABELS.testing : LABELS.test),
          ),
          s.probe
            ? h(
              'div',
              { style: { display: 'flex', flexDirection: 'column', gap: 6 } },
              s.probe.ok
                ? h('span', { style: styles.ok }, LABELS.resultTitle + '：成功，' + s.probe.ms + 'ms，' + (s.probe.chars || 0) + ' 字')
                : h('span', { style: styles.error }, LABELS.resultTitle + '：失败 — ' + (s.probe.error || '未知错误')),
              s.probe.ok && s.probe.text
                ? h('pre', { style: styles.pre }, s.probe.text)
                : null,
            )
            : null,
        ),
      )
    }

    /**
     * 与 dsh-lightpanda-cdp 相同的挂载方式：
     *  1. 用 ctx.inject(['slots']) 动态等待服务——client 插件的 inject 声明为空时
     *     cordis 不会先等 slots 就绪，直接读 ctx.slots 会拿到 undefined。
     *  2. 先探测 host 路由，404 说明 host 半区没起来，不挂空卡片。
     */
    function registerCard(ctx) {
      if (typeof ctx.inject !== 'function') return

      ctx.inject(['slots'], function (scope) {
        fetch(ROUTE, { credentials: 'same-origin', headers: { accept: 'application/json' } })
          .then(function (response) {
            if (response.status === 404) return
            try {
              mountCard(scope)
            } catch (error) {
              console.error('[dsh-pdf-ocr] settings card skipped: ' + error)
            }
          })
          .catch(function () {
            // 路由不可达时不挂卡片，避免在插件页留一个永远加载失败的框
          })
      })
    }

    function mountCard(ctx) {
      var Card = OcrCard
      ctx.slots.inject('plugins.bundle.config', function* () {
        yield ctx.slots.register({ name: 'plugins.bundle.config', key: PACKAGE_NAME }, Card)
      })
    }

    function apply(ctx) {
      registerCard(ctx)
    }

    exports.apply = apply
    exports.inject = []

    return module.exports
  },
})
