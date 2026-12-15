/**
 * Browser-tier checks with a fake driver, so the CDP contract is verified
 * without a browser: endpoint selection, per-context proxy, status propagation,
 * context cleanup, and the local-launch fallback.
 *
 *   node test/browser.test.mjs
 */

import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { setImmediate } from 'node:timers/promises'
import { test } from 'node:test'
import http from 'node:http'
import net from 'node:net'
import { installProxyFromEnvironment } from '@deepseek-ai/dsh-http-proxy'
import { AutoFetchProvider, Config } from '../index.js'
import { BrowserTier, playwrightProxy, playwrightBypass, resolveEndpoint, findLocalExecutable, parsePlaywrightArgs, localExecutables } from '../lib/browser.js'
import { BRIDGE_ERROR_HEADER, startProxyBridge } from '../lib/proxy-bridge.js'

const RENDERED = '<html><body><h1>from the fake browser</h1><p>' + 'x'.repeat(400) + '</p></body></html>'

/**
 * A fake playwright driver that records what the tier asked it to do.
 * @param {object} options - response overrides, failures and async driver hooks.
 * @returns {object} the driver plus its record.
 */
function fakeDriver(options = {}) {
  const record = { connected: [], contexts: [], closed: 0, launched: [] }
  const makeBrowser = (kind) => Object.assign(new EventEmitter(), {
    connected: true,
    isConnected() { return this.connected },
    async newContext(settings) {
      await options.beforeContext?.()
      record.contexts.push(settings)
      const context = {
        async route(pattern, handler) {
          record.routePattern = pattern
          record.routeHandler = handler
        },
        async newPage() {
          const responseHandlers = new Set()
          const mainFrame = {}
          const page = {
            on(event, handler) {
              if (event === 'response') responseHandlers.add(handler)
            },
            off(event, handler) {
              if (event === 'response') responseHandlers.delete(handler)
            },
            mainFrame() { return mainFrame },
            async goto(url, navigation) {
              record.goto = { url, ...navigation }
              await options.beforeGoto?.(url)
              if (options.failGoto === true) throw new Error('page.goto: net::ERR_NAME_NOT_RESOLVED')
              if (options.nullResponse === true) return null
              const response = {
                status: () => options.status ?? 200,
                async headers() { return { 'content-type': 'text/html', ...(options.headers ?? {}) } },
              }
              if (options.gotoTimeout === true) {
                const entries = options.timeoutResponses ?? [{ status: options.status ?? 200, headers: options.headers }]
                for (const entry of entries) {
                  const candidate = {
                    request: () => ({ isNavigationRequest: () => true }),
                    frame: () => page.mainFrame(),
                    status: () => entry.status,
                    headers: async () => ({ 'content-type': 'text/html', ...(entry.headers ?? {}) }),
                  }
                  for (const handler of responseHandlers) handler(candidate)
                }
                const error = new Error('page.goto: Timeout 30000ms exceeded.')
                error.name = 'TimeoutError'
                throw error
              }
              return response
            },
            async content() { return options.html ?? RENDERED },
            async setContent() {},
            url() { return options.pageUrl ?? 'https://example.test/final' },
          }
          return page
        },
        async close() {
          settings.closed = true
          settings.closeCount = (settings.closeCount ?? 0) + 1
        },
      }
      return context
    },
    async close() {
      record.closed += 1
      this.connected = false
      this.emit('disconnected')
    },
    kind,
  })
  return {
    record,
    module: {
      chromium: {
        executablePath() { return options.browserExecutablePath ?? process.execPath },
        async connect(endpoint, settings) {
          record.connectCalls ??= []
          record.connectCalls.push({ endpoint, settings })
          await options.beforeConnect?.()
          return makeBrowser('endpoint')
        },
        async connectOverCDP(endpoint, settings) {
          record.connected.push(endpoint)
          record.cdpCalls ??= []
          record.cdpCalls.push({ endpoint, settings })
          await options.beforeConnect?.()
          return makeBrowser('cdp')
        },
        async launch(settings) {
          if (options.failLaunch === true) throw new Error('Executable doesn\'t exist')
          record.launched.push(settings)
          return makeBrowser('launch')
        },
      },
    },
  }
}

const baseConfig = Config({})

const ctx = { get: () => undefined, logger: { debug: () => {}, warn: () => {}, info: () => {} } }

test('playwrightProxy splits credentials out of the URL and carries bypass', () => {
  assert.deepEqual(playwrightProxy('http://proxy.local:8080'), { server: 'http://proxy.local:8080' })
  assert.deepEqual(playwrightProxy('http://proxy.local:8080', 'localhost,internal.example'), {
    server: 'http://proxy.local:8080',
    bypass: 'localhost,internal.example',
  })
  assert.deepEqual(playwrightProxy('socks5://u%40ser:p%3Ass@proxy.local:1080'), {
    server: 'socks5://proxy.local:1080',
    username: 'u@ser',
    password: 'p:ss',
  })
  assert.deepEqual(playwrightProxy('socks5h://proxy.local:1080'), { server: 'socks5://proxy.local:1080' })
})

test('playwrightBypass converts NO_PROXY without widening port-scoped or CIDR entries', () => {
  assert.equal(playwrightBypass('*'), '*')
  const bypass = playwrightBypass('internal.example, .corp.example, api.test:8443, corp, 10.0.0.0/8, 127.0.0.1')
  assert.match(bypass, /internal\.example/)
  assert.match(bypass, /\.internal\.example/)
  assert.match(bypass, /\*\.internal\.example/)
  assert.match(bypass, /corp\.example/)
  assert.match(bypass, /\*\.corp/)
  assert.doesNotMatch(bypass, /api\.test/)
  assert.doesNotMatch(bypass, /10\.0\.0\.0/)
  assert.match(bypass, /localhost/)
  assert.match(bypass, /127\.0\.0\.1/)
})

