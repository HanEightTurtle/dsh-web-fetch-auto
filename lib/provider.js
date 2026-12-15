/**
 * The `auto` fetch provider. It keeps the seam's contract: a non-2xx response
 * is a result, not an error, and failures carry a routable `WebError` code.
 * Every tier applies the same destination policy; a browser fallback that still
 * lands on a challenge or an unresolved shell is reported instead of silently
 * handed back as the requested page.
 * @module dsh-web-fetch-auto/lib/provider
 */

import { WebError } from '@deepseek-ai/dsh-web'
import { proxyRouteFor } from '@deepseek-ai/dsh-http-proxy'
import { escalationReason, looksLikeChallenge, looksLikeShell, visibleText, visibleTextLength } from './classify.js'
import { truncateChars, truncateHtml, validateFetchDestination } from './policy.js'
import { HttpTier } from './http-tier.js'
import { BrowserTier } from './browser.js'

/** Stable id this provider registers under; the `fetchProvider` config pins it. */
export const PROVIDER_ID = 'auto'

/** Picker description: what this backend does and what it costs. */
const DESCRIPTION = {
  en: 'Free. Fast impersonated HTTP first, then a headless Chromium through a browser endpoint or local launch when a page needs JavaScript or hits a bot challenge. Honors the proxy policy and blocks loopback, private and link-local destinations unless enabled.',
  zh: '免费。先用伪装指纹的快速 HTTP，页面需要 JavaScript 或遇到反爬挑战时改用浏览器端点或本地启动的无头 Chromium。遵循代理设置，默认拦截回环、内网和链路本地地址。',
  ja: '無料。まず偽装した高速 HTTP を使い、JavaScript やボット対策が必要なページではブラウザーエンドポイントまたはローカル起動のヘッドレス Chromium に切り替えます。プロキシ設定に従い、既定でループバック・プライベート・リンクローカル宛先をブロックします。',
  es: 'Gratis. Primero HTTP rápido con huella de navegador y, si la página necesita JavaScript o una protección anti-bot, un Chromium sin cabeza mediante un endpoint de navegador o inicio local. Respeta la política de proxy y bloquea destinos locales, privados y link-local salvo que se habiliten.',
  fr: 'Gratuit. D’abord du HTTP rapide avec empreinte de navigateur, puis un Chromium sans interface via un point d’accès navigateur ou un lancement local si la page exige JavaScript ou un défi anti-bot. Respecte la politique de proxy et bloque les destinations locales, privées et link-local sauf activation.',
  de: 'Kostenlos. Zuerst schnelles HTTP mit Browser-Fingerabdruck, dann ein Headless-Chromium über einen Browser-Endpunkt oder lokalen Start, wenn eine Seite JavaScript oder eine Bot-Prüfung erfordert. Folgt der Proxy-Richtlinie und blockiert lokale, private und Link-Local-Ziele, sofern nicht aktiviert.',
  ru: 'Бесплатно. Сначала быстрый HTTP с отпечатком браузера, затем headless Chromium через браузерную конечную точку или локальный запуск, если странице нужен JavaScript или её защищает антибот. Учитывает настройки прокси и блокирует локальные, частные и link-local адреса, если это не включено.',
  pt: 'Gratuito. Primeiro HTTP rápido com impressão digital de navegador e, se a página exigir JavaScript ou uma proteção anti-bot, um Chromium headless por um endpoint de navegador ou início local. Respeita a política de proxy e bloqueia destinos locais, privados e link-local, salvo se habilitado.',
}

/**
 * Collapse a multi-line transport message into one bounded line. impit formats
 * its errors as a pretty-printed debug tree, which is unreadable in a tool
 * result and needlessly large in the session log.
 * @param {string} text - raw message.
 * @returns {string} one line, at most 300 characters.
 */
function oneLine(text) {
  const collapsed = text.replace(/\s+/g, ' ').trim()
  return collapsed.length > 300 ? `${collapsed.slice(0, 297)}...` : collapsed
}

/**
 * Identify a transport failure family from a native transport error message
 * and code. Used both for deciding whether a browser retry is worthwhile and
 * for producing a short model-facing message instead of a raw Rust error tree.
 * @param {unknown} error - the transport error.
 * @returns {'dns'|'tls'|'refused'|'unreachable'|'timeout'|'connection'|undefined} the family.
 */
