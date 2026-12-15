# Auto web fetch

`web_fetch` already exists in DeepSeek Harness: `@deepseek-ai/dsh-tool-web` owns
its schema, prompt text and result card, and asks `ctx.web` for the body. This
bundle registers one more `ctx.web` fetch provider with the id `auto` and pins
the composition to it. The tool itself is untouched, so the model sees the same
`web_fetch(url)`, the same description and the same result card — only the
backend that retrieves the page changes.

Open **Plugins → Auto web fetch** to configure it. The page reads the running
row config and saves a validated candidate through the profile's configEditor;
the plugin restarts after a save. The basic form shows browser mode, browser
source (local executable path or browser endpoint), connection protocol,
browser endpoint and proxy; the proxy row has a **Test** button that probes
reachability from the DSH Host process (not from the browser) using the current
form value, and the browser source row has a **Test browser** button that
connects/launches the configured browser and renders a trivial probe document.
User-Agent, headless mode, navigation condition, limits, timeouts, launch
arguments, destination-policy and lifecycle options, and the advanced JSON
fields are folded under **Advanced options**.

The built-in `http` provider stays mounted. Switch the Web fetch provider in
settings to `http` to bypass this bundle, or remove the bundle to return the
composition to its original backend.

## Destination policy

Both tiers enforce the same destination policy. By default, loopback, private,
link-local, carrier-grade NAT, multicast and other reserved IPv4/IPv6 ranges are
rejected with `WEB_BLOCKED_URL`, including hostnames that resolve to such
addresses (`validateFetchDestination`). The check covers:

- the initial URL;
- every HTTP redirect hop;
- every browser request, including main-frame redirects and subresources, via
  Playwright/Chromium request interception;
- a redirect hop cap of five in both tiers.

Set `allowPrivateAddresses: true` to permit local/intranet destinations when the
deployment intentionally fetches them. The built-in `http` provider is still a
separate manual escape hatch and does not share this policy.

## How a fetch is served

A request always starts as anonymous HTTP. When the DSH proxy policy routes a
request through a proxy, `impit` sends the GET with a Chrome TLS and HTTP/2
fingerprint and an explicit `proxyUrl`; when no ambient proxy variables are set,
direct requests also use `impit`. If ambient proxy variables exist but the DSH
policy decides a URL is direct (for loopback, `NO_PROXY`, or a direct scheme),
the request goes through the process-wide DSH fetch dispatcher instead, because
`impit` would otherwise read its own environment proxy settings and bypass that
decision. Redirects are followed manually (up to five hops), revalidating every
target URL against the destination policy, rejecting malformed `Location`
headers as `WEB_PROVIDER_ERROR`, and resolving the proxy policy for each hop.
Responses are capped by bytes and characters; HTML truncation cuts on a safe
boundary and closes open raw-text blocks. A missing `Content-Type` is rejected
as `WEB_UNSUPPORTED_CONTENT_TYPE`, unknown charset declarations are rejected
before the body is read, and malformed charset declarations that contain a
UTF-8 label use strict UTF-8 decoding.

`auto` then escalates to a browser only on evidence:

| Evidence | Escalation |
| --- | --- |
| Transport failure that is not DNS, refused-connection or certificate failure | Browser |
| DNS failure, refused/unreachable connection (including socket hang up, empty reply, connection reset, remote protocol error), certificate error, unsupported/missing media type, unsupported charset, or declared response size above the HTTP cap | Return the original error with a short diagnostic (for example `DNS lookup failed for "host"` or `connection failed for "host"`); raw transport details stay in `cause` and debug logs |
| Caller cancellation or request deadline | Stop with `WEB_ABORTED` or `WEB_FETCH_TIMEOUT` |
| Challenge response: `cf-mitigated: challenge`, an error status with a challenge marker, or a 200/202 soft challenge page with a strong marker or a localized challenge phrase and little visible text | Browser |
| 2xx HTML whose visible text is under `minTextChars` and that carries framework markup, a dynamic/module script, at least two non-analytics app scripts, or one non-analytics script with an empty app mount point | Browser |
| Any other response, including ordinary 404/500 pages, text and JSON | Returned as is |
| `browser: always` | Every HTML page is rendered |
| `browser: never` | HTTP only |

