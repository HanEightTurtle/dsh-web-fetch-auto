# dsh-web-fetch-auto

A DeepSeek Harness bundle that registers a `ctx.web` fetch provider named
`auto`: fast anonymous HTTP first, then a real Chromium driven by `patchright`
when a page needs JavaScript or hits a bot challenge. The browser is either a
local executable (configured or auto-detected by file existence; no port or
protocol probing and no browser download) or a running CDP / Playwright
browser-server endpoint. Loopback, private, link-local and reserved destinations
are blocked by default in both tiers, including redirects and browser
subresources (enable `allowPrivateAddresses` to opt in). Local browsers route
every request through a loopback bridge that applies the DSH proxy policy per
request. Successful results are cached briefly, browser concurrency and idle
lifetime are bounded, and a browser fallback that still lands on a challenge or
unresolved shell is reported as an error. Transport failures use short model-facing messages while raw details stay in the error cause and debug logs. It replaces the fetch backend only —
`web_fetch`'s schema, prompt text and result card stay in
`@deepseek-ai/dsh-tool-web`, so no tool context is added.

Open **Plugins → Auto web fetch** to edit the settings: browser mode, browser
source (local executable path or endpoint), connection protocol, browser
endpoint and proxy (use `http://` or `socks5h://`); the proxy row's **Test**
button checks reachability from the DSH Host process (not from the browser),
and the browser source row's **Test browser** button connects/launches the
configured browser and renders a trivial probe document.
Timeouts, limits, User-Agent,
headless mode and launch options live in the collapsed **Advanced options**.
Defaults use headless launch, an empty User-Agent (each tier keeps its own
identity, keeping the browser UA aligned with its client hints) and
patchright's automation-safe launch defaults. Browser launch arguments from
`launchArgs`, `playwrightArgs`, and `launchOptions.args` are merged so the
AutomationControlled default is always kept.
With no endpoint configured the plugin uses `$DSH_BROWSER_ENDPOINT` / legacy
`$DSH_BROWSER_CDP_ENDPOINT`, otherwise launches the local browser. See
[docs/DETAIL.md](docs/DETAIL.md) for tiers, configuration, requirements and
limitations.

## Requirements

- DeepSeek Harness `0.2.2-rc.5` with the `@deepseek-ai/dsh-web`,
  `@deepseek-ai/dsh-http-proxy` and `@deepseek-ai/schemastery` peers, and
  Node.js `>=24.9.0`.
- **A browser** for the tier-2 path: an existing local Chrome/Chromium
  executable (configured by path or auto-detected in common system install
  locations), or a running CDP / Playwright browser-server endpoint. The plugin
  never downloads a browser. Static pages never need one.
- `impit` and `patchright` are runtime dependencies of this bundle.

## Install

Install the bundle from **Plugins → Add plugin** in DSH (or with
`plugin_manager`'s `install_bundle`) from npm:

```text
dsh-web-fetch-auto
```

Use the Plugins page or `install_bundle` rather than `dsh plugin add` alone:
the latter only forwards to pnpm and does not select the bundle in the profile.
The Plugins page can update registry installs by version. Available versions:

```sh
npm view dsh-web-fetch-auto version
```

The repository can also be installed from Git pinned to a full commit, but
prefer the npm package for normal use. Current DSH Git update checks accept
only 40-character commit hashes, while this repository uses SHA-256
64-character commits, so a Git install cannot be updated in place through
DSH's Update action. A local directory `link:` install is also supported for
development.

Release publishing runs in CI: pushing a `vX.Y.Z` tag triggers the `publish`
workflow, which fails if the tag and `package.json`'s `version` disagree and
otherwise publishes through npm's trusted publisher. No npm token is stored in
the repository or in Actions secrets.

The package's `cordis.patch.yml` pins the Web fetch provider to `auto` and
inserts the `web-fetch-auto` row, so a normal install needs no manual YAML.
The built-in `http` provider stays mounted as the manual escape hatch: switch
the Web fetch provider in settings to `http` to bypass this bundle.

## Configuration

The basic form configures browser mode, browser source, connection protocol,
browser endpoint and proxy. User-Agent, headless mode, navigation condition,
timeouts, limits, launch arguments and the advanced JSON fields live under
**Advanced options**. Saving writes the row config through the profile's
config editor and restarts the plugin. The complete field table and defaults
are in [docs/DETAIL.md](docs/DETAIL.md#configuration).

## Development

```sh
npm run check   # syntax and manifest checks
npm test        # offline policy, HTTP, proxy and fake-driver tests
```

`npm test` runs the unit and adapter suites in a throwaway copy of the package,
so the plugin directory keeps no `node_modules` links that could shadow the
profile's resolution. The tests use the peers from the local DSH installation
when present, otherwise the peers installed by `npm ci`; set `DSH_INSTALL_DIR`
to point at a specific DSH installation. Set `BROWSER_TEST_ENDPOINT` (or the
legacy `CDP_TEST_ENDPOINT`) to also run the smoke test against a real browser or
Playwright browser server. With no endpoint set, that smoke test is reported as
skipped.

## License

MIT. Current version: `0.0.5`.
