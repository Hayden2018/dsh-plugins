# playwright-browser

High-efficiency **5-tool** browser automation plugin for DSH (DeepSeek Harness), powered directly by `playwright-core` in the Host process with no external bridge service required.

## Highlights

- **5 compound tools built to minimize LLM turns**:
  - **`browser_navigate`** — Switch mode or attach over CDP, open a URL (auto-opening a tracked new tab when attached to a pre-existing user tab), wait on an optional `waitFor` condition, run adaptive DOM/network settle, and return an initial observation (`interactive` by default).
  - **`browser_act`** — Run a single action or an ordered `steps[]` batch serially (`click`, `fill`, `type`, `select`, `press`, `upload`, `wait`, `scroll`, `dialog`) with fail-fast execution, automatic fresh `interactive` recovery snapshot on error, adaptive settle, and compact `diff` observation.
  - **`browser_inspect`** — Read-only multi-signal inspection in one call (`interactive`, `diff`, `snapshot`, `text`, `html`, `screenshot`, `logs`, `status`, `tabs`).
  - **`browser_run`** — Execute async Playwright scripts inside a restricted `node:vm` sandbox (no `process`, `require`, or filesystem globals) with a safe `page` facade and `{ openTab, tabs, switchTab, closeOpenedTabs, settle, snapshot, extract, sleep }` helpers—ideal for loops, scroll-and-scrape, and multi-tab flows.
  - **`browser_session`** — Manage browser lifecycle and tabs (`status`, `attach`, `launch`, `tabs`, `switch`, `close_tab`, `close`).
- **Adaptive DOM + XHR/fetch settle**: Automatically waits for active `xhr`/`fetch`/`document` requests and `MutationObserver` DOM activity to go quiet (`250 ms` quiet window, `2500 ms` cap by default) so you rarely need standalone wait turns.
- **Compact interactive snapshots & incremental diffs**: Prunes redundant structural wrappers and collapses bulky static chrome (`nav`/`header`/`footer`) when `main` or a dialog is present, and caches snapshots per tab to emit compact `+ Added/changed` / `- Removed` diffs after actions (falling back to full `interactive` on URL or major changes).
- **Tracked agent tabs & zero-turn cleanup**: Tabs opened by the agent are tracked (`[agent]`). Passing `cleanup: true` on `browser_navigate`, `browser_act`, `browser_inspect`, or `browser_run`—or calling `browser_session({ action: "close" })`—closes all agent-opened tabs and disconnects CDP without touching pre-existing user tabs.
- **Dialog & popup tracking**: `alert()` is accepted automatically; `confirm`, `prompt`, and `beforeunload` pause safely and resolve via `browser_act({ op: "dialog", action: "accept" | "dismiss", promptText? })` or inline `dialog` policy.
- **Safety boundaries**: Restricts navigation to `http:`, `https:`, `file:`, `chrome-extension:`, and `about:blank`, and blocks file uploads from credential directories (`.ssh`, `.aws`, `.gnupg`), browser profile directories, and the Windows system directory.
- **Screenshots**: Saved as PNGs under `PW_SHOT_DIR` and attached inline when the profile `attachments` service and model support image input.

## Tools

| Tool               | Purpose                                                                                                                            |
| ------------------ | ---------------------------------------------------------------------------------------------------------------------------------- |
| `browser_navigate` | Attach/switch mode, open a URL, wait for `waitFor`, settle DOM/XHR, and return an initial observation (`interactive` default)      |
| `browser_act`      | Run a single `op` or ordered `steps[]` batch (`click`, `fill`, `type`, `select`, `press`, `upload`, `wait`, `scroll`, `dialog`), settle, and return `diff` (or fresh `interactive` on failure) |
| `browser_inspect`  | Multi-signal read-only inspection (`interactive`, `diff`, `snapshot`, `text`, `html`, `screenshot`, `logs`, `status`, `tabs`)      |
| `browser_run`      | Sandboxed `node:vm` programmatic Playwright execution for loops, pagination, and multi-tab workflows in one turn                   |
| `browser_session`  | Read-only `status`, `attach`, `launch` (headless), `tabs`, `switch`, `close_tab`, and `close`                                      |

## Prepare a browser

