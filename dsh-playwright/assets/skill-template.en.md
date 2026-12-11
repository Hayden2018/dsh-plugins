## Choosing a tool

- `browser_status`: current URL, title, pending dialog, and error counts.
- `browser_eval`: structured lists (cards, prices, links as JSON), app state, or pages with poor accessibility.
- `browser_snapshot`: an interaction map with `[ref=eN]` and iframe `[ref=f1eN]` ids. Scope it with `ref`, `selector`, `depth`, or `limit`. It is not for long prose.
- `browser_extract`: prose reading (articles, job descriptions, reviews). Page through long text with `offset`.
- `browser_screenshot`: visual ground truth only — checks after a write (prefer an element crop), overlays, unlabeled icons, or canvas UI.
- `browser_html`: last resort; scope it to a small element.
- `browser_logs`: console messages, page errors, and failed or 4xx/5xx requests when a page misbehaves.

## Reliable patterns

- Wait for a condition: prefer `domcontentloaded` on `browser_open` plus `browser_wait` with `selector`, `ref`, or `url` over `networkidle` or a blind sleep.
- Prefer `browser_snapshot` and act by `ref` on interactive pages and pages with iframes; a ref pierces iframes. Refs belong to the latest snapshot, so take a new one after the page changes.
- Parallel reads, serial writes: batch read-only calls, but serialize form writes (`browser_fill` → `browser_type` → `browser_upload` → verify → submit) to avoid focus races in React and `contenteditable` fields.
- Uploads: `browser_upload` targets an `<input type="file">`, including a hidden one, with no click side effects. Use `triggerClick: true` only for a button that is known to open a file chooser.
- Dialogs: `alert()` is accepted automatically; `confirm`, `prompt`, and `beforeunload` pause the action and report their message. Resolve them with `browser_dialog`, or pass `dialog` to the action when the answer is known. Ask the user first when the choice is destructive.

## General recovery tactics

- A selector failed or the element is invisible: inspect the current DOM with `browser_eval`, refresh `browser_snapshot` and act by `ref`, or narrow with `visibleOnly` and `nth`.
- An unlabeled button shows as `- generic [cursor=pointer]`: read its `class`, `data-testid`, or `title` with `browser_eval`, or take a screenshot to see the icon.
- An extract is empty: wait for the element with `browser_wait`, then check `browser_status` and `browser_logs`.
- A click or scroll silently fails: a viewport screenshot shows post-hydration modals and cookie walls, and `browser_status` shows a pending dialog.
- After navigation, confirm the current URL and title with `browser_status` before acting.
- List tabs with `browser_tabs({})`; if the API requires every field, use `browser_tabs({index:null,url:null,close:false})`. Optional arguments accept `null` as omission. Do not use `index:0` as a placeholder: it selects the first tab. To switch, supply exactly one selector and leave the other omitted or null (for example, `{index:null,url:"portal",close:false}`); `close:true` requires a target.
- In attach mode, `browser_open` navigates the currently selected tab unless `newTab: true` is passed. Check `browser_tabs` first, or open a new tab, and do not overwrite a page the user may be reading. `PW_CDP_PAGE` is a selection preference, not a persistent pin. `browser_close` disconnects and does not close the user's browser.
- If the task needs existing logins and the current browser is a fresh plugin-launched instance, call `browser_attach` to connect to the browser the user is using. The user may need to enable remote debugging and approve a connection. Use `browser_attach({endpoint:"launch"})` to return to a plugin-launched browser.
- If a page hint supplied to `browser_attach` does not match a tab, treat that as an error; do not silently choose a different tab. With no page hint and no available tabs, attach mode may create a blank tab.
- If an attach times out before the WebSocket handshake, check whether the browser is waiting for user approval. If the handshake completed but initialization timed out, a tab renderer may be unresponsive; use diagnostics and ask the user to close that tab. Do not retry `browser_attach` in a loop. A read-only `browser_status` never connects on its own.
- If `browser_tabs` or `browser_status` marks a tab `(not responding)`, its renderer did not respond within the round-trip budget. Switch to another tab and ask the user to close the stuck one. A plain `(untitled)` only means the page has no title.
- Cancellation settles the tool call promptly, but does not force-stop an underlying operation whose browser API does not support cancellation.

## Boundary

CAPTCHAs, sliders, and hidden elements are the target site's anti-automation defenses, not plugin faults. Do not attempt to bypass them or retry the same action more than twice. The user completes CAPTCHAs manually; switch to an alternative site or stop and report the situation honestly.
