/**
 * Cheap, side-effect-free evidence that a response is not the page the model
 * asked for: a bot challenge, or a client-rendered shell whose content never
 * arrived. Both decisions run on the already-fetched bytes, so escalating to a
 * browser costs no extra request.
 * @module dsh-web-fetch-auto/lib/classify
 */

/** Markers only a challenge/interstitial body carries. */
const CHALLENGE_MARKERS = [
  'just a moment',
  'attention required',
  'enable javascript and cookies',
  'cf-chl',
  'challenge-platform',
  'cf_chl_opt',
  'checking your browser',
  'captcha-delivery',
  'px-captcha',
  'verify you are human',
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
  'data-reactroot',
  'window.__initial_state__',
  'window.__apollo_state__',
]

/**
 * Length of the document's visible text, ignoring scripts, styles, comments and
 * markup. A rough size signal, not a renderer.
 * @param {string} html - the response body.
 * @returns {number} visible character count.
 */
export function visibleTextLength(html) {
  // A byte or character cap can leave the last non-visible block unclosed.
  const text = html
    .replace(/<!--[\s\S]*?(?:-->|$)/g, ' ')
    .replace(/<(script|style|noscript|template|svg)\b[^>]*>[\s\S]*?(?:<\/\1\s*>|$)/gi, ' ')
    .replace(/<[^>]+(?:>|$)/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&(amp|lt|gt|quot|#39);/gi, 'x')
  return text.replace(/\s+/g, ' ').trim().length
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
  if (!(statusCode === 403 || statusCode === 429 || statusCode === 503 || statusCode === 0)) return false
  const mitigated = headers?.get?.('cf-mitigated')?.toLowerCase()
  if (mitigated === 'challenge') return true
  const head = html.slice(0, 20_000).toLowerCase()
  return CHALLENGE_MARKERS.some(marker => head.includes(marker))
}

/**
 * Whether a 2xx HTML document is an empty client-rendered shell: almost no
 * visible text plus at least one framework marker or several scripts.
 * @param {string} html - response body.
 * @param {number} minTextChars - visible-text threshold.
 * @returns {boolean} true when rendering could add content.
 */
export function looksLikeShell(html, minTextChars) {
  if (visibleTextLength(html) >= minTextChars) return false
  const head = html.slice(0, 100_000).toLowerCase()
  if (SHELL_MARKERS.some(marker => head.includes(marker))) return true
  const scripts = (head.match(/<script\b/g) ?? []).length
  return scripts >= 3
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