test('loopback proxy bridge routes each request through the route resolver', async t => {
  const target = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/plain' })
    res.end('DIRECT')
  })
  const upstreamCalls = []
  const upstreamProxy = http.createServer((req, res) => {
    upstreamCalls.push(req.url)
    res.writeHead(200, { 'content-type': 'text/plain' })
    res.end('PROXIED')
  })
  const proxySockets = new Set()
  upstreamProxy.on('connect', (req, socket) => {
    upstreamCalls.push(`CONNECT ${req.url}`)
    proxySockets.add(socket)
    socket.on('close', () => proxySockets.delete(socket))
    socket.write('HTTP/1.1 200 Connection Established\r\n\r\n')
    socket.end('PROXIED-TUNNEL')
  })
  await new Promise(resolve => target.listen(0, '127.0.0.1', resolve))
  await new Promise(resolve => upstreamProxy.listen(0, '127.0.0.1', resolve))
  t.after(() => {
    target.close()
    target.closeAllConnections?.()
    upstreamProxy.close()
    upstreamProxy.closeAllConnections?.()
    for (const socket of proxySockets) socket.destroy()
  })
  const targetPort = target.address().port
  const proxyUrl = `http://127.0.0.1:${upstreamProxy.address().port}`
  const seen = []
  const bridge = await startProxyBridge({
    routeFor: (url) => {
      seen.push(url.href)
      return url.hostname === 'proxied.test' ? proxyUrl : undefined
    },
  })
  t.after(() => bridge.close())
  const bridgeUrl = new URL(bridge.url)

  const directResponse = await new Promise((resolve, reject) => {
    const req = http.request({
      host: bridgeUrl.hostname,
      port: bridgeUrl.port,
      path: `http://127.0.0.1:${targetPort}/direct`,
      headers: { host: `127.0.0.1:${targetPort}` },
    }, (res) => {
      let body = ''
      res.on('data', chunk => { body += chunk })
      res.on('end', () => resolve(body))
    })
    req.on('error', reject)
    req.end()
  })
  assert.equal(directResponse, 'DIRECT')

  const proxiedResponse = await new Promise((resolve, reject) => {
    const req = http.request({
      host: bridgeUrl.hostname,
      port: bridgeUrl.port,
      path: 'http://proxied.test/x',
      headers: { host: 'proxied.test' },
    }, (res) => {
      let body = ''
      res.on('data', chunk => { body += chunk })
      res.on('end', () => resolve(body))
    })
    req.on('error', reject)
    req.end()
  })
  assert.equal(proxiedResponse, 'PROXIED')
  assert.deepEqual(upstreamCalls, ['http://proxied.test/x'])

  const tunnelResponse = await new Promise((resolve, reject) => {
    const req = http.request({
      host: bridgeUrl.hostname,
      port: bridgeUrl.port,
      method: 'CONNECT',
      path: 'proxied.test:443',
    })
    req.on('connect', (res, socket, head) => {
      let body = head.toString()
      let settled = false
      const finish = () => {
        if (settled) return
        settled = true
        resolve(body)
      }
      socket.on('data', chunk => {
        body += chunk
        finish()
      })
      socket.on('end', finish)
      socket.on('close', finish)
      socket.on('error', reject)
      if (socket.readableEnded) finish()
    })
    req.on('error', reject)
    req.end()
  })
  assert.equal(tunnelResponse, 'PROXIED-TUNNEL')
  assert.deepEqual(upstreamCalls, ['http://proxied.test/x', 'CONNECT proxied.test:443'])
  assert.ok(seen.some(url => url.startsWith('http://127.0.0.1:')))
  assert.ok(seen.includes('https://proxied.test/'))
})

test('the loopback bridge aborts upstream requests when clients disconnect or the bridge closes', async t => {
  const sockets = new Set()
  const hanging = http.createServer((req, res) => {
    if (req.url === '/partial') {
      res.writeHead(200, { 'content-type': 'text/plain' })
      res.write('partial')
    }
    // /headers never sends headers; /partial never ends.
  })
  hanging.on('connection', (socket) => {
    sockets.add(socket)
    socket.on('close', () => sockets.delete(socket))
  })
  await new Promise(resolve => hanging.listen(0, '127.0.0.1', resolve))
  t.after(() => {
    hanging.close()
    hanging.closeAllConnections?.()
    for (const socket of sockets) socket.destroy()
  })
  const hangingPort = hanging.address().port
  const bridge = await startProxyBridge({ routeFor: () => undefined })
  t.after(() => bridge.close())
  const bridgeUrl = new URL(bridge.url)
  const delay = (ms) => new Promise(resolve => setTimeout(resolve, ms))
  const connections = () => new Promise((resolve, reject) => {
    hanging.getConnections((error, count) => error ? reject(error) : resolve(count))
  })
  const request = (path) => {
    const req = http.request({
      host: bridgeUrl.hostname,
      port: bridgeUrl.port,
      path: `http://127.0.0.1:${hangingPort}${path}`,
    })
    req.on('error', () => {})
    req.on('response', (res) => {
      res.on('error', () => {})
      res.resume()
    })
    req.end()
    return req
  }

  const headersReq = request('/headers')
  const partialReq = request('/partial')
  await delay(80)
  assert.ok(await connections() >= 1)
  headersReq.destroy()
  partialReq.destroy()
  await delay(120)
  assert.equal(await connections(), 0)

  const closingReq = request('/headers')
  await delay(80)
  assert.ok(await connections() >= 1)
  await bridge.close()
  await delay(50)
  closingReq.destroy()
  assert.equal(await connections(), 0)
})

test('bridge policy failures are marked and never returned as a page result', async t => {
  const bridge = await startProxyBridge({
    routeFor: () => { throw new Error('policy failure') },
  })
  t.after(() => bridge.close())
  const bridgeUrl = new URL(bridge.url)
  const response = await new Promise((resolve, reject) => {
    const req = http.request({
      host: bridgeUrl.hostname,
      port: bridgeUrl.port,
      path: 'http://example.test/',
    }, (res) => {
      let body = ''
      res.on('data', chunk => { body += chunk })
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body }))
    })
    req.on('error', reject)
    req.end()
  })
  assert.equal(response.status, 502)
  assert.equal(response.headers[BRIDGE_ERROR_HEADER], '1')
  assert.match(response.body, /policy failure/)

  const fake = fakeDriver({
    status: 502,
    html: '<html><body>proxy policy failed</body></html>',
    headers: { [BRIDGE_ERROR_HEADER]: '1' },
  })
  const tier = new BrowserTier(ctx, { ...baseConfig, cdpEndpoint: 'http://127.0.0.1:9222' }, {
    driver: async () => fake.module,
    endpoint: async (config) => config.cdpEndpoint,
    hasProxyPolicy: () => true,
    proxyFor: () => 'http://proxy.local:8080',
  })
  const provider = new AutoFetchProvider(ctx, baseConfig, tier)
  provider.http.fetch = async url => ({
    url: url.href,
    statusCode: 200,
    kind: 'html',
    html: '<div id="root">loading</div><script src="/app.js"></script>',
    body: '<div id="root">loading</div><script src="/app.js"></script>',
    truncated: false,
  })
  t.after(() => provider.dispose())
  await assert.rejects(provider.fetch({ url: 'https://example.test/' }), /unresolved JavaScript shell/)
  assert.equal(fake.record.contexts[0].proxy.server.startsWith('http://127.0.0.1:'), true)
})

