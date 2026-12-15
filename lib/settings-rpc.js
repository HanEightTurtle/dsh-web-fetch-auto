/**
 * Host half of the plugin-page settings UI. The browser page reads the
 * effective row config and saves a validated candidate through the profile's
 * configEditor, so changing a field follows the normal Loader restart path.
 * @module dsh-web-fetch-auto/lib/settings-rpc
 */

import { isDeepStrictEqual } from 'node:util'
import { testProxyConnectivity } from './proxy-test.js'
import { BrowserTier } from './browser.js'

/** Same-origin RPC prefix used by the browser settings page. */
export const RPC_PATH = '/web-fetch-auto-rpc'

/** Profile row this bundle inserts. */
export const ENTRY_ID = 'web-fetch-auto'

const MAX_REQUEST_BYTES = 1024 * 1024
const ENDPOINT_PATTERN = /^[A-Za-z0-9_$.-]+$/

function log(ctx, level, message) {
  try {
    ctx?.logger?.[level]?.(message)
  } catch {
    /* logging must never break the route */
  }
}

function failure(code, message) {
  return { ok: false, error: { code, message, details: {} } }
}

function cloneJson(value) {
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value))
}

/** The endpoint name of a request path under {@link RPC_PATH}, else undefined. */
function endpointOf(rawUrl) {
  let pathname
  try {
    pathname = new URL(String(rawUrl), 'http://dsh.internal').pathname
  } catch {
    return undefined
  }
  if (!pathname.startsWith(`${RPC_PATH}/`)) return undefined
  const endpoint = pathname.slice(RPC_PATH.length + 1)
  return ENDPOINT_PATTERN.test(endpoint) ? endpoint : undefined
}

/** Read a JSON request body, bounded before the whole body is buffered. */
function readJson(req) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let size = 0
    let settled = false
    const fail = error => {
      if (settled) return
      settled = true
      reject(error)
    }
    req.on('data', chunk => {
      if (settled) return
      size += chunk.length
      if (size > MAX_REQUEST_BYTES) {
        const error = new Error('request body too large')
        error.code = 'BODY_TOO_LARGE'
        fail(error)
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      if (settled) return
      settled = true
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')))
      } catch (error) {
        reject(error)
      }
    })
    req.on('error', fail)
  })
}

/**
 * Direct HTTP route fallback for Hosts whose Connection RPC cannot reach
 * webServer. It keeps the same client-request/server-response envelope and
 * owner-only admission.
 */
function createDirectRoute(connection, handler) {
  return async (req, res) => {
    let admission
    try {
      admission = typeof connection.admit === 'function' ? connection.admit(req) : undefined
    } catch {
      res.writeHead(500)
      res.end('admission failed')
      return
    }
    if (admission !== undefined && admission !== null && 'rejection' in admission) {
      res.writeHead(admission.rejection)
      res.end(admission.rejection === 401 ? 'unauthorized' : 'forbidden')
      return
    }
    const peer = admission?.peer
    if (peer === undefined || peer === null || peer.principal?.kind !== 'owner') {
      res.writeHead(403)
      res.end('forbidden')
      return
    }
    const endpoint = endpointOf(req.url)
    if (req.method !== 'POST' || endpoint === undefined) {
      res.writeHead(404)
      res.end('not found')
      return
    }
    const mediaType = String(req.headers['content-type'] ?? '').split(';', 1)[0].trim().toLowerCase()
    if (mediaType !== 'application/json') {
      res.writeHead(415)
      res.end('content type must be application/json')
      return
    }
    let body
    try {
      body = await readJson(req)
    } catch (error) {
      if (error?.code === 'BODY_TOO_LARGE') {
        res.writeHead(413, { connection: 'close' })
        res.end()
        req.destroy()
        return
      }
      res.writeHead(400)
      res.end('body is not JSON')
      return
    }
    const rpcId = body !== null && typeof body === 'object' && typeof body.rpcId === 'string' ? body.rpcId : 'invalid-request'
    const respond = result => {
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
      res.end(JSON.stringify({ type: 'server-response', rpcId, result }))
    }
    if (body === null || typeof body !== 'object' || Array.isArray(body)
      || body.type !== 'client-request' || typeof body.rpcId !== 'string' || typeof body.method !== 'string') {
      respond(failure('gateway/bad-request', 'invalid client-request message'))
      return
    }
    if (body.method !== endpoint) {
      respond(failure('gateway/bad-request', `method ${JSON.stringify(body.method)} does not match endpoint ${JSON.stringify(endpoint)}`))
      return
    }
    try {
      respond(await handler(endpoint, body.payload, undefined, peer))
    } catch (error) {
      res.writeHead(500)
      res.end(`handler failure: ${String(error)}`)
    }
  }
}

/**
 * Register the same-origin settings endpoint used by the plugin page.
 * @param {object} ctx - plugin context.
 * @param {{ config: object, Config: Function, validateConfig: Function, validateProxy?: Function }} options - live config and validation helpers.
 */
