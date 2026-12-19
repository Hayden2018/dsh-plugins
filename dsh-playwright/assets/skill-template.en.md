# Playwright Browser Tactics & Recovery

## Choosing the Fastest Tool (Minimize LLM Turns)

- **Single-page read or first visit:** `browser_navigate({ url, mode, observe: "text" | "interactive" })`. Add `cleanup: true` if that single read finishes the whole task.
- **Multi-step UI interaction on one page:** `browser_act({ steps: [...], observe: "diff" })`. Put `fill` + `click` + `wait` + `click` in one ordered batch instead of separate turns.
- **Loops, pagination, scroll-and-scrape, or multi-URL audits:** `browser_run({ code, mode, cleanup })`. One script replaces 5–15 sequential turns.
- **Visual/diagnostic verification:** `browser_inspect({ include: ["screenshot", "logs"] })` — fetch multiple signals in 1 call (add `cleanup: true` if it is the final step).

## High-Leverage Patterns

### 1. One-Turn Entry in Live Chrome

```json
{
  "url": "https://console.cloud.google.com/auth/overview",
  "mode": "chrome",
  "observe": "interactive"
}
```

Auto-attaches to Chrome, opens a tracked new tab when the active tab is a user tab (reusing an existing agent tab on subsequent navigations), settles SPA hydration, and returns pruned interactive refs in 1 turn.

### 2. Ordered Form Batch with Auto-Diff

```json
{
  "steps": [
    { "op": "fill", "ref": "e82", "text": "DayArc" },
    { "op": "click", "ref": "e93" },
    { "op": "wait", "selector": "[role=listbox]" },
    { "op": "click", "selector": "[role=option]:has-text('example@gmail.com')" },
    { "op": "click", "ref": "e108" }
  ],
  "observe": "diff"
}
```

If any step fails, execution halts immediately and returns the failing step index plus a fresh `interactive` recovery snapshot.

### 3. Programmatic Playwright Execution (`browser_run`)

`code` receives `{ page, openTab, tabs, switchTab, closeOpenedTabs, settle, snapshot, extract, sleep }`:

```js
const uris = [
  'http://localhost:3000/api/auth/callback',
  'https://app.example.com/api/auth/callback',
];
for (const uri of uris) {
  await page.getByRole('button', { name: /add uri/i }).click();
  await page.getByLabel(/uri/i).last().fill(uri);
}
await page.getByRole('button', { name: /^create$/i }).click();
await page.getByRole('dialog').waitFor({ state: 'visible' });
return await page.getByRole('dialog').innerText();
```

- **Avoid strict-mode collisions:** Never call unscoped `page.getByText('Label', { exact: true }).click()` on pages where the same text also appears in instructions or headings. Prefer `getByRole(...)`, container scoping (`form.getByText(...)`), or `.filter({ visible: true }).first()/.last()`.

### 4. Zero-Turn Cleanup

Pass `cleanup: true` on the final `browser_navigate`, `browser_act`, `browser_inspect`, or `browser_run` call (or call `browser_session({ action: "close" })`). All tabs created by the agent via `newTab: true` / `openTab()` are closed automatically before disconnecting; pre-existing user tabs are never touched. Pass `closeOpenedTabs: false` to keep them open.

## Reliable Details

- **Wait strategy:** Let `settle: true` (default) or `waitFor` handle SPA hydration; only include a `wait` step inside `steps[]` for a specific selector, text, or URL.
- **Uploads:** `op: "upload"` targets an `<input type="file">`, including a hidden one, with no click side effects. Use `triggerClick: true` only for a button known to open a file chooser.
- **Dialogs:** `alert()` is accepted automatically; `confirm`, `prompt`, and `beforeunload` pause safely and report their message. Resolve them via `browser_act({ op: "dialog", action: "accept" | "dismiss", promptText? })`, or pass `dialog` on the action when the answer is known. Ask the user first when the choice is destructive.

## Recovery Playbook

- **Interactive snapshot collapsed a nav bar you need:** Call `browser_inspect({ include: ["snapshot"], selector: "nav" })`.
- **Modal dialog paused a batch:** Resolve and observe in 1 call via `browser_act({ op: "dialog", action: "accept" | "dismiss", observe: "diff" })`.
- **CDP attach fails quickly (20s default):** Do not retry in a loop; inspect the diagnostics or ask the user to approve/close a stuck Chrome tab. `browser_session({ action: "status" })` is strictly read-only and never connects on its own.
- **Unresponsive tab (`(not responding)`):** Switch to another tab via `browser_session({ action: "switch", ... })` and ask the user to close the stuck one.
