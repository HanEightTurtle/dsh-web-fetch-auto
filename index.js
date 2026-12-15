/**
 * `auto` web fetch provider: anonymous impersonated HTTP first, then a real
 * headless Chromium over a configured browser endpoint (CDP or Playwright
 * browser server) or a local launch when a page needs JavaScript or sits
 * behind a bot challenge. It registers a `WebFetchProvider` with `ctx.web`; the model-facing
 * `web_fetch` tool, its schema, prompt text and result card remain owned by
 * `@deepseek-ai/dsh-tool-web`, so this plugin adds no tool context.
 *
 * @module dsh-web-fetch-auto
 */

import z from '@deepseek-ai/schemastery'
import { AutoFetchProvider, PROVIDER_ID } from './lib/provider.js'
import { BrowserTier, DEFAULT_BLOCKED_RESOURCE_TYPES, DEFAULT_LAUNCH_ARGS, configuredEndpoint, parsePlaywrightArgs } from './lib/browser.js'
import { registerSettingsRoute } from './lib/settings-rpc.js'

export { AutoFetchProvider, PROVIDER_ID } from './lib/provider.js'
export {
  playwrightProxy, playwrightBypass, resolveEndpoint, findLocalExecutable,
  configuredEndpoint, parsePlaywrightArgs, DEFAULT_LAUNCH_ARGS, DEFAULT_BLOCKED_RESOURCE_TYPES,
} from './lib/browser.js'

/** Cordis plugin name used by loader diagnostics. */
export const name = 'web-fetch-auto'

/** The web seam this provider registers into. */
export const inject = ['web']

/** How a fetch may use the browser tier. */
export const BROWSER_MODES = ['auto', 'always', 'never']

/** Navigation conditions accepted by the driver. */
export const WAIT_UNTIL = ['load', 'domcontentloaded', 'networkidle', 'commit']

/** How an endpoint is connected. */
export const CONNECT_MODES = ['auto', 'cdp', 'endpoint']

/** Default Chrome User-Agent used by both tiers; an empty config keeps each tier's own identity. */
export const DEFAULT_USER_AGENT = ''

/**
 * @typedef {object} Config
 * @property {'auto'|'always'|'never'} browser - `auto` escalates only on evidence, `always` renders every HTML page, `never` keeps HTTP only.
 * @property {string} browserEndpoint - Existing browser to drive: a CDP URL such as `http://127.0.0.1:9222` or a Playwright browser-server URL such as `ws://127.0.0.1:3000/chromium/playwright`. Empty uses `$DSH_BROWSER_ENDPOINT` (or legacy `$DSH_BROWSER_CDP_ENDPOINT`), else launches a local browser.
 * @property {string} cdpEndpoint - Deprecated alias of `browserEndpoint`, kept for existing profiles.
 * @property {'auto'|'cdp'|'endpoint'} connectMode - `cdp` uses Playwright's `connectOverCDP`; `endpoint` uses `chromium.connect` with a Playwright browser server endpoint; `auto` picks `endpoint` for a WebSocket URL without `/devtools/` or when `playwrightArgs` selects `--endpoint`, else CDP.
 * @property {string[]} playwrightArgs - Playwright CLI-style connection/launch arguments, e.g. `["--endpoint", "ws://..."]`, `["--cdp", "http://..."]`, `--connect-timeout`, `--channel`, `--executable-path`, `--headless`/`--headed`; other flags become local Chromium launch args.
 * @property {Record<string, unknown>} connectOptions - Extra options passed to Playwright's `connect`/`connectOverCDP` call, overriding derived defaults.
 * @property {Record<string, unknown>} launchOptions - Extra options passed to Playwright's local `chromium.launch` call, overriding derived defaults.
 * @property {string[]} launchArgs - Chromium launch arguments for a local launch.
 * @property {number} connectTimeoutMs - Connection timeout in milliseconds.
 * @property {boolean} headless - Whether a local launch is headless.
 * @property {string} chromeChannel - Local launch channel, e.g. `chrome` or `chromium`. Empty = the detected local browser executable.
 * @property {string} chromeExecutablePath - Local launch executable. Empty detects the first installed Chromium/Chrome executable.
 * @property {'load'|'domcontentloaded'|'networkidle'|'commit'} waitUntil - Navigation condition.
 * @property {number} browserTimeoutMs - Upper bound for one navigation.
 * @property {number} maxResponseBytes - Maximum response body size in bytes for the HTTP tier.
 * @property {number} maxBodyChars - Maximum decoded body length in characters.
 * @property {number} maxHtmlChars - Maximum rendered HTML length returned by the browser tier.
 * @property {number} minTextChars - Visible text below this length counts as a JavaScript shell when SPA markers are present.
 * @property {string} userAgent - `User-Agent` for both tiers; empty keeps each tier's own identity.
 * @property {boolean} ignoreHttpsErrors - Ignore TLS certificate errors in the browser tier (off by default).
 * @property {string} proxy - Explicit proxy URL; empty follows the process-wide DSH proxy policy.
 * @property {number} requestTimeoutMs - Overall safety deadline for one fetch, in milliseconds.
 * @property {boolean} allowPrivateAddresses - Permit loopback, private and link-local destinations (off by default).
 * @property {number} maxBrowserConcurrency - Maximum concurrent browser renders; extra fetches wait in FIFO order.
 * @property {number} browserIdleTimeoutMs - Idle milliseconds before the shared browser is closed (0 disables).
 * @property {string[]} blockResourceTypes - Playwright resource types whose requests are aborted.
 * @property {number} cacheTtlMs - In-memory successful-result cache lifetime in milliseconds (0 disables).
 * @property {number} maxCacheEntries - Maximum cached results.
 */