`playwright-core` does not download a browser during package installation. This package requires `playwright-core` 1.64 or later, because snapshot refs resolve through `page.getByRef`. To install the Chromium build matching this checkout's installed `playwright-core`, run from `dsh-playwright/` after `pnpm install`:

```bash
pnpm exec playwright-core install chromium
```

Alternatively, set `PW_CHROMIUM_PATH` for the DSH process to an existing Chromium-family executable:

```bash
export PW_CHROMIUM_PATH="/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"
# Linux example: export PW_CHROMIUM_PATH="/usr/bin/google-chrome"
```

Requires **Node.js 20 or later**.

## Attach to an open browser

A plugin-launched browser starts with a fresh headless profile. To reuse a browser you are already signed into, pass `mode: "chrome"` / `"msedge"` / `"auto"` on `browser_navigate` or `browser_run`, call `browser_session({ action: "attach", endpoint: ... })`, or set `PW_CDP_ENDPOINT`:

```bash
export PW_CDP_ENDPOINT=chrome
# Or: export PW_CDP_ENDPOINT=http://127.0.0.1:9222
# Or: export PW_CDP_ENDPOINT=auto
```

For the `chrome` channel, Chrome 136 and later may require enabling remote debugging at `chrome://inspect/#remote-debugging` and approving each new CDP connection.

### Optional Windows auto-approval

In **Plugins → Playwright browser**, enable **Attempt auto approve on browser attachment** to attempt native Chrome consent approval on Windows. This option is **off by default** and is persisted as the live plugin Config field `attemptAutoApprove`; changing it does not disconnect the browser, and turning it off stops any pending approval helper. The toggle is unavailable on non-Windows hosts.

Approval is attempted only for a local `ws://` browser endpoint whose port and full path match Chrome's default-profile `DevToolsActivePort`, and only in windows owned by the `chrome.exe` listening on that port.

## Configuration

| Variable                | Default                             | Description                                                                                                                                                              |
| ----------------------- | ----------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `PW_LANG`               | host locale                         | Launch-page locale for a plugin-launched browser, as a BCP-47 tag (for example `en-US` or `zh-HK`; `en` maps to `en-US`). Attached browsers keep their own locale.        |
| `PW_CHROMIUM_PATH`      | automatic discovery                 | Specific browser executable path for a plugin-launched browser                                                                                                           |
| `PW_HEADLESS`           | `true`                              | Set to `false` to show a plugin-launched browser window; ignored in attach mode                                                                                          |
| `PW_NO_SANDBOX`         | unset                               | Set to `true` or `1` to launch Chromium with `--no-sandbox` on non-Linux hosts. Linux launches always use it.                                                            |
| `PW_SHOT_DIR`           | `shots/` under the plugin directory | Screenshot directory. Relative overrides resolve from the DSH process working directory; absolute screenshot filenames are used directly.                                 |
| `PW_MAX_SHOTS`          | `200`                               | Maximum number of auto-named `shot-*.png` files kept in `PW_SHOT_DIR`; `0` disables pruning. Explicitly named files are never pruned.                                    |
| `PW_CDP_ENDPOINT`       | unset                               | Default attach endpoint: a channel (`chrome`, `msedge`), `http://…`, `ws://…`, comma-separated fallbacks, or `auto` (`chrome`, then port `9222`)                         |
| `PW_CDP_PAGE`           | unset                               | Preferred tab URL or title substring when attaching; not a persistent pin                                                                                                |
| `PW_CDP_TIMEOUT`        | `20000`                             | CDP attach connection timeout in milliseconds                                                                                                                            |
| `PW_RTT_TIMEOUT`        | `1500`                              | Budget for incidental page round-trips such as reading a title                                                                                                           |
| `PW_IDLE_DISCONNECT_MS` | `0`                                 | Optional idle auto-disconnect timeout in milliseconds (`0` disables idle disconnect)                                                                                     |

## Bundled skill: `playwright-browser-tips`

The bundle provides an English `playwright-browser-tips` skill covering tool selection, ordered `browser_act` batching, `browser_run` strict-mode locator hygiene, zero-turn `cleanup: true`, recovery tactics, and the manual-CAPTCHA boundary. Users can also invoke it with `/playwright-browser-tips`.