export function transportFailureKind(error) {
  const message = oneLine(error instanceof Error ? error.message : String(error)).toLowerCase()
  const code = String(error?.code ?? error?.cause?.code ?? '').toUpperCase()
  if (/certificate|cert_|self.signed|unable_to_verify|err_tls_cert|unknownissuer|sslerror/.test(message)
    || /CERT|SELF_SIGNED|UNABLE_TO_VERIFY|CERT_/.test(code)) return 'tls'
  if (/enotfound|nxdomain|eai_again|eai_noname|name or service not known|no such host|dns error|dns lookup|failed to lookup address|unknown host|不知道这样的主机/.test(message)
    || /ENOTFOUND|NXDOMAIN|EAI_AGAIN/.test(code)) return 'dns'
  if (/econnrefused|connection refused|connect refused/.test(message) || code === 'ECONNREFUSED') return 'refused'
  if (/socket hang up|empty reply|connection reset|econnreset|connection closed|connection aborted|unexpected eof|remote protocol error|protocol error|broken pipe|epipe|network is unreachable|no route to host/i.test(message)
    || /ECONNRESET|EPIPE|EHOSTUNREACH|ENETUNREACH/.test(code)) return 'unreachable'
  if (/timed? out|timeout|etimedout/.test(message) || /ETIMEDOUT/.test(code)) return 'timeout'
  if (/tls handshake|connect|network|socket/i.test(message)) return 'connection'
  return undefined
}

/**
 * A short model-facing reason for a failed HTTP attempt. The full transport
 * error stays in the error's `cause` and in the debug log.
 * @param {unknown} error - the HTTP tier failure.
 * @param {URL} [url] - the destination, when known.
 * @returns {string} a short reason.
 */
function describeFailure(error, url) {
  const kind = transportFailureKind(error)
  const host = url?.host
  const suffix = typeof host === 'string' && host !== '' ? ` for "${host}"` : ''
  if (kind === 'dns') return `DNS lookup failed${suffix}`
  if (kind === 'tls') return `TLS certificate verification failed${suffix}`
  if (kind === 'refused') return `connection refused${suffix}`
  if (kind === 'unreachable') return `connection failed${suffix}`
  if (kind === 'timeout') return `connection timed out${suffix}`
  if (kind === 'connection') return `failed to connect${suffix}`
  const message = oneLine(error instanceof Error ? error.message : String(error))
  return message.length > 160 ? `${message.slice(0, 157)}...` : message
}

/** Includes WebErrors from a different copy of the harness package. */
function isWebError(error) {
  return error instanceof WebError || (typeof error?.code === 'string' && error.code.startsWith('WEB_'))
}

/** Turn a plain response header object into a case-insensitive lookup. */
function headerGetter(headers) {
  const map = new Map()
  for (const [name, value] of Object.entries(headers ?? {})) map.set(name.toLowerCase(), value)
  return { get: (name) => map.get(String(name).toLowerCase()) ?? null }
}

/**
 * Whether a transport failure is a kind a browser may plausibly get past.
 * DNS failures, refused/unreachable connections, closed sockets and certificate
 * errors are final: retrying them in Chromium wastes a launch and hides the
 * real error.
 * @param {unknown} error - the HTTP transport error.
 * @returns {boolean} true when escalating to the browser is worthwhile.
 */
export function shouldEscalateTransport(error) {
  const kind = transportFailureKind(error)
  return kind !== 'dns' && kind !== 'tls' && kind !== 'refused' && kind !== 'unreachable'
}

/** Marker reason for this provider's overall request deadline. */
class FetchTimeoutReason extends Error {
  constructor(timeoutMs) {
    super(`web fetch timed out after ${timeoutMs}ms`)
    this.name = 'WebFetchTimeout'
  }
}

/**
 * Translate any tier failure into the seam's error vocabulary. Classification
 * follows the deadline signal rather than the thrown value, whose shape
 * differs between transport and body-read phases. Only our own deadline maps
 * to `WEB_FETCH_TIMEOUT`; an outer caller's `TimeoutError` is cancellation.
 * @param {unknown} error - the thrown value.
 * @param {AbortSignal|undefined} signal - the composed deadline signal.
 * @returns {WebError} the classified error.
 */
