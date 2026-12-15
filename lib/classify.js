/**
 * Cheap, side-effect-free evidence that a response is not the page the model
 * asked for: a bot challenge, or a client-rendered shell whose content never
 * arrived. Both decisions run on the already-fetched bytes, so escalating to a
 * browser costs no extra request.
 * @module dsh-web-fetch-auto/lib/classify
 */

/** Markers that are specific to challenge/interstitial pages on any status. */
const STRONG_CHALLENGE_MARKERS = [
  'cf-chl',
  'challenge-platform',
  'cf_chl_opt',
  'captcha-delivery',
  'px-captcha',
  '__cf_chl',
  'ddos-guard',
  'challenges.cloudflare.com/turnstile',
  'hcaptcha.com/1/api.js',
]

/** Markers only a challenge/interstitial body carries. */
const CHALLENGE_MARKERS = [
  'just a moment',
  'attention required',
  'enable javascript and cookies',
  'please enable cookies',
  'checking your browser',
  'verify you are human',
  'verify you are a human',
  'verifying you are human',
  'please wait while we verify',
  'human verification',
  'bot verification',
  'security check',
  'captcha',
  // Common non-English challenge wording.
  '安全验证',
  '人机验证',
  '验证您是真人',
  '验证您是人类',
  '请完成验证',
  '正在验证',
  '访问过于频繁',
  '请稍候',
  '稍等片刻',
  '検証しています',
  'ロボットではありません',
  'アクセスが集中',
  'しばらくお待ちください',
  '自動アクセス',
  '인증',
  '로봇이 아닙니다',
  '잠시만 기다려',
]

/** Markers that a document is a client-rendered shell. */
const SHELL_MARKERS = [
  '__next_data__',
  '__nuxt__',
  'id="root"',
  "id='root'",
  'id="app"',
  "id='app'",
  'id="__next"',
  'ng-version=',
  'ng-app=',
  'data-reactroot',
  'window.__initial_state__',
  'window.__apollo_state__',
  'data-v-',
  '__sveltekit',
  'astro-island',
  'data-turbo',
  '__remixcontext',
  '__vite__',
]