/** Declared config schema: every field has a default, so a row states only what it changes. */
export const Config = z.object({
  browser: z.union([z.const('auto'), z.const('always'), z.const('never')]).default('auto')
    .description('auto escalates only on evidence; always renders every HTML page; never keeps HTTP only.'),
  browserEndpoint: z.string().default('')
    .description('Existing browser or Playwright browser server: a CDP URL (http://host:port, ws://.../devtools/browser/...) or a Playwright endpoint (ws://host:port/..., for example ws://127.0.0.1:3000/chromium/playwright). Empty uses $DSH_BROWSER_ENDPOINT / $DSH_BROWSER_CDP_ENDPOINT, else launches a local browser.'),
  cdpEndpoint: z.string().default('')
    .description('Deprecated alias of browserEndpoint; prefer browserEndpoint.'),
  connectMode: z.union([z.const('auto'), z.const('cdp'), z.const('endpoint')]).default('auto')
    .description('auto picks endpoint for WebSocket URLs without /devtools/ or when playwrightArgs selects --endpoint, else CDP; cdp uses connectOverCDP; endpoint uses chromium.connect with a Playwright browser server endpoint.'),
  playwrightArgs: z.array(z.string()).default([])
    .description('Playwright CLI-style connection/launch arguments: --endpoint <url>, --cdp <url>, --connect-timeout <ms>, --channel <name>, --executable-path <path>, --headless/--headed. Other flags are local Chromium launch args.'),
  connectOptions: z.dict(z.any()).default({})
    .description('Extra options passed to Playwright connect/connectOverCDP, overriding derived defaults (for example headers, timeout, slowMo).'),
  connectTimeoutMs: z.number().default(5000)
    .description('Connection timeout in milliseconds.'),
  launchOptions: z.dict(z.any()).default({})
    .description('Extra options passed to Playwright local chromium.launch, overriding derived defaults.'),
  launchArgs: z.array(z.string()).default([])
    .description('Additional Chromium launch arguments for a local launch; the AutomationControlled default is always prepended.'),
  headless: z.boolean().default(true)
    .description('Whether a local browser launch is headless.'),
  chromeChannel: z.string().default('')
    .description('Local launch channel, e.g. chrome or chromium. Empty uses the detected local browser executable.'),
  chromeExecutablePath: z.string().default('')
    .description('Local Chrome/Chromium executable path. Empty detects the first installed system Chrome/Chromium executable. The plugin never downloads a browser.'),
  waitUntil: z.union([z.const('load'), z.const('domcontentloaded'), z.const('networkidle'), z.const('commit')]).default('load')
    .description('Navigation condition. load returns once the page load event fires; networkidle waits for 500 ms of network quiet.'),
  browserTimeoutMs: z.number().default(15_000)
    .description('Upper bound for one navigation, in milliseconds. Keep it below the tool call budget so rendered DOM can be returned before the tool deadline.'),
  maxResponseBytes: z.number().default(5_000_000)
    .description('Maximum response body size in bytes for the HTTP tier.'),
  maxBodyChars: z.number().default(100_000)
    .description('Maximum decoded body length in characters.'),
  maxHtmlChars: z.number().default(400_000)
    .description('Maximum rendered HTML length in characters returned by the browser tier.'),
  minTextChars: z.number().default(300)
    .description('Visible text below this length counts as a JavaScript shell when SPA markers are present.'),
  userAgent: z.string().default(DEFAULT_USER_AGENT)
    .description("User-Agent for both tiers; empty keeps impit's impersonated identity and the browser's own."),
  ignoreHttpsErrors: z.boolean().default(false)
    .description('Ignore TLS certificate errors in the browser tier. Off by default; enabling weakens HTTPS verification.'),
  proxy: z.string().default('')
    .description('Explicit proxy URL; use http:// or socks5h:// (socks5h resolves DNS through the proxy for both tiers). Empty follows the process-wide DSH proxy policy (HTTP_PROXY, NO_PROXY).'),
  requestTimeoutMs: z.number().default(30_000)
    .description('Overall safety deadline for one fetch, in milliseconds; the tool call budget still applies.'),
  allowPrivateAddresses: z.boolean().default(false)
    .description('Allow loopback, private, link-local and reserved destinations. Off by default to prevent SSRF.'),
  maxBrowserConcurrency: z.number().default(2)
    .description('Maximum concurrent browser renders; extra fetches wait in FIFO order.'),
  browserIdleTimeoutMs: z.number().default(60_000)
    .description('Idle milliseconds before closing the shared browser connection; 0 disables idle reclaim.'),
  blockResourceTypes: z.array(z.string()).default([...DEFAULT_BLOCKED_RESOURCE_TYPES])
    .description('Playwright resource types to abort in the browser tier (for example image, font, media).'),
  cacheTtlMs: z.number().default(30_000)
    .description('In-memory cache lifetime for successful results, in milliseconds; 0 disables caching.'),
  maxCacheEntries: z.number().default(32)
    .description('Maximum number of cached successful results.'),
})

