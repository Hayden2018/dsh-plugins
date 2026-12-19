import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { throwIfAborted, titleOf, withAbort } from './async.js';
import { createSafePageFacade, executePlaywrightScript } from './runner.js';
import { captureScreenshot } from './screenshot.js';
import { settlePage } from './settle.js';
import { DEFAULT_EXTRACT_LIMIT, DEFAULT_HTML_LIMIT } from './settings.js';
import {
  buildSnapshotDiff,
  compactInteractiveSnapshot,
  defaultLimitForMode,
  sliceText,
} from './snapshot.js';

const ALLOWED_URL_PROTOCOLS = new Set(['http:', 'https:', 'file:', 'chrome-extension:']);
const ACTIVATING_KEYS = new Set(['Enter', 'NumpadEnter', ' ', 'Space']);
const OBSERVE_MODES = new Set(['none', 'diff', 'interactive', 'snapshot', 'text', 'screenshot']);

function validateNavigationUrl(rawUrl) {
  const value = String(rawUrl || '').trim();
  if (!value) throw new Error('url is required');
  if (value.toLowerCase() === 'about:blank') return 'about:blank';
  let parsed;
  try {
    parsed = new URL(value);
  } catch {
    throw new Error(`Invalid URL: ${value}`);
  }
  if (!ALLOWED_URL_PROTOCOLS.has(parsed.protocol)) {
    throw new Error(
      `Disallowed URL protocol "${parsed.protocol}" (allowed: http:, https:, file:, chrome-extension:, about:blank)`
    );
  }
  return value;
}

function sensitiveUploadDirs() {
  const home = os.homedir();
  const dirs = [
    path.join(home, '.ssh'),
    path.join(home, '.aws'),
    path.join(home, '.gnupg'),
  ];
  if (process.platform === 'win32') {
    const local = process.env.LOCALAPPDATA || path.join(home, 'AppData', 'Local');
    dirs.push(
      path.join(local, 'Google', 'Chrome', 'User Data'),
      path.join(local, 'Microsoft', 'Edge', 'User Data'),
      process.env.SystemRoot || 'C:\\Windows'
    );
  } else if (process.platform === 'darwin') {
    dirs.push(
      path.join(home, 'Library', 'Application Support', 'Google', 'Chrome'),
      path.join(home, 'Library', 'Application Support', 'Microsoft Edge')
    );
  } else {
    dirs.push(
      path.join(home, '.config', 'google-chrome'),
      path.join(home, '.config', 'chromium'),
      path.join(home, '.config', 'microsoft-edge')
    );
  }
  return dirs.map((dir) => {
    const resolved = path.resolve(dir);
    return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
  });
}

/** Refuse uploads from credential stores, browser profiles, and the system directory. */
function assertSafeUploadPath(resolvedPath) {
  let canonical = path.resolve(resolvedPath);
  try {
    canonical = fs.realpathSync(canonical);
  } catch {
    // Missing files are reported by the existence check below.
  }
  const normalized = process.platform === 'win32' ? canonical.toLowerCase() : canonical;
  const sep = path.sep;
  for (const blocked of sensitiveUploadDirs()) {
    if (normalized === blocked || normalized.startsWith(blocked + sep)) {
      throw new Error(`Uploading files from sensitive system or credential directory is blocked: ${resolvedPath}`);
    }
  }
}

function nonNegInt(value, fallback, name) {
  const num = value ?? fallback;
  if (!Number.isInteger(num) || num < 0) throw new Error(`${name} must be a non-negative integer`);
  return num;
}

/** Resolve the element a tool targets from a selector or a snapshot ref. */
function resolveLocator(page, args = {}, { required = true, defaultVisible = false } = {}) {
  const hasSelector = args.selector !== undefined && args.selector !== null && String(args.selector) !== '';
  const hasRef = args.ref !== undefined && args.ref !== null && String(args.ref).trim() !== '';
  if (hasSelector && hasRef) throw new Error('pass either selector or ref, not both');
  if (required && !hasSelector && !hasRef) throw new Error('selector or ref is required');
  if (!hasSelector && !hasRef) return null;

  if (args.nth !== undefined) {
    if (hasRef) throw new Error('nth cannot be combined with ref');
    if (!Number.isInteger(args.nth) || args.nth < 0) {
      throw new Error('nth must be a non-negative integer');
    }
  }

  if (hasRef) {
    const cleanRef = String(args.ref).trim().replace(/^ref=/, '');
    return page.getByRef(cleanRef);
  }

  let loc = page.locator(String(args.selector));
  const visibleOnly = args.visibleOnly !== undefined ? Boolean(args.visibleOnly) : defaultVisible;
  if (visibleOnly) loc = loc.filter({ visible: true });
  if (args.nth !== undefined) return loc.nth(args.nth);
  return loc.first();
}