/** Inline script operations that usually build the page at runtime. */
const DYNAMIC_SCRIPT_PATTERN = /document\.write(?:ln)?\s*\(|innerhtml\s*=|insertadjacenth?tml\s*\(|appendchild\s*\(|createelement\s*\(|createroot\s*\(|hydrateroot\s*\(|reactdom\.|vue\.createapp|angular\.bootstrap|svelte\.|alpine\.data/i

/** Third-party counters/analytics scripts that should not count as an app shell. */
const ANALYTICS_SCRIPT_PATTERN = /google-analytics|googletagmanager|gtag\/js|doubleclick|facebook\.net|connect\.facebook|hotjar|clarity\.ms|matomo|piwik|plausible|umami|segment\.com|mixpanel|cloudflareinsights|optimizely|newrelic|nr-data|sentry|analytics/i

/**
 * Normalized visible text of a document, ignoring scripts, styles, comments and
 * markup.
 * @param {string} html - the response body.
 * @returns {string} normalized visible text.
 */
export function visibleText(html) {
  // A byte or character cap can leave the last non-visible block unclosed.
  const text = html
    .replace(/<!--[\s\S]*?(?:-->|$)/g, ' ')
    .replace(/<(script|style|noscript|template|svg)\b[^>]*>[\s\S]*?(?:<\/\1\s*>|$)/gi, ' ')
    .replace(/<[^>]+(?:>|$)/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&(amp|lt|gt|quot|#39);/gi, 'x')
  return text.replace(/\s+/g, ' ').trim()
}

/**
 * Length of the document's visible text. A rough size signal, not a renderer.
 * @param {string} html - the response body.
 * @returns {number} visible character count.
 */
export function visibleTextLength(html) {
  return visibleText(html).length
}

/**
 * Summarize the scripts in a document without executing them.
 * @param {string} html - the response body.
 * @returns {{ total: number, appScripts: number, dynamic: boolean, module: boolean }} script signals.
 */
export function inspectScripts(html) {
  let total = 0
  let appScripts = 0
  let dynamic = false
  let module = false
  const pattern = /<script\b([^>]*)>([\s\S]*?)(?:<\/script\s*>|$)/gi
  for (const match of html.matchAll(pattern)) {
    total += 1
    const attrs = match[1] ?? ''
    const body = match[2] ?? ''
    const src = /\bsrc\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i.exec(attrs)
    const source = src === null ? '' : src[1] ?? src[2] ?? src[3] ?? ''
    const isAnalytics = source !== '' && ANALYTICS_SCRIPT_PATTERN.test(source)
    if (!isAnalytics) appScripts += 1
    if (/\btype\s*=\s*(?:"module"|'module'|module)/i.test(attrs)) module = true
    if (body !== '' && DYNAMIC_SCRIPT_PATTERN.test(body)) dynamic = true
  }
  return { total, appScripts, dynamic, module }
}

/**
 * Whether a status/header/body combination looks like a bot challenge rather
 * than the requested content.
 * @param {number} statusCode - HTTP status of the response.
 * @param {{ get(name: string): string | null } | undefined} headers - response headers, when the tier has them.
 * @param {string} html - response body.
 * @returns {boolean} true when a browser is worth trying.
 */
export function looksLikeChallenge(statusCode, headers, html) {
  const mitigated = headers?.get?.('cf-mitigated')?.toLowerCase()
  if (mitigated === 'challenge') return true
  const head = html.slice(0, 50_000).toLowerCase()
  const strong = STRONG_CHALLENGE_MARKERS.some(marker => head.includes(marker))
  const marker = CHALLENGE_MARKERS.some(candidate => head.includes(candidate))
  const errorStatus = statusCode === 403 || statusCode === 429 || statusCode === 503 || statusCode === 0
  if (errorStatus) return strong || marker
  // Soft challenges can be served with 200/202. Require either a strong
  // challenge marker or a challenge phrase on a page with little visible text,
  // so a normal article mentioning "captcha" does not trigger a browser launch.
  if (statusCode >= 200 && statusCode < 300 && (strong || marker)) {
    const visible = visibleTextLength(html)
    if (strong) return visible < 2500
    return visible < 1200
  }
  return false
}

/**
 * Whether a 2xx HTML document is a client-rendered shell: little visible text
 * plus framework markup, a dynamic inline script, a module script, or app
 * scripts. Analytics/counter scripts are ignored when deciding this.
 * @param {string} html - response body.
 * @param {number} minTextChars - visible-text threshold.
 * @returns {boolean} true when rendering could add content.
 */
export function looksLikeShell(html, minTextChars) {
  const visible = visibleTextLength(html)
  if (visible >= minTextChars) return false
  const head = html.slice(0, 200_000).toLowerCase()
  if (SHELL_MARKERS.some(marker => head.includes(marker))) return true
  const scripts = inspectScripts(html)
  if (scripts.dynamic || scripts.module) return true
  // Any non-analytics script on a low-text page is likely an app bootstrap.
  // A static page with just analytics/counter scripts has appScripts === 0.
  if (scripts.appScripts >= 1) return true
  return false
}

/**
 * Decide whether an HTTP result should be retried through a browser.
 * @param {object} result - a successful HTTP tier result.
 * @param {number} result.statusCode - HTTP status.
 * @param {object} result.headers - response headers.
 * @param {string} result.html - decoded body, when the body is HTML.
 * @param {number} minTextChars - visible-text threshold.
 * @returns {'challenge'|'shell'|undefined} the escalation reason.
 */
export function escalationReason(result, minTextChars) {
  if (result.kind !== 'html') return undefined
  if (looksLikeChallenge(result.statusCode, result.headers, result.html)) return 'challenge'
  if (result.statusCode >= 200 && result.statusCode < 300 && looksLikeShell(result.html, minTextChars)) return 'shell'
  return undefined
}
