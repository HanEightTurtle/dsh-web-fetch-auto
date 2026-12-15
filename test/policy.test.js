import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  classifyContentType,
  decodeBody,
  requireContentType,
  truncateChars,
  validateFetchUrl,
  validateFetchDestination,
  isBlockedAddress,
  truncateHtml,
} from '../lib/policy.js'
import {
  escalationReason,
  looksLikeChallenge,
  looksLikeShell,
  visibleTextLength,
} from '../lib/classify.js'

const headers = (entries = {}) => ({ get: (name) => entries[name.toLowerCase()] ?? null })

test('validateFetchUrl accepts public http and https and blocks private destinations by default', () => {
  assert.equal(validateFetchUrl('https://example.com/a?b=1').host, 'example.com')
  assert.throws(() => validateFetchUrl('http://127.0.0.1:8080/'), { code: 'WEB_BLOCKED_URL' })
  assert.throws(() => validateFetchUrl('http://169.254.169.254/latest/meta-data/'), { code: 'WEB_BLOCKED_URL' })
  assert.equal(validateFetchUrl('http://127.0.0.1:8080/', { allowPrivateAddresses: true }).protocol, 'http:')
})

test('isBlockedAddress covers IPv4/IPv6 private, loopback and embedded ranges', () => {
  for (const address of ['127.0.0.1', '10.0.0.1', '172.16.0.1', '192.168.1.1', '169.254.169.254', '100.64.0.1', '::1', '::', 'fc00::1', 'fe80::1', '::ffff:127.0.0.1', '64:ff9b::a00:1']) {
    assert.equal(isBlockedAddress(address), true, address)
  }
  for (const address of ['8.8.8.8', '1.1.1.1', '2606:4700:4700::1111', '::ffff:8.8.8.8']) {
    assert.equal(isBlockedAddress(address), false, address)
  }
  assert.equal(validateFetchUrl('http://127.0.0.1./', { allowPrivateAddresses: true }).hostname, '127.0.0.1')
  assert.throws(() => validateFetchUrl('http://127.0.0.1./'), { code: 'WEB_BLOCKED_URL' })
})

test('validateFetchDestination rejects hostnames resolving to private addresses', async () => {
  await assert.rejects(
    validateFetchDestination('https://rebind.example/', { lookup: async () => [{ address: '127.0.0.1', family: 4 }] }),
    { code: 'WEB_BLOCKED_URL' },
  )
  const url = await validateFetchDestination('https://public.example/', { lookup: async () => [{ address: '93.184.216.34', family: 4 }] })
  assert.equal(url.host, 'public.example')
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

test('looksLikeChallenge recognizes error, soft and localized challenge pages', () => {
  const body = '<html><title>Just a moment...</title><body>checking your browser</body></html>'
  assert.equal(looksLikeChallenge(403, headers({ 'cf-mitigated': 'challenge' }), body), true)
  assert.equal(looksLikeChallenge(503, headers({ server: 'cloudflare' }), body), true)
  assert.equal(looksLikeChallenge(503, headers({ server: 'cloudflare' }), '<h1>Service maintenance</h1>'), false)
  assert.equal(looksLikeChallenge(200, headers({ server: 'cloudflare' }), body), true)
  assert.equal(looksLikeChallenge(200, headers(), '<html><body>请完成安全验证后继续访问</body></html>'), true)
  assert.equal(looksLikeChallenge(200, headers(), '<html><body>' + '作者讨论了 CAPTCHA 的历史与实现。'.repeat(80) + '</body></html>'), false)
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


test('looksLikeShell detects modern SPA and document.write shells without analytics false positives', () => {
  const todomvc = '<section class="todoapp"></section><script type="module" src="/assets/index.js"></script>'
  assert.equal(looksLikeShell(todomvc, 300), true)
  const docWrite = '<html><body><script>document.write(\'<h1>Quotes</h1>\')</script></body></html>'
  assert.equal(looksLikeShell(docWrite, 300), true)
  const counters = '<html><body><h1>Hi</h1>' + '<script src="https://www.google-analytics.com/analytics.js"></script>'.repeat(3) + '</body></html>'
  assert.equal(looksLikeShell(counters, 300), false)
})

test('truncateHtml cuts on a safe boundary and closes open raw-text blocks', () => {
  const html = '<div><p>hello</p><script>var x = "long string"</script><p>after</p></div>'
  const cut = truncateHtml(html, 26)
  assert.equal(cut.truncated, true)
  assert.match(cut.text, /<\/script>$/)
  assert.doesNotMatch(cut.text, /<p$/)
})


test('TodoMVC-style page with two app scripts and 155 visible chars escalates', () => {
  const html = '<section class="todoapp"></section><p>' + 'footer text '.repeat(15).trim() + '</p>'
    + '<script src="js/director.js"></script><script src="js/bundle.js"></script>'
  assert.equal(looksLikeShell(html, 300), true)
  assert.equal(looksLikeShell(html, 100), false)
})


test('a short static page with one ordinary script does not escalate', () => {
  const example = '<!doctype html><html><head><title>Example Domain</title></head><body>'
    + '<div><h1>Example Domain</h1><p>This domain is for use in illustrative examples in documents. '
    + 'You may use this domain in literature without prior coordination or asking for permission.</p>'
    + '<p><a href="https://www.iana.org/domains/example">More information...</a></p></div>'
    + '<script src="/s.js"></script></body></html>'
  assert.equal(looksLikeShell(example, 300), false)
  const inlineStatic = '<html><body><h1>Docs</h1><p>' + 'Short static content.'.repeat(5)
    + '</p><script>window.__theme = "dark"</script></body></html>'
  assert.equal(looksLikeShell(inlineStatic, 300), false)
  const singleWithEmptyMount = '<section class="todoapp"></section><p>footer</p><script src="/bundle.js"></script>'
  assert.equal(looksLikeShell(singleWithEmptyMount, 300), true)
})