/** Node timers reduce larger delays to 1 ms. */
function assertTimeout(field, value) {
  if (!Number.isInteger(value) || value < 1 || value > 2_147_483_647) {
    throw new Error(`web-fetch-auto: ${field} must be an integer between 1 and 2147483647 ms`)
  }
}

/** A character limit must be a positive integer. */
function assertPositiveInteger(field, value) {
  if (!Number.isInteger(value) || value < 1) {
    throw new Error(`web-fetch-auto: ${field} must be a positive integer`)
  }
}

/**
 * Validate an explicit proxy URL; empty means follow the process-wide DSH
 * policy. Authenticated SOCKS URLs are rejected because Chromium's per-context
 * SOCKS proxy cannot carry a username and password.
 * @param {string} proxy - configured proxy URL, or an empty string.
 * @returns {void}
 */
export function validateProxy(proxy) {
  if (proxy === '') return
  if (!/^(https?|socks4|socks5|socks5h):\/\//i.test(proxy)) {
    throw new Error('web-fetch-auto: proxy must start with http://, https://, socks4:// or socks5:// (prefer socks5h://)')
  }
  let proxyUrl
  try {
    proxyUrl = new URL(proxy)
  } catch {
    throw new Error('web-fetch-auto: proxy must be a valid URL')
  }
  if (proxyUrl.hostname === '') {
    throw new Error('web-fetch-auto: proxy must include a host')
  }
  if ((proxyUrl.protocol === 'socks4:' || proxyUrl.protocol === 'socks5:' || proxyUrl.protocol === 'socks5h:')
    && (proxyUrl.username !== '' || proxyUrl.password !== '')) {
    throw new Error('web-fetch-auto: authenticated SOCKS proxies are not supported by the browser tier; use an http:// or https:// proxy')
  }
}

/**
 * Validate a resolved plugin config and throw with a user-facing message when
 * a value is semantically invalid.
 * @param {Config} config - row config with every default already applied.
 * @returns {void}
 */
