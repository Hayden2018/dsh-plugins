import { chromium } from 'playwright-core';
import {
  BROWSER_LOCALE,
  CDP_ENDPOINT,
  CDP_PAGE,
  CHROMIUM_PATH,
  CLOSE_BUDGET_MS,
  CONNECT_TIMEOUT_MS,
  DEFAULT_IDLE_DISCONNECT_MS,
  MAX_LOG_ENTRIES,
  MAX_LOG_TEXT_CHARS,
  RTT_BUDGET_MS,
} from './settings.js';
import { cdpCandidates, diagnoseEndpoint } from './cdp.js';
import { throwIfAborted, titleOf, withAbort, withBudget } from './async.js';
import { startChromeAutoApprove } from './win-cdp-auto-approve.js';

function supersededError() {
  return new Error('Browser setup was superseded by a newer session operation');
}

function safePageUrl(target) {
  try {
    return target && !target.isClosed() ? target.url() : '';
  } catch {
    return '';
  }
}

export function createBrowserSession({ autoApprove = () => false, onAutoApproveError = () => {} } = {}) {
  let browser = null;
  let page = null;
  let context = null;
  let mode = 'none';
  let attachedEndpoint = null;
  let endpointOverride;
  let generation = 0;
  let idleTimer = null;

  const matchedHints = new WeakMap();
  const snapshotCache = new WeakMap();
  const pendingRequests = new WeakMap();
  const agentOpenedPages = new Set();
  const approvalHelpers = new Set();
  const instrumentedPages = new WeakSet();
  const instrumentedContexts = new WeakSet();
  const logEntries = [];
  let logSeq = 0;
  let internalPageCreates = 0;
  let pendingDialog = null;
  let activeAction = null;
  let dialogBoundPage = null;

  function touchIdleTimer() {
    if (idleTimer) {
      clearTimeout(idleTimer);
      idleTimer = null;
    }
    if (DEFAULT_IDLE_DISCONNECT_MS > 0 && browser && browser.isConnected()) {
      idleTimer = setTimeout(() => {
        void disconnect({ closeOpenedTabs: false }).catch(() => {});
      }, DEFAULT_IDLE_DISCONNECT_MS);
      if (idleTimer.unref) idleTimer.unref();
    }
  }

  function pushLog(entry) {
    const capped = { ...entry };
    if (typeof capped.text === 'string' && capped.text.length > MAX_LOG_TEXT_CHARS) {
      capped.text = `${capped.text.slice(0, MAX_LOG_TEXT_CHARS)}… [truncated]`;
    }
    logEntries.push({
      seq: ++logSeq,
      ts: new Date().toISOString(),
      ...capped,
    });
    if (logEntries.length > MAX_LOG_ENTRIES) {
      logEntries.splice(0, logEntries.length - MAX_LOG_ENTRIES);
    }
  }

  function adjustPending(targetPage, delta) {
    const cur = pendingRequests.get(targetPage) || 0;
    pendingRequests.set(targetPage, Math.max(0, cur + delta));
  }

  function getPendingRequests(targetPage) {
    return pendingRequests.get(targetPage) || 0;
  }

  /**
   * A dialog never blocks the tool call that triggered it: an explicit policy
   * settles it in place, an alert is accepted, and any other dialog becomes the
   * pending dialog that pauses the action until browser_act({ op: "dialog" }) resolves it.
   */
  function onDialog(dialog) {
    const type = dialog.type();
    const message = dialog.message();
    const defaultValue = dialog.defaultValue();
    const action = activeAction;

    if (action && action.dialogPolicy) {
      const policy = action.dialogPolicy;
      const promptText = action.promptText;
      action.dialogPolicy = null;
      action.promptText = undefined;
      const handled = policy === 'accept' ? 'accepted' : 'dismissed';
      action.dialogs.push({ type, message, handled });
      const op =
        policy === 'accept'
          ? dialog.accept(promptText !== undefined ? String(promptText) : undefined)
          : dialog.dismiss();
      Promise.resolve(op).catch(() => {});
      return;
    }

    if (type === 'alert') {
      if (action) action.dialogs.push({ type, message, handled: 'accepted' });
      pushLog({ kind: 'console', level: 'info', text: `[alert] ${message}`, url: safePageUrl(page) });
      Promise.resolve(dialog.accept()).catch(() => {});
      return;
    }

    const entry = {
      dialog,
      type,
      message,
      defaultValue,
      page: dialogBoundPage || page,
      actionPromise: null,
    };
    pendingDialog = entry;
    if (action && action.onDialogPaused) {
      const notify = action.onDialogPaused;
      action.onDialogPaused = null;
      notify(entry);
    }
  }

  /** The dialog listener follows the current page so switching tabs cannot leak it. */
  function syncDialogListener(nextPage) {
    if (dialogBoundPage === nextPage) return;
    if (dialogBoundPage) {
      try {
        dialogBoundPage.off('dialog', onDialog);
      } catch {
        // Ignore errors from already-closed pages.
      }
      dialogBoundPage = null;
    }
    if (nextPage && !nextPage.isClosed()) {
      nextPage.on('dialog', onDialog);
      dialogBoundPage = nextPage;
    }
  }

  function attachPageListeners(targetPage) {
    if (!targetPage || instrumentedPages.has(targetPage)) return;
    instrumentedPages.add(targetPage);
    pendingRequests.set(targetPage, 0);

    targetPage.on('request', (req) => {
      const type = req.resourceType();
      if (type === 'xhr' || type === 'fetch' || type === 'document') {
        adjustPending(targetPage, 1);
      }
    });
    targetPage.on('requestfinished', (req) => {
      const type = req.resourceType();
      if (type === 'xhr' || type === 'fetch' || type === 'document') {
        adjustPending(targetPage, -1);
      }
    });
    targetPage.on('requestfailed', (req) => {
      const type = req.resourceType();
      if (type === 'xhr' || type === 'fetch' || type === 'document') {
        adjustPending(targetPage, -1);
      }
      const failure = req.failure();
      pushLog({
        kind: 'network',
        level: 'error',
        method: req.method(),
        url: req.url(),
        failure: failure && failure.errorText ? failure.errorText : 'failed',
      });
    });
    targetPage.on('console', (msg) => {
      pushLog({
        kind: 'console',
        level: msg.type(),
        text: msg.text(),
        url: safePageUrl(targetPage),
      });
    });
    targetPage.on('pageerror', (err) => {
      pushLog({
        kind: 'pageerror',
        level: 'error',
        text: err && err.message ? String(err.message) : String(err),
        url: safePageUrl(targetPage),
      });
    });
    targetPage.on('response', (res) => {
      const status = res.status();
      if (status >= 400) {
        pushLog({
          kind: 'network',
          level: status >= 500 ? 'error' : 'warning',
          method: res.request().method(),
          url: res.url(),
          status,
          statusText: res.statusText(),
        });
      }
    });
    targetPage.on('close', () => {
      agentOpenedPages.delete(targetPage);
      snapshotCache.delete(targetPage);
      pendingRequests.delete(targetPage);
      if (pendingDialog && pendingDialog.page === targetPage) {
        pendingDialog = null;
      }
      if (dialogBoundPage === targetPage) {
        dialogBoundPage = null;
      }
    });
  }

  /** Popups are pages the plugin did not create itself while an action is running. */
  function attachContextListeners(targetContext) {
    if (!targetContext || instrumentedContexts.has(targetContext)) return;
    instrumentedContexts.add(targetContext);
    targetContext.on('page', (newPage) => {
      attachPageListeners(newPage);
      if (internalPageCreates === 0 && activeAction) {
        activeAction.openedPages.push(newPage);
        if (activeAction.onPopup) {
          const notify = activeAction.onPopup;
          activeAction.onPopup = null;
          notify(newPage);
        }
      }
    });
  }

  function setCurrentPage(nextPage) {
    page = nextPage || null;
    if (page) attachPageListeners(page);
    syncDialogListener(page);
    return page;
  }

  async function resolveOpenedTabs(openedPages) {
    if (!openedPages || !openedPages.length || !context) return [];
    const live = context.pages().filter((candidate) => !candidate.isClosed());
    const tabs = [];
    for (const candidate of openedPages) {
      if (candidate.isClosed()) continue;
      if (safePageUrl(candidate) === 'about:blank') {
        // A popup starts blank; give it a brief moment to commit its first URL.
        await withBudget(candidate.waitForLoadState('commit'), 300, undefined);
      }
      if (candidate.isClosed()) continue;
      const index = live.indexOf(candidate);
      if (index >= 0) {
        tabs.push({ index, url: safePageUrl(candidate) });
      }
    }
    return tabs;
  }

  function pendingDialogInfo() {
    if (!pendingDialog) return null;
    if (pendingDialog.page && pendingDialog.page.isClosed()) {
      pendingDialog = null;
      return null;
    }
    return {
      type: pendingDialog.type,
      message: pendingDialog.message,
      defaultValue: pendingDialog.defaultValue,
    };
  }

  function assertNoPendingDialog() {
    const info = pendingDialogInfo();
    if (!info) return;
    throw new Error(
      `A ${info.type} dialog is open ("${info.message}"). Resolve it via browser_act({ op: "dialog", action: "accept" | "dismiss" }) before running other page actions.`
    );
  }

  function issueCounts() {
    let consoleErrors = 0;
    let pageErrors = 0;
    let networkErrors = 0;
    for (const entry of logEntries) {
      if (entry.kind === 'console' && entry.level === 'error') consoleErrors++;
      else if (entry.kind === 'pageerror') pageErrors++;
      else if (entry.kind === 'network') networkErrors++;
    }
    return { consoleErrors, pageErrors, networkErrors };
  }

  function nextGeneration() {
    for (const stop of approvalHelpers) stop();
    approvalHelpers.clear();
    return ++generation;
  }

  async function connectCandidate(candidate, signal, token, timeoutMs) {
    const effectiveTimeout = timeoutMs > 0 ? timeoutMs : CONNECT_TIMEOUT_MS;
    const stop = startChromeAutoApprove(candidate, {
      enabled: () => token === generation && autoApprove(),
      signal,
      timeoutMs: effectiveTimeout,
      onError: onAutoApproveError,
    });
    approvalHelpers.add(stop);
    try {
      return await acquire(
        () => chromium.connectOverCDP(candidate, { timeout: effectiveTimeout }),
        signal,
        token,
        closeResourceBounded
      );
    } finally {
      stop();
      approvalHelpers.delete(stop);
    }
  }

  function resolveEndpoint() {
    return (endpointOverride !== undefined ? endpointOverride : CDP_ENDPOINT) || null;
  }

  function clearState() {
    if (idleTimer) {
      clearTimeout(idleTimer);
      idleTimer = null;
    }
    const previous = { browser, mode };
    syncDialogListener(null);
    if (pendingDialog) {
      const dangling = pendingDialog;
      pendingDialog = null;
      Promise.resolve(dangling.dialog.dismiss()).catch(() => {});
    }
    logEntries.length = 0;
    agentOpenedPages.clear();
    browser = null;
    page = null;
    context = null;
    mode = 'none';
    attachedEndpoint = null;
    return previous;
  }

  function assertCurrent(token, signal) {
    throwIfAborted(signal);
    if (token !== generation) throw supersededError();
  }

  function disposeOnce(dispose) {
    let disposed = false;
    return async (resource) => {
      if (disposed) return;
      disposed = true;
      try {
        await dispose(resource);
      } catch {
        // Cleanup is best-effort; setup errors remain the reported failure.
      }
    };
  }

  async function closeResourceBounded(target, signal) {
    if (!target) return;
    const closing = Promise.resolve()
      .then(() => target.close())
      .catch(() => undefined);
    const bounded = withBudget(closing, CLOSE_BUDGET_MS, undefined);
    if (signal) await withAbort(bounded, signal);
    else await bounded;
  }

  async function bringToFrontBounded(target, signal) {
    if (!target) return;
    await withAbort(
      withBudget(
        Promise.resolve().then(() => target.bringToFront()),
        RTT_BUDGET_MS * 2,
        undefined
      ),
      signal
    );
  }

  async function rollbackResource(target, signal, token) {
    if (!target) return;
    if ((signal && signal.aborted) || token !== generation) {
      // Cleanup continues safely in the background, while the cancelled/stale call settles now.
      void closeResourceBounded(target);
      return;
    }
    const cleanup = closeResourceBounded(target);
    if (signal) {
      try {
        await withAbort(cleanup, signal);
      } catch {
        // Preserve the original setup error; the bounded cleanup continues in the background.
      }
    } else {
      await cleanup;
    }
  }

  async function acquire(factory, signal, token, dispose) {
    throwIfAborted(signal);
    const cleanup = disposeOnce(dispose);
    let abandoned = false;
    const pending = Promise.resolve().then(() => {
      assertCurrent(token, signal);
      return factory();
    });
    pending.then(
      (resource) => {
        if (abandoned || (signal && signal.aborted) || token !== generation) {
          void cleanup(resource);
        }
      },
      () => {}
    );
    try {
      const resource = await withAbort(pending, signal);
      if ((signal && signal.aborted) || token !== generation) {
        abandoned = true;
        void cleanup(resource);
        assertCurrent(token, signal);
      }
      return resource;
    } catch (error) {
      abandoned = true;
      // The pending operation may have resolved just before the abort race rejected.
      pending.then(
        (resource) => cleanup(resource),
        () => {}
      );
      throw error;
    }
  }

  async function pickAttachedPage(targetContext, hint, strict, signal) {
    throwIfAborted(signal);
    const needle = hint || CDP_PAGE;
    const pages = targetContext.pages().filter((candidate) => !candidate.isClosed());
    if (!pages.length) {
      if (strict && hint !== undefined) throw new Error(`no tab matching: ${hint}`);
      return null;
    }
    if (needle) {
      let unresponsive = 0;
      for (const candidate of pages) {
        throwIfAborted(signal);
        const { title, unresponsive: stuck } = await titleOf(candidate, signal);
        if (stuck) unresponsive++;
        if (`${candidate.url()} ${title}`.includes(needle)) {
          matchedHints.set(candidate, needle);
          return candidate;
        }
      }
      if (strict && hint) {
        throw new Error(
          `no tab matching: ${hint}` +
            (unresponsive ? ` (${unresponsive} tab(s) did not respond, so a match cannot be ruled out)` : '')
        );
      }
    }
    const web = pages.filter((candidate) => /^https?:/.test(candidate.url()));
    const pool = web.length ? web : pages;
    return pool[pool.length - 1];
  }

  async function createPage(targetContext, signal, token, trackAsAgent = false) {
    // Pages the plugin creates are not popups of the action that is running.
    internalPageCreates++;
    let created;
    try {
      created = await acquire(() => targetContext.newPage(), signal, token, closeResourceBounded);
    } finally {
      internalPageCreates--;
    }
    try {
      assertCurrent(token, signal);
      attachPageListeners(created);
      if (trackAsAgent) agentOpenedPages.add(created);
      return created;
    } catch (error) {
      // The page exists but must never escape a stale setup; do not delay abort settlement.
      void closeResourceBounded(created);
      throw error;
    }
  }

  async function publishPage(created, token, signal) {
    try {
      assertCurrent(token, signal);
    } catch (error) {
      void closeResourceBounded(created);
      throw error;
    }
    return setCurrentPage(created);
  }

  async function launchBrowser(signal, token) {
    // Linux containers usually cannot run Chromium's sandbox; other hosts keep it
    // unless PW_NO_SANDBOX opts out.
    const useNoSandbox =
      process.platform === 'linux' ||
      process.env.PW_NO_SANDBOX === 'true' ||
      process.env.PW_NO_SANDBOX === '1';
    const launchOptions = {
      headless: process.env.PW_HEADLESS !== 'false',
      args: useNoSandbox ? ['--no-sandbox', '--disable-dev-shm-usage'] : [],
    };
    if (CHROMIUM_PATH) launchOptions.executablePath = CHROMIUM_PATH;

    let localBrowser;
    try {
      localBrowser = await acquire(() => chromium.launch(launchOptions), signal, token, closeResourceBounded);
      assertCurrent(token, signal);
      const localContext = await acquire(
        () =>
          localBrowser.newContext({
            viewport: { width: 1280, height: 800 },
            locale: BROWSER_LOCALE,
          }),
        signal,
        token,
        closeResourceBounded
      );
      const localPage = await createPage(localContext, signal, token, true);
      assertCurrent(token, signal);
      browser = localBrowser;
      context = localContext;
      attachContextListeners(localContext);
      setCurrentPage(localPage);
      mode = 'launched';
      attachedEndpoint = null;
      touchIdleTimer();
      return localPage;
    } catch (error) {
      await rollbackResource(localBrowser, signal, token);
      throw error;
    }
  }

  async function attachBrowser(endpoint, hint, strict, signal, token, timeoutMs) {
    const candidates = cdpCandidates(endpoint);
    if (!candidates.length) {
      throw new Error(
        `No usable CDP endpoint from ${endpoint}. For a channel name, open chrome://inspect/#remote-debugging and enable "Allow remote debugging for this browser instance" first.`
      );
    }
    const tried = [];
    for (const candidate of candidates) {
      assertCurrent(token, signal);
      let localBrowser;
      try {
        localBrowser = await connectCandidate(candidate, signal, token, timeoutMs);
      } catch (error) {
        assertCurrent(token, signal);
        const { blob, stopRetrying } = await diagnoseEndpoint(candidate, error, signal);
        assertCurrent(token, signal);
        tried.push(`${candidate}:\n${blob}`);
        if (stopRetrying) break;
        continue;
      }

      let localContext;
      let ownsContext = false;
      try {
        assertCurrent(token, signal);
        localContext = localBrowser.contexts()[0] || null;
        if (!localContext) {
          try {
            localContext = await acquire(() => localBrowser.newContext(), signal, token, closeResourceBounded);
            ownsContext = true;
          } catch {
            assertCurrent(token, signal);
            localContext = null;
          }
        }
        if (!localContext) {
          await rollbackResource(localBrowser, signal, token);
          assertCurrent(token, signal);
          tried.push(`${candidate}:\nconnected but no browser context`);
          continue;
        }
        const localPage = await pickAttachedPage(localContext, hint, strict, signal);
        assertCurrent(token, signal);
        browser = localBrowser;
        context = localContext;
        attachContextListeners(localContext);
        setCurrentPage(localPage);
        mode = 'attached';
        attachedEndpoint = candidate;
        touchIdleTimer();
        return localPage;
      } catch (error) {
        if (ownsContext) await rollbackResource(localContext, signal, token);
        await rollbackResource(localBrowser, signal, token);
        throw error;
      }
    }
    throw new Error(`CDP attach failed (tried ${tried.length} endpoint(s)):\n${tried.join('\n')}`);
  }

  /**
   * Ensure the session matches a requested mode ("current" | "headless" | "chrome" | "msedge" | "auto" | CDP URL).
   */
  async function ensureMode(requestedMode, signal, { timeout } = {}) {
    throwIfAborted(signal);
    const m = requestedMode ? String(requestedMode).trim() : 'current';
    if (!m || m === 'current') {
      return { switched: false, mode };
    }
    if (m === 'headless' || m === 'launch' || m === 'local') {
      if (mode === 'launched' && browser && browser.isConnected()) {
        return { switched: false, mode };
      }
      await attach({ endpoint: 'launch' }, signal);
      return { switched: true, mode: 'launched' };
    }
    const candidates = cdpCandidates(m);
    if (mode === 'attached' && browser && browser.isConnected() && candidates.includes(attachedEndpoint)) {
      touchIdleTimer();
      return { switched: false, mode: 'attached', endpoint: attachedEndpoint };
    }
    const res = await attach({ endpoint: m, timeout }, signal);
    return { switched: true, mode: 'attached', endpoint: res.endpoint };
  }

  async function ensurePage(signal) {
    throwIfAborted(signal);
    touchIdleTimer();
    if (browser && !browser.isConnected()) {
      const token = nextGeneration();
      const previous = clearState();
      await closeResourceBounded(previous.browser, signal);
      assertCurrent(token, signal);
    }

    if (browser && browser.isConnected() && context) {
      const token = generation;
      if (page && !page.isClosed()) return page;
      if (mode === 'attached') {
        const next = await pickAttachedPage(context, undefined, false, signal);
        assertCurrent(token, signal);
        if (next) {
          return setCurrentPage(next);
        }
        // An attached browser can legitimately have no tabs. Create one in its existing
        // context rather than reconnecting and prompting for CDP consent again.
        const created = await createPage(context, signal, token, true);
        return publishPage(created, token, signal);
      }
      if (mode === 'launched') {
        const created = await createPage(context, signal, token, true);
        return publishPage(created, token, signal);
      }
    }

    if (browser) {
      const token = nextGeneration();
      const previous = clearState();
      await closeResourceBounded(previous.browser, signal);
      assertCurrent(token, signal);
    }

    const token = nextGeneration();
    const endpoint = resolveEndpoint();
    if (!endpoint) return launchBrowser(signal, token);
    const attachedPage = await attachBrowser(endpoint, undefined, false, signal, token);
    if (attachedPage) return attachedPage;
    assertCurrent(token, signal);
    const created = await createPage(context, signal, token, true);
    return publishPage(created, token, signal);
  }

  function liveAgentOpenedPages() {
    const live = [];
    for (const p of agentOpenedPages) {
      if (p.isClosed()) agentOpenedPages.delete(p);
      else live.push(p);
    }
    return live;
  }

  function isAttached() {
    return mode === 'attached' && Boolean(browser && browser.isConnected());
  }

  function isCurrentPageAgentOwned() {
    return Boolean(page && !page.isClosed() && agentOpenedPages.has(page));
  }

  async function closeOpenedTabs(signal) {
    throwIfAborted(signal);
    const targets = liveAgentOpenedPages();
    let closedCount = 0;
    for (const target of targets) {
      if (target === page) setCurrentPage(null);
      agentOpenedPages.delete(target);
      await closeResourceBounded(target);
      closedCount++;
    }
    return closedCount;
  }

  async function status(_args, signal) {
    throwIfAborted(signal);
    if (!browser || !browser.isConnected()) {
      const configured = resolveEndpoint();
      return {
        open: false,
        mode,
        endpoint: attachedEndpoint,
        configured,
        needAttach: !!configured,
        agentOpenedTabs: 0,
      };
    }
    if (!page || page.isClosed()) {
      return {
        open: false,
        stalePage: true,
        mode,
        endpoint: attachedEndpoint,
        tabs: context ? context.pages().filter((candidate) => !candidate.isClosed()).length : 0,
        agentOpenedTabs: liveAgentOpenedPages().length,
      };
    }
    // A page with an open dialog cannot answer a title read; report the dialog instead.
    const dialogInfo = pendingDialogInfo();
    const { title, unresponsive } = dialogInfo ? { title: '', unresponsive: false } : await titleOf(page, signal);
    return {
      open: true,
      mode,
      endpoint: mode === 'attached' ? attachedEndpoint : null,
      matched: matchedHints.get(page) || null,
      url: page.url(),
      title,
      unresponsive,
      tabs: context ? context.pages().filter((candidate) => !candidate.isClosed()).length : 1,
      agentOpenedTabs: liveAgentOpenedPages().length,
      pendingDialog: dialogInfo,
      issues: issueCounts(),
    };
  }

  async function attach(args = {}, signal) {
    throwIfAborted(signal);
    const raw = args && args.endpoint !== undefined ? String(args.endpoint).trim() : '';
    if (raw === 'launch' || raw === 'off' || raw === 'local' || raw === 'headless') {
      const token = nextGeneration();
      endpointOverride = null;
      const previous = clearState();
      await closeResourceBounded(previous.browser, signal);
      assertCurrent(token, signal);
      return { launched: true };
    }

    const endpoint =
      raw || (mode === 'attached' && attachedEndpoint ? attachedEndpoint : CDP_ENDPOINT || 'auto');
    const hint = args && args.page !== undefined ? String(args.page) : undefined;
    const timeoutMs = args && args.timeout > 0 ? Number(args.timeout) : undefined;
    const candidates = cdpCandidates(endpoint);
    const same =
      mode === 'attached' && browser && browser.isConnected() && candidates.includes(attachedEndpoint);
    const token = nextGeneration();
    endpointOverride = endpoint;

    if (same) {
      const next = await pickAttachedPage(context, hint, hint !== undefined, signal);
      assertCurrent(token, signal);
      if (next) {
        await bringToFrontBounded(next, signal);
        assertCurrent(token, signal);
        setCurrentPage(next);
      } else {
        setCurrentPage(null);
      }
      touchIdleTimer();
    } else {
      const previous = clearState();
      await closeResourceBounded(previous.browser, signal);
      assertCurrent(token, signal);
      await attachBrowser(endpoint, hint, hint !== undefined, signal, token, timeoutMs);
    }

    const activePage = page;
    const title = activePage ? await titleOf(activePage, signal) : { title: '', unresponsive: false };
    assertCurrent(token, signal);
    return {
      attached: true,
      endpoint: attachedEndpoint,
      matched: activePage ? matchedHints.get(activePage) || null : null,
      url: activePage ? activePage.url() : '',
      title: title.title,
      unresponsive: title.unresponsive,
      tabs: context ? context.pages().filter((candidate) => !candidate.isClosed()).length : 0,
    };
  }

  async function tabs(args = {}, signal) {
    args = args || {};
    const hasIndex = args.index !== undefined && args.index !== null;
    const hasUrl = args.url !== undefined && args.url !== null;
    if (hasIndex && (!Number.isInteger(args.index) || args.index < 0)) {
      throw new Error('index must be a non-negative integer');
    }
    if (hasUrl && (typeof args.url !== 'string' || !args.url.trim())) {
      throw new Error('url must be a non-empty URL or title substring');
    }
    if (hasIndex && hasUrl) throw new Error('pass either index or url, not both');

    if (args.agentOpened && args.close) {
      const closedCount = await closeOpenedTabs(signal);
      return { closed: true, closedCount };
    }
    if (args.close && !hasIndex && !hasUrl) {
      throw new Error('close requires index, url, or agentOpened:true');
    }

    await ensurePage(signal);
    throwIfAborted(signal);
    const pages = context.pages().filter((candidate) => !candidate.isClosed());
    if (hasIndex || hasUrl) {
      let target = null;
      let unresponsive = 0;
      if (hasIndex) {
        target = pages[Number(args.index)] || null;
        if (!target) throw new Error(`tab index out of range: ${args.index} (0-${pages.length - 1})`);
      } else {
        const needle = String(args.url);
        const firstUrlHit = pages.findIndex((candidate) => candidate.url().includes(needle));
        const scanEnd = firstUrlHit >= 0 ? firstUrlHit + 1 : pages.length;
        const titled = await Promise.all(
          pages.slice(0, scanEnd).map((candidate) => titleOf(candidate, signal))
        );
        throwIfAborted(signal);
        unresponsive = titled.filter((entry) => entry.unresponsive).length;
        const hit = pages
          .slice(0, scanEnd)
          .findIndex((candidate, index) => `${candidate.url()} ${titled[index].title}`.includes(needle));
        target = hit >= 0 ? pages[hit] : null;
        if (!target) {
          throw new Error(
            `no tab matching: ${args.url}` +
              (unresponsive
                ? ` (${unresponsive} tab(s) did not respond, so a match cannot be ruled out)`
                : '')
          );
        }
      }
      if (args.close) {
        if (target === page) setCurrentPage(null);
        agentOpenedPages.delete(target);
        let closeError = null;
        const outcome = await withAbort(
          withBudget(
            Promise.resolve()
              .then(() => target.close())
              .then(
                () => 'closed',
                (error) => {
                  closeError = error;
                  return 'error';
                }
              ),
            CLOSE_BUDGET_MS,
            'timeout'
          ),
          signal
        );
        if (outcome === 'closed') return { closed: true, closedCount: 1 };
        if (outcome === 'timeout') return { closeTimedOut: true };
        return {
          closeFailed: closeError ? String(closeError.message || closeError) : 'unknown',
        };
      }
      setCurrentPage(target);
      await bringToFrontBounded(page, signal);
      const { title, unresponsive: stuck } = await titleOf(page, signal);
      return { switched: true, url: page.url(), title, unresponsive: stuck };
    }

    const titled = await Promise.all(pages.map((candidate) => titleOf(candidate, signal)));
    throwIfAborted(signal);
    const rows = pages.map((candidate, index) => ({
      index,
      url: candidate.url(),
      title: titled[index].title,
      unresponsive: titled[index].unresponsive,
      current: candidate === page,
      agentOpened: agentOpenedPages.has(candidate),
    }));
    return { tabs: rows };
  }

  async function recoverWedgedPage(target, signal) {
    throwIfAborted(signal);
    if (mode === 'attached' && context) {
      const token = generation;
      const next = await createPage(context, signal, token, true);
      try {
        await bringToFrontBounded(next, signal);
        assertCurrent(token, signal);
        setCurrentPage(next);
      } catch (error) {
        // A cancelled bringToFront must not wait for a stuck page's close budget.
        void closeResourceBounded(next);
        throw error;
      }
      return;
    }
    if (target === page) setCurrentPage(null);
    await closeResourceBounded(target);
  }

  async function disconnect(opts = {}, signal) {
    throwIfAborted(signal);
    const shouldCloseOpened =
      opts && typeof opts === 'object' && opts.closeOpenedTabs !== undefined
        ? Boolean(opts.closeOpenedTabs)
        : mode === 'attached';
    let closedTabs = 0;
    if (shouldCloseOpened && mode === 'attached' && browser && browser.isConnected()) {
      closedTabs = await closeOpenedTabs(signal);
    }
    nextGeneration();
    const previous = clearState();
    await closeResourceBounded(previous.browser, signal);
    return { detached: previous.mode === 'attached', previousMode: previous.mode, closedTabs };
  }

  /** Open and select a fresh tracked tab in the current browser, leaving existing tabs alone. */
  async function openNewPage(signal) {
    assertNoPendingDialog();
    await ensurePage(signal);
    throwIfAborted(signal);
    const token = generation;
    const created = await createPage(context, signal, token, true);
    try {
      await bringToFrontBounded(created, signal);
      return await publishPage(created, token, signal);
    } catch (error) {
      void closeResourceBounded(created);
      throw error;
    }
  }

  /**
   * Run one page action with dialog and popup tracking. A confirm, prompt, or
   * beforeunload dialog pauses the action and returns the dialog instead of
   * leaving the tool call hanging until the dialog is resolved.
   */
  async function runAction(fn, options = {}, signal) {
    const dialogPolicy = options.dialog;
    if (dialogPolicy !== undefined && dialogPolicy !== 'accept' && dialogPolicy !== 'dismiss') {
      throw new Error('dialog must be "accept" or "dismiss"');
    }
    assertNoPendingDialog();
    touchIdleTimer();

    let resolvePaused;
    const pausedPromise = new Promise((resolve) => {
      resolvePaused = resolve;
    });
    let resolvePopup;
    const popupPromise = new Promise((resolve) => {
      resolvePopup = resolve;
    });
    let paused = false;
    const action = {
      dialogPolicy: dialogPolicy || null,
      promptText: options.promptText,
      dialogs: [],
      openedPages: [],
      onDialogPaused: (entry) => {
        paused = true;
        resolvePaused({ paused: true, entry });
      },
      onPopup: (newPage) => resolvePopup(newPage),
    };
    activeAction = action;

    const actionCtx = { isPaused: () => paused };
    const work = Promise.resolve().then(() => fn(actionCtx));
    try {
      const outcome = await Promise.race([
        work.then((result) => ({ paused: false, result })),
        pausedPromise,
      ]);
      if (outcome.paused) {
        // The paused work resumes when the dialog is resolved; its late failure is handled there.
        work.catch(() => {});
        outcome.entry.actionPromise = work;
        return {
          result: null,
          dialogPaused: {
            type: outcome.entry.type,
            message: outcome.entry.message,
            defaultValue: outcome.entry.defaultValue,
          },
          dialogs: action.dialogs,
          openedTabs: await resolveOpenedTabs(action.openedPages),
        };
      }
      if (options.checkPopup && !action.openedPages.length) {
        // Popups are opened asynchronously; give one a short moment to appear.
        await withAbort(withBudget(popupPromise, 80, null), signal);
      }
      return {
        result: outcome.result,
        dialogPaused: null,
        dialogs: action.dialogs,
        openedTabs: await resolveOpenedTabs(action.openedPages),
      };
    } finally {
      if (activeAction === action) activeAction = null;
    }
  }

  async function handleDialog(args = {}, signal) {
    throwIfAborted(signal);
    const action = args && args.action;
    if (action !== 'accept' && action !== 'dismiss') {
      throw new Error('action must be "accept" or "dismiss"');
    }
    const info = pendingDialogInfo();
    if (!info || !pendingDialog) {
      throw new Error('No dialog is currently open');
    }
    const current = pendingDialog;
    pendingDialog = null;
    const promptText = args.promptText !== undefined ? String(args.promptText) : undefined;
    try {
      await withAbort(
        action === 'accept' ? current.dialog.accept(promptText) : current.dialog.dismiss(),
        signal
      );
    } catch (error) {
      if (!/already handled/i.test(String(error && error.message))) {
        throw error;
      }
    }
    if (current.actionPromise) {
      // The paused action resumes now; report the page once it settles, within a budget.
      await withAbort(withBudget(current.actionPromise, RTT_BUDGET_MS * 2, undefined), signal);
    }
    const nextDialog = pendingDialogInfo();
    const url = safePageUrl(page);
    const title =
      !nextDialog && page && !page.isClosed() ? await titleOf(page, signal) : { title: '', unresponsive: false };
    return {
      handled: action === 'accept' ? 'accepted' : 'dismissed',
      type: current.type,
      message: current.message,
      url,
      title: title.title,
      unresponsive: title.unresponsive,
      nextDialog,
    };
  }

  function getLogs(args = {}, signal) {
    throwIfAborted(signal);
    const validTypes = new Set(['console', 'pageerror', 'network']);
    let types = null;
    if (args.types !== undefined) {
      if (!Array.isArray(args.types) || args.types.some((t) => !validTypes.has(t))) {
        throw new Error('types must be an array containing only "console", "pageerror", or "network"');
      }
      types = new Set(args.types);
    }
    const limit = args.limit ?? 50;
    if (!Number.isInteger(limit) || limit < 0) {
      throw new Error('limit must be a non-negative integer');
    }
    const matched = types ? logEntries.filter((entry) => types.has(entry.kind)) : logEntries.slice();
    const entries = limit === 0 ? [] : matched.slice(-limit);
    if (args.clear) {
      if (types) {
        for (let i = logEntries.length - 1; i >= 0; i--) {
          if (types.has(logEntries[i].kind)) logEntries.splice(i, 1);
        }
      } else {
        logEntries.length = 0;
      }
    }
    return {
      entries,
      totalMatched: matched.length,
      cleared: Boolean(args.clear),
      remaining: logEntries.length,
    };
  }

  function getCachedSnapshot(targetPage) {
    return snapshotCache.get(targetPage) || null;
  }

  function setCachedSnapshot(targetPage, entry) {
    if (targetPage && !targetPage.isClosed()) {
      snapshotCache.set(targetPage, entry);
    }
  }

  return {
    ensureMode,
    ensurePage,
    openNewPage,
    status,
    attach,
    tabs,
    closeOpenedTabs,
    isAttached,
    isCurrentPageAgentOwned,
    getPendingRequests,
    getCachedSnapshot,
    setCachedSnapshot,
    recoverWedgedPage,
    disconnect,
    assertNoPendingDialog,
    runAction,
    handleDialog,
    getLogs,
  };
}