When the browser tier fails after a challenge-page HTTP result, the fetch throws
a `WebError` describing the anti-bot challenge instead of returning the
challenge page as content. A shell whose rendered visible text is unchanged from the HTTP shell is also
reported as an unresolved shell error; equal-length content changes such as
`Loading...` to `Sync JS` count as rendered content. Rendered
results are checked for challenge pages, empty-loading timeout documents, and
visible-content growth before being returned.

Successful results are cached in memory for `cacheTtlMs` (default 30 s) up to
`maxCacheEntries` (default 32).

The browser tier drives a real Chromium in-process through `patchright` only
(same API as Playwright, patched against automation detection). With a remote
endpoint there is no local browser process or profile, though patchright still
creates a temporary artifacts directory; a local launch starts a Chromium child
process and creates temporary profile/artifacts directories. It gets a browser
in one of two ways:

1. **An existing endpoint.** `browserEndpoint` (or its deprecated alias
   `cdpEndpoint`), a `playwrightArgs` endpoint, or `$DSH_BROWSER_ENDPOINT`
   (legacy `$DSH_BROWSER_CDP_ENDPOINT`) is used. No local port or protocol is
   probed. CDP endpoints use `connectOverCDP`; a Playwright browser-server
   endpoint uses `chromium.connect`. `connectMode: auto` picks `endpoint` for
   WebSocket URLs without `/devtools/` or when `playwrightArgs` selects
   `--endpoint`, otherwise CDP; `cdp` and `endpoint` force a protocol. A
   browserless sidecar, a desktop Chrome started with
   `--remote-debugging-port`, or a Playwright browser server all work; the
   plugin downloads nothing and inherits whatever that browser does.
2. **A local launch.** With no endpoint, it launches the local Chromium with
   `patchright`. `chromeExecutablePath` selects the binary; empty auto-detects
   an installed system Chrome/Chromium executable (file existence only),
   including per-user Windows Chrome/Chromium paths under `%LOCALAPPDATA%`.
   `chromeChannel`/`--channel` can select a channel instead. The plugin never
   downloads a browser automatically. Defaults are headless, an empty
   User-Agent (each tier keeps its own identity), and
   `--disable-blink-features=AutomationControlled`; `launchArgs`,
   `playwrightArgs` launch flags and `launchOptions.args` are merged, so the
   AutomationControlled default is always kept.

Every fetch gets a fresh browser context, so cookies and storage never leak
between fetches, and downloads are disabled. Concurrent browser renders are
bounded by `maxBrowserConcurrency` (default 2) with FIFO waiting. Cancelling a
request closes its own context, and cancellation while queued or starting removes
it from the queue. After the last render finishes, the shared connection and
loopback bridge are closed after `browserIdleTimeoutMs` (default 60 s; 0
disables idle reclaim). Three consecutive connection/launch failures open a
short 30-second cooldown circuit. Unloading the plugin closes the shared
connection.

The browser context blocks requests of the configured `blockResourceTypes`
(default `image`, `font`, `media`) and applies the destination policy to every
request before it is sent; blocked main-frame requests fail the render.

### Browser proxy routing

- With an explicit `proxy` config, the browser context uses that proxy for all
  requests.
- With no explicit `proxy`, a local launch or loopback CDP endpoint uses an
  in-process loopback bridge. The browser context always points at the bridge,
  which asks the DSH proxy policy (`proxyRouteFor`) for every HTTP request and
  CONNECT tunnel before forwarding it directly or through that route's upstream
  proxy. This keeps `NO_PROXY` host/domain suffix rules, port-scoped entries,
  CIDR non-matches, whole-`127.0.0.0/8` loopback behavior and per-scheme proxies
  aligned with the DSH policy, including subresources.
