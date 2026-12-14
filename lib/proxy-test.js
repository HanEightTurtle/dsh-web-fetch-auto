/**
 * Reachability probe for the settings page's proxy Test button. It runs in the
 * DSH Host process, so hostnames and loopback addresses are resolved from
 * DSH's network position rather than from the browser's. For SOCKS5 the probe
 * also performs the no-auth method greeting to verify the proxy accepts the
 * connection method this plugin uses.
 * @module dsh-web-fetch-auto/lib/proxy-test
 */

import net from 'node:net'

const DEFAULT_TIMEOUT_MS = 5000

function defaultPort(protocol) {
  if (protocol === 'https:') return 443
  if (protocol === 'http:') return 80
  return 1080
}

function stripBrackets(host) {
  return host.replace(/^\[|\]$/g, '')
}

function errorMessage(error) {
  const text = error instanceof Error ? error.message : String(error)
  return text.length > 300 ? `${text.slice(0, 297)}...` : text
}

function connectSocket(host, port, timeoutMs) {
  return new Promise((resolve, reject) => {
    const socket = net.connect({ host, port })
    let settled = false
    const finish = (error) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      socket.removeListener('connect', onConnect)
      socket.removeListener('error', onError)
      if (error === undefined) resolve(socket)
      else {
        socket.destroy()
        reject(error)
      }
    }
    const onConnect = () => finish()
    const onError = (error) => finish(error)
    const timer = setTimeout(() => finish(new Error(`connection timed out after ${timeoutMs} ms`)), timeoutMs)
    socket.once('connect', onConnect)
    socket.once('error', onError)
  })
}

function socks5NoAuth(socket, timeoutMs) {
  return new Promise((resolve, reject) => {
    let buffer = Buffer.alloc(0)
    let settled = false
    const finish = (error) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      socket.removeListener('data', onData)
      socket.removeListener('error', onError)
      socket.removeListener('close', onClose)
      if (error === undefined) resolve()
      else reject(error)
    }
    const onData = (chunk) => {
      buffer = Buffer.concat([buffer, chunk])
      if (buffer.length < 2) return
      if (buffer[0] !== 5) {
        finish(new Error('the proxy did not answer as SOCKS5'))
        return
      }
      const method = buffer[1]
      if (method === 0) {
        finish()
      } else if (method === 0xff) {
        finish(new Error('SOCKS5 proxy rejected the no-auth method (authentication required)'))
      } else {
        finish(new Error(`SOCKS5 proxy selected unsupported auth method ${method}`))
      }
    }
    const onError = (error) => finish(error)
    const onClose = () => finish(new Error('SOCKS5 proxy closed the connection before answering'))
    const timer = setTimeout(() => finish(new Error(`SOCKS5 handshake timed out after ${timeoutMs} ms`)), timeoutMs)
    socket.on('data', onData)
    socket.once('error', onError)
    socket.once('close', onClose)
    socket.write(Buffer.from([5, 1, 0]))
  })
}

/**
 * Test whether an explicit proxy is reachable from the DSH Host process.
 * @param {string} rawProxy - proxy URL (`http://`, `https://`, `socks4://`, `socks5://` or `socks5h://`).
 * @param {{ timeoutMs?: number }} [options] - probe timeout, in milliseconds.
 * @returns {Promise<{ reachable: boolean, host: string, port: number, scheme: string, latencyMs?: number, message?: string }>} the probe result.
 */
export async function testProxyConnectivity(rawProxy, options = {}) {
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS
  let url
  try {
    url = new URL(rawProxy)
  } catch {
    return { reachable: false, host: '', port: 0, scheme: '', message: 'proxy is not a valid URL' }
  }
  const scheme = url.protocol.slice(0, -1).toLowerCase()
  const host = stripBrackets(url.hostname)
  const port = Number(url.port) || defaultPort(url.protocol)
  if (host === '') return { reachable: false, host, port, scheme, message: 'proxy URL has no host' }

  const started = Date.now()
  const deadlineAt = started + timeoutMs
  const remaining = () => Math.max(1, deadlineAt - Date.now())
  let socket
  try {
    socket = await connectSocket(host, port, remaining())
    if (url.protocol === 'socks5:' || url.protocol === 'socks5h:') await socks5NoAuth(socket, remaining())
    return {
      reachable: true,
      host,
      port,
      scheme,
      latencyMs: Math.max(0, Date.now() - started),
    }
  } catch (error) {
    return {
      reachable: false,
      host,
      port,
      scheme,
      message: errorMessage(error),
    }
  } finally {
    socket?.destroy()
  }
}
