// dsh-web-fetch-auto client half: the bundle configuration page rendered on
// the Plugins page. The page reads the running entry config from the Host RPC
// endpoint and saves a validated candidate through the profile's configEditor.
window.__ModuleLoader__.load({
  id: 'dsh-web-fetch-auto',
  factory: (require) => {
    const React = require('react')
    const { useEffect, useState } = React
    const h = React.createElement
    const RPC_PATH = '/web-fetch-auto-rpc'
    const NS = 'webFetchAuto'

    const DICTS = {
      en: {
        title: 'Auto web fetch',
        intro: 'HTTP + patchright browser fetch backend. The web_fetch tool, its schema and result card stay unchanged; only the backend that retrieves pages is replaced.',
        groupBasic: 'Browser',
        groupAdvanced: 'Advanced options',
        field_browser: 'Browser mode',
        hint_browser: 'auto escalates only on evidence; always renders every HTML page; never keeps HTTP only.',
        field_browserSource: 'Browser source',
        hint_browserSource: 'Launch a local browser executable, or connect to a running browser endpoint. Local detection checks executable files only; no port or protocol is probed.',
        field_chromeExecutablePath: 'Local browser path',
        hint_chromeExecutablePath: 'Path to an existing Chrome/Chromium executable. Leave empty to detect a system-installed browser. The plugin never downloads a browser.',
        field_connectMode: 'Connection protocol',
        hint_connectMode: 'CDP uses connectOverCDP. Playwright uses chromium.connect for a Playwright browser server such as ws://127.0.0.1:3000/chromium/playwright. Auto infers Playwright for WebSocket URLs without /devtools/.',
        field_browserEndpoint: 'Browser endpoint',
        hint_browserEndpoint: 'CDP URL (http://127.0.0.1:9222 or ws://host/devtools/browser/...) or Playwright browser-server URL (ws://127.0.0.1:3000/chromium/playwright).',
        field_proxy: 'Proxy',
        hint_proxy: 'Explicit proxy for both tiers. Use http:// or socks5h:// (socks5h resolves DNS through the proxy for both tiers; socks5:// resolves locally and may fail). Empty follows the DSH proxy policy (HTTP_PROXY / NO_PROXY). Test checks reachability from the DSH Host process, not from the browser.',
        testProxy: 'Test',
        testingProxy: 'Testing…',
        testBrowser: 'Test browser',
        testingBrowser: 'Testing browser…',
        browserTestOk: 'Browser ready ({mode}).',
        browserTestFail: 'Browser test failed: {reason}',
        proxyEmpty: 'Enter a proxy URL to test.',
        proxyReachable: 'Proxy reachable from DSH ({host}:{port}, {latency} ms).',
        proxyUnreachable: 'Proxy unreachable from DSH: {reason}',
        field_userAgent: 'User-Agent',
        hint_userAgent: 'User-Agent for both tiers. Empty (default) keeps each tier’s own identity so the browser UA matches its client hints.',
        field_waitUntil: 'Navigation condition',
        hint_waitUntil: 'load waits for the load event; networkidle waits for 500 ms of network quiet; commit/domcontentloaded return earlier.',
        field_headless: 'Headless local launch',
        hint_headless: 'Run a locally launched browser headless. Ignored for a remote endpoint.',
        field_ignoreHttpsErrors: 'Ignore HTTPS certificate errors in the browser',
        hint_ignoreHttpsErrors: 'Off by default; enabling weakens HTTPS verification for rendered pages.',
        field_chromeChannel: 'Local browser channel',
        hint_chromeChannel: 'For example chrome or chromium. Empty uses the detected local executable.',
        field_launchArgs: 'Local Chromium arguments (JSON string array)',
        hint_launchArgs: 'Extra Chromium launch arguments; the AutomationControlled default is always kept.',
        field_connectTimeoutMs: 'Connect timeout (ms)',
        field_browserTimeoutMs: 'Navigation timeout (ms)',
        field_requestTimeoutMs: 'Overall request timeout (ms)',
        field_allowPrivateAddresses: 'Allow private/local addresses',
        hint_allowPrivateAddresses: 'Off by default. When off, loopback, private, link-local and reserved destinations are rejected in both tiers.',
        field_maxBrowserConcurrency: 'Max concurrent browser renders',
        field_browserIdleTimeoutMs: 'Browser idle close (ms)',
        field_blockResourceTypes: 'Blocked resource types (JSON string array)',
        field_cacheTtlMs: 'Result cache TTL (ms)',
        field_maxCacheEntries: 'Max cached results',
        field_maxResponseBytes: 'Max HTTP response bytes',
        field_maxBodyChars: 'Max decoded body chars',
        field_maxHtmlChars: 'Max rendered HTML chars',
        field_minTextChars: 'Min visible text chars',
        hint_minTextChars: 'Below this length, an HTML shell with SPA markers escalates to the browser.',
        field_playwrightArgs: 'Playwright CLI arguments (JSON string array)',
        hint_playwrightArgs: 'Legacy CLI-style connection/launch arguments; normally leave empty and use the fields above.',
        field_connectOptions: 'Connect options (JSON object)',
        hint_connectOptions: 'Extra options passed to connect/connectOverCDP, such as headers or slowMo.',
        field_launchOptions: 'Launch options (JSON object)',
        hint_launchOptions: 'Extra options passed to chromium.launch. A launchOptions.args array is appended to the derived args, which keep the AutomationControlled default.',
        opt_browser_auto: 'auto — escalate on evidence',
        opt_browser_always: 'always — render every HTML page',
        opt_browser_never: 'never — HTTP only',
        opt_browserSource_local: 'Local browser executable',
        opt_browserSource_endpoint: 'Browser endpoint',
        opt_connectMode_auto: 'auto — infer from endpoint',
        opt_connectMode_cdp: 'cdp — connectOverCDP',
        opt_connectMode_endpoint: 'playwright — chromium.connect',
        opt_waitUntil_load: 'load',
        opt_waitUntil_domcontentloaded: 'domcontentloaded',
        opt_waitUntil_networkidle: 'networkidle',
        opt_waitUntil_commit: 'commit',
        loading: 'Reading Auto web fetch settings…',
        retry: 'Retry',
        save: 'Save',
        saving: 'Saving…',
        reload: 'Reload',
        reloadHint: 'Discard unsaved edits and read the settings again from the Host.',
        unsaved: 'Unsaved changes',
        saved: 'Saved. The plugin restarted with the new configuration.',
        documentPath: 'Profile patch: {path}',
        envEndpoint: 'Environment endpoint: {endpoint}',
        entryMissing: 'The profile entry “web-fetch-auto” is unavailable.',
        invalidNumber: '“{field}” must be an integer.',
        invalidJson: '“{field}” is not valid JSON.',
        invalidJsonArray: '“{field}” must be a JSON array of strings.',
        invalidJsonObject: '“{field}” must be a JSON object.',
      },
      zh: {
        title: '自动网页抓取',
        intro: 'HTTP + patchright 浏览器抓取后端。web_fetch 工具、参数和结果卡片保持不变，只替换页面抓取后端。',
        groupBasic: '浏览器',
        groupAdvanced: '高级选项',
        field_browser: '浏览器模式',
        hint_browser: 'auto 仅在发现证据时升级到浏览器；always 渲染所有 HTML 页面；never 只用 HTTP。',
        field_browserSource: '浏览器来源',
        hint_browserSource: '选择启动本地浏览器，或连接已运行的浏览器端点。本地探测只检查可执行文件是否存在，不探测端口或协议。',
        field_chromeExecutablePath: '本地浏览器路径',
        hint_chromeExecutablePath: '已安装的 Chrome/Chromium 可执行文件路径。留空探测系统已安装的浏览器。插件不会自动下载浏览器。',
        field_connectMode: '连接协议',
        hint_connectMode: 'CDP 使用 connectOverCDP；Playwright 使用 chromium.connect 连接浏览器服务（例如 ws://127.0.0.1:3000/chromium/playwright）；auto 对不含 /devtools/ 的 WebSocket 地址自动使用 Playwright。',
        field_browserEndpoint: '浏览器端点',
        hint_browserEndpoint: 'CDP 地址（http://127.0.0.1:9222 或 ws://host/devtools/browser/...）或 Playwright 浏览器服务地址（ws://127.0.0.1:3000/chromium/playwright）。',
        field_proxy: '代理',
        hint_proxy: '两个层级共用的显式代理。代理请填 http:// 或 socks5h://（socks5h 在代理解析 DNS，两个层级都需要；socks5:// 会本地解析 DNS，可能失败）。留空则遵循 DSH 代理策略（HTTP_PROXY / NO_PROXY）。测试按钮从 DSH Host 进程侧检测连通性，而不是从浏览器侧。',
        testProxy: '测试',
        testingProxy: '测试中…',
        testBrowser: '测试浏览器',
        testingBrowser: '测试浏览器中…',
        browserTestOk: '浏览器就绪（{mode}）。',
        browserTestFail: '浏览器测试失败：{reason}',
        proxyEmpty: '请先填写代理地址再测试。',
        proxyReachable: '代理连通（从 DSH 侧访问 {host}:{port}，{latency} ms）。',
        proxyUnreachable: '代理不通（从 DSH 侧访问失败）：{reason}',
        field_userAgent: 'User-Agent',
        hint_userAgent: '两个层级使用的 User-Agent；默认留空，保持各层自身标识，使浏览器 UA 与客户端提示一致。',
        field_waitUntil: '导航完成条件',
        hint_waitUntil: 'load 等待 load 事件；networkidle 等待网络空闲 500ms；commit/domcontentloaded 更早返回。',
        field_headless: '本地启动使用无头模式',
        hint_headless: '本地启动浏览器时使用无头模式；远程端点忽略此项。',
        field_ignoreHttpsErrors: '浏览器忽略 HTTPS 证书错误',
        hint_ignoreHttpsErrors: '默认关闭；开启会削弱渲染页面的 HTTPS 校验。',
        field_chromeChannel: '本地浏览器通道',
        hint_chromeChannel: '例如 chrome 或 chromium。留空使用探测到的本地可执行文件。',
        field_launchArgs: '本地 Chromium 参数（JSON 字符串数组）',
        hint_launchArgs: '额外的 Chromium 启动参数；始终保留 AutomationControlled 默认参数。',
        field_connectTimeoutMs: '连接超时（毫秒）',
        field_browserTimeoutMs: '导航超时（毫秒）',
        field_requestTimeoutMs: '整体请求超时（毫秒）',
        field_allowPrivateAddresses: '允许访问本机/内网地址',
        hint_allowPrivateAddresses: '默认关闭；关闭时两个层级都会拒绝回环、内网、链路本地和保留地址。',
        field_maxBrowserConcurrency: '浏览器并发渲染上限',
        field_browserIdleTimeoutMs: '浏览器空闲回收（毫秒）',
        field_blockResourceTypes: '屏蔽的资源类型（JSON 字符串数组）',
        field_cacheTtlMs: '结果缓存时间（毫秒）',
        field_maxCacheEntries: '缓存结果上限',
        field_maxResponseBytes: 'HTTP 响应最大字节数',
        field_maxBodyChars: '解码正文最大字符数',
        field_maxHtmlChars: '渲染 HTML 最大字符数',
        field_minTextChars: '可见正文最小字符数',
        hint_minTextChars: '低于该长度且带 SPA 标记的 HTML 壳会升级到浏览器。',
        field_playwrightArgs: 'Playwright CLI 参数（JSON 字符串数组）',
        hint_playwrightArgs: '旧版命令行风格的连接/启动参数；通常留空，使用上面的字段即可。',
        field_connectOptions: '连接选项（JSON 对象）',
        hint_connectOptions: '传给 connect/connectOverCDP 的额外选项，例如 headers 或 slowMo。',
        field_launchOptions: '启动选项（JSON 对象）',
        hint_launchOptions: '传给 chromium.launch 的额外选项；launchOptions.args 会追加到派生参数之后，并保留 AutomationControlled 默认参数。',
        opt_browser_auto: 'auto — 按证据升级',
        opt_browser_always: 'always — 渲染所有 HTML',
        opt_browser_never: 'never — 只用 HTTP',
        opt_browserSource_local: '本地浏览器可执行文件',
        opt_browserSource_endpoint: '浏览器端点',
        opt_connectMode_auto: 'auto — 按端点自动判断',
        opt_connectMode_cdp: 'cdp — connectOverCDP',
        opt_connectMode_endpoint: 'playwright — chromium.connect',
        opt_waitUntil_load: 'load',
        opt_waitUntil_domcontentloaded: 'domcontentloaded',
        opt_waitUntil_networkidle: 'networkidle',
        opt_waitUntil_commit: 'commit',
        loading: '正在读取自动网页抓取配置…',
        retry: '重试',
        save: '保存',
        saving: '保存中…',
        reload: '重新读取',
        reloadHint: '丢弃未保存的修改，重新从 Host 读取配置。',
        unsaved: '有未保存的修改',
        saved: '已保存，插件已按新配置重启。',
        documentPath: 'Profile 补丁：{path}',
        envEndpoint: '环境变量端点：{endpoint}',
        entryMissing: 'Profile 条目“web-fetch-auto”不可用。',
        invalidNumber: '“{field}”必须是整数。',
        invalidJson: '“{field}”不是有效 JSON。',
        invalidJsonArray: '“{field}”必须是字符串 JSON 数组。',
        invalidJsonObject: '“{field}”必须是 JSON 对象。',
      },
    }

    const BASIC_FIELDS = [
      { key: 'browser', type: 'select', options: ['auto', 'always', 'never'] },
      { key: 'browserSource', type: 'select', options: ['local', 'endpoint'], pseudo: true },
      { key: 'chromeExecutablePath', type: 'text', when: source => source === 'local' },
      { key: 'connectMode', type: 'select', options: ['auto', 'cdp', 'endpoint'], when: source => source === 'endpoint' },
      { key: 'browserEndpoint', type: 'text', when: source => source === 'endpoint' },
      { key: 'proxy', type: 'text' },
    ]

    const ADVANCED_FIELDS = [
      { key: 'userAgent', type: 'text' },
      { key: 'headless', type: 'boolean' },
      { key: 'waitUntil', type: 'select', options: ['load', 'domcontentloaded', 'networkidle', 'commit'] },
      { key: 'ignoreHttpsErrors', type: 'boolean' },
      { key: 'chromeChannel', type: 'text' },
      { key: 'launchArgs', type: 'json', jsonType: 'array' },
      { key: 'connectTimeoutMs', type: 'number' },
      { key: 'browserTimeoutMs', type: 'number' },
      { key: 'requestTimeoutMs', type: 'number' },
      { key: 'maxResponseBytes', type: 'number' },
      { key: 'maxBodyChars', type: 'number' },
      { key: 'maxHtmlChars', type: 'number' },
      { key: 'minTextChars', type: 'number' },
      { key: 'allowPrivateAddresses', type: 'boolean' },
      { key: 'maxBrowserConcurrency', type: 'number' },
      { key: 'browserIdleTimeoutMs', type: 'number' },
      { key: 'blockResourceTypes', type: 'json', jsonType: 'array' },
      { key: 'cacheTtlMs', type: 'number' },
      { key: 'maxCacheEntries', type: 'number' },
      { key: 'playwrightArgs', type: 'json', jsonType: 'array' },
      { key: 'connectOptions', type: 'json', jsonType: 'object' },
      { key: 'launchOptions', type: 'json', jsonType: 'object' },
    ]

    const ALL_FIELDS = [...BASIC_FIELDS, ...ADVANCED_FIELDS]

    const styles = {
      page: {
        padding: '16px',
        display: 'grid',
        gap: '14px',
        maxWidth: '920px',
        color: 'var(--dsw-alias-label-primary)',
      },
      card: {
        border: '1px solid var(--dsw-alias-border-l2)',
        borderRadius: '10px',
        padding: '12px 14px',
        background: 'var(--dsw-alias-bg-layer-1)',
        display: 'grid',
        gap: '10px',
      },
      title: { margin: 0, fontSize: '15px', fontWeight: 600 },
      hint: { margin: 0, color: 'var(--dsw-alias-label-secondary)', fontSize: '12px', lineHeight: 1.5 },
      field: { display: 'grid', gap: '4px' },
      label: { fontSize: '13px', fontWeight: 600 },
      input: {
        width: '100%',
        boxSizing: 'border-box',
        border: '1px solid var(--dsw-alias-border-l2)',
        borderRadius: '6px',
        padding: '6px 8px',
        color: 'var(--dsw-alias-label-primary)',
        background: 'var(--dsw-alias-bg-layer-2)',
        font: 'inherit',
        fontSize: '13px',
      },
      inputRow: { display: 'flex', alignItems: 'center', gap: '6px' },
      inlineInput: {
        flex: '1 1 auto',
        minWidth: 0,
        width: 'auto',
        boxSizing: 'border-box',
        border: '1px solid var(--dsw-alias-border-l2)',
        borderRadius: '6px',
        padding: '6px 8px',
        color: 'var(--dsw-alias-label-primary)',
        background: 'var(--dsw-alias-bg-layer-2)',
        font: 'inherit',
        fontSize: '13px',
      },
      textarea: {
        width: '100%',
        boxSizing: 'border-box',
        border: '1px solid var(--dsw-alias-border-l2)',
        borderRadius: '6px',
        padding: '6px 8px',
        color: 'var(--dsw-alias-label-primary)',
        background: 'var(--dsw-alias-bg-layer-2)',
        fontFamily: 'var(--ds-font-family-code, ui-monospace, monospace)',
        fontSize: '12px',
        resize: 'vertical',
      },
      checkboxRow: { display: 'flex', alignItems: 'center', gap: '8px', fontSize: '13px' },
      button: {
        border: '1px solid var(--dsw-alias-border-l2)',
        borderRadius: '6px',
        padding: '5px 10px',
        background: 'var(--dsw-alias-bg-layer-2)',
        color: 'var(--dsw-alias-label-primary)',
        cursor: 'pointer',
        font: 'inherit',
        fontSize: '12px',
      },
      primary: {
        border: '1px solid var(--dsw-alias-brand-primary)',
        borderRadius: '6px',
        padding: '6px 14px',
        background: 'var(--dsw-alias-brand-primary)',
        color: 'var(--dsw-alias-label-primary-foreground)',
        cursor: 'pointer',
        font: 'inherit',
        fontSize: '12px',
      },
      footer: { display: 'flex', alignItems: 'center', gap: '10px', flexWrap: 'wrap' },
      notice: { fontSize: '12px', color: 'var(--dsw-alias-state-success-primary)' },
      dirty: { fontSize: '12px', color: 'var(--dsw-alias-state-warning-primary, #b26a00)' },
      error: { fontSize: '12px', color: 'var(--dsw-alias-state-error-primary)' },
      badge: { fontSize: '11px', color: 'var(--dsw-alias-label-secondary)' },
      advanced: { border: '1px solid var(--dsw-alias-border-l2)', borderRadius: '8px', padding: '10px 12px' },
      summary: { cursor: 'pointer', fontSize: '13px', fontWeight: 600 },
      advancedBody: { display: 'grid', gap: '10px', marginTop: '10px' },
    }

    const disabledLook = style => ({ ...style, opacity: 0.5, cursor: 'not-allowed' })
    const buttonStyle = disabled => disabled === true ? disabledLook(styles.button) : styles.button
    const primaryStyle = disabled => disabled === true ? disabledLook(styles.primary) : styles.primary

    function rpc(ctx, method, payload) {
      const call = ctx?.connection?.rpc?.call
      if (typeof call !== 'function') return Promise.reject(new Error('connection is unavailable'))
      return Promise.resolve(call(RPC_PATH, method, payload ?? {})).then(result => {
        if (result !== null && typeof result === 'object' && result.ok === true) return result.value
        throw new Error(result?.error?.message ?? 'RPC failed')
      })
    }

    function clone(value) {
      return JSON.parse(JSON.stringify(value))
    }

    function draftFromConfig(config, defaults) {
      const draft = {}
      for (const field of ALL_FIELDS) {
        if (field.pseudo === true) continue
        const value = config?.[field.key]
        const fallback = defaults?.[field.key]
        if (field.type === 'boolean') draft[field.key] = value === true
        else if (field.type === 'json') {
          const chosen = value === undefined ? fallback : value
          draft[field.key] = JSON.stringify(chosen ?? (field.jsonType === 'array' ? [] : {}), null, 2)
        } else if (field.type === 'number') draft[field.key] = value === undefined ? '' : String(value)
        else draft[field.key] = value === undefined ? '' : String(value)
      }
      draft.browserSource = String(config?.browserEndpoint ?? '').trim() !== '' ? 'endpoint' : 'local'
      return draft
    }

    function buildConfig(draft, tr) {
      const config = {}
      for (const field of ALL_FIELDS) {
        if (field.pseudo === true) continue
        const raw = draft[field.key]
        const label = tr('field_' + field.key)
        if (field.type === 'boolean') {
          config[field.key] = raw === true
        } else if (field.type === 'number') {
          const text = String(raw ?? '').trim()
          if (!/^-?\d+$/.test(text)) throw new Error(tr('invalidNumber', { field: label }))
          config[field.key] = Number(text)
        } else if (field.type === 'json') {
          const text = String(raw ?? '').trim()
          let value
          try {
            value = text === '' ? (field.jsonType === 'array' ? [] : {}) : JSON.parse(text)
          } catch {
            throw new Error(tr('invalidJson', { field: label }))
          }
          if (field.jsonType === 'array') {
            if (!Array.isArray(value) || value.some(item => typeof item !== 'string')) {
              throw new Error(tr('invalidJsonArray', { field: label }))
            }
          } else if (value === null || typeof value !== 'object' || Array.isArray(value)) {
            throw new Error(tr('invalidJsonObject', { field: label }))
          }
          config[field.key] = value
        } else {
          config[field.key] = String(raw ?? '').trim()
        }
      }
      if (draft.browserSource === 'endpoint') config.chromeExecutablePath = ''
      else config.browserEndpoint = ''
      return config
    }

    function FieldControl({ field, value, disabled, tr, onChange, action, feedback }) {
      const label = tr('field_' + field.key)
      const hintKey = 'hint_' + field.key
      const hint = tr(hintKey)
      const hintNode = hint === hintKey ? null : h('p', { style: styles.hint }, hint)
      if (field.type === 'boolean') {
        return h('div', { style: styles.field },
          h('label', { style: styles.checkboxRow },
            h('input', {
              type: 'checkbox',
              checked: value === true,
              disabled,
              onChange: event => onChange(event.target.checked),
            }),
            h('span', { style: styles.label }, label),
          ),
          hintNode,
        )
      }
      if (field.type === 'select') {
        const optionKey = 'opt_' + (field.pseudo === true ? field.key : field.key)
        return h('div', { style: styles.field },
          h('label', { style: styles.label }, label),
          h('select', {
            style: styles.input,
            value: value ?? '',
            disabled,
            onChange: event => onChange(event.target.value),
          }, field.options.map(option => h('option', { key: option, value: option }, tr(optionKey + '_' + option)))),
          hintNode,
        )
      }
      if (field.type === 'json') {
        return h('div', { style: styles.field },
          h('label', { style: styles.label }, label),
          h('textarea', {
            style: styles.textarea,
            rows: 4,
            value: value ?? '',
            disabled,
            spellCheck: false,
            onChange: event => onChange(event.target.value),
          }),
          hintNode,
        )
      }
      const inputNode = h('input', {
        style: action === undefined ? styles.input : styles.inlineInput,
        type: 'text',
        inputMode: field.type === 'number' ? 'numeric' : undefined,
        value: value ?? '',
        disabled,
        spellCheck: false,
        onChange: event => onChange(event.target.value),
      })
      return h('div', { style: styles.field },
        h('label', { style: styles.label }, label),
        action === undefined ? inputNode : h('div', { style: styles.inputRow }, inputNode, action),
        feedback ?? null,
        hintNode,
      )
    }

    function renderField(field, draft, disabled, t, update, proxyTest = {}, browserTest = {}) {
      if (field.when !== undefined && !field.when(draft.browserSource)) return null
      const isProxy = field.key === 'proxy'
      const isBrowserSourceField = field.key === 'chromeExecutablePath' || field.key === 'browserEndpoint'
      let action
      if (isProxy) {
        action = h('button', {
          type: 'button',
          style: buttonStyle(disabled || proxyTest.testing === true),
          disabled: disabled || proxyTest.testing === true,
          onClick: () => proxyTest.onTest?.(),
        }, proxyTest.testing === true ? t('testingProxy') : t('testProxy'))
      } else if (isBrowserSourceField) {
        action = h('button', {
          type: 'button',
          style: buttonStyle(disabled || browserTest.testing === true),
          disabled: disabled || browserTest.testing === true,
          onClick: () => browserTest.onTest?.(),
        }, browserTest.testing === true ? t('testingBrowser') : t('testBrowser'))
      }
      const activeTest = isProxy ? proxyTest : (isBrowserSourceField ? browserTest : {})
      const feedback = (isProxy || isBrowserSourceField) && activeTest.result
        ? h('p', { style: activeTest.result.ok ? styles.notice : styles.error }, activeTest.result.message)
        : undefined
      return h(FieldControl, {
        key: field.key,
        field,
        value: draft[field.key],
        disabled,
        tr: t,
        action,
        feedback,
        onChange: value => update(field.key, value),
      })
    }

    function SettingsPage({ api, t }) {
      const [data, setData] = useState(null)
      const [draft, setDraft] = useState(null)
      const [baseline, setBaseline] = useState(null)
      const [busy, setBusy] = useState(false)
      const [error, setError] = useState('')
      const [notice, setNotice] = useState('')
      const [proxyTesting, setProxyTesting] = useState(false)
      const [proxyResult, setProxyResult] = useState(null)
      const [browserTesting, setBrowserTesting] = useState(false)
      const [browserResult, setBrowserResult] = useState(null)

      const load = async () => {
        setBusy(true)
        setError('')
        setNotice('')
        setProxyResult(null)
        setBrowserResult(null)
        try {
          const value = await api('load')
          setData(value)
          const next = draftFromConfig(value.config, value.defaults)
          setDraft(next)
          setBaseline(clone(next))
        } catch (cause) {
          setError(cause instanceof Error ? cause.message : String(cause))
        } finally {
          setBusy(false)
        }
      }

      useEffect(() => {
        void load()
      }, [])

      const update = (key, value) => {
        setDraft(current => current === null ? current : { ...current, [key]: value })
        setNotice('')
        if (key === 'proxy') setProxyResult(null)
        if (key === 'chromeExecutablePath' || key === 'browserEndpoint' || key === 'browserSource' || key === 'connectMode') setBrowserResult(null)
      }

      const testProxy = async () => {
        if (draft === null) return
        const proxy = String(draft.proxy ?? '').trim()
        if (proxy === '') {
          setProxyResult({ ok: false, message: t('proxyEmpty') })
          return
        }
        setProxyTesting(true)
        setProxyResult(null)
        try {
          const value = await api('testProxy', { proxy })
          if (value?.reachable === true) {
            setProxyResult({
              ok: true,
              message: t('proxyReachable', {
                host: String(value.host ?? ''),
                port: String(value.port ?? ''),
                latency: String(value.latencyMs ?? 0),
              }),
            })
          } else {
            setProxyResult({
              ok: false,
              message: t('proxyUnreachable', { reason: String(value?.message ?? 'unreachable') }),
            })
          }
        } catch (cause) {
          setProxyResult({
            ok: false,
            message: t('proxyUnreachable', { reason: cause instanceof Error ? cause.message : String(cause) }),
          })
        } finally {
          setProxyTesting(false)
        }
      }

      const testBrowser = async () => {
        if (draft === null) return
        setBrowserTesting(true)
        setBrowserResult(null)
        try {
          const config = buildConfig(draft, t)
          const value = await api('testBrowser', { config })
          if (value?.ok === true) {
            setBrowserResult({ ok: true, message: t('browserTestOk', { mode: String(value.mode ?? '') }) })
          } else {
            setBrowserResult({ ok: false, message: t('browserTestFail', { reason: String(value?.message ?? 'failed') }) })
          }
        } catch (cause) {
          setBrowserResult({ ok: false, message: t('browserTestFail', { reason: cause instanceof Error ? cause.message : String(cause) }) })
        } finally {
          setBrowserTesting(false)
        }
      }

      const save = async () => {
        if (draft === null) return
        setBusy(true)
        setError('')
        setNotice('')
        try {
          const config = buildConfig(draft, t)
          const value = await api('save', { config })
          const next = draftFromConfig(value.config ?? config, data?.defaults)
          setData(current => current === null ? current : { ...current, config: value.config ?? config, documentPath: value.documentPath ?? current.documentPath })
          setDraft(next)
          setBaseline(clone(next))
          setNotice(t('saved'))
        } catch (cause) {
          setError(cause instanceof Error ? cause.message : String(cause))
        } finally {
          setBusy(false)
        }
      }

      if (data === null || draft === null) {
        return h('div', { style: styles.page },
          h('p', { style: error === '' ? styles.hint : styles.error }, error === '' ? t('loading') : error),
          h('button', { type: 'button', style: styles.button, disabled: busy, onClick: () => void load() }, t('retry')),
        )
      }

      const dirty = JSON.stringify(draft) !== JSON.stringify(baseline)
      const disabled = busy

      return h('div', { style: styles.page },
        h('p', { style: styles.hint }, t('intro')),
        data.entryFound === false ? h('p', { style: styles.error }, t('entryMissing')) : null,
        h('div', { style: styles.card },
          h('h3', { style: styles.title }, t('groupBasic')),
          h('div', { style: { display: 'grid', gap: '10px' } },
            BASIC_FIELDS.map(field => renderField(field, draft, disabled, t, update, {
              testing: proxyTesting,
              result: proxyResult,
              onTest: () => void testProxy(),
            }, {
              testing: browserTesting,
              result: browserResult,
              onTest: () => void testBrowser(),
            })),
          ),
        ),
        h('details', { style: styles.advanced },
          h('summary', { style: styles.summary }, t('groupAdvanced')),
          h('div', { style: styles.advancedBody },
            ADVANCED_FIELDS.map(field => renderField(field, draft, disabled, t, update)),
          ),
        ),
        h('div', { style: styles.footer },
          h('button', {
            type: 'button',
            style: primaryStyle(disabled || !dirty),
            disabled: disabled || !dirty,
            onClick: () => void save(),
          }, busy ? t('saving') : t('save')),
          h('button', {
            type: 'button',
            style: buttonStyle(disabled),
            disabled,
            title: t('reloadHint'),
            onClick: () => void load(),
          }, t('reload')),
          dirty ? h('span', { style: styles.dirty }, t('unsaved')) : null,
          notice ? h('span', { style: styles.notice }, notice) : null,
          error ? h('span', { style: styles.error }, error) : null,
        ),
        data.envEndpoint ? h('p', { style: styles.badge }, t('envEndpoint', { endpoint: data.envEndpoint })) : null,
        data.documentPath ? h('p', { style: styles.badge }, t('documentPath', { path: data.documentPath })) : null,
      )
    }

    const exports = {
      name: 'web-fetch-auto-settings',
      inject: ['slots', 'connection', 'locale'],
      apply(ctx) {
        const register = () => ctx.locale.register(NS, DICTS)
        if (typeof ctx.effect === 'function') ctx.effect(register, 'web-fetch-auto: dictionaries')
        else register()
        const t = typeof ctx.locale?.bind === 'function' ? ctx.locale.bind(NS) : key => key
        const api = (method, payload) => rpc(ctx, method, payload)
        ctx.slots.inject('plugins.bundle.config', () => ctx.slots.register({
          name: 'plugins.bundle.config',
          key: 'dsh-web-fetch-auto',
          locale: NS,
        }, props => h(SettingsPage, { ...props, api, t })))
      },
    }
    return exports
  },
})