- A remote (non-loopback) endpoint cannot reach the loopback bridge. There:
  - If the requested URL is proxied, the context gets that proxy plus a Chromium
    bypass list built from `NO_PROXY`.
  - If the requested URL is direct because of a host/domain `NO_PROXY` rule,
    the context gets a same-scheme proxy (discovered with local route probes of
    random hostnames that never make a network request) so external
    subresources still use the configured proxy, while the bypass list keeps
    the requested host direct.
  - If the direct decision cannot be represented by Chromium's bypass list
    (a port-scoped rule, CIDR range, or no same-scheme proxy while the other
    scheme is proxied), the browser tier fails rather than silently sending the
    main navigation through a different route.
- If policy resolution fails, the fetch fails with `WEB_PROVIDER_ERROR` rather
  than silently connecting directly.

The browser tier verifies TLS certificates by default. `ignoreHttpsErrors`
opts in to ignoring certificate errors for pages rendered through the browser,
which weakens HTTPS verification and should be used only for trusted targets.

A navigation timeout still returns the rendered HTML only when a final main-frame
HTTP response arrived (not an intermediate redirect), the committed page URL
is not `about:blank`, and the document has more than a loading/empty shell; the
response's real status is kept. A navigation with no HTTP response is reported
as a browser failure rather than fabricated as HTTP 200.

## Requirements

- **DeepSeek Harness** `0.2.2-rc.5` with its `@deepseek-ai/dsh-web`,
  `@deepseek-ai/dsh-http-proxy` and `@deepseek-ai/schemastery` peers, and
  Node.js `>=24.9.0`.