function toWebError(error, signal, url) {
  const reason = signal?.reason
  if (signal?.aborted) {
    if (reason instanceof FetchTimeoutReason) return new WebError('web fetch timed out', 'WEB_FETCH_TIMEOUT', { cause: error })
    return new WebError('web fetch aborted', 'WEB_ABORTED', { cause: error })
  }
  if (isWebError(error)) return error
  if (error instanceof FetchTimeoutReason) return new WebError('web fetch timed out', 'WEB_FETCH_TIMEOUT', { cause: error })
  const message = url === undefined ? oneLine(error instanceof Error ? error.message : String(error)) : describeFailure(error, url)
  return new WebError(`web fetch failed: ${message}`, 'WEB_PROVIDER_ERROR', { cause: error })
}

export class AutoFetchProvider {
  /** @type {string} */
  id = PROVIDER_ID
  /** @type {string} */
  title = 'Auto (HTTP + browser)'
  /** @type {Record<string, string>} */
  description = DESCRIPTION

  /**
   * @param {object} ctx - context that may carry `logger`.
   * @param {object} config - resolved plugin config.
   * @param {object} [browser] - browser tier override, for tests.
   */
  constructor(ctx, config, browser) {
    this.ctx = ctx
    this.config = config
    this.http = new HttpTier(config)
    this.browser = browser ?? new BrowserTier(ctx, config, { proxyFor: (url) => this.proxyFor(url) })
    /** @type {Map<string, { expiresAt: number, result: object }>} small bounded response cache. */
    this.cache = new Map()
  }

  /** No credentials to check; the browser is connected per process. */
  available() {
    return true
  }

  /** Release the browser connection. */
  async dispose() {
    this.cache.clear()
    await this.browser.dispose?.()
  }

  /**
   * Resolve the proxy for one URL: explicit config wins, otherwise the
   * process-wide DSH policy, which already applies `NO_PROXY`. Policy lookup
   * failures are reported rather than silently downgraded to a direct request.
   * @param {URL} url - the destination.
   * @returns {string|undefined} the proxy URL to hand a transport.
   */
  proxyFor(url) {
    if (this.config.proxy !== '') return this.config.proxy
    try {
      const route = proxyRouteFor(url)
      return route.proxied ? route.proxy : undefined
    } catch (error) {
      throw new WebError('web fetch failed to resolve the proxy policy', 'WEB_PROVIDER_ERROR', { cause: error })
    }
  }

  /**
   * Validate one URL with the configured private-address policy.
   * @param {string|URL} target - URL to validate.
   * @returns {Promise<URL>} the parsed URL.
   */
  async validateTarget(target) {
    return await validateFetchDestination(target, {
      allowPrivateAddresses: this.config.allowPrivateAddresses === true,
    })
  }

  /** Read a cached result, or undefined when absent/expired. */
  cached(url) {
    const ttl = this.config.cacheTtlMs ?? 0
    if (!(ttl > 0)) return undefined
    const entry = this.cache.get(url)
    if (entry === undefined) return undefined
    if (entry.expiresAt <= Date.now()) {
      this.cache.delete(url)
      return undefined
    }
    return { ...entry.result, body: { ...entry.result.body } }
  }

  /** Store one successful result with a bounded LRU-like map. */
  store(url, result) {
    const ttl = this.config.cacheTtlMs ?? 0
    if (!(ttl > 0)) return
    const max = Math.max(1, this.config.maxCacheEntries ?? 32)
    if (this.cache.has(url)) this.cache.delete(url)
    this.cache.set(url, { expiresAt: Date.now() + ttl, result: { ...result, body: { ...result.body } } })
    while (this.cache.size > max) {
      const oldest = this.cache.keys().next().value
      if (oldest === undefined) break
      this.cache.delete(oldest)
    }
  }