function attachActionMeta(base, actionOutcome) {
  return {
    ...(base || {}),
    dialogPaused: actionOutcome.dialogPaused,
    dialogs: actionOutcome.dialogs,
    openedTabs: actionOutcome.openedTabs,
  };
}

/** Page actions return raw values; tool registration owns presentation. */
export function createOperations(ctx, session) {
  async function waitCondition(page, cond = {}, signal) {
    const hasTarget =
      (cond.selector !== undefined && cond.selector !== null && String(cond.selector) !== '') ||
      (cond.ref !== undefined && cond.ref !== null && String(cond.ref).trim() !== '');
    const hasText = cond.text !== undefined && cond.text !== null && String(cond.text) !== '';
    const hasUrl = cond.url !== undefined && cond.url !== null && String(cond.url) !== '';
    const hasLoadState = cond.loadState !== undefined && cond.loadState !== null;

    if (!hasTarget && !hasText && !hasUrl && !hasLoadState) {
      const ms = Number(cond.ms ?? 500);
      if (ms > 0) await withAbort(page.waitForTimeout(ms), signal);
      return { waited: 'timeout', ms };
    }

    const timeout = cond.timeout ?? 10000;
    const state = cond.state || 'visible';
    if (!['visible', 'hidden', 'attached', 'detached'].includes(state)) {
      throw new Error('state must be "visible", "hidden", "attached", or "detached"');
    }
    if (hasTarget) {
      const loc = resolveLocator(page, cond, { required: true, defaultVisible: false });
      await loc.waitFor({ state, timeout, signal });
    }
    if (hasText) {
      const loc = page.getByText(String(cond.text)).first();
      await loc.waitFor({ state, timeout, signal });
    }
    if (hasUrl) {
      const needle = String(cond.url);
      const matcher = needle.includes('*') ? needle : (urlObj) => urlObj.href.includes(needle);
      await page.waitForURL(matcher, { timeout, signal });
    }
    if (hasLoadState) {
      if (!['domcontentloaded', 'load', 'networkidle'].includes(cond.loadState)) {
        throw new Error('loadState must be "domcontentloaded", "load", or "networkidle"');
      }
      await withAbort(page.waitForLoadState(cond.loadState, { timeout }), signal);
    }
    return { waited: 'condition', url: page.url() };
  }

  async function captureRawAria(page, scope = {}, signal) {
    const snapOpts = { mode: 'ai', timeout: scope.timeout ?? 10000, signal };
    if (scope.depth !== undefined) snapOpts.depth = nonNegInt(scope.depth, 0, 'depth');
    if (scope.boxes !== undefined) snapOpts.boxes = Boolean(scope.boxes);
    const loc = resolveLocator(page, scope, { required: false, defaultVisible: false });
    const raw = loc ? await loc.ariaSnapshot(snapOpts) : await page.ariaSnapshot(snapOpts);
    return { raw: String(raw || ''), scoped: Boolean(loc) };
  }

  async function extractDom(page, kind, scope = {}, signal) {
    const isHtml = kind === 'html';
    const limit = nonNegInt(scope.limit, isHtml ? DEFAULT_HTML_LIMIT : DEFAULT_EXTRACT_LIMIT, 'limit');
    const offset = nonNegInt(scope.offset, 0, 'offset');
    const loc = resolveLocator(page, scope, { required: false, defaultVisible: false });
    let content;
    if (loc) {
      if (scope.selector && (await withAbort(loc.count(), signal)) === 0) {
        throw new Error(`selector not found: ${scope.selector}`);
      }
      const timeout = scope.timeout ?? 5000;
      content = isHtml
        ? await loc.evaluate((node) => node.outerHTML, undefined, { timeout, signal })
        : (await loc.innerText({ timeout, signal })) || '';
    } else {
      content = await withAbort(
        isHtml ? page.content() : page.evaluate(() => (document.body ? document.body.innerText : '')),
        signal
      );
    }
    return { kind, url: page.url(), ...sliceText(content, offset, limit) };
  }

  function runSettle(page, settleArg, signal) {
    if (settleArg === false) return Promise.resolve({ settled: true, elapsedMs: 0, reason: 'skipped' });
    return settlePage(page, settleArg, signal, session.getPendingRequests);
  }

  function maybeCleanup(args, skip, signal) {
    if (!args.cleanup || skip) return Promise.resolve(null);
    return session.disconnect({ closeOpenedTabs: true }, signal);
  }

  async function captureObservation(page, observeMode, scope = {}, signal) {
    const mode = observeMode || 'none';
    if (mode === 'none') return null;
    if (!OBSERVE_MODES.has(mode)) {
      throw new Error(`observe must be one of: ${[...OBSERVE_MODES].join(', ')}`);
    }
    if (!page || page.isClosed()) return null;

    if (mode === 'screenshot') {
      const loc = resolveLocator(page, scope, { required: false, defaultVisible: false });
      if (loc && scope.fullPage) throw new Error('fullPage cannot be combined with selector or ref');
      const shot = await captureScreenshot(ctx, page, scope, signal, loc);
      return { kind: 'screenshot', shot };
    }

    if (mode === 'text') return extractDom(page, 'text', scope, signal);

    const limit = nonNegInt(scope.limit, defaultLimitForMode(mode), 'limit');
    const offset = nonNegInt(scope.offset, 0, 'offset');
    const { raw, scoped } = await captureRawAria(page, scope, signal);
    const url = page.url();

    if (mode === 'snapshot') {
      const sliced = sliceText(raw, offset, limit);
      return { kind: 'snapshot', url, rawLength: raw.length, ...sliced };
    }

    const compact = compactInteractiveSnapshot(raw, { scoped });
    const prev = !scoped ? session.getCachedSnapshot(page) : null;
    if (!scoped) {
      session.setCachedSnapshot(page, { url, text: compact, rawLength: raw.length, updatedAt: Date.now() });
    }

    if (mode === 'diff' && !scoped && offset === 0) {
      const diff = buildSnapshotDiff(prev, url, compact);
      const sliced = sliceText(diff.text, 0, limit);
      return {
        kind: diff.kind === 'diff' ? 'diff' : 'interactive',
        diffReason: diff.reason || null,
        url,
        rawLength: raw.length,
        compactLength: compact.length,
        ...sliced,
      };
    }

    const sliced = sliceText(compact, offset, limit);
    return {
      kind: 'interactive',
      url,
      rawLength: raw.length,
      compactLength: compact.length,
      ...sliced,
    };
  }

  async function executeSingleStep(page, step, defaultTimeout, signal) {
    const op = String(step.op || '').trim().toLowerCase();
    const timeout = step.timeout ?? defaultTimeout ?? 10000;

    switch (op) {
      case 'click': {
        const action = step.action || 'click';
        if (!['click', 'dblclick', 'rightclick', 'hover'].includes(action)) {
          throw new Error('click action must be "click", "dblclick", "rightclick", or "hover"');
        }
        const loc = resolveLocator(page, step, { required: true, defaultVisible: true });
        const opts = { timeout, signal };
        if (action === 'hover') await loc.hover(opts);
        else if (action === 'dblclick') await loc.dblclick(opts);
        else if (action === 'rightclick') await loc.click({ ...opts, button: 'right' });
        else await loc.click(opts);
        return { op: action, ok: true };
      }

      case 'fill': {
        if (step.text === undefined || step.text === null) throw new Error('fill requires text');
        const loc = resolveLocator(page, step, { required: true, defaultVisible: true });
        await loc.fill(String(step.text), { timeout, signal });
        return { op: 'fill', ok: true };
      }

      case 'type': {
        if (step.text === undefined || step.text === null) throw new Error('type requires text');
        const loc = resolveLocator(page, step, { required: true, defaultVisible: true });
        await loc.click({ timeout, signal });
        await loc.pressSequentially(String(step.text), {
          delay: step.delay ?? 0,
          timeout,
          signal,
        });
        return { op: 'type', ok: true };
      }

      case 'select': {
        const by = step.by;
        if (by !== undefined && !['value', 'label', 'index'].includes(by)) {
          throw new Error('select by must be "value", "label", or "index"');
        }
        const rawValues = Array.isArray(step.values) ? step.values : [step.values];
        if (!rawValues.length || rawValues.some((v) => v === undefined || v === null)) {
          throw new Error('select requires non-empty values');
        }
        const optionArgs = rawValues.map((v) => {
          if (by === 'label') return { label: String(v) };
          if (by === 'value') return { value: String(v) };
          if (by === 'index') {
            const idx = Number(v);
            if (!Number.isInteger(idx) || idx < 0) throw new Error(`invalid index: ${v}`);
            return { index: idx };
          }
          return String(v);
        });
        const loc = resolveLocator(page, step, { required: true, defaultVisible: true });
        const selected = await loc.selectOption(optionArgs, { timeout, signal });
        return { op: 'select', ok: true, selected };
      }

      case 'press': {
        if (!step.key) throw new Error('press requires key');
        const key = String(step.key);
        const loc = resolveLocator(page, step, { required: false, defaultVisible: true });
        if (loc) await loc.press(key, { timeout, signal });
        else await withAbort(page.keyboard.press(key), signal);
        return { op: 'press', key, ok: true };
      }

      case 'upload': {
        const rawFiles = Array.isArray(step.files) ? step.files : [step.files];
        if (!rawFiles.length || rawFiles.some((f) => typeof f !== 'string' || !f.trim())) {
          throw new Error('upload requires non-empty files array');
        }
        const resolvedFiles = rawFiles.map((f) => path.resolve(f));
        for (const file of resolvedFiles) {
          assertSafeUploadPath(file);
          if (!fs.existsSync(file)) throw new Error(`file not found: ${file}`);
        }
        if (step.triggerClick) {
          const loc = resolveLocator(page, step, { required: true, defaultVisible: true });
          const chooserTimeout = step.timeout ?? 3000;
          const chooserPromise = page.waitForEvent('filechooser', { timeout: chooserTimeout });
          chooserPromise.catch(() => {});
          let chooser;
          try {
            await loc.click({ timeout, signal });
            chooser = await withAbort(chooserPromise, signal);
          } catch (error) {
            if (/waiting for event "filechooser"/i.test(String(error && error.message))) {
              throw new Error(`No file chooser opened after clicking target (waited ${chooserTimeout}ms)`);
            }
            throw error;
          }
          await withAbort(chooser.setFiles(resolvedFiles), signal);
          return { op: 'upload', files: resolvedFiles, ok: true };
        }
        const loc = resolveLocator(page, step, { required: true, defaultVisible: false });
        await loc.setInputFiles(resolvedFiles, { timeout, signal });
        return { op: 'upload', files: resolvedFiles, ok: true };
      }

      case 'wait': {
        const res = await waitCondition(page, step, signal);
        return { op: 'wait', ok: true, ...res };
      }

      case 'scroll': {
        const direction = step.direction || 'down';
        const amount = Number(step.amount ?? 600);
        const loc = resolveLocator(page, step, { required: false, defaultVisible: false });
        if (loc) {
          if (direction === 'into_view') {
            await loc.scrollIntoViewIfNeeded({ timeout, signal });
          } else {
            await loc.evaluate(
              (el, { dir, amt }) => {
                if (dir === 'top') el.scrollTop = 0;
                else if (dir === 'bottom') el.scrollTop = el.scrollHeight;
                else if (dir === 'up') el.scrollBy(0, -amt);
                else el.scrollBy(0, amt);
              },
              { dir: direction, amt: amount },
              { timeout, signal }
            );
          }
        } else {
          await withAbort(
            page.evaluate(
              ({ dir, amt }) => {
                if (dir === 'top') window.scrollTo(0, 0);
                else if (dir === 'bottom') window.scrollTo(0, document.body.scrollHeight);
                else if (dir === 'up') window.scrollBy(0, -amt);
                else window.scrollBy(0, amt);
              },
              { dir: direction, amt: amount }
            ),
            signal
          );
        }
        return { op: 'scroll', direction, ok: true };
      }

      default:
        throw new Error(
          `Unknown step op "${step.op}". Supported: click, fill, type, select, press, upload, wait, scroll, dialog`
        );
    }
  }

  return {
    /** 1. browser_navigate: attach/mode + open + waitFor + adaptive settle + initial observation */
    async navigate(args = {}, signal) {
      const targetUrl = validateNavigationUrl(args.url);
      if (args.mode && args.mode !== 'current') {
        await session.ensureMode(args.mode, signal, { timeout: args.attachTimeout });
      }

      const useNewTab =
        args.newTab !== undefined
          ? Boolean(args.newTab)
          : session.isAttached() && !session.isCurrentPageAgentOwned();

      const observeMode = args.observe !== undefined ? String(args.observe) : 'interactive';
      if (!OBSERVE_MODES.has(observeMode)) {
        throw new Error(`observe must be one of: ${[...OBSERVE_MODES].join(', ')}`);
      }

      const outcome = await session.runAction(
        async (actionCtx) => {
          const page = useNewTab ? await session.openNewPage(signal) : await session.ensurePage(signal);
          try {
            await page.goto(targetUrl, {
              waitUntil: args.waitUntil || 'domcontentloaded',
              timeout: args.timeout ?? 30000,
              signal,
            });
          } catch (error) {
            // Failed Chrome error-page navigations can wedge subsequent navigation.
            // Replace only on these failures, never on cancellation or plain timeout;
            // in attached mode recovery opens a new tab without closing the user's.
            const message = String((error && error.message) || error);
            if (!(signal && signal.aborted) && /net::ERR_|is interrupted by another navigation/.test(message)) {
              await session.recoverWedgedPage(page, signal).catch(() => {});
            }
            throw error;
          }
          if (actionCtx.isPaused()) return null;

          if (args.waitFor && typeof args.waitFor === 'object') {
            await waitCondition(page, args.waitFor, signal);
            if (actionCtx.isPaused()) return null;
          }

          const settleRes = await runSettle(page, args.settle, signal);

          const title = await titleOf(page, signal);
          const observation = await captureObservation(page, observeMode, args.scope || {}, signal);

          return {
            url: page.url(),
            title: title.title,
            unresponsive: title.unresponsive,
            newTab: useNewTab,
            settle: settleRes,
            observation,
          };
        },
        { dialog: args.dialog, promptText: args.promptText },
        signal
      );

      const cleanupResult = await maybeCleanup(args, outcome.dialogPaused, signal);
      return attachActionMeta({ ...(outcome.result || {}), cleanup: cleanupResult }, outcome);
    },

    /** 2. browser_act: single action OR fail-fast ordered steps[] batch + auto-settle + auto-observe */
    async act(args = {}, signal) {
      const steps =
        Array.isArray(args.steps) && args.steps.length ? args.steps : args.op ? [args] : null;

      if (!steps || !steps.length) {
        throw new Error('Provide either op (single action) or a non-empty steps array');
      }

      const observeMode = args.observe !== undefined ? String(args.observe) : 'diff';
      if (!OBSERVE_MODES.has(observeMode)) {
        throw new Error(`observe must be one of: ${[...OBSERVE_MODES].join(', ')}`);
      }

      let startIdx = 0;
      let dialogHandled = null;
      if (String(steps[0].op || '').toLowerCase() === 'dialog') {
        dialogHandled = await session.handleDialog(
          { action: steps[0].action, promptText: steps[0].promptText },
          signal
        );
        startIdx = 1;
        if (startIdx >= steps.length) {
          const page = await session.ensurePage(signal);
          const settleRes = await runSettle(page, dialogHandled.nextDialog ? false : args.settle, signal);
          const observation = dialogHandled.nextDialog
            ? null
            : await captureObservation(page, observeMode, args.scope || {}, signal);
          return {
            dialogHandled,
            completedSteps: 1,
            totalSteps: 1,
            stepResults: [{ op: 'dialog', handled: dialogHandled.handled }],
            settle: settleRes,
            observation,
            cleanup: await maybeCleanup(args, Boolean(dialogHandled.nextDialog), signal),
          };
        }
      }

      const remainingSteps = steps.slice(startIdx);
      const checkPopup = remainingSteps.some(
        (s) =>
          (String(s.op).toLowerCase() === 'click' && s.action !== 'hover') ||
          (String(s.op).toLowerCase() === 'press' && ACTIVATING_KEYS.has(String(s.key)))
      );

      const stepResults = dialogHandled ? [{ op: 'dialog', handled: dialogHandled.handled }] : [];
      let failedStep = null;

      const outcome = await session.runAction(
        async (actionCtx) => {
          const page = await session.ensurePage(signal);
          for (let i = 0; i < remainingSteps.length; i++) {
            if (actionCtx.isPaused()) return null;
            const step = remainingSteps[i];
            const globalIndex = startIdx + i;
            if (String(step.op || '').toLowerCase() === 'dialog') {
              throw new Error(
                'op:"dialog" can only be used as the first step; use dialog/promptText policy for mid-batch dialogs'
              );
            }
            try {
              const res = await executeSingleStep(page, step, args.timeout, signal);
              if (actionCtx.isPaused()) return null;
              stepResults.push(res);
            } catch (err) {
              if (actionCtx.isPaused()) return null;
              failedStep = {
                index: globalIndex,
                op: step.op,
                error: err?.message ? String(err.message) : String(err),
              };
              break;
            }
          }
          if (actionCtx.isPaused()) return null;

          if (failedStep) {
            let recoveryObservation = null;
            try {
              recoveryObservation = await captureObservation(page, 'interactive', args.scope || {}, signal);
            } catch {
              // Best-effort recovery snapshot
            }
            return {
              ok: false,
              failedStep,
              completedSteps: stepResults.length,
              totalSteps: steps.length,
              stepResults,
              url: page.url(),
              observation: recoveryObservation,
            };
          }

          const settleRes = await runSettle(page, args.settle, signal);

          const observation = await captureObservation(page, observeMode, args.scope || {}, signal);

          return {
            ok: true,
            dialogHandled,
            completedSteps: stepResults.length,
            totalSteps: steps.length,
            stepResults,
            url: page.url(),
            settle: settleRes,
            observation,
          };
        },
        { dialog: args.dialog, promptText: args.promptText, checkPopup },
        signal
      );

      const cleanupResult = await maybeCleanup(args, outcome.dialogPaused || failedStep, signal);

      return attachActionMeta(
        {
          ...(outcome.result || {
            completedSteps: stepResults.length,
            totalSteps: steps.length,
            stepResults,
          }),
          cleanup: cleanupResult,
        },
        outcome
      );
    },

    /** 3. browser_inspect: unified multi-signal read-only inspection */
    async inspect(args = {}, signal) {
      const include =
        Array.isArray(args.include) && args.include.length ? args.include : ['interactive'];
      const valid = new Set([
        'interactive',
        'snapshot',
        'diff',
        'text',
        'html',
        'screenshot',
        'logs',
        'status',
        'tabs',
      ]);
      for (const item of include) {
        if (!valid.has(item)) {
          throw new Error(`Invalid include item "${item}". Allowed: ${[...valid].join(', ')}`);
        }
      }

      const needsPage = include.some((k) => !['status', 'logs'].includes(k));
      const out = { sections: {} };

      if (include.includes('status')) {
        out.sections.status = await session.status({}, signal);
      }
      if (include.includes('logs')) {
        out.sections.logs = session.getLogs(
          { types: args.logTypes, limit: args.logLimit, clear: args.clearLogs },
          signal
        );
      }
      if (!needsPage) {
        out.cleanup = await maybeCleanup(args, false, signal);
        return out;
      }

      session.assertNoPendingDialog();
      const page = await session.ensurePage(signal);
      throwIfAborted(signal);

      if (include.includes('tabs')) {
        out.sections.tabs = await session.tabs({}, signal);
      }

      const scope = {
        selector: args.selector,
        ref: args.ref,
        nth: args.nth,
        depth: args.depth,
        boxes: args.boxes,
        limit: args.limit,
        offset: args.offset,
        fullPage: args.fullPage,
        filename: args.filename,
        timeout: args.timeout,
      };

      for (const kind of include) {
        if (['status', 'logs', 'tabs'].includes(kind)) continue;
        out.sections[kind] =
          kind === 'html'
            ? await extractDom(page, 'html', scope, signal)
            : await captureObservation(page, kind, scope, signal);
      }
      out.cleanup = await maybeCleanup(args, false, signal);
      return out;
    },

    /** 4. browser_run: sandboxed programmatic Playwright execution */
    async run(args = {}, signal) {
      if (args.mode && args.mode !== 'current') {
        await session.ensureMode(args.mode, signal, { timeout: args.attachTimeout });
      }
      const observeMode = args.observe !== undefined ? String(args.observe) : 'none';
      if (!OBSERVE_MODES.has(observeMode)) {
        throw new Error(`observe must be one of: ${[...OBSERVE_MODES].join(', ')}`);
      }

      const outcome = await session.runAction(
        async (actionCtx) => {
          const page = await session.ensurePage(signal);
          const wrapPage = (p) =>
            createSafePageFacade(p, {
              validateUrl: validateNavigationUrl,
              captureShot: (targetPage, opts, sig) => captureScreenshot(ctx, targetPage, opts || {}, sig, null),
              signal,
            });

          let activeRawPage = page;
          const api = {
            get page() {
              return wrapPage(activeRawPage);
            },
            async openTab(url, opts = {}) {
              const p = await session.openNewPage(signal);
              activeRawPage = p;
              const facade = wrapPage(p);
              if (url) await facade.goto(url, opts);
              return facade;
            },
            async tabs() {
              const res = await session.tabs({}, signal);
              return res.tabs || [];
            },
            async switchTab(indexOrUrl) {
              const query = typeof indexOrUrl === 'number' ? { index: indexOrUrl } : { url: String(indexOrUrl) };
              await session.tabs(query, signal);
              activeRawPage = await session.ensurePage(signal);
              return wrapPage(activeRawPage);
            },
            async closeOpenedTabs() {
              return session.closeOpenedTabs(signal);
            },
            async settle(opts) {
              return settlePage(activeRawPage, opts, signal, session.getPendingRequests);
            },
            async snapshot(opts = {}) {
              const mode = opts.mode || 'interactive';
              const obs = await captureObservation(activeRawPage, mode, opts, signal);
              return obs ? obs.content : '';
            },
            async extract(selectorOrOpts, maybeOpts = {}) {
              const opts =
                typeof selectorOrOpts === 'string'
                  ? { ...maybeOpts, selector: selectorOrOpts }
                  : selectorOrOpts || {};
              const obs = await captureObservation(activeRawPage, 'text', opts, signal);
              return obs ? obs.content : '';
            },
            async sleep(ms) {
              const delay = Math.min(Math.max(Number(ms || 0), 0), 30000);
              if (delay > 0) await withAbort(new Promise((r) => setTimeout(r, delay)), signal);
            },
          };

          const runRes = await executePlaywrightScript(
            args.code,
            api,
            { timeout: args.timeout, maxReturnChars: args.maxReturnChars },
            signal
          );
          if (actionCtx.isPaused()) return null;

          const finalPage = !activeRawPage.isClosed()
            ? activeRawPage
            : await session.ensurePage(signal).catch(() => null);
          const observation =
            finalPage && observeMode !== 'none'
              ? await captureObservation(finalPage, observeMode, args.scope || {}, signal)
              : null;

          return {
            ...runRes,
            url: finalPage && !finalPage.isClosed() ? finalPage.url() : '',
            observation,
          };
        },
        { dialog: args.dialog, promptText: args.promptText },
        signal
      );

      const cleanupResult = await maybeCleanup(args, outcome.dialogPaused, signal);

      return attachActionMeta({ ...(outcome.result || {}), cleanup: cleanupResult }, outcome);
    },

    /** 5. browser_session: status, attach, launch, tabs, switch, close_tab, close */
    async session(args = {}, signal) {
      const action = String(args.action || 'status').trim().toLowerCase();
      switch (action) {
        case 'status':
          return { action, ...(await session.status({}, signal)) };
        case 'attach':
          return {
            action,
            ...(await session.attach(
              { endpoint: args.endpoint, page: args.page, timeout: args.timeout },
              signal
            )),
          };
        case 'launch':
          return { action, ...(await session.attach({ endpoint: 'launch' }, signal)) };
        case 'tabs':
          return { action, ...(await session.tabs({}, signal)) };
        case 'switch':
          return {
            action,
            ...(await session.tabs({ index: args.index, url: args.url, close: false }, signal)),
          };
        case 'close_tab':
          return {
            action,
            ...(await session.tabs(
              { index: args.index, url: args.url, agentOpened: args.agentOpened, close: true },
              signal
            )),
          };
        case 'close':
          return {
            action,
            ...(await session.disconnect({ closeOpenedTabs: args.closeOpenedTabs }, signal)),
          };
        default:
          throw new Error(
            `Unknown session action "${args.action}". Supported: status, attach, launch, tabs, switch, close_tab, close`
          );
      }
    },
  };
}