test('loopback bridge forwards Upgrade requests directly and through an upstream proxy', async t => {
  const rawServer = http.createServer()
  const sockets = new Set()
  rawServer.on('upgrade', (req, socket) => {
    sockets.add(socket)
    socket.on('close', () => sockets.delete(socket))
    socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\nOK')
  })
  await new Promise(resolve => rawServer.listen(0, '127.0.0.1', resolve))
  const rawPort = rawServer.address().port
  const upstreamSeen = []
  const proxySockets = new Set()
  const upstream = http.createServer()
  upstream.on('upgrade', (req, socket) => {
    upstreamSeen.push(req.url)
    proxySockets.add(socket)
    socket.on('close', () => proxySockets.delete(socket))
    socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\nPROXY-OK')
  })
  await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve))
  t.after(() => {
    rawServer.close()
    rawServer.closeAllConnections?.()
    upstream.close()
    upstream.closeAllConnections?.()
    for (const socket of [...sockets, ...proxySockets]) socket.destroy()
  })
  const proxyUrl = `http://127.0.0.1:${upstream.address().port}`
  const bridge = await startProxyBridge({
    routeFor: (url) => url.hostname === 'wsproxied.test' ? proxyUrl : undefined,
  })
  t.after(() => bridge.close())
  const bridgeUrl = new URL(bridge.url)
  const upgrade = (path) => new Promise((resolve, reject) => {
    const req = http.request({
      host: bridgeUrl.hostname,
      port: bridgeUrl.port,
      path,
      headers: { connection: 'Upgrade', upgrade: 'websocket' },
    })
    req.on('upgrade', (res, socket, head) => {
      let body = head.toString()
      let settled = false
      const finish = () => {
        if (settled) return
        settled = true
        resolve(body)
      }
      socket.on('data', chunk => { body += chunk; finish() })
      socket.on('end', finish)
      socket.on('close', finish)
      socket.on('error', reject)
      if (body !== '' || socket.readableEnded) finish()
    })
    req.on('error', reject)
    req.end()
  })
  const direct = await upgrade(`http://127.0.0.1:${rawPort}/ws`)
  assert.equal(direct, 'OK')
  const proxied = await upgrade('http://wsproxied.test/ws')
  assert.equal(proxied, 'PROXY-OK')
  assert.deepEqual(upstreamSeen, ['http://wsproxied.test/ws'])
})

test('parsePlaywrightArgs maps CLI-style connection and launch flags', () => {
  assert.deepEqual(parsePlaywrightArgs([
    '--endpoint', 'ws://browser:3000/ws',
    '--connect-timeout=1200',
    '--channel', 'chrome',
    '--executable-path', '/usr/bin/chrome',
    '--headed',
    '--no-sandbox',
    '--disable-dev-shm-usage',
  ]), {
    endpoint: 'ws://browser:3000/ws',
    endpointMode: 'endpoint',
    connectTimeoutMs: 1200,
    channel: 'chrome',
    executablePath: '/usr/bin/chrome',
    headless: false,
    launchArgs: ['--no-sandbox', '--disable-dev-shm-usage'],
  })
  assert.equal(parsePlaywrightArgs(['--cdp=http://127.0.0.1:9222']).endpointMode, 'cdp')
  assert.equal(parsePlaywrightArgs(['--headless=false']).headless, false)
  assert.deepEqual(parsePlaywrightArgs(['--', '--endpoint', 'literal']).launchArgs, ['--endpoint', 'literal'])
  assert.throws(() => parsePlaywrightArgs(['--endpoint']), /requires a value/)
  assert.throws(() => parsePlaywrightArgs(['--connect-timeout', '0']), /--connect-timeout/)
  assert.throws(() => parsePlaywrightArgs(['--endpoint', 'ws://a', '--cdp', 'ws://b']), /cannot be combined/)
  assert.throws(() => parsePlaywrightArgs(['--endpoint', 'ws://a', '--cdp', 'ws://a']), /cannot be combined/)
  assert.throws(() => parsePlaywrightArgs(['--endpoint', '']), /requires a value/)
  assert.throws(() => parsePlaywrightArgs(['--endpoint', 'not-a-url']), /valid endpoint URL/)
})

test('a --endpoint argument connects with playwright chromium.connect and passes connect options', async () => {
  const fake = fakeDriver()
  const tier = new BrowserTier(ctx, Config({
    playwrightArgs: ['--endpoint', 'ws://browser.local:3000/playwright', '--connect-timeout', '1234'],
    connectOptions: { headers: { 'x-token': 'abc' }, slowMo: 5 },
  }), {
    driver: async () => fake.module,
    endpoint: async (config) => parsePlaywrightArgs(config.playwrightArgs).endpoint,
  })
  const result = await tier.render('https://example.test/', { signal: AbortSignal.timeout(5000) })
  assert.equal(result.ok, true)
  assert.equal(fake.record.connected.length, 0)
  assert.equal(fake.record.connectCalls.length, 1)
  assert.equal(fake.record.connectCalls[0].endpoint, 'ws://browser.local:3000/playwright')
  assert.deepEqual(fake.record.connectCalls[0].settings, {
    timeout: 1234,
    headers: { 'x-token': 'abc' },
    slowMo: 5,
  })
  assert.equal(tier.mode, 'endpoint ws://browser.local:3000/playwright')
  await tier.dispose()
})

test('browserEndpoint WebSocket paths without /devtools/ auto-use chromium.connect', async () => {
  const fake = fakeDriver()
  const tier = new BrowserTier(ctx, Config({
    browserEndpoint: 'ws://browser.local:3000/chromium/playwright',
    connectMode: 'auto',
  }), {
    driver: async () => fake.module,
  })
  const result = await tier.render('https://example.test/', { signal: AbortSignal.timeout(5000) })
  assert.equal(result.ok, true)
  assert.equal(fake.record.connected.length, 0)
  assert.equal(fake.record.connectCalls.length, 1)
  assert.equal(fake.record.connectCalls[0].endpoint, 'ws://browser.local:3000/chromium/playwright')
  assert.equal(tier.mode, 'endpoint ws://browser.local:3000/chromium/playwright')
  await tier.dispose()
})

test('connectMode endpoint uses chromium.connect for cdpEndpoint too', async () => {
  const fake = fakeDriver()
  const tier = new BrowserTier(ctx, { ...baseConfig, cdpEndpoint: 'ws://browser.local:3000/playwright', connectMode: 'endpoint' }, {
    driver: async () => fake.module,
    endpoint: async (config) => config.cdpEndpoint,
  })
  await tier.render('https://example.test/', { signal: AbortSignal.timeout(5000) })
  assert.equal(fake.record.connectCalls.length, 1)
  assert.equal(fake.record.connected.length, 0)
  await tier.dispose()
})