  /**
   * Retrieve one URL through the best available tier.
   * @param {{ url: string }} request - the seam request.
   * @param {AbortSignal|undefined} signal - caller cancellation.
   * @returns {Promise<object>} the seam's `WebFetchResult`.
   */
  async fetch(request, signal) {
    if (signal?.aborted) throw new WebError('web fetch aborted', 'WEB_ABORTED')
    const url = await this.validateTarget(request.url)
    if (signal?.aborted) throw new WebError('web fetch aborted', 'WEB_ABORTED')
    const hit = this.cached(url.href)
    if (hit !== undefined) return hit
    const startedAt = Date.now()
    const deadlineAt = startedAt + this.config.requestTimeoutMs
    const deadline = new AbortController()
    const timer = setTimeout(() => {
      deadline.abort(new FetchTimeoutReason(this.config.requestTimeoutMs))
    }, this.config.requestTimeoutMs)
    const composed = signal === undefined ? deadline.signal : AbortSignal.any([signal, deadline.signal])
    try {
      if (composed.aborted) throw toWebError(composed.reason, composed)
      const httpOutcome = await this.runHttp(url, composed, deadlineAt)
      if (composed.aborted) throw toWebError(composed.reason, composed)
      const http = httpOutcome.ok ? httpOutcome.value : undefined
      let reason
      if (http === undefined) {
        if (!shouldEscalateTransport(httpOutcome.error)) throw toWebError(httpOutcome.error, composed, url)
        reason = 'transport'
      } else {
        reason = this.config.browser === 'always' && http.kind === 'html'
          ? 'forced'
          : escalationReason(http, this.config.minTextChars)
      }

      if (reason === undefined) {
        const result = this.toResult(http, 'http')
        this.store(url.href, result)
        return result
      }
      if (this.config.browser === 'never') {
        if (http !== undefined) return this.toResult(http, 'http')
        throw toWebError(httpOutcome.error, composed, url)
      }
      // A text or JSON body is already the resource; a browser would only render
      // an HTML wrapper around it.
      if (http !== undefined && http.kind !== 'html') return this.toResult(http, 'http')

      const { result: rendered, failure, code } = await this.runBrowser(url, {
        signal: composed,
        reason,
        http,
      })
      if (composed.aborted) throw toWebError(composed.reason, composed)
      if (rendered !== undefined) {
        this.store(url.href, rendered)
        return rendered
      }
      if (reason === 'challenge' || (failure ?? '').includes('challenge')) {
        const detail = http === undefined ? '' : ` (HTTP ${http.statusCode})`
        const browserDetail = failure === undefined ? '' : `; browser tier: ${failure}`
        throw new WebError(
          `web fetch was blocked by an anti-bot challenge${detail}${browserDetail}`,
          code ?? 'WEB_PROVIDER_ERROR',
          { cause: httpOutcome.error },
        )
      }
      if (code === 'WEB_BLOCKED_URL' || code === 'WEB_REDIRECT_BLOCKED') {
        throw new WebError(
          `web fetch blocked${failure === undefined ? '' : `: ${failure}`}`,
          code,
          { cause: httpOutcome.error },
        )
      }
      if (reason === 'shell' && http !== undefined) {
        const browserDetail = failure === undefined ? '' : `; browser tier: ${failure}`
        throw new WebError(
          `web fetch returned an unresolved JavaScript shell (HTTP ${http.statusCode})${browserDetail}`,
          'WEB_PROVIDER_ERROR',
          { cause: httpOutcome.error },
        )
      }
      if (http !== undefined) {
        this.ctx.logger?.warn?.(`web-fetch-auto: browser tier failed (${reason}); returning the HTTP result${failure === undefined ? '' : `: ${failure}`}`)
        return this.toResult(http, 'http')
      }
      const detail = httpOutcome.ok ? '' : `; HTTP tier: ${describeFailure(httpOutcome.error, url)}`
      const browser = failure === undefined ? '' : `; browser tier: ${failure}`
      throw new WebError(`web fetch failed${detail}${browser}`, 'WEB_PROVIDER_ERROR', { cause: httpOutcome.error })
    } finally {
      clearTimeout(timer)
    }
  }