export function validateConfig(config) {
  if (!BROWSER_MODES.includes(config.browser)) {
    throw new Error(`web-fetch-auto: browser must be one of ${BROWSER_MODES.join(', ')}`)
  }
  if (!WAIT_UNTIL.includes(config.waitUntil)) {
    throw new Error(`web-fetch-auto: waitUntil must be one of ${WAIT_UNTIL.join(', ')}`)
  }
  if (!CONNECT_MODES.includes(config.connectMode)) {
    throw new Error(`web-fetch-auto: connectMode must be one of ${CONNECT_MODES.join(', ')}`)
  }
  const cli = parsePlaywrightArgs(config.playwrightArgs)
  const configured = configuredEndpoint(config)
  if (cli.endpoint !== undefined && configured !== '' && configured !== cli.endpoint) {
    throw new Error('web-fetch-auto: browserEndpoint and the playwrightArgs endpoint disagree')
  }
  if (config.connectMode === 'cdp' && cli.endpointMode === 'endpoint') {
    throw new Error('web-fetch-auto: connectMode cdp conflicts with playwrightArgs --endpoint')
  }
  if (config.connectMode === 'endpoint' && cli.endpointMode === 'cdp') {
    throw new Error('web-fetch-auto: connectMode endpoint conflicts with playwrightArgs --cdp')
  }
  if (!Array.isArray(config.launchArgs) || config.launchArgs.some(item => typeof item !== 'string')) {
    throw new Error('web-fetch-auto: launchArgs must be an array of strings')
  }
  assertTimeout('browserTimeoutMs', config.browserTimeoutMs)
  assertTimeout('requestTimeoutMs', config.requestTimeoutMs)
  assertTimeout('connectTimeoutMs', config.connectTimeoutMs)
  if (config.connectOptions === null || typeof config.connectOptions !== 'object' || Array.isArray(config.connectOptions)) {
    throw new Error('web-fetch-auto: connectOptions must be an object')
  }
  if (config.launchOptions === null || typeof config.launchOptions !== 'object' || Array.isArray(config.launchOptions)) {
    throw new Error('web-fetch-auto: launchOptions must be an object')
  }
  if (config.launchOptions.args !== undefined
    && (!Array.isArray(config.launchOptions.args) || config.launchOptions.args.some(arg => typeof arg !== 'string'))) {
    throw new Error('web-fetch-auto: launchOptions.args must be an array of strings')
  }
  if (config.connectOptions.timeout !== undefined) {
    assertTimeout('connectOptions.timeout', config.connectOptions.timeout)
  }
  assertPositiveInteger('maxResponseBytes', config.maxResponseBytes)
  assertPositiveInteger('maxBodyChars', config.maxBodyChars)
  assertPositiveInteger('maxHtmlChars', config.maxHtmlChars)
  assertPositiveInteger('minTextChars', config.minTextChars)
  assertPositiveInteger('maxBrowserConcurrency', config.maxBrowserConcurrency)
  assertPositiveInteger('maxCacheEntries', config.maxCacheEntries)
  if (!Number.isInteger(config.browserIdleTimeoutMs) || config.browserIdleTimeoutMs < 0 || config.browserIdleTimeoutMs > 2_147_483_647) {
    throw new Error('web-fetch-auto: browserIdleTimeoutMs must be an integer between 0 and 2147483647 ms')
  }
  if (!Number.isInteger(config.cacheTtlMs) || config.cacheTtlMs < 0 || config.cacheTtlMs > 2_147_483_647) {
    throw new Error('web-fetch-auto: cacheTtlMs must be an integer between 0 and 2147483647 ms')
  }
  if (!Array.isArray(config.blockResourceTypes) || config.blockResourceTypes.some(item => typeof item !== 'string')) {
    throw new Error('web-fetch-auto: blockResourceTypes must be an array of strings')
  }
  validateProxy(config.proxy)
  if (configured !== '' && !/^(https?|wss?):\/\//i.test(configured)) {
    throw new Error('web-fetch-auto: browserEndpoint must start with http://, https://, ws:// or wss://')
  }
}

/**
 * Validate resolved config and register the provider. The registration is
 * fiber-scoped, so unloading this plugin returns fetch selection to the other
 * registered providers and closes the browser connection.
 *
 * @param {object} ctx - context whose `web` registry receives the provider.
 * @param {Config} config - row config with every default already applied.
 * @returns {void}
 */
export function apply(ctx, config) {
  validateConfig(config)
  const browser = new BrowserTier(ctx, config)
  ctx.web.registerFetchProvider(new AutoFetchProvider(ctx, config, browser))
  ctx.effect(function* () {
    yield () => browser.dispose()
  }, 'web-fetch-auto browser connection')
  registerSettingsRoute(ctx, { config, Config, validateConfig, validateProxy })
  ctx.logger.debug(`web-fetch-auto: registered fetch provider "${PROVIDER_ID}"`)
}