export function registerSettingsRoute(ctx, options) {
  if (typeof ctx?.inject !== 'function') return
  const { config, Config, validateConfig, validateProxy } = options
  ctx.inject(['connection', 'webServer', 'configEditor'], scope => {
    const connection = scope.connection
    const webServer = scope.webServer
    const editor = scope.configEditor
    if (connection === undefined || connection === null
      || webServer === undefined || webServer === null || typeof webServer.register !== 'function'
      || editor === undefined || editor === null) {
      log(ctx, 'warn', 'web-fetch-auto: settings page unavailable (connection, webServer or configEditor missing)')
      return
    }
    const defaults = Config({})
    const findEntry = () => editor.entries().find(entry => entry.options.id === ENTRY_ID)

    const handler = async (endpoint, payload, _signal, peer) => {
      if (peer === undefined || peer === null || peer.principal?.kind !== 'owner') {
        return failure('forbidden', 'owner access required')
      }
      try {
        if (endpoint === 'load') {
          const entry = findEntry()
          const envEndpoint = (process.env.DSH_BROWSER_ENDPOINT ?? '').trim()
            || (process.env.DSH_BROWSER_CDP_ENDPOINT ?? '').trim()
          return {
            ok: true,
            value: {
              config: cloneJson(config),
              defaults: cloneJson(defaults),
              documentPath: editor.documentPath,
              entryFound: entry !== undefined,
              envEndpoint,
            },
          }
        }
        if (endpoint === 'testProxy') {
          if (payload === null || typeof payload !== 'object' || Array.isArray(payload)
            || typeof payload.proxy !== 'string') {
            return failure('bad-request', 'testProxy payload must carry a proxy string')
          }
          const proxy = payload.proxy.trim()
          if (proxy === '') return failure('bad-request', 'proxy is empty')
          try {
            if (typeof validateProxy === 'function') validateProxy(proxy)
            else validateConfig(Config({ ...config, proxy }))
          } catch (error) {
            return failure('bad-request', error instanceof Error ? error.message : String(error))
          }
          const timeoutMs = Math.min(Math.max(1000, Number(config.connectTimeoutMs) || 5000), 15000)
          const result = await testProxyConnectivity(proxy, { timeoutMs })
          return { ok: true, value: result }
        }
        if (endpoint === 'testBrowser') {
          if (payload === null || typeof payload !== 'object' || Array.isArray(payload)
            || payload.config === null || typeof payload.config !== 'object' || Array.isArray(payload.config)) {
            return failure('bad-request', 'testBrowser payload must carry a config object')
          }
          let candidate
          try {
            candidate = Config(payload.config)
            validateConfig(candidate)
          } catch (error) {
            return failure('bad-request', error instanceof Error ? error.message : String(error))
          }
          let tier
          try {
            tier = new BrowserTier(ctx, candidate)
            const value = await tier.probe()
            return { ok: true, value }
          } catch (error) {
            return { ok: true, value: { ok: false, message: error instanceof Error ? error.message : String(error) } }
          } finally {
            await tier?.dispose().catch(() => {})
          }
        }
        if (endpoint === 'save') {
          if (payload === null || typeof payload !== 'object' || Array.isArray(payload)
            || payload.config === null || typeof payload.config !== 'object' || Array.isArray(payload.config)) {
            return failure('bad-request', 'save payload must carry a config object')
          }
          const entry = findEntry()
          if (entry === undefined) return failure('no-entry', `profile entry "${ENTRY_ID}" is no longer available`)
          let parsed
          try {
            parsed = Config(payload.config)
            validateConfig(parsed)
          } catch (error) {
            return failure('bad-request', error instanceof Error ? error.message : String(error))
          }
          const row = editor.configuration().find(candidate => candidate.entry.options.id === ENTRY_ID)
          const inherited = row?.inherited ?? {}
          let base
          try {
            base = Config(inherited)
          } catch {
            base = Config({})
          }
          const next = { ...cloneJson(inherited) }
          for (const key of Object.keys(parsed)) {
            if (!isDeepStrictEqual(parsed[key], base[key])) next[key] = cloneJson(parsed[key])
          }
          await editor.edit(entry, () => next)
          return {
            ok: true,
            value: {
              config: cloneJson(parsed),
              documentPath: editor.documentPath,
            },
          }
        }
        return failure('gateway/bad-request', 'unknown method')
      } catch (error) {
        log(ctx, 'warn', `web-fetch-auto: settings request failed: ${error instanceof Error ? error.message : String(error)}`)
        return failure('internal', error instanceof Error ? error.message : String(error))
      }
    }

    if (typeof connection.rpc?.handle === 'function') {
      try {
        connection.rpc.handle(RPC_PATH, handler)
        return
      } catch (error) {
        log(ctx, 'warn', `web-fetch-auto: Connection RPC channel unavailable (${error instanceof Error ? error.message : String(error)}); using the direct settings route`)
      }
    }
    try {
      const route = { kind: 'prefix', path: RPC_PATH, handler: createDirectRoute(connection, handler) }
      if (typeof scope.effect === 'function') {
        scope.effect(() => webServer.register(route), 'web-fetch-auto: settings route')
      } else {
        webServer.register(route)
      }
    } catch (error) {
      log(ctx, 'warn', `web-fetch-auto: settings route unavailable: ${error instanceof Error ? error.message : String(error)}`)
    }
  })
}
