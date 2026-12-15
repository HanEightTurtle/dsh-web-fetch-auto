/**
 * Opt-in check against a real browser or Playwright browser server. Run with
 * BROWSER_TEST_ENDPOINT=http://127.0.0.1:9222 npm test or
 * BROWSER_TEST_ENDPOINT=ws://127.0.0.1:3000/chromium/playwright npm test
 */
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { networkInterfaces } from 'node:os'
import { test } from 'node:test'
import { AutoFetchProvider, Config } from '../index.js'

const endpoint = (process.env.BROWSER_TEST_ENDPOINT ?? process.env.CDP_TEST_ENDPOINT)?.trim()

/** A sidecar browser needs an address it can reach outside its own loopback. */
function fixtureHost(endpoint) {
  const host = new URL(endpoint).hostname
  if (['127.0.0.1', 'localhost', '[::1]'].includes(host)) return '127.0.0.1'
  const address = Object.values(networkInterfaces()).flat().find(entry => entry?.family === 'IPv4' && !entry.internal)
  assert.ok(address, 'no non-loopback IPv4 address for the browser to reach')
  return address.address
}

test('real browser renders asynchronous and short synchronous pages and proxies the browser script', {
  skip: endpoint ? false : 'set BROWSER_TEST_ENDPOINT to run the real-browser smoke test',
}, async t => {
  const host = fixtureHost(endpoint)
  // This server also acts as a fixture-only proxy. The virtual host is served
  // here, so neither the proxy nor the test needs any external site.
  const proxyOrigin = 'http://fixture.test'
  const proxyPaths = []
  const server = createServer((request, response) => {
    const url = new URL(request.url, 'http://localhost')
    if (url.origin === proxyOrigin) proxyPaths.push(url.pathname)
    response.setHeader('cache-control', 'no-store')
    if (url.pathname === '/app.js') {
      response.writeHead(200, { 'content-type': 'application/javascript' })
      response.end("setTimeout(() => { document.getElementById('root').innerHTML = '<h1>Rendered by JS</h1>' }, 50)")
    } else if (url.pathname === '/spa') {
      response.writeHead(200, { 'content-type': 'text/html' })
      response.end('<div id="root">loading</div><script src="/app.js"></script>')
    } else if (url.pathname === '/spa-sync') {
      response.writeHead(200, { 'content-type': 'text/html' })
      response.end('<div id="root">loading</div><script>document.getElementById("root").textContent="Sync JS"</script>')
    } else if (url.pathname === '/todomvc.js') {
      response.writeHead(200, { 'content-type': 'application/javascript' })
      response.end("document.querySelector('.todoapp').innerHTML = '<h1>Todo</h1>'")
    } else if (url.pathname === '/noop.js') {
      response.writeHead(200, { 'content-type': 'application/javascript' })
      response.end('void 0')
    } else if (url.pathname === '/todomvc') {
      response.writeHead(200, { 'content-type': 'text/html' })
      response.end('<section class="todoapp"></section><p>' + 'footer text '.repeat(15).trim()
        + '</p><script src="/todomvc.js"></script><script src="/noop.js"></script>')
    } else {
      response.writeHead(404).end()
    }
  })
  server.listen(0, host)
  await once(server, 'listening')
  t.after(() => {
    server.close()
    server.closeAllConnections()
  })
  const origin = `http://${host}:${server.address().port}`
  const providerFor = (proxy = '') => {
    const config = Config({ browserEndpoint: endpoint, proxy, waitUntil: 'networkidle', requestTimeoutMs: 30_000, browserTimeoutMs: 20_000, allowPrivateAddresses: true })
    const provider = new AutoFetchProvider({}, config)
    t.after(() => provider.dispose())
    return provider
  }

  const provider = providerFor()
  const spa = await provider.fetch({ url: origin + '/spa' })
  assert.equal(spa.statusCode, 200)
  assert.match(spa.body.content, /<div id="root"><h1>Rendered by JS<\/h1><\/div>/)

  const sync = await provider.fetch({ url: origin + '/spa-sync' })
  assert.match(sync.body.content, /<div id="root">Sync JS<\/div>/)

  const todo = await provider.fetch({ url: origin + '/todomvc' })
  assert.equal(todo.tier, 'browser')
  assert.equal(todo.escalation, 'shell')
  assert.match(todo.body.content, /<section class="todoapp"><h1>Todo<\/h1><\/section>/)

  const proxied = await providerFor(origin).fetch({ url: proxyOrigin + '/spa' })
  assert.match(proxied.body.content, /<div id="root"><h1>Rendered by JS<\/h1><\/div>/)
  assert.ok(proxyPaths.includes('/app.js'), 'the browser did not fetch the script through the proxy')
})
