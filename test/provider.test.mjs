import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { test } from 'node:test'
import { installProxyFromEnvironment } from '@deepseek-ai/dsh-http-proxy'
import { apply, AutoFetchProvider, Config, DEFAULT_USER_AGENT } from '../index.js'

const ctx = { logger: { debug() {}, warn() {} } }
const localConfig = (overrides = {}) => Config({ allowPrivateAddresses: true, ...overrides })

/** Serve local responses through the actual HTTP tier, without a CDP dependency. */
async function fixture(t) {
  const server = createServer((request, response) => {
    switch (request.url) {
      case '/redirect':
        response.writeHead(302, { location: '/plain' }).end()
        break
      case '/plain':
        response.writeHead(200, { 'content-type': 'text/plain' }).end('plain text')
        break
      case '/missing':
        response.writeHead(404, { 'content-type': 'text/html' }).end('<h1>missing</h1>')
        break
      case '/redirect-cross':
        response.writeHead(302, {
          location: `http://localhost:${request.socket.localPort}/plain`,
        }).end()
        break
      case '/loop':
        response.writeHead(302, { location: '/loop' }).end()
        break
      case '/missing-type':
        response.writeHead(200).end('no content type')
        break
      case '/bad-location':
        response.writeHead(302, { location: 'http://[' }).end()
        break
      case '/unknown-charset-stream':
        response.writeHead(200, { 'content-type': 'text/plain; charset=not-a-label' })
        response.write('partial')
        // Intentionally never end.
        break
      case '/unknown-charset-large':
        response.writeHead(200, { 'content-type': 'text/plain; charset=not-a-label', 'content-length': 200 })
        response.end('x'.repeat(200))
        break
      case '/binary':
        response.writeHead(200, { 'content-type': 'application/pdf' }).end('%PDF-')
        break
      case '/large':
        response.writeHead(200, { 'content-type': 'text/html', 'content-length': 200 }).end('x'.repeat(200))
        break
      case '/chunked':
        response.writeHead(200, { 'content-type': 'text/plain' })
        response.write('x'.repeat(100))
        response.end('y'.repeat(100))
        break
      case '/slow':
        // Keep the response pending until the client cancels it.
        break
      default:
        response.writeHead(200, { 'content-type': 'text/html' }).end('<h1>static</h1>')
    }
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => {
    server.close()
    server.closeAllConnections()
  })
  return `http://127.0.0.1:${server.address().port}`
}

test('the default User-Agent keeps each tier identity', () => {
  assert.equal(DEFAULT_USER_AGENT, '')
  assert.equal(Config({}).userAgent, DEFAULT_USER_AGENT)
})

test('HTTP returns static HTML, redirects, non-2xx status and capped streams without rendering', async t => {
  const origin = await fixture(t)
  const provider = new AutoFetchProvider(ctx, localConfig({ maxResponseBytes: 128 }), {
    render() { assert.fail('unexpected browser attempt') },
  })
  const page = await provider.fetch({ url: origin })
  assert.deepEqual(page.body, { kind: 'html', content: '<h1>static</h1>' })
  const plain = await provider.fetch({ url: origin + '/redirect' })
  assert.equal(plain.url, origin + '/plain')
  assert.deepEqual(plain.body, { kind: 'text', content: 'plain text' })
  const missing = await provider.fetch({ url: origin + '/missing' })
  assert.equal(missing.statusCode, 404)
  assert.equal(missing.body.content, '<h1>missing</h1>')
  const chunked = await provider.fetch({ url: origin + '/chunked' })
  assert.equal(chunked.body.content, 'x'.repeat(100) + 'y'.repeat(28))
  assert.equal(chunked.truncated, true)
})

test('unsupported types, missing content type and declared oversized responses keep their errors in all modes', async t => {
  const origin = await fixture(t)
  let attempts = 0
  for (const browser of ['auto', 'always', 'never']) {
    const provider = new AutoFetchProvider(ctx, localConfig({ browser, maxResponseBytes: 128 }), {
      async render() { attempts++; return { ok: false, reason: 'offline' } },
    })
    await assert.rejects(provider.fetch({ url: origin + '/binary' }), { code: 'WEB_UNSUPPORTED_CONTENT_TYPE' })
    await assert.rejects(provider.fetch({ url: origin + '/missing-type' }), { code: 'WEB_UNSUPPORTED_CONTENT_TYPE' })
    await assert.rejects(provider.fetch({ url: origin + '/large' }), { code: 'WEB_FETCH_TOO_LARGE' })
    await assert.rejects(provider.fetch({ url: origin + '/unknown-charset-stream' }), { code: 'WEB_UNSUPPORTED_CONTENT_TYPE' })
    await assert.rejects(provider.fetch({ url: origin + '/unknown-charset-large' }), { code: 'WEB_UNSUPPORTED_CONTENT_TYPE' })
  }
  assert.equal(attempts, 0)
})

test('redirects revalidate and resolve the proxy for every hop', async t => {
  const origin = await fixture(t)
  const provider = new AutoFetchProvider(ctx, localConfig({}), {
    render() { assert.fail('unexpected browser attempt') },
  })
  const seen = []
  provider.proxyFor = (url) => {
    seen.push(url.href)
    return undefined
  }
  const finalUrl = origin.replace('127.0.0.1', 'localhost') + '/plain'
  const result = await provider.fetch({ url: origin + '/redirect-cross' })
  assert.equal(result.url, finalUrl)
  assert.deepEqual(result.body, { kind: 'text', content: 'plain text' })
  assert.deepEqual(seen, [origin + '/redirect-cross', finalUrl])
})

test('real DSH proxy policy: proxied redirects and whole-loopback direct routes stay exact', async t => {
  const target = createServer((request, response) => {
    response.writeHead(200, { 'content-type': 'text/plain' }).end('END')
  })
  let targetPort = 0
  const proxy = createServer((request, response) => {
    if (request.url === 'http://fixture.test/b') {
      response.writeHead(302, { location: `http://127.0.0.2:${targetPort}/end` }).end()
    } else if (request.url === 'http://fixture.test/a') {
      response.writeHead(302, { location: 'http://fixture.test/b' }).end()
    } else {
      response.writeHead(200, { 'content-type': 'text/plain' }).end(`PROXY ${request.url}`)
    }
  })
  await new Promise(resolve => target.listen(0, '0.0.0.0', resolve))
  targetPort = target.address().port
  await new Promise(resolve => proxy.listen(0, '127.0.0.1', resolve))
  t.after(() => {
    target.close()
    target.closeAllConnections?.()
    proxy.close()
    proxy.closeAllConnections?.()
  })
  const proxyUrl = `http://127.0.0.1:${proxy.address().port}`
  const envMap = {
    HTTP_PROXY: proxyUrl,
    http_proxy: proxyUrl,
    NO_PROXY: 'localhost,127.0.0.1,::1,[::1]',
    no_proxy: 'localhost,127.0.0.1,::1,[::1]',
  }
  const env = {
    get(name) {
      return envMap[name] === undefined ? undefined : { value: envMap[name] }
    },
  }
  const disposeProxy = await installProxyFromEnvironment(env, () => {})
  t.after(() => disposeProxy())
  const provider = new AutoFetchProvider(ctx, localConfig({}), {
    render() { assert.fail('unexpected browser attempt') },
  })
  const result = await provider.fetch({ url: 'http://fixture.test/a' })
  assert.equal(result.statusCode, 200)
  assert.equal(result.body.content, 'END')
  assert.equal(result.url, `http://127.0.0.2:${targetPort}/end`)
})

test('real DSH proxy policy: direct start, proxied redirect, direct final hop', async t => {
  const target = createServer((request, response) => {
    if (request.url === '/start') {
      response.writeHead(302, { location: 'http://fixture.test/b' }).end()
    } else if (request.url === '/end') {
      response.writeHead(200, { 'content-type': 'text/plain' }).end('END')
    } else {
      response.writeHead(404).end()
    }
  })
  const proxy = createServer((request, response) => {
    if (request.url === 'http://fixture.test/b') {
      response.writeHead(302, { location: `http://127.0.0.2:${target.address().port}/end` }).end()
    } else {
      response.writeHead(200, { 'content-type': 'text/plain' }).end(`PROXY ${request.url}`)
    }
  })
  await new Promise(resolve => target.listen(0, '0.0.0.0', resolve))
  await new Promise(resolve => proxy.listen(0, '127.0.0.1', resolve))
  t.after(() => {
    target.close()
    target.closeAllConnections?.()
    proxy.close()
    proxy.closeAllConnections?.()
  })
  const proxyUrl = `http://127.0.0.1:${proxy.address().port}`
  const envMap = {
    HTTP_PROXY: proxyUrl,
    http_proxy: proxyUrl,
    NO_PROXY: 'localhost,127.0.0.1,::1,[::1]',
    no_proxy: 'localhost,127.0.0.1,::1,[::1]',
  }
  const env = { get: (name) => envMap[name] === undefined ? undefined : { value: envMap[name] } }
  const disposeProxy = await installProxyFromEnvironment(env, () => {})
  t.after(() => disposeProxy())
  const provider = new AutoFetchProvider(ctx, localConfig({}), {
    render() { assert.fail('unexpected browser attempt') },
  })
  const result = await provider.fetch({ url: `http://127.0.0.1:${target.address().port}/start` })
  assert.equal(result.statusCode, 200)
  assert.equal(result.body.content, 'END')
  assert.equal(result.url, `http://127.0.0.2:${target.address().port}/end`)
})

test('redirect loops stop at the hop cap', async t => {
  const origin = await fixture(t)
  const provider = new AutoFetchProvider(ctx, localConfig({}), {
    render() { assert.fail('unexpected browser attempt') },
  })
  await assert.rejects(provider.fetch({ url: origin + '/loop' }), { code: 'WEB_REDIRECT_BLOCKED' })
})

test('an unparseable redirect Location is a provider error, not a transport escalation', async t => {
  const origin = await fixture(t)
  let browserAttempts = 0
  const provider = new AutoFetchProvider(ctx, localConfig({}), {
    async render() {
      browserAttempts++
      return { ok: false, reason: 'should not run' }
    },
  })
  await assert.rejects(provider.fetch({ url: origin + '/bad-location' }), { code: 'WEB_PROVIDER_ERROR' })
  assert.equal(browserAttempts, 0)
})

test('an outer TimeoutError abort is cancellation, not the provider deadline', async () => {
  const provider = new AutoFetchProvider(ctx, localConfig({}), {
    render() { assert.fail('unexpected browser attempt') },
  })
  const controller = new AbortController()
  controller.abort(new DOMException('outer timed out', 'TimeoutError'))
  await assert.rejects(provider.fetch({ url: 'https://example.test/' }, controller.signal), { code: 'WEB_ABORTED' })
})

test('an early transport-level timeout escalates to the browser while the overall deadline is active', async () => {
  let renderCalls = 0
  const provider = new AutoFetchProvider(ctx, localConfig({
    requestTimeoutMs: 10_000,
    proxy: 'http://proxy.local:8080',
  }), {
    async render() {
      renderCalls++
      return { ok: true, status: 200, url: 'https://example.test/', html: '<html><body>rendered</body></html>', headers: {}, truncated: false }
    },
  })
  const early = new Error('connect timed out')
  early.name = 'ConnectTimeout'
  provider.http.client = async () => ({
    async fetch() { throw early },
  })
  const result = await provider.fetch({ url: 'https://example.test/' })
  assert.equal(renderCalls, 1)
  assert.match(result.body.content, /rendered/)
})

test('an HTTP deadline ends the request without starting the browser', async t => {
  const origin = await fixture(t)
  const provider = new AutoFetchProvider(ctx, localConfig({ requestTimeoutMs: 100 }), {
    render() { assert.fail('unexpected browser attempt') },
  })
  await assert.rejects(provider.fetch({ url: origin + '/slow' }), { code: 'WEB_FETCH_TIMEOUT' })
})

test('cancellation before or at the end of HTTP prevents escalation', async () => {
  const controller = new AbortController()
  let httpCalls = 0
  let renderCalls = 0
  const provider = new AutoFetchProvider(ctx, Config({ browser: 'always' }), {
    async render() {
      renderCalls++
      return { ok: false, reason: 'unavailable' }
    },
  })
  provider.http.fetch = async url => {
    httpCalls++
    controller.abort()
    return { url: url.href, statusCode: 200, kind: 'html', body: '<p>static</p>', truncated: false }
  }
  const request = { url: 'https://example.test/' }
  await assert.rejects(provider.fetch(request, controller.signal), { code: 'WEB_ABORTED' })
  await assert.rejects(provider.fetch(request, controller.signal), { code: 'WEB_ABORTED' })
  assert.equal(httpCalls, 1)
  assert.equal(renderCalls, 0)
})

test('a transport error tries the browser and reports both tier failures', async () => {
  const provider = new AutoFetchProvider(ctx, localConfig({}), {
    async render() { return { ok: false, reason: 'no browser' } },
  })
  provider.http.fetch = async () => { throw new Error('connect timed out') }
  await assert.rejects(provider.fetch({ url: 'https://example.test/' }), {
    code: 'WEB_PROVIDER_ERROR',
    message: /HTTP tier: connection timed out for "example\.test"; browser tier: no browser/,
  })
})

test('plugin registration validates both timeout fields before starting any requests', () => {
  let registrations = 0
  const harness = { ...ctx, web: { registerFetchProvider() { registrations++ } }, effect() {} }
  for (const field of ['requestTimeoutMs', 'browserTimeoutMs']) {
    for (const value of [0, -1, 1.5, Infinity, NaN, 2_147_483_648]) {
      assert.throws(() => apply(harness, { ...Config({}), [field]: value }), new RegExp(field))
    }
  }
  assert.throws(
    () => apply(harness, Config({ proxy: 'socks5://user:pass@127.0.0.1:1080' })),
    /authenticated SOCKS/,
  )
  assert.throws(
    () => apply(harness, Config({ proxy: 'socks5h://user:pass@127.0.0.1:1080' })),
    /authenticated SOCKS/,
  )
  assert.doesNotThrow(() => apply(harness, Config({ proxy: 'socks5h://127.0.0.1:1080' })))
  registrations = 0
  assert.throws(
    () => apply(harness, Config({
      cdpEndpoint: 'http://127.0.0.1:9222',
      playwrightArgs: ['--endpoint', 'ws://127.0.0.1:3000/ws'],
    })),
    /disagree/,
  )
  assert.throws(
    () => apply(harness, Config({ playwrightArgs: ['--connect-timeout', '0'] })),
    /--connect-timeout/,
  )
  assert.throws(
    () => apply(harness, Config({ playwrightArgs: ['--endpoint', ''] })),
    /requires a value/,
  )
  assert.throws(
    () => apply(harness, Config({ playwrightArgs: ['--endpoint', 'not-a-url'] })),
    /valid endpoint URL/,
  )
  assert.throws(
    () => apply(harness, Config({ playwrightArgs: ['--cdp', 'ws://a', '--endpoint', 'ws://a'] })),
    /cannot be combined/,
  )
  assert.throws(
    () => apply(harness, Config({ connectMode: 'cdp', playwrightArgs: ['--endpoint', 'ws://a'] })),
    /conflicts/,
  )
  assert.throws(
    () => apply(harness, Config({ launchOptions: { args: '--foo' } })),
    /launchOptions.args/,
  )
  assert.equal(registrations, 0)
  apply(harness, Config({ requestTimeoutMs: 2_147_483_647, browserTimeoutMs: 1 }))
  assert.equal(registrations, 1)
})


test('private destinations are rejected by default before either tier runs', async () => {
  let httpCalls = 0
  const provider = new AutoFetchProvider(ctx, Config({}), {
    async render() { httpCalls++; return { ok: false, reason: 'must not run' } },
  })
  provider.http.fetch = async () => { httpCalls++; return { url: 'http://127.0.0.1/', statusCode: 200, kind: 'html', html: 'x', body: 'x', truncated: false } }
  await assert.rejects(provider.fetch({ url: 'http://127.0.0.1:18765/' }), { code: 'WEB_BLOCKED_URL' })
  await assert.rejects(provider.fetch({ url: 'http://169.254.169.254/latest/meta-data/' }), { code: 'WEB_BLOCKED_URL' })
  assert.equal(httpCalls, 0)
})

test('an HTTP redirect to a private address is rejected before the next hop', async () => {
  let sends = 0
  const provider = new AutoFetchProvider(ctx, Config({}), {
    async render() { assert.fail('unexpected browser attempt') },
  })
  provider.http.send = async () => {
    sends++
    return {
      status: 302,
      headers: { get: (name) => name.toLowerCase() === 'location' ? 'http://127.0.0.1:18765/' : null },
      body: { cancel: async () => {} },
      url: '',
    }
  }
  await assert.rejects(provider.fetch({ url: 'https://public.example/' }), { code: 'WEB_BLOCKED_URL' })
  assert.equal(sends, 1)
})

test('DNS, refused and certificate transport errors do not launch the browser and read concisely', async () => {
  const cases = [
    ['getaddrinfo ENOTFOUND missing.example', /web fetch failed: DNS lookup failed for "example\.test"/],
    [
      'Failed to connect to the server. Reason: hyper_util::client::legacy::Error( Connect, ConnectError( "dns error", DnsError { inner: Os { code: 11001, kind: Uncategorized, message: "不知道这样的主机。", }, }, ), )',
      /web fetch failed: DNS lookup failed for "example\.test"/,
    ],
    ['connect ECONNREFUSED 127.0.0.1:9', /web fetch failed: connection refused for "example\.test"/],
    ['socket hang up', /web fetch failed: connection failed for "example\.test"/],
    ['Error: Empty reply from server', /web fetch failed: connection failed for "example\.test"/],
    ['read ECONNRESET', /web fetch failed: connection failed for "example\.test"/],
    ['Remote protocol error occurred.', /web fetch failed: connection failed for "example\.test"/],
    ['unable to verify the first certificate (UNABLE_TO_VERIFY_LEAF_SIGNATURE)', /web fetch failed: TLS certificate verification failed for "example\.test"/],
  ]
  for (const [message, expected] of cases) {
    let renders = 0
    const provider = new AutoFetchProvider(ctx, Config({}), {
      async render() { renders++; return { ok: false, reason: 'must not run' } },
    })
    provider.http.fetch = async () => { throw new Error(message) }
    await assert.rejects(provider.fetch({ url: 'https://example.test/' }), (error) => {
      assert.equal(error.code, 'WEB_PROVIDER_ERROR')
      assert.match(error.message, expected)
      assert.equal(error.message.includes('hyper_util'), false)
      assert.equal(error.message.includes('不知道这样的主机'), false)
      return true
    })
    assert.equal(renders, 0, message)
  }
})

test('successful results are cached up to the TTL and entry cap', async t => {
  let hits = 0
  const server = createServer((request, response) => {
    hits++
    response.writeHead(200, { 'content-type': 'text/html' }).end('<h1>cached ' + hits + '</h1>')
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => {
    server.close()
    server.closeAllConnections()
  })
  const url = `http://127.0.0.1:${server.address().port}/page`
  const provider = new AutoFetchProvider(ctx, localConfig({ cacheTtlMs: 60_000, maxCacheEntries: 2 }), {
    render() { assert.fail('unexpected browser attempt') },
  })
  const first = await provider.fetch({ url })
  const second = await provider.fetch({ url })
  assert.equal(hits, 1)
  assert.equal(first.body.content, '<h1>cached 1</h1>')
  assert.equal(second.body.content, '<h1>cached 1</h1>')
  assert.equal(second.tier, 'http')
})

test('browser post-validation reports challenge pages rendered directly', async () => {
  const provider = new AutoFetchProvider(ctx, Config({ browser: 'always' }), {
    async render() {
      return {
        ok: true,
        status: 200,
        url: 'https://example.test/',
        headers: { 'content-type': 'text/html' },
        html: '<html><body>Verify you are human</body></html>',
        truncated: false,
      }
    },
  })
  provider.http.fetch = async url => ({
    url: url.href,
    statusCode: 200,
    kind: 'html',
    html: '<div id="root">loading</div><script src="/app.js"></script>',
    body: '<div id="root">loading</div><script src="/app.js"></script>',
    truncated: false,
  })
  await assert.rejects(provider.fetch({ url: 'https://example.test/' }), /anti-bot challenge/)
})


test('browser shell validation accepts equal-length visible content replacement', async () => {
  const browser = {
    async render(url, options) {
      assert.equal(options.reason, 'shell')
      return {
        ok: true,
        status: 200,
        url,
        headers: { 'content-type': 'text/html' },
        html: '<div id="root">Sync JS</div><script src="/app.js"></script>',
        truncated: false,
      }
    },
    async dispose() {},
  }
  const provider = new AutoFetchProvider(ctx, localConfig({}), browser)
  const shell = '<div id="root">loading</div><script src="/app.js"></script>'
  provider.http.fetch = async url => ({ url: url.href, statusCode: 200, kind: 'html', html: shell, body: shell, truncated: false })
  const result = await provider.fetch({ url: 'http://127.0.0.1:1/' })
  assert.match(result.body.content, /Sync JS/)
  assert.equal(result.tier, 'browser')
  assert.equal(result.escalation, 'shell')
})