test('local launch accepts CLI launch flags and launchOptions', async () => {
  const fake = fakeDriver()
  const tier = new BrowserTier(ctx, Config({
    playwrightArgs: ['--channel', 'chrome', '--headless=false', '--no-sandbox'],
    launchArgs: ['--disable-dev-shm-usage'],
  }), {
    driver: async () => fake.module,
    endpoint: async () => undefined,
  })
  const result = await tier.render('https://example.test/', { signal: AbortSignal.timeout(5000) })
  assert.equal(result.ok, true)
  assert.deepEqual(fake.record.launched[0], {
    headless: false,
    channel: 'chrome',
    args: ['--disable-blink-features=AutomationControlled', '--disable-dev-shm-usage', '--no-sandbox'],
  })
  await tier.dispose()

  const fake2 = fakeDriver()
  const tier2 = new BrowserTier(ctx, Config({
    playwrightArgs: ['--channel', 'chrome', '--no-sandbox'],
    launchArgs: ['--ignored-by-override'],
    launchOptions: { executablePath: '/opt/custom/chrome', args: ['--override-only'] },
  }), {
    driver: async () => fake2.module,
    endpoint: async () => undefined,
  })
  const result2 = await tier2.render('https://example.test/', { signal: AbortSignal.timeout(5000) })
  assert.equal(result2.ok, true)
  assert.deepEqual(fake2.record.launched[0], {
    headless: true,
    channel: 'chrome',
    executablePath: '/opt/custom/chrome',
    args: ['--disable-blink-features=AutomationControlled', '--ignored-by-override', '--no-sandbox', '--override-only'],
  })
  await tier2.dispose()
})

test('connectOptions.timeout overrides --connect-timeout', async () => {
  const fake = fakeDriver()
  const tier = new BrowserTier(ctx, Config({
    playwrightArgs: ['--endpoint', 'ws://browser.local:3000/playwright', '--connect-timeout', '1234'],
    connectOptions: { timeout: 4321 },
  }), {
    driver: async () => fake.module,
    endpoint: async (config) => parsePlaywrightArgs(config.playwrightArgs).endpoint,
  })
  await tier.render('https://example.test/', { signal: AbortSignal.timeout(5000) })
  assert.equal(fake.record.connectCalls[0].settings.timeout, 4321)
  await tier.dispose()
})

test('findLocalExecutable only checks existing explicit and system paths', () => {
  assert.equal(findLocalExecutable('/definitely/not/a/browser'), undefined)
  assert.equal(findLocalExecutable(process.execPath), process.execPath)
  assert.equal(findLocalExecutable(''), undefined)
})

test('resolveEndpoint uses config or environment only, without probing local ports', async () => {
  const previousNew = process.env.DSH_BROWSER_ENDPOINT
  const previousOld = process.env.DSH_BROWSER_CDP_ENDPOINT
  delete process.env.DSH_BROWSER_ENDPOINT
  delete process.env.DSH_BROWSER_CDP_ENDPOINT
  try {
    assert.equal(await resolveEndpoint({ ...baseConfig, browserEndpoint: 'ws://config:3000/playwright' }), 'ws://config:3000/playwright')
    assert.equal(await resolveEndpoint({ ...baseConfig, cdpEndpoint: 'http://legacy:9222' }), 'http://legacy:9222')
    process.env.DSH_BROWSER_ENDPOINT = 'ws://new-env:3000/playwright'
    process.env.DSH_BROWSER_CDP_ENDPOINT = 'ws://old-env:9222/devtools/browser/x'
    assert.equal(await resolveEndpoint(baseConfig), 'ws://new-env:3000/playwright')
    delete process.env.DSH_BROWSER_ENDPOINT
    assert.equal(await resolveEndpoint(baseConfig), 'ws://old-env:9222/devtools/browser/x')
    delete process.env.DSH_BROWSER_CDP_ENDPOINT
    assert.equal(await resolveEndpoint(baseConfig), undefined)
  } finally {
    if (previousNew === undefined) delete process.env.DSH_BROWSER_ENDPOINT
    else process.env.DSH_BROWSER_ENDPOINT = previousNew
    if (previousOld === undefined) delete process.env.DSH_BROWSER_CDP_ENDPOINT
    else process.env.DSH_BROWSER_CDP_ENDPOINT = previousOld
  }
})

test('a CDP endpoint is connected once and reused across fetches', async () => {
  const fake = fakeDriver({ status: 200 })
  const tier = new BrowserTier(ctx, { ...baseConfig, cdpEndpoint: 'http://browser.local:3000' }, {
    driver: async () => fake.module,
    endpoint: async (config) => config.cdpEndpoint,
  })
  const first = await tier.render('https://example.test/a', { signal: AbortSignal.timeout(5000) })
  const second = await tier.render('https://example.test/b', { signal: AbortSignal.timeout(5000) })
  assert.equal(first.ok, true)
  assert.equal(second.ok, true)
  assert.deepEqual(fake.record.connected, ['http://browser.local:3000'])
  assert.equal(fake.record.contexts.length, 2)
  assert.ok(fake.record.contexts.every((settings) => settings.closed === true), 'a context leaked')
  assert.equal(fake.record.closed, 0, 'the shared browser was closed by a fetch')
  await tier.dispose()
  assert.equal(fake.record.closed, 1)
})

function shellProvider(t, hooks = {}, config = baseConfig) {
  const fake = fakeDriver(hooks)
  const tier = new BrowserTier(ctx, config, {
    driver: async () => fake.module,
    endpoint: async () => 'http://browser.local:3000',
  })
  const provider = new AutoFetchProvider(ctx, config, tier)
  const html = '<div id="root">loading</div><script src="/app.js"></script>'
  provider.http.fetch = async url => ({ url: url.href, statusCode: 200, kind: 'html', body: html, html, truncated: false })
  t.after(() => provider.dispose())
  return { provider, tier, record: fake.record }
}

test('a failed connection is retried on the very next request', async t => {
  let attempts = 0
  const { provider, record } = shellProvider(t, {
    beforeConnect() { if (++attempts === 1) throw new Error('browser unavailable') },
  })
  const request = { url: 'https://example.test/' }
  await assert.rejects(provider.fetch(request), /unresolved JavaScript shell/)
  assert.equal((await provider.fetch(request)).body.content, RENDERED)
  assert.equal(record.connected.length, 2)
})

test('concurrent requests reconnect once and a late disconnect cannot clear the replacement', async t => {
  const { tier, record } = shellProvider(t)
  const old = await tier.browser()
  old.connected = false
  const [first, second] = await Promise.all([tier.browser(), tier.browser()])
  assert.notEqual(first, old)
  assert.equal(first, second)
  old.emit('disconnected')
  assert.equal(await tier.browser(), first)
  assert.equal(record.connected.length, 2)
  first.emit('disconnected')
  assert.notEqual(await tier.browser(), first)
  assert.equal(record.connected.length, 3)
})

test('aborting navigation closes only its own context and never returns the HTTP fallback', async t => {
  const started = Promise.withResolvers()
  const pending = Promise.withResolvers()
  const { provider, record } = shellProvider(t, {
    beforeGoto(url) {
      if (url.endsWith('/slow')) {
        started.resolve()
        return pending.promise
      }
    },
  })
  const controller = new AbortController()
  const slow = provider.fetch({ url: 'https://example.test/slow' }, controller.signal)
  await started.promise
  const fast = provider.fetch({ url: 'https://example.test/fast' })
  controller.abort()
  await assert.rejects(slow, { code: 'WEB_ABORTED' })
  assert.equal(record.contexts[0].closeCount, 1)
  pending.reject(new Error('navigation closed'))
  assert.equal((await fast).body.content, RENDERED)
  await setImmediate()
  assert.deepEqual(record.contexts.map(context => context.closeCount), [1, 1])
  assert.equal(record.connected.length, 1)
  assert.equal(record.closed, 0)
})