  /**
   * Only transport failures warrant another attempt. Policy errors are final.
   * @param {URL} url - destination.
   * @param {AbortSignal} signal - composed deadline.
   * @param {number} deadlineAt - absolute deadline timestamp for native transport bounds.
   * @returns {Promise<{ ok: true, value: object } | { ok: false, error: unknown }>} the outcome.
   */
  async runHttp(url, signal, deadlineAt) {
    try {
      return {
        ok: true,
        value: await this.http.fetch(url, {
          proxyFor: target => this.proxyFor(target),
          validateTarget: target => this.validateTarget(target),
          signal,
          deadlineAt,
        }),
      }
    } catch (error) {
      if (signal.aborted || isWebError(error)) throw toWebError(error, signal)
      this.ctx.logger?.debug?.(`web-fetch-auto: HTTP tier failed: ${oneLine(error instanceof Error ? error.message : String(error))}`)
      return { ok: false, error }
    }
  }

  /**
   * Render one URL, validate the rendered document, then map it or report why
   * it could not be rendered.
   * @param {URL} url - destination.
   * @param {{ signal: AbortSignal, reason: string, http: object|undefined }} options - tier context.
   * @returns {Promise<{ result: object|undefined, failure: string|undefined, code?: string }>} a mapped result, or the browser's failure reason.
   */
  async runBrowser(url, options) {
    // End this request even while a shared connection is opening or a driver
    // call is stuck. The tier closes only the context owned by this fetch.
    const { signal } = options
    const cancelled = Promise.withResolvers()
    const onAbort = () => cancelled.reject(signal.reason)
    signal.addEventListener('abort', onAbort, { once: true })
    let outcome
    try {
      signal.throwIfAborted()
      outcome = await Promise.race([this.browser.render(url.href, options), cancelled.promise])
    } catch (error) {
      throw toWebError(error, signal)
    } finally {
      signal.removeEventListener('abort', onAbort)
    }
    if (!outcome.ok) {
      this.ctx.logger?.debug?.(`web-fetch-auto: browser ${outcome.reason}`)
      return { result: undefined, failure: outcome.reason, code: outcome.code }
    }

    const headers = headerGetter(outcome.headers)
    const renderedVisible = visibleTextLength(outcome.html)
    if (looksLikeChallenge(outcome.status, headers, outcome.html)) {
      return { result: undefined, failure: 'browser still rendered a challenge page', code: 'WEB_BLOCKED_URL' }
    }
    if (outcome.timedOut === true && renderedVisible < 20) {
      return { result: undefined, failure: 'navigation timed out with only a loading/empty document' }
    }
    if (options.reason === 'shell' && options.http !== undefined) {
      const beforeText = visibleText(options.http.html ?? '')
      const afterText = visibleText(outcome.html)
      // Compare content, not just length: real shells often replace "Loading..."
      // with an equal- or shorter-length state such as "Sync JS" or "No data".
      if (afterText === beforeText && looksLikeShell(outcome.html, this.config.minTextChars)) {
        return { result: undefined, failure: 'browser render did not add visible content to the shell' }
      }
    }

    const cap = Math.min(this.config.maxHtmlChars, this.config.maxBodyChars)
    const cut = truncateHtml(outcome.html, cap)
    return {
      result: this.mapBrowserResult(outcome, cut, options.reason),
      failure: undefined,
    }
  }

  /**
   * Map a render to the seam result. The browser reports the status it actually
   * received, so a rendered 404 stays a 404 and a page still behind a challenge
   * keeps its real status instead of looking like a successful fetch.
   * @param {{ status: number, url: string }} outcome - the render.
   * @param {{ text: string, truncated: boolean }} cut - bounded HTML.
   * @param {string} [escalation] - why the browser was used.
   * @returns {object} the seam result.
   */
  mapBrowserResult(outcome, cut, escalation) {
    return {
      url: outcome.url,
      statusCode: outcome.status,
      body: { kind: 'html', content: cut.text },
      truncated: cut.truncated || outcome.truncated === true,
      tier: 'browser',
      ...(escalation === undefined ? {} : { escalation }),
    }
  }

  /**
   * Map an HTTP result to the seam shape.
   * @param {object} http - the HTTP tier result.
   * @param {'http'|'browser'} [tier] - which tier produced the result.
   * @returns {object} the seam result.
   */
  toResult(http, tier = 'http') {
    return {
      url: http.url,
      statusCode: http.statusCode,
      body: { kind: http.kind, content: http.body },
      truncated: http.truncated,
      tier,
    }
  }
}