- **A browser** for the tier-2 path: either a running CDP endpoint or Playwright
  browser server, or an existing local Chrome/Chromium executable (configured by
  path or auto-detected in common system install locations and per-user Windows
  paths). The plugin never downloads a browser. Static pages never need one. A
  Playwright browser server and the bundled client should use a compatible
  Playwright version (this bundle pins the patchright/Playwright 1.62 line,
  matching DSH's bundled Playwright gateway).
- **impit** and **patchright** are npm dependencies of this bundle.

## Configuration

Set fields under the `web-fetch-auto` row in the profile patch. Every field has a
default.

| Field | Default | Meaning |
| --- | --- | --- |
| `browser` | `auto` | `auto`, `always` or `never`; selects the escalation policy above. |
| `browserEndpoint` | `""` | Existing browser endpoint: a CDP URL (`http://host:port`, `ws://host/devtools/browser/…`) or a Playwright browser-server URL (`ws://host:port/…`, for example `ws://127.0.0.1:3000/chromium/playwright`). Empty uses `$DSH_BROWSER_ENDPOINT` (legacy `$DSH_BROWSER_CDP_ENDPOINT`), otherwise launches locally. Cannot disagree with a `--endpoint`/`--cdp` argument. |
| `cdpEndpoint` | `""` | Deprecated alias of `browserEndpoint`, kept for existing profiles. |
| `connectMode` | `auto` | `cdp` connects with `connectOverCDP`; `endpoint` connects to a Playwright browser-server endpoint with `chromium.connect`; `auto` picks `endpoint` for WebSocket URLs without `/devtools/` or when `playwrightArgs` selects `--endpoint`, otherwise CDP. |
| `chromeExecutablePath` | `""` | Local Chrome/Chromium executable path. Empty auto-detects an installed system executable by file existence (including `%LOCALAPPDATA%` Chrome/Chromium on Windows). The plugin never downloads a browser. |
| `playwrightArgs` | `[]` | Playwright CLI-style arguments: `--endpoint <url>`, `--cdp <url>`, `--connect-timeout <ms>`, `--channel <name>`, `--executable-path <path>`, `--headless[=true\|false]`, `--headed`. Endpoint values must be valid `http(s)://` or `ws(s)://` URLs; `--endpoint` and `--cdp` cannot be combined. Unrecognized flags (or flags after `--`) are passed to a local Chromium launch. CLI flags override the matching scalar config fields. |
| `connectOptions` | `{}` | Extra object passed to Playwright's `connect`/`connectOverCDP`, overriding derived defaults (for example `headers`, `timeout`, `slowMo`). |
| `connectTimeoutMs` | `5000` | Connection timeout in milliseconds (overridden by `--connect-timeout` or `connectOptions.timeout`). |
| `launchOptions` | `{}` | Extra object passed to Playwright's local `chromium.launch`, overriding derived defaults. `launchOptions.args` is merged after the derived args; the `AutomationControlled` default is always kept. |
| `launchArgs` | `[]` | Additional Chromium launch arguments for a local launch; `--disable-blink-features=AutomationControlled` is always kept. |
| `headless` | `true` | Whether a local launch is headless. |
| `chromeChannel` | `""` | Local launch channel, e.g. `chrome` or `chromium`. |
| `waitUntil` | `load` | Navigation condition. `load` returns after the load event; `networkidle` waits for 500 ms of network quiet and can time out on pages with long polling or streaming. |
| `browserTimeoutMs` | `15000` | Navigation bound. Keep it below the tool call budget (`web_fetch`'s `fetchTimeoutMs`, 30 s by default) so a timed-out page can still return its rendered DOM before the tool deadline cancels everything. |
| `maxResponseBytes` | `5000000` | HTTP body byte cap. |
| `maxBodyChars` | `100000` | Decoded body character cap. HTML is cut on a safe tag boundary with open script/style blocks closed. |
| `maxHtmlChars` | `400000` | Rendered HTML character cap after the DOM has been serialized. |
| `minTextChars` | `300` | Visible-text threshold for the JavaScript-shell check. Below it, framework markup, dynamic/module scripts, at least two non-analytics app scripts, or one such script with an empty app mount point escalates to the browser. |
| `userAgent` | `""` | `User-Agent` for both tiers; empty keeps each tier's own identity (impit's impersonated identity and the browser's real UA/client hints). |
| `ignoreHttpsErrors` | `false` | Ignore TLS certificate errors in the browser tier. Off by default; enabling weakens HTTPS verification. |
| `proxy` | `""` | Explicit proxy URL applied uniformly to HTTP and the browser; use `http://` or `socks5h://`. `socks5h://` resolves DNS through the proxy in both tiers (`impit` gets `socks5h://`; Chromium's context proxy is given `socks5://`, whose SOCKS5 mode also resolves remotely). Plain `socks5://` resolves names locally and may fail with proxies that only accept hostnames; `socks4://` is also accepted. Empty follows the process-wide DSH proxy policy, including `NO_PROXY`. Authenticated SOCKS proxies are rejected because Chromium's per-context proxy does not support them. The **Test** button checks reachability from the DSH Host process (TCP connect, plus a SOCKS5 no-auth greeting) and does not navigate the browser. |
| `requestTimeoutMs` | `30000` | Overall safety deadline for one fetch. |
| `allowPrivateAddresses` | `false` | Permit loopback, private, link-local and reserved destinations. Off by default to prevent SSRF. |
| `maxBrowserConcurrency` | `2` | Maximum concurrent browser renders; extra fetches wait in FIFO order. |
| `browserIdleTimeoutMs` | `60000` | Idle milliseconds before closing the shared browser connection and bridge; `0` disables idle reclaim. |
| `blockResourceTypes` | `["image","font","media"]` | Playwright resource types aborted in the browser tier. |
| `cacheTtlMs` | `30000` | In-memory cache lifetime for successful results; `0` disables caching. |
| `maxCacheEntries` | `32` | Maximum cached successful results. |

The timeout fields require integer milliseconds from 1 through 2,147,483,647;
idle/cache timeouts allow `0` to disable. The tool's own `fetchTimeoutMs` still
applies. The request deadline covers both tiers, including browser startup and
navigation.

Example Playwright connection arguments:

```yaml
- id: web-fetch-auto
  name: dsh-web-fetch-auto
  config:
    # Playwright browser server endpoint (chromium.connect), not CDP:
    playwrightArgs: ['--endpoint', 'ws://127.0.0.1:3000/playwright']
    connectOptions:
      headers: { Authorization: 'Bearer <token>' }
    # Or a CDP endpoint (connectOverCDP):
    # playwrightArgs: ['--cdp', 'http://127.0.0.1:9222']
```

`--endpoint` and `--cdp` speak different Playwright protocols; use
`--endpoint` for a Playwright browser server (`chromium.connect`) and `--cdp`
for a Chrome DevTools Protocol endpoint (`connectOverCDP`). A browser server
and a Playwright client should use compatible Playwright major/minor versions.
`connectMode` and the CLI endpoint flags must agree; conflicting configuration
is rejected at registration.

## Limitations

- An endpoint started by someone else is only as stealthy as that browser.
  `patchright` only patches a browser it launches; use a stealth Chromium image
  or a stealth browser behind the endpoint when that matters.
- A browserless/Chromium image does not solve Cloudflare interactive challenges
  by itself. A page that remains behind a challenge is reported as an error
  instead of being returned as if it were content.
- Browser rendering is a last resort, not a scraper: there is no selector, no
  click, no waiting for arbitrary content, no screenshot and no per-site
  session reuse. The output is the rendered DOM, which `dsh-tool-web` converts
  to Markdown with the same rules as any other HTML body.
- **Remote browser proxy routing is best-effort for subresources.** A browser
  on another machine or container cannot reach the loopback bridge. The context
  gets one proxy and a Chromium bypass list, so the main navigation is kept on
  its DSH route (the browser tier refuses if that route cannot be expressed),
  but a subresource on the other scheme or with a port-scoped bypass rule may
  not match the DSH policy exactly. Use a loopback/local browser or an explicit
  `proxy` config when exact browser routing matters.
- **Rendered DOM is serialized before caps apply.** `maxHtmlChars` and
  `maxBodyChars` truncate the string after `page.content()`, so a very large DOM
  can still consume memory before truncation. Browser downloads are disabled
  (`acceptDownloads: false`).
- **Proxied impit request-phase cancellation is bounded, not immediate.** When
  impit's native request has not yet received response headers, its JS wrapper
  cannot abort it directly; the request is bounded by the remaining request
  deadline through impit's native timeout.
- **The destination check is done before transport and on each browser/HTTP
  hop; it does not pin the DNS answer used by the transport against a later
  DNS rebind.** A hostile resolver could change an answer between validation
  and connect. For strict SSRF isolation combine this policy with network
  egress controls.

## Tests

`npm run check` runs syntax checks plus the manifest/locale/icon checker.
`npm test` runs the policy, local HTTP and fake-driver tests. They cover
destination blocking, response limits, redirects and per-hop proxy resolution,
shell/challenge detection, cancellation, timeouts, status propagation, proxy
bridge routing, TLS defaults, navigation timeout retention and response
selection, browser post-validation, concurrency/idle/circuit behavior, launch
fallback and reconnection.

Set `BROWSER_TEST_ENDPOINT` (or legacy `CDP_TEST_ENDPOINT`) to include the
real-browser smoke test, for example
`BROWSER_TEST_ENDPOINT=http://127.0.0.1:9222 npm test` or
`BROWSER_TEST_ENDPOINT=ws://127.0.0.1:3000/chromium/playwright npm test`. It
checks the rendered DOM of two fixture pages and verifies that the browser loads
an external script through a local fixture proxy. The browser must be able to
reach the test process. With no endpoint set, the suite reports this test as
skipped.