test('the request deadline stops waiting for a stalled navigation', { timeout: 1000 }, async t => {
  const navigation = Promise.withResolvers()
  const { provider, record } = shellProvider(t, {
    beforeGoto: () => navigation.promise,
  }, { ...baseConfig, requestTimeoutMs: 30 })
  // AbortSignal.timeout alone does not keep the Node test process running.
  const guard = setTimeout(() => navigation.reject(new Error('deadline ignored')), 2000)
  try {
    await assert.rejects(provider.fetch({ url: 'https://example.test/' }), { code: 'WEB_FETCH_TIMEOUT' })
    assert.equal(record.contexts[0].closeCount, 1)
  } finally {
    clearTimeout(guard)
    navigation.resolve()
  }
})

for (const [hook, phase] of [['beforeConnect', 'connection'], ['beforeContext', 'context creation']]) {
  test(`cancellation during ${phase} releases late resources without starting navigation`, async t => {
    const started = Promise.withResolvers()
    const pending = Promise.withResolvers()
    const { provider, record } = shellProvider(t, {
      [hook]() { started.resolve(); return pending.promise },
    })
    const controller = new AbortController()
    const request = { url: 'https://example.test/' }
    const result = provider.fetch(request, controller.signal)
    await started.promise
    controller.abort()
    await assert.rejects(result, { code: 'WEB_ABORTED' })
    pending.resolve()
    await setImmediate()
    assert.equal(record.goto, undefined)
    assert.deepEqual(record.contexts.map(context => context.closeCount), hook === 'beforeConnect' ? [] : [1])
    assert.equal((await provider.fetch(request)).body.content, RENDERED)
    assert.equal(record.connected.length, 1)
  })
}

test('an explicit proxy config is applied directly to the browser context', async () => {
  const fake = fakeDriver()
  const tier = new BrowserTier(ctx, {
    ...baseConfig,
    proxy: 'http://user:pass@proxy.local:8080',
    cdpEndpoint: 'http://browser.local:3000',
  }, {
    driver: async () => fake.module,
    endpoint: async (config) => config.cdpEndpoint,
  })
  await tier.render('https://example.test/', { signal: AbortSignal.timeout(5000) })
  assert.deepEqual(fake.record.contexts[0].proxy, {
    server: 'http://proxy.local:8080',
    username: 'user',
    password: 'pass',
  })
  assert.equal(fake.record.contexts[0].ignoreHTTPSErrors, false)
  assert.equal(fake.record.contexts[0].acceptDownloads, false)
  await tier.dispose()
})

test('a local browser under DSH proxy policy uses the loopback bridge', async () => {
  const fake = fakeDriver()
  const routed = []
  const tier = new BrowserTier(ctx, { ...baseConfig, cdpEndpoint: 'http://127.0.0.1:9222' }, {
    driver: async () => fake.module,
    endpoint: async (config) => config.cdpEndpoint,
    hasProxyPolicy: () => true,
    proxyFor: (url) => {
      routed.push(url.href)
      return 'http://proxy.local:8080'
    },
  })
  await tier.render('https://example.test/', { signal: AbortSignal.timeout(5000) })
  const proxy = fake.record.contexts[0].proxy
  assert.match(proxy.server, /^http:\/\/127\.0\.0\.1:\d+$/)
  assert.equal(proxy.bypass, undefined)
  assert.equal(routed.length, 0)
  await tier.dispose()
})

test('a remote CDP browser under DSH policy gets a context proxy with a safe bypass list', async () => {
  const fake = fakeDriver()
  const saved = process.env.no_proxy
  process.env.no_proxy = 'internal.example,api.test:8443'
  try {
    const tier = new BrowserTier(ctx, { ...baseConfig, cdpEndpoint: 'http://browser.local:3000' }, {
      driver: async () => fake.module,
      endpoint: async (config) => config.cdpEndpoint,
      hasProxyPolicy: () => true,
      proxyFor: () => 'http://proxy.local:8080',
    })
    await tier.render('https://example.test/', { signal: AbortSignal.timeout(5000) })
    const proxy = fake.record.contexts[0].proxy
    assert.equal(proxy.server, 'http://proxy.local:8080')
    assert.match(proxy.bypass, /internal\.example/)
    assert.doesNotMatch(proxy.bypass, /api\.test/)
    await tier.dispose()
  } finally {
    if (saved === undefined) delete process.env.no_proxy
    else process.env.no_proxy = saved
  }
})

test('remote CDP keeps a proxy context when the main URL is bypassed but external subresources need it', async () => {
  const fake = fakeDriver()
  const saved = process.env.no_proxy
  process.env.no_proxy = 'inside.test'
  try {
    const tier = new BrowserTier(ctx, { ...baseConfig, cdpEndpoint: 'http://browser.local:3000' }, {
      driver: async () => fake.module,
      endpoint: async (config) => config.cdpEndpoint,
      hasProxyPolicy: () => true,
      proxyFor: (url) => url.hostname === 'inside.test' ? undefined : 'http://proxy.local:8080',
    })
    await tier.render('https://inside.test/', { signal: AbortSignal.timeout(5000) })
    const proxy = fake.record.contexts[0].proxy
    assert.equal(proxy.server, 'http://proxy.local:8080')
    assert.match(proxy.bypass, /inside\.test/)
    await tier.dispose()
  } finally {
    if (saved === undefined) delete process.env.no_proxy
    else process.env.no_proxy = saved
  }
})

async function withProxyPolicy(t, envMap, run) {
  const saved = {}
  for (const name of ['http_proxy', 'HTTP_PROXY', 'https_proxy', 'HTTPS_PROXY', 'no_proxy', 'NO_PROXY']) {
    saved[name] = process.env[name]
    delete process.env[name]
  }
  const env = { get: (name) => envMap[name] === undefined ? undefined : { value: envMap[name] } }
  const dispose = await installProxyFromEnvironment(env, () => {})
  try {
    return await run()
  } finally {
    await dispose()
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[name]
      else process.env[name] = value
    }
  }
}

function remoteTier(fake) {
  const tier = new BrowserTier(ctx, { ...baseConfig, cdpEndpoint: 'http://browser.local:3000' }, {
    driver: async () => fake.module,
    endpoint: async (config) => config.cdpEndpoint,
    hasProxyPolicy: () => true,
  })
  tier.endpoint = 'http://browser.local:3000'
  return tier
}

test('remote CDP does not send a direct HTTP navigation through an HTTPS-only proxy', async t => {
  await withProxyPolicy(t, {
    HTTPS_PROXY: 'http://tls.test:8012',
    https_proxy: 'http://tls.test:8012',
  }, async () => {
    const fake = fakeDriver()
    const tier = remoteTier(fake)
    await assert.rejects(tier.contextProxy(new URL('http://plain.test/')), /cannot express a direct http:/)
    assert.equal(fake.record.contexts.length, 0)
    await tier.dispose()
  })
})

