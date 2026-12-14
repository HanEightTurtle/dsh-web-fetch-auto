import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  classifyContentType,
  decodeBody,
  requireContentType,
  truncateChars,
  validateFetchUrl,
} from '../lib/policy.js'
import {
  escalationReason,
  looksLikeChallenge,
  looksLikeShell,
  visibleTextLength,
} from '../lib/classify.js'

const headers = (entries = {}) => ({ get: (name) => entries[name.toLowerCase()] ?? null })

test('validateFetchUrl accepts plain http and https', () => {
  assert.equal(validateFetchUrl('https://example.com/a?b=1').host, 'example.com')
  assert.equal(validateFetchUrl('http://127.0.0.1:8080/').protocol, 'http:')
})

test('validateFetchUrl rejects unsupported shapes', () => {
  assert.equal(validateFetchUrl('https://example.com').href, 'https://example.com/')
  assert.throws(() => validateFetchUrl('   '), { code: 'WEB_INVALID_URL' })
  assert.throws(() => validateFetchUrl('ftp://example.com/'), { code: 'WEB_INVALID_URL' })
  assert.throws(() => validateFetchUrl('https://user:pass@example.com/'), { code: 'WEB_BLOCKED_URL' })
  assert.throws(() => validateFetchUrl(`https://example.com/${'a'.repeat(2100)}`), { code: 'WEB_INVALID_URL' })
})

test('classifyContentType maps media types to seam kinds', () => {
  assert.equal(classifyContentType('text/html; charset=utf-8'), 'html')
  assert.equal(classifyContentType('application/xhtml+xml'), 'html')
  assert.equal(classifyContentType('text/plain'), 'text')
  assert.equal(classifyContentType('application/json'), 'text')
  assert.equal(classifyContentType('application/ld+json'), 'text')
  assert.equal(classifyContentType('application/xml'), 'text')
  assert.equal(classifyContentType('application/pdf'), undefined)
  assert.equal(classifyContentType('image/png'), undefined)
  assert.equal(classifyContentType(undefined), undefined)
  assert.equal(classifyContentType('   '), undefined)
  assert.equal(classifyContentType('application/javascript'), undefined)
  assert.throws(() => requireContentType(undefined), { code: 'WEB_UNSUPPORTED_CONTENT_TYPE' })
})

test('decodeBody honors the declared charset, defaults to utf-8, and rejects unknown labels', () => {
  assert.equal(decodeBody(new Uint8Array([0x68, 0x69]), 'text/plain; charset=utf-8'), 'hi')
  assert.equal(decodeBody(new Uint8Array([0x68, 0x69]), 'text/plain; charset="utf-8"'), 'hi')
  assert.equal(decodeBody(new Uint8Array([0x68, 0x69]), 'text/plain'), 'hi')
  assert.equal(decodeBody(new Uint8Array([0x80]), 'text/plain; charset=windows-1252'), '€')
  assert.throws(
    () => decodeBody(new Uint8Array([0x68, 0x69]), 'text/plain; charset=not-a-label'),
    { code: 'WEB_UNSUPPORTED_CONTENT_TYPE' },
  )
  assert.equal(decodeBody(new Uint8Array([0x68, 0x69]), 'text/plain; charset=utf-8,gbk'), 'hi')
  assert.throws(
    () => decodeBody(new Uint8Array([0xff]), 'text/plain; charset=utf-8,gbk'),
    { code: 'WEB_UNSUPPORTED_CONTENT_TYPE' },
  )
  assert.equal(
    decodeBody(new Uint8Array([0xe4, 0xb8]), 'text/plain; charset=utf-8,gbk', { truncatedByBytes: true }),
    '',
  )
})

test('truncateChars reports the cut', () => {
  assert.deepEqual(truncateChars('abcd', 4), { text: 'abcd', truncated: false })
  assert.deepEqual(truncateChars('abcde', 4), { text: 'abcd', truncated: true })
})

test('visibleTextLength ignores scripts, styles and markup', () => {
  const html = '<html><head><style>body{x:1}</style><script>var a = 1</script></head>'
    + '<body><!-- hidden --><h1>Hello</h1><p>world</p></body></html>'
  assert.equal(visibleTextLength(html), 'Hello world'.length)
})

test('a truncated script, style or comment cannot make a shell look populated', () => {
  for (const start of ['<script type="text/javascript">', '<style>', '<!--']) {
    const html = `<div id="root">loading</div>${start}${'x'.repeat(100_000)}`.slice(0, 100_000)
    assert.equal(visibleTextLength(html), 'loading'.length)
    assert.equal(looksLikeShell(html, 300), true)
  }
})

test('looksLikeShell detects an empty SPA shell only', () => {
  assert.equal(looksLikeShell('<div id="app"></div><script src="/app.js"></script>', 300), true)
  const shell = `<html><body><div id="root"></div>${' '.repeat(300)}<script src="a.js"></script>`
    + '<script src="b.js"></script><script src="c.js"></script></body></html>'
  assert.equal(looksLikeShell(shell, 300), true)
  assert.equal(looksLikeShell('<html><body><h1>Example Domain</h1></body></html>', 300), false)
  assert.equal(looksLikeShell(`${'<p>text</p>'.repeat(80)}<div id="root"></div>`, 300), false)
})

test('looksLikeChallenge needs an error status and a signature', () => {
  const body = '<html><title>Just a moment...</title><body>checking your browser</body></html>'
  assert.equal(looksLikeChallenge(403, headers({ 'cf-mitigated': 'challenge' }), body), true)
  assert.equal(looksLikeChallenge(503, headers({ server: 'cloudflare' }), body), true)
  assert.equal(looksLikeChallenge(503, headers({ server: 'cloudflare' }), '<h1>Service maintenance</h1>'), false)
  assert.equal(looksLikeChallenge(200, headers({ server: 'cloudflare' }), body), false)
  assert.equal(looksLikeChallenge(404, headers(), '<h1>gone</h1>'), false)
})

test('escalationReason stays quiet for ordinary pages and text', () => {
  const text = { kind: 'text', statusCode: 200, headers: headers(), html: '' }
  assert.equal(escalationReason(text, 300), undefined)
  const notFound = { kind: 'html', statusCode: 404, headers: headers(), html: '<h1>gone</h1>' }
  assert.equal(escalationReason(notFound, 300), undefined)
  const challenge = { kind: 'html', statusCode: 403, headers: headers({ 'cf-mitigated': 'challenge' }), html: 'x' }
  assert.equal(escalationReason(challenge, 300), 'challenge')
  const shell = {
    kind: 'html',
    statusCode: 200,
    headers: headers(),
    html: `<div id="root"></div>${' '.repeat(300)}<script src="a.js"></script><script src="b.js"></script><script src="c.js"></script>`,
  }
  assert.equal(escalationReason(shell, 300), 'shell')
})
