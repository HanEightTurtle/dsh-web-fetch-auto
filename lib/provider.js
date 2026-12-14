/**
 * The `auto` fetch provider. It keeps the seam's contract: a non-2xx response
 * is a result, not an error, and failures carry a routable `WebError` code.
 * Tier choice is invisible to the model, which keeps calling `web_fetch(url)`.
 * @module dsh-web-fetch-auto/lib/provider
 */

import { WebError } from '@deepseek-ai/dsh-web'
import { proxyRouteFor } from '@deepseek-ai/dsh-http-proxy'
import { escalationReason } from './classify.js'
import { truncateChars, validateFetchUrl } from './policy.js'
import { HttpTier } from './http-tier.js'
import { BrowserTier } from './browser.js'

/** Stable id this provider registers under; the `fetchProvider` config pins it. */
export const PROVIDER_ID = 'auto'

/** Picker description: what this backend does and what it costs. */
const DESCRIPTION = {
  en: 'Free. Fast impersonated HTTP first, then a headless Chromium through a browser endpoint or local launch when a page needs JavaScript or hits a bot challenge. Honors the proxy policy.',
  zh: '免费。先用伪装指纹的快速 HTTP，页面需要 JavaScript 或遇到反爬挑战时改用浏览器端点或本地启动的无头 Chromium。遵循代理设置。',
  ja: '無料。まず偽装した高速 HTTP を使い、JavaScript やボット対策が必要なページではブラウザーエンドポイントまたはローカル起動のヘッドレス Chromium に切り替えます。プロキシ設定に従います。',
  es: 'Gratis. Primero HTTP rápido con huella de navegador y, si la página necesita JavaScript o una protección anti-bot, un Chromium sin cabeza mediante un endpoint de navegador o inicio local. Respeta la política de proxy.',
  fr: 'Gratuit. D’abord du HTTP rapide avec empreinte de navigateur, puis un Chromium sans interface via un point d’accès navigateur ou un lancement local si la page exige JavaScript ou un défi anti-bot. Respecte la politique de proxy.',
  de: 'Kostenlos. Zuerst schnelles HTTP mit Browser-Fingerabdruck, dann ein Headless-Chromium über einen Browser-Endpunkt oder lokalen Start, wenn eine Seite JavaScript oder eine Bot-Prüfung erfordert. Folgt der Proxy-Richtlinie.',
  ru: 'Бесплатно. Сначала быстрый HTTP с отпечатком браузера, затем headless Chromium через браузерную конечную точку или локальный запуск, если странице нужен JavaScript или её защищает антибот. Учитывает настройки прокси.',
  pt: 'Gratuito. Primeiro HTTP rápido com impressão digital de navegador e, se a página exigir JavaScript ou uma proteção anti-bot, um Chromium headless por um endpoint de navegador ou início local. Respeita a política de proxy.',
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
 * A short model-facing reason for a failed HTTP attempt. The full transport
 * error stays in the error's `cause` and in the debug log.
 * @param {unknown} error - the HTTP tier failure.
 * @returns {string} a short reason.
 */
function describeFailure(error) {
  const message = oneLine(error instanceof Error ? error.message : String(error))
  if (/tls handshake|connect|dns|network|socket/i.test(message)) return 'network unreachable'
  return message.length > 160 ? `${message.slice(0, 157)}...` : message
}

/** Includes WebErrors from a different copy of the harness package. */
function isWebError(error) {
  return error instanceof WebError || (typeof error?.code === 'string' && error.code.startsWith('WEB_'))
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
function toWebError(error, signal) {
  const reason = signal?.reason
  if (signal?.aborted) {
    if (reason instanceof FetchTimeoutReason) return new WebError('web fetch timed out', 'WEB_FETCH_TIMEOUT', { cause: error })
    return new WebError('web fetch aborted', 'WEB_ABORTED', { cause: error })
  }
  if (isWebError(error)) return error
  if (error instanceof FetchTimeoutReason) return new WebError('web fetch timed out', 'WEB_FETCH_TIMEOUT', { cause: error })
  const message = oneLine(error instanceof Error ? error.message : String(error))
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
  }

  /** No credentials to check; the browser is connected per process. */
  available() {
    return true
  }

  /** Release the browser connection. */
  async dispose() {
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
   * Retrieve one URL through the best available tier.
   * @param {{ url: string }} request - the seam request.
   * @param {AbortSignal|undefined} signal - caller cancellation.
   * @returns {Promise<object>} the seam's `WebFetchResult`.
   */
  async fetch(request, signal) {
    const url = validateFetchUrl(request.url)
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
      const reason = http === undefined
        ? 'transport'
        : (this.config.browser === 'always' && http.kind === 'html' ? 'forced' : escalationReason(http, this.config.minTextChars))

      if (reason === undefined) return this.toResult(http)
      if (this.config.browser === 'never') {
        if (http !== undefined) return this.toResult(http)
        throw toWebError(httpOutcome.error, composed)
      }
      // A text or JSON body is already the resource; a browser would only render
      // an HTML wrapper around it.
      if (http !== undefined && http.kind !== 'html') return this.toResult(http)

      const { result: rendered, failure } = await this.runBrowser(url, { signal: composed })
      if (composed.aborted) throw toWebError(composed.reason, composed)
      if (rendered !== undefined) return rendered
      if (http !== undefined) {
        this.ctx.logger?.warn?.(`web-fetch-auto: browser tier failed (${reason}); returning the HTTP result`)
        return this.toResult(http)
      }
      const detail = httpOutcome.ok ? '' : `; HTTP tier: ${describeFailure(httpOutcome.error)}`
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
          signal,
          deadlineAt,
        }),
      }
    } catch (error) {
      if (signal.aborted || isWebError(error)) throw toWebError(error, signal)
      return { ok: false, error }
    }
  }

  /**
   * Render one URL, then map it or report why it could not be rendered.
   * @param {URL} url - destination.
   * @param {{ signal: AbortSignal }} options - tier context.
   * @returns {Promise<{ result: object|undefined, failure: string|undefined }>} a mapped result, or the browser's failure reason.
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
      return { result: undefined, failure: outcome.reason }
    }
    const cut = truncateChars(outcome.html, Math.min(this.config.maxHtmlChars, this.config.maxBodyChars))
    return { result: this.mapBrowserResult(outcome, cut), failure: undefined }
  }

  /**
   * Map a render to the seam result. The browser reports the status it actually
   * received, so a rendered 404 stays a 404 and a page still behind a challenge
   * keeps its real status instead of looking like a successful fetch.
   * @param {{ status: number, url: string }} outcome - the render.
   * @param {{ text: string, truncated: boolean }} cut - bounded HTML.
   * @returns {object} the seam result.
   */
  mapBrowserResult(outcome, cut) {
    return {
      url: outcome.url,
      statusCode: outcome.status,
      body: { kind: 'html', content: cut.text },
      truncated: cut.truncated || outcome.truncated === true,
    }
  }

  /**
   * Map an HTTP result to the seam shape.
   * @param {object} http - the HTTP tier result.
   * @returns {object} the seam result.
   */
  toResult(http) {
    return {
      url: http.url,
      statusCode: http.statusCode,
      body: { kind: http.kind, content: http.body },
      truncated: http.truncated,
    }
  }
}