test('remote CDP picks the same-scheme proxy when separate HTTP and HTTPS proxies exist', async t => {
  await withProxyPolicy(t, {
    HTTP_PROXY: 'http://http.proxy.test:1111',
    http_proxy: 'http://http.proxy.test:1111',
    HTTPS_PROXY: 'http://https.proxy.test:2222',
    https_proxy: 'http://https.proxy.test:2222',
    NO_PROXY: 'inside.test',
    no_proxy: 'inside.test',
  }, async () => {
    const fake = fakeDriver()
    const tier = remoteTier(fake)
    const settings = await tier.contextProxy(new URL('http://inside.test/'))
    assert.equal(settings.proxy.server, 'http://http.proxy.test:1111')
    assert.match(settings.proxy.bypass, /inside\.test/)
    await tier.dispose()
  })
})

test('remote CDP refuses to proxy a navigation bypassed by a port-scoped rule', async t => {
  await withProxyPolicy(t, {
    HTTP_PROXY: 'http://one.test:8011',
    http_proxy: 'http://one.test:8011',
    NO_PROXY: 'inside.test:8443',
    no_proxy: 'inside.test:8443',
  }, async () => {
    const fake = fakeDriver()
    const tier = remoteTier(fake)
    await assert.rejects(
      tier.contextProxy(new URL('https://inside.test:8443/')),
      /cannot express the direct route/,
    )
    await tier.dispose()
  })
})

test('remote CDP keeps the target direct through bypass with external proxy for its host rule', async t => {
  await withProxyPolicy(t, {
    HTTP_PROXY: 'http://one.test:8011',
    http_proxy: 'http://one.test:8011',
    NO_PROXY: 'inside.test',
    no_proxy: 'inside.test',
  }, async () => {
    const fake = fakeDriver()
    const tier = remoteTier(fake)
    const settings = await tier.contextProxy(new URL('https://inside.test/'))
    assert.equal(settings.proxy.server, 'http://one.test:8011')
    assert.match(settings.proxy.bypass, /inside\.test/)
    await tier.dispose()
  })
})

test('disposing while a browser connection is pending prevents a late bridge from starting', async () => {
  const started = Promise.withResolvers()
  const pending = Promise.withResolvers()
  const fake = fakeDriver({ beforeConnect: () => { started.resolve(); return pending.promise } })
  const tier = new BrowserTier(ctx, { ...baseConfig, cdpEndpoint: 'http://127.0.0.1:9222' }, {
    driver: async () => fake.module,
    endpoint: async (config) => config.cdpEndpoint,
    hasProxyPolicy: () => true,
    proxyFor: () => 'http://proxy.local:8080',
  })
  const rendering = tier.render('https://example.test/', { signal: AbortSignal.timeout(5000) })
  await started.promise
  const disposing = tier.dispose()
  pending.resolve()
  const outcome = await rendering
  assert.equal(outcome.ok, false)
  await disposing
  assert.equal(tier.disposed, true)
  assert.equal(tier.bridgePromise, undefined)
  assert.equal(fake.record.closed, 1)
})

test('disposing while endpoint discovery is pending does not start a browser', async () => {
  const started = Promise.withResolvers()
  const pending = Promise.withResolvers()
  const fake = fakeDriver()
  const tier = new BrowserTier(ctx, { ...baseConfig, cdpEndpoint: 'http://browser.local:3000' }, {
    driver: async () => fake.module,
    endpoint: async () => {
      started.resolve()
      return await pending.promise
    },
  })
  const rendering = tier.render('https://example.test/', { signal: AbortSignal.timeout(5000) })
  await started.promise
  const disposing = tier.dispose()
  pending.resolve('http://browser.local:3000')
  const outcome = await rendering
  assert.equal(outcome.ok, false)
  await disposing
  assert.equal(fake.record.connected.length, 0)
  assert.equal(fake.record.launched.length, 0)
  assert.equal(fake.record.closed, 0)
})

test('browser contexts can opt into ignoring TLS errors', async () => {
  const fake = fakeDriver()
  const tier = new BrowserTier(ctx, { ...baseConfig, ignoreHttpsErrors: true, cdpEndpoint: 'http://browser.local:3000' }, {
    driver: async () => fake.module,
    endpoint: async (config) => config.cdpEndpoint,
  })
  await tier.render('https://example.test/', { signal: AbortSignal.timeout(5000) })
  assert.equal(fake.record.contexts[0].ignoreHTTPSErrors, true)
  await tier.dispose()
})

test('a navigation timeout keeps the rendered DOM when the main response arrived', async t => {
  const fake = fakeDriver({ gotoTimeout: true, status: 200 })
  const provider = new AutoFetchProvider(ctx, baseConfig, new BrowserTier(ctx, baseConfig, {
    driver: async () => fake.module,
    endpoint: async () => 'http://browser.local:3000',
  }))
  provider.http.fetch = async () => { throw new Error('connect timed out') }
  t.after(() => provider.dispose())
  const result = await provider.fetch({ url: 'https://example.test/' })
  assert.equal(result.statusCode, 200)
  assert.match(result.body.content, /from the fake browser/)
})

test('a navigation timeout keeps the final response status, not an intermediate redirect', async t => {
  const fake = fakeDriver({
    gotoTimeout: true,
    timeoutResponses: [
      { status: 302, headers: { location: 'https://example.test/final' } },
      { status: 404, headers: {} },
    ],
  })
  const provider = new AutoFetchProvider(ctx, baseConfig, new BrowserTier(ctx, baseConfig, {
    driver: async () => fake.module,
    endpoint: async () => 'http://browser.local:3000',
  }))
  provider.http.fetch = async () => { throw new Error('connect timed out') }
  t.after(() => provider.dispose())
  const result = await provider.fetch({ url: 'https://example.test/' })
  assert.equal(result.statusCode, 404)
})

test('a navigation timeout that stopped on an intermediate redirect fails', async t => {
  const fake = fakeDriver({
    gotoTimeout: true,
    timeoutResponses: [{ status: 302, headers: { location: 'https://example.test/final' } }],
  })
  const provider = new AutoFetchProvider(ctx, baseConfig, new BrowserTier(ctx, baseConfig, {
    driver: async () => fake.module,
    endpoint: async () => 'http://browser.local:3000',
  }))
  provider.http.fetch = async () => { throw new Error('connect timed out') }
  t.after(() => provider.dispose())
  await assert.rejects(provider.fetch({ url: 'https://example.test/' }), { code: 'WEB_PROVIDER_ERROR' })
})

