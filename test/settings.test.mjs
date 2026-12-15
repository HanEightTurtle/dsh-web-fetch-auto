import assert from 'node:assert/strict'
import { createServer } from 'node:net'
import { test } from 'node:test'
import { Config, validateConfig, validateProxy } from '../index.js'
import { RPC_PATH, registerSettingsRoute } from '../lib/settings-rpc.js'
import { testProxyConnectivity } from '../lib/proxy-test.js'

function tcpFixture(t, handler) {
  const sockets = new Set()
  const server = createServer((socket) => {
    sockets.add(socket)
    socket.on('close', () => sockets.delete(socket))
    socket.on('error', () => {})
    handler?.(socket)
  })
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const port = server.address().port
      t.after(async () => {
        for (const socket of sockets) socket.destroy()
        await new Promise((done) => server.close(done))
      })
      resolve(port)
    })
  })
}

function settingsHandler() {
  let handler
  const ctx = {
    logger: { warn() {}, debug() {} },
    inject(services, callback) {
      callback({
        connection: { rpc: { handle(path, fn) { assert.equal(path, RPC_PATH); handler = fn } } },
        webServer: { register() { return () => {} } },
        configEditor: {
          entries: () => [],
          configuration: () => [],
          documentPath: 'profile-patch',
          edit: async () => {},
        },
      })
    },
  }
  registerSettingsRoute(ctx, { config: Config({}), Config, validateConfig, validateProxy })
  assert.equal(typeof handler, 'function')
  return handler
}

const owner = { principal: { kind: 'owner' } }

test('testProxyConnectivity reports a reachable TCP proxy with host, port and latency', async (t) => {
  let connections = 0
  const port = await tcpFixture(t, () => { connections++ })
  const result = await testProxyConnectivity(`http://127.0.0.1:${port}`, { timeoutMs: 1000 })
  assert.equal(result.reachable, true)
  assert.equal(result.host, '127.0.0.1')
  assert.equal(result.port, port)
  assert.equal(result.scheme, 'http')
  assert.equal(connections, 1)
  assert.equal(typeof result.latencyMs, 'number')
  assert.ok(result.latencyMs >= 0)
})

test('testProxyConnectivity reports a refused port and an invalid URL as unreachable', async (t) => {
  const server = createServer()
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = server.address().port
  await new Promise((resolve) => server.close(resolve))
  const refused = await testProxyConnectivity(`http://127.0.0.1:${port}`, { timeoutMs: 1000 })
  assert.equal(refused.reachable, false)
  assert.match(refused.message, /refused|ECONNREFUSED/i)

  const invalid = await testProxyConnectivity('not a url', { timeoutMs: 1000 })
  assert.equal(invalid.reachable, false)
  assert.match(invalid.message, /valid URL/)
})

test('testProxyConnectivity sends the SOCKS5 no-auth greeting', async (t) => {
  let greeting
  const port = await tcpFixture(t, (socket) => {
    socket.once('data', (chunk) => {
      greeting = [...chunk]
      socket.write(Buffer.from([5, 0]))
    })
  })
  const result = await testProxyConnectivity(`socks5://127.0.0.1:${port}`, { timeoutMs: 1000 })
  assert.equal(result.reachable, true)
  assert.equal(result.scheme, 'socks5')
  assert.deepEqual(greeting, [5, 1, 0])
})

test('testProxyConnectivity sends the SOCKS5 no-auth greeting for socks5h too', async (t) => {
  let greeting
  const port = await tcpFixture(t, (socket) => {
    socket.once('data', (chunk) => {
      greeting = [...chunk]
      socket.write(Buffer.from([5, 0]))
    })
  })
  const result = await testProxyConnectivity(`socks5h://127.0.0.1:${port}`, { timeoutMs: 1000 })
  assert.equal(result.reachable, true)
  assert.equal(result.scheme, 'socks5h')
  assert.deepEqual(greeting, [5, 1, 0])
})

test('testProxyConnectivity rejects SOCKS5 proxies that require authentication', async (t) => {
  const port = await tcpFixture(t, (socket) => {
    socket.once('data', () => socket.write(Buffer.from([5, 0xff])))
  })
  const result = await testProxyConnectivity(`socks5://127.0.0.1:${port}`, { timeoutMs: 1000 })
  assert.equal(result.reachable, false)
  assert.match(result.message, /authentication required/)
})

test('testProxyConnectivity times out against a silent listener', async (t) => {
  const port = await tcpFixture(t)
  const result = await testProxyConnectivity(`socks5://127.0.0.1:${port}`, { timeoutMs: 100 })
  assert.equal(result.reachable, false)
  assert.match(result.message, /timed out/)
})

test('testProxy RPC checks the candidate proxy from the Host process', async (t) => {
  const port = await tcpFixture(t)
  const handler = settingsHandler()
  const result = await handler('testProxy', { proxy: `http://127.0.0.1:${port}` }, undefined, owner)
  assert.equal(result.ok, true)
  assert.equal(result.value.reachable, true)
  assert.equal(result.value.host, '127.0.0.1')
  assert.equal(result.value.port, port)
})

test('testProxy RPC validates proxy strings and requires owner admission', async () => {
  const handler = settingsHandler()
  const empty = await handler('testProxy', { proxy: '   ' }, undefined, owner)
  assert.equal(empty.ok, false)
  assert.equal(empty.error.code, 'bad-request')
  assert.match(empty.error.message, /proxy is empty/)

  const invalid = await handler('testProxy', { proxy: 'ftp://proxy.local:21' }, undefined, owner)
  assert.equal(invalid.ok, false)
  assert.equal(invalid.error.code, 'bad-request')
  assert.match(invalid.error.message, /proxy must start/)

  const authenticatedSocks = await handler('testProxy', { proxy: 'socks5://u:p@proxy.local:1080' }, undefined, owner)
  assert.equal(authenticatedSocks.ok, false)
  assert.match(authenticatedSocks.error.message, /authenticated SOCKS/)

  const wrongShape = await handler('testProxy', { proxy: 42 }, undefined, owner)
  assert.equal(wrongShape.ok, false)
  assert.equal(wrongShape.error.code, 'bad-request')

  const denied = await handler('testProxy', { proxy: 'http://127.0.0.1:1' }, undefined, { principal: { kind: 'guest' } })
  assert.deepEqual(denied, { ok: false, error: { code: 'forbidden', message: 'owner access required', details: {} } })

  const missingPeer = await handler('testProxy', { proxy: 'http://127.0.0.1:1' }, undefined, undefined)
  assert.deepEqual(missingPeer, { ok: false, error: { code: 'forbidden', message: 'owner access required', details: {} } })
})


test('testBrowser RPC validates its candidate config before launching anything', async () => {
  const handler = settingsHandler()
  const missing = await handler('testBrowser', {}, undefined, owner)
  assert.equal(missing.ok, false)
  assert.equal(missing.error.code, 'bad-request')
  const invalid = await handler('testBrowser', { config: { maxBrowserConcurrency: 0 } }, undefined, owner)
  assert.equal(invalid.ok, false)
  assert.equal(invalid.error.code, 'bad-request')
  const denied = await handler('testBrowser', { config: Config({}) }, undefined, { principal: { kind: 'guest' } })
  assert.equal(denied.ok, false)
  assert.equal(denied.error.code, 'forbidden')
})