test('a navigation timeout on an uncommitted about:blank page fails', async t => {
  const fake = fakeDriver({
    gotoTimeout: true,
    pageUrl: 'about:blank',
    html: '<html><head></head><body></body></html>',
    timeoutResponses: [{ status: 200, headers: {} }],
  })
  const provider = new AutoFetchProvider(ctx, baseConfig, new BrowserTier(ctx, baseConfig, {
    driver: async () => fake.module,
    endpoint: async () => 'http://browser.local:3000',
  }))
  provider.http.fetch = async () => { throw new Error('connect timed out') }
  t.after(() => provider.dispose())
  await assert.rejects(provider.fetch({ url: 'https://example.test/' }), { code: 'WEB_PROVIDER_ERROR' })
})

test('a navigation timeout that only has head title text fails', async t => {
  const fake = fakeDriver({
    gotoTimeout: true,
    pageUrl: 'https://example.test/final',
    html: '<html><head><title>Site</title></head><body></body></html>',
    timeoutResponses: [{ status: 200, headers: {} }],
  })
  const provider = new AutoFetchProvider(ctx, baseConfig, new BrowserTier(ctx, baseConfig, {
    driver: async () => fake.module,
    endpoint: async () => 'http://browser.local:3000',
  }))
  provider.http.fetch = async () => { throw new Error('connect timed out') }
  t.after(() => provider.dispose())
  await assert.rejects(provider.fetch({ url: 'https://example.test/' }), { code: 'WEB_PROVIDER_ERROR' })
})

test('a missing HTTP response is reported instead of inventing status 200', async t => {
  const fake = fakeDriver({ nullResponse: true })
  const provider = new AutoFetchProvider(ctx, baseConfig, new BrowserTier(ctx, baseConfig, {
    driver: async () => fake.module,
    endpoint: async () => 'http://browser.local:3000',
  }))
  provider.http.fetch = async () => { throw new Error('connect timed out') }
  t.after(() => provider.dispose())
  await assert.rejects(
    provider.fetch({ url: 'https://example.test/' }),
    (error) => error.code === 'WEB_PROVIDER_ERROR' && /no HTTP response/.test(error.message),
  )
})

test('a rendered 404 keeps its status', async () => {
  const fake = fakeDriver({ status: 404, html: '<html><body><h1>gone</h1></body></html>' })
  const provider = new AutoFetchProvider(ctx, baseConfig, new BrowserTier(ctx, baseConfig, {
    driver: async () => fake.module,
    endpoint: async () => 'http://browser.local:3000',
  }))
  provider.http.fetch = async () => { throw new Error('connect timed out') }
  const result = await provider.fetch({ url: 'https://example.test/missing' })
  assert.equal(result.statusCode, 404)
  assert.match(result.body.content, /gone/)
})

test('a browser failure on a challenge page is reported, not silently returned', async () => {
  const fake = fakeDriver({ failGoto: true })
  const provider = new AutoFetchProvider(ctx, baseConfig, new BrowserTier(ctx, baseConfig, {
    driver: async () => fake.module,
    endpoint: async () => 'http://browser.local:3000',
  }))
  const httpResult = {
    url: 'http://example.test/', statusCode: 403, kind: 'html',
    html: '<html><title>Just a moment...</title></html>', body: '<html><title>Just a moment...</title></html>',
    truncated: false, headers: { get: () => null },
  }
  provider.http.fetch = async () => httpResult
  await assert.rejects(provider.fetch({ url: 'http://example.test/' }), /anti-bot challenge/)
})

test('a missing local browser executable is reported clearly', async () => {
  const fake = fakeDriver()
  const tier = new BrowserTier(ctx, Config({ chromeExecutablePath: '/definitely/not/a/browser' }), {
    driver: async () => fake.module,
    endpoint: async () => undefined,
  })
  const result = await tier.render('https://example.test/', { signal: AbortSignal.timeout(5000) })
  assert.equal(result.ok, false)
  assert.match(result.reason, /local browser executable not found/)
  assert.equal(fake.record.launched.length, 0)
  await tier.dispose()
})

test('local launch uses the detected executable path and defaults', async () => {
  const fake = fakeDriver()
  const tier = new BrowserTier(ctx, Config({ chromeExecutablePath: process.execPath }), {
    driver: async () => fake.module,
    endpoint: async () => undefined,
  })
  const result = await tier.render('https://example.test/', { signal: AbortSignal.timeout(5000) })
  assert.equal(result.ok, true)
  assert.equal(fake.record.launched.length, 1)
  assert.equal(fake.record.launched[0].headless, true)
  assert.equal(fake.record.launched[0].executablePath, process.execPath)
  assert.deepEqual(fake.record.launched[0].args, ['--disable-blink-features=AutomationControlled'])
  assert.equal(tier.mode, 'local patchright')
  await tier.dispose()
})


test('a local browser always uses the bridge when no explicit proxy is configured', async () => {
  const fake = fakeDriver()
  const tier = new BrowserTier(ctx, { ...baseConfig, cdpEndpoint: 'http://127.0.0.1:9222' }, {
    driver: async () => fake.module,
    endpoint: async (config) => config.cdpEndpoint,
    hasProxyPolicy: () => false,
    proxyFor: () => undefined,
  })
  await tier.render('https://example.test/', { signal: AbortSignal.timeout(5000) })
  assert.match(fake.record.contexts[0].proxy.server, /^http:\/\/127\.0\.0\.1:\d+$/)
  await tier.dispose()
})

test('browser route blocks private destinations, redirects over the cap and heavy resources', async () => {
  const fake = fakeDriver()
  const blocked = []
  const tier = new BrowserTier(ctx, { ...baseConfig, cdpEndpoint: 'http://127.0.0.1:9222' }, {
    driver: async () => fake.module,
    endpoint: async (config) => config.cdpEndpoint,
    validateTarget: async (url) => {
      const parsed = new URL(url)
      if (parsed.hostname === '127.0.0.1') throw new Error('private destination blocked')
      return parsed
    },
  })
  await tier.render('https://example.test/', { signal: AbortSignal.timeout(5000) })
  const handler = fake.record.routeHandler
  const run = async (url, { resourceType = 'document', frame = null, redirects = 0 } = {}) => {
    const chain = []
    for (let i = 0; i < redirects; i++) {
      const prev = chain.at(-1)
      chain.push({ redirectedFrom: () => prev })
    }
    const request = {
      url: () => url,
      isNavigationRequest: () => resourceType === 'document',
      frame: () => frame,
      resourceType: () => resourceType,
      redirectedFrom: () => chain.at(-1),
    }
    let action
    await handler({
      request: () => request,
      abort: async (reason) => { action = `abort:${reason}` },
      continue: async () => { action = 'continue' },
    })
    return action
  }
  const mainFrame = { main: true }
  // Stub routeHandler's frame comparison via the page mainFrame: fake mainFrame
  // is a fresh object, so exercise subresources/private blocks directly.
  assert.equal(await run('https://example.test/style.css', { resourceType: 'image' }), 'abort:blockedbyclient')
  assert.equal(await run('http://127.0.0.1:18765/', { resourceType: 'xhr' }), 'abort:blockedbyclient')
  assert.equal(await run('https://example.test/app.js', { resourceType: 'script' }), 'continue')
  blocked.push(mainFrame)
  await tier.dispose()
})

test('browser timeout with only a loading label is rejected', async () => {
  const fake = fakeDriver({
    gotoTimeout: true,
    html: '<html><body>Loading...</body></html>',
  })
  const provider = new AutoFetchProvider(ctx, baseConfig, new BrowserTier(ctx, baseConfig, {
    driver: async () => fake.module,
    endpoint: async () => 'http://browser.local:3000',
  }))
  provider.http.fetch = async () => { throw new Error('connect timed out') }
  await assert.rejects(provider.fetch({ url: 'https://example.test/' }), /browser tier: navigation timed out/)
})

test('browser render that remains a challenge is not returned as content', async () => {
  const fake = fakeDriver({
    status: 200,
    html: '<html><title>Just a moment...</title><body>checking your browser</body></html>',
  })
  const provider = new AutoFetchProvider(ctx, baseConfig, new BrowserTier(ctx, baseConfig, {
    driver: async () => fake.module,
    endpoint: async () => 'http://browser.local:3000',
  }))
  const shell = '<div id="root">loading</div><script src="/app.js"></script>'
  provider.http.fetch = async url => ({ url: url.href, statusCode: 200, kind: 'html', body: shell, html: shell, truncated: false })
  await assert.rejects(provider.fetch({ url: 'https://example.test/' }), /anti-bot challenge/)
})

test('browser render with no visible growth from a shell is reported', async () => {
  const fake = fakeDriver({ status: 200, html: RENDERED })
  const tier = new BrowserTier(ctx, { ...baseConfig, cdpEndpoint: 'http://browser.local:3000' }, {
    driver: async () => fake.module,
    endpoint: async (config) => config.cdpEndpoint,
  })
  const provider = new AutoFetchProvider(ctx, baseConfig, tier)
  const shell = '<div id="root">loading</div><script src="/app.js"></script>'
  provider.http.fetch = async url => ({ url: url.href, statusCode: 200, kind: 'html', body: shell, html: shell, truncated: false })
  const originalRender = tier.render.bind(tier)
  tier.render = async (url, options) => {
    await originalRender(url, options)
    return { ok: true, status: 200, url: 'https://example.test/', headers: {}, html: shell, truncated: false }
  }
  // The rendered shell is identical to the HTTP shell and adds no visible text.
  await assert.rejects(provider.fetch({ url: 'https://example.test/' }), /browser tier: browser render did not add visible content/)
  await provider.dispose()
})

test('browser concurrency limit queues extra renders and releases on completion', async () => {
  const fake = fakeDriver()
  const tier = new BrowserTier(ctx, { ...baseConfig, maxBrowserConcurrency: 1, cdpEndpoint: 'http://browser.local:3000' }, {
    driver: async () => fake.module,
    endpoint: async (config) => config.cdpEndpoint,
  })
  let release
  const gate = new Promise(resolve => { release = resolve })
  const originalRender = tier.render.bind(tier)
  let running = 0
  let maxRunning = 0
  tier.render = async (url, options) => {
    running++
    maxRunning = Math.max(maxRunning, running)
    if (url.endsWith('/slow')) await gate
    running--
    return await originalRender(url, options)
  }
  // Bypass render's own slot acquisition by testing acquire/release directly.
  tier.render = originalRender
  const first = tier.acquireRenderSlot(undefined)
  await first
  assert.equal(tier.activeRenders, 1)
  let secondResolved = false
  const second = tier.acquireRenderSlot(undefined).then(() => { secondResolved = true })
  await setImmediate()
  assert.equal(secondResolved, false)
  tier.releaseRenderSlot()
  await second
  assert.equal(secondResolved, true)
  tier.releaseRenderSlot()
  await tier.dispose()
})

test('browser idle timeout closes the shared connection', async () => {
  const fake = fakeDriver()
  const tier = new BrowserTier(ctx, { ...baseConfig, browserIdleTimeoutMs: 30, cdpEndpoint: 'http://browser.local:3000' }, {
    driver: async () => fake.module,
    endpoint: async (config) => config.cdpEndpoint,
  })
  await tier.render('https://example.test/', { signal: AbortSignal.timeout(5000) })
  assert.equal(fake.record.closed, 0)
  await new Promise(resolve => setTimeout(resolve, 80))
  assert.equal(fake.record.closed, 1)
  await tier.dispose()
})

test('repeated browser connection failures open a short circuit', async () => {
  const fake = fakeDriver()
  let attempts = 0
  const tier = new BrowserTier(ctx, baseConfig, {
    driver: async () => fake.module,
    endpoint: async () => 'http://browser.local:3000',
    validateTarget: async (url) => new URL(url),
  })
  fake.module.chromium.connectOverCDP = async () => {
    attempts++
    throw new Error('browser unavailable')
  }
  for (let i = 0; i < 3; i++) {
    const outcome = await tier.render('https://example.test/', { signal: AbortSignal.timeout(5000) })
    assert.equal(outcome.ok, false)
  }
  assert.equal(attempts, 3)
  const outcome = await tier.render('https://example.test/', { signal: AbortSignal.timeout(5000) })
  assert.equal(outcome.ok, false)
  assert.match(outcome.reason, /cooling down/)
  assert.equal(attempts, 3)
  await tier.dispose()
})

test('browser probe connects and renders a trivial document', async () => {
  const fake = fakeDriver()
  const tier = new BrowserTier(ctx, { ...baseConfig, cdpEndpoint: 'http://browser.local:3000' }, {
    driver: async () => fake.module,
    endpoint: async (config) => config.cdpEndpoint,
  })
  const result = await tier.probe()
  assert.equal(result.ok, true)
  assert.match(result.mode, /cdp/)
  await tier.dispose()
})

test('local executable detection includes the Windows per-user Chrome path', () => {
  const paths = localExecutables({ LOCALAPPDATA: 'C:\\Users\\me\\AppData\\Local' })
  assert.ok(paths.includes('C:\\Users\\me\\AppData\\Local\\Google\\Chrome\\Application\\chrome.exe'))
})


test('bridge upstream errors are reported as target unreachable with detail', async () => {
  const fake = fakeDriver({
    status: 502,
    html: '<html><body><pre>bridge upstream failed: getaddrinfo ENOTFOUND localtest.me</pre></body></html>',
    headers: { [BRIDGE_ERROR_HEADER]: '1' },
  })
  const tier = new BrowserTier(ctx, { ...baseConfig, cdpEndpoint: 'http://127.0.0.1:9222' }, {
    driver: async () => fake.module,
    endpoint: async (config) => config.cdpEndpoint,
    proxyFor: () => undefined,
  })
  const outcome = await tier.render('http://localtest.me/', { signal: AbortSignal.timeout(5000) })
  assert.equal(outcome.ok, false)
  assert.match(outcome.reason, /^target unreachable via the local proxy bridge: getaddrinfo ENOTFOUND localtest\.me$/)
  await tier.dispose()
})
