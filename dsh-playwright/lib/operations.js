import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { withAbort, throwIfAborted, titleOf } from './async.js';
import { captureScreenshot } from './screenshot.js';

const ALLOWED_URL_PROTOCOLS = new Set(['http:', 'https:', 'file:', 'chrome-extension:']);
const ACTIVATING_KEYS = new Set(['Enter', 'NumpadEnter', ' ', 'Space']);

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

/** Page one long string, reporting where the returned slice sits in the whole. */
function sliceWithMeta(str, offset, limit) {
  const full = String(str ?? '');
  const totalLength = full.length;
  const sliced = limit === 0 ? '' : full.slice(offset, offset + limit);
  const end = offset + sliced.length;
  const truncated = offset > 0 || end < totalLength;
  return { content: sliced, totalLength, offset, end, truncated };
}

/** Resolve the element a tool targets from a selector or a snapshot ref. */
function resolveLocator(page, args, { required = true, defaultVisible = false } = {}) {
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

function withTimeout(promise, ms, label) {
  if (!ms || ms <= 0) return promise;
  let timer;
  const expired = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms);
  });
  return Promise.race([promise, expired]).finally(() => clearTimeout(timer));
}

/** Page actions return raw values; tool registration owns presentation. */
export function createOperations(ctx, session) {
  return {
    async open(args, signal) {
      const targetUrl = validateNavigationUrl(args.url);
      const outcome = await session.runAction(
        async () => {
          const page = args.newTab ? await session.openNewPage(signal) : await session.ensurePage(signal);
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
          const title = await titleOf(page, signal);
          return {
            url: page.url(),
            title: title.title,
            unresponsive: title.unresponsive,
            newTab: Boolean(args.newTab),
          };
        },
        { dialog: args.dialog, promptText: args.promptText },
        signal
      );
      return attachActionMeta(outcome.result, outcome);
    },

    status: (args, signal) => session.status(args, signal),
    attach: (args, signal) => session.attach(args, signal),
    tabs: (args, signal) => session.tabs(args, signal),
    logs: (args, signal) => session.getLogs(args, signal),
    dialog: (args, signal) => session.handleDialog(args, signal),

    async click(args, signal) {
      const action = args.action || 'click';
      if (!['click', 'dblclick', 'rightclick', 'hover'].includes(action)) {
        throw new Error('action must be "click", "dblclick", "rightclick", or "hover"');
      }
      const outcome = await session.runAction(
        async () => {
          const page = await session.ensurePage(signal);
          const loc = resolveLocator(page, args, { required: true, defaultVisible: true });
          const opts = { timeout: args.timeout ?? 10000, signal };
          if (action === 'hover') await loc.hover(opts);
          else if (action === 'dblclick') await loc.dblclick(opts);
          else if (action === 'rightclick') await loc.click({ ...opts, button: 'right' });
          else await loc.click(opts);
          return { ok: true, action };
        },
        { dialog: args.dialog, promptText: args.promptText, checkPopup: action !== 'hover' },
        signal
      );
      return attachActionMeta(outcome.result || { action }, outcome);
    },

    async type(args, signal) {
      const outcome = await session.runAction(
        async () => {
          const page = await session.ensurePage(signal);
          const loc = resolveLocator(page, args, { required: true, defaultVisible: true });
          const opts = { timeout: args.timeout ?? 10000, signal };
          await loc.click(opts);
          await loc.pressSequentially(String(args.text), {
            delay: args.delay ?? 0,
            timeout: args.timeout ?? 10000,
            signal,
          });
          return { ok: true };
        },
        { dialog: args.dialog, promptText: args.promptText },
        signal
      );
      return attachActionMeta(outcome.result, outcome);
    },

    async fill(args, signal) {
      const outcome = await session.runAction(
        async () => {
          const page = await session.ensurePage(signal);
          const loc = resolveLocator(page, args, { required: true, defaultVisible: true });
          await loc.fill(String(args.text), {
            timeout: args.timeout ?? 10000,
            signal,
          });
          return { ok: true };
        },
        { dialog: args.dialog, promptText: args.promptText },
        signal
      );
      return attachActionMeta(outcome.result, outcome);
    },

    async select(args, signal) {
      const by = args.by;
      if (by !== undefined && !['value', 'label', 'index'].includes(by)) {
        throw new Error('by must be "value", "label", or "index"');
      }
      const rawValues = Array.isArray(args.values) ? args.values : [args.values];
      if (!rawValues.length || rawValues.some((v) => v === undefined || v === null)) {
        throw new Error('values must be a non-empty string or array of option values');
      }
      const optionArgs = rawValues.map((v) => {
        if (by === 'label') return { label: String(v) };
        if (by === 'value') return { value: String(v) };
        if (by === 'index') {
          const idx = Number(v);
          if (!Number.isInteger(idx) || idx < 0) {
            throw new Error(`index value must be a non-negative integer: ${v}`);
          }
          return { index: idx };
        }
        return String(v);
      });

      const outcome = await session.runAction(
        async () => {
          const page = await session.ensurePage(signal);
          const loc = resolveLocator(page, args, { required: true, defaultVisible: true });
          const selected = await loc.selectOption(optionArgs, {
            timeout: args.timeout ?? 10000,
            signal,
          });
          return { ok: true, selected };
        },
        { dialog: args.dialog, promptText: args.promptText },
        signal
      );
      return attachActionMeta(outcome.result, outcome);
    },

    async upload(args, signal) {
      const rawFiles = Array.isArray(args.files) ? args.files : [args.files];
      if (!rawFiles.length || rawFiles.some((f) => typeof f !== 'string' || !f.trim())) {
        throw new Error('files must be a non-empty file path or array of file paths');
      }
      const resolvedFiles = rawFiles.map((f) => path.resolve(f));
      for (const file of resolvedFiles) {
        assertSafeUploadPath(file);
        if (!fs.existsSync(file)) {
          throw new Error(`file not found: ${file}`);
        }
      }

      const triggerClick = Boolean(args.triggerClick);
      const outcome = await session.runAction(
        async () => {
          const page = await session.ensurePage(signal);
          if (triggerClick) {
            const loc = resolveLocator(page, args, { required: true, defaultVisible: true });
            const clickTimeout = args.timeout ?? 10000;
            const chooserTimeout = args.timeout ?? 3000;
            const chooserPromise = page.waitForEvent('filechooser', { timeout: chooserTimeout });
            // Prevent unhandled rejection if click fails or pauses on a dialog.
            chooserPromise.catch(() => {});
            let chooser;
            try {
              await loc.click({ timeout: clickTimeout, signal });
              chooser = await withAbort(chooserPromise, signal);
            } catch (error) {
              if (/waiting for event "filechooser"/i.test(String(error && error.message))) {
                throw new Error(`No file chooser opened after clicking target (waited ${chooserTimeout}ms)`);
              }
              throw error;
            }
            await withAbort(chooser.setFiles(resolvedFiles), signal);
            return { ok: true, files: resolvedFiles };
          }
          // File inputs are frequently visually hidden behind styled buttons, so default visibleOnly to false.
          const loc = resolveLocator(page, args, { required: true, defaultVisible: false });
          await loc.setInputFiles(resolvedFiles, {
            timeout: args.timeout ?? 10000,
            signal,
          });
          return { ok: true, files: resolvedFiles };
        },
        { dialog: args.dialog, promptText: args.promptText },
        signal
      );
      return attachActionMeta(outcome.result, outcome);
    },

    async press(args, signal) {
      const key = String(args.key);
      const outcome = await session.runAction(
        async () => {
          const page = await session.ensurePage(signal);
          throwIfAborted(signal);
          await withAbort(page.keyboard.press(key), signal);
          return { ok: true };
        },
        { dialog: args.dialog, promptText: args.promptText, checkPopup: ACTIVATING_KEYS.has(key) },
        signal
      );
      return attachActionMeta(outcome.result, outcome);
    },

    async wait(args, signal) {
      session.assertNoPendingDialog();
      const page = await session.ensurePage(signal);
      throwIfAborted(signal);

      const hasTarget =
        (args.selector !== undefined && args.selector !== null && String(args.selector) !== '') ||
        (args.ref !== undefined && args.ref !== null && String(args.ref).trim() !== '');
      const hasUrl = args.url !== undefined && args.url !== null && String(args.url) !== '';
      const hasLoadState = args.loadState !== undefined && args.loadState !== null;

      if (!hasTarget && !hasUrl && !hasLoadState) {
        await withAbort(page.waitForTimeout(Number(args.ms ?? 1000)), signal);
        return { ok: true, waited: 'timeout' };
      }

      const timeout = args.timeout ?? 10000;
      if (hasTarget) {
        const state = args.state || 'visible';
        if (!['visible', 'hidden', 'attached', 'detached'].includes(state)) {
          throw new Error('state must be "visible", "hidden", "attached", or "detached"');
        }
        const loc = resolveLocator(page, args, { required: true, defaultVisible: false });
        await loc.waitFor({ state, timeout, signal });
      }
      if (hasUrl) {
        const needle = String(args.url);
        const matcher = needle.includes('*') ? needle : (urlObj) => urlObj.href.includes(needle);
        await page.waitForURL(matcher, { timeout, signal });
      }
      if (hasLoadState) {
        if (!['domcontentloaded', 'load', 'networkidle'].includes(args.loadState)) {
          throw new Error('loadState must be "domcontentloaded", "load", or "networkidle"');
        }
        await withAbort(page.waitForLoadState(args.loadState, { timeout }), signal);
      }
      return { ok: true, waited: 'condition', url: page.url() };
    },

    async snapshot(args, signal) {
      session.assertNoPendingDialog();
      const limit = nonNegInt(args.limit, 30000, 'limit');
      const offset = nonNegInt(args.offset, 0, 'offset');
      const page = await session.ensurePage(signal);
      throwIfAborted(signal);

      const snapOpts = { mode: 'ai', timeout: args.timeout ?? 10000, signal };
      if (args.depth !== undefined) {
        snapOpts.depth = nonNegInt(args.depth, 0, 'depth');
      }
      if (args.boxes !== undefined) {
        snapOpts.boxes = Boolean(args.boxes);
      }

      const loc = resolveLocator(page, args, { required: false, defaultVisible: false });
      const raw = loc ? await loc.ariaSnapshot(snapOpts) : await page.ariaSnapshot(snapOpts);
      const sliced = sliceWithMeta(raw, offset, limit);
      return {
        snapshot: sliced.content,
        url: page.url(),
        totalLength: sliced.totalLength,
        offset: sliced.offset,
        end: sliced.end,
        truncated: sliced.truncated,
      };
    },

    async extract(args, signal) {
      session.assertNoPendingDialog();
      const limit = nonNegInt(args.limit, 20000, 'limit');
      const offset = nonNegInt(args.offset, 0, 'offset');
      const page = await session.ensurePage(signal);
      throwIfAborted(signal);

      let text;
      const loc = resolveLocator(page, args, { required: false, defaultVisible: false });
      if (loc) {
        // Query without implicit waiting, preserving the existing missing-selector error.
        if (args.selector && (await withAbort(loc.count(), signal)) === 0) {
          throw new Error(`selector not found: ${args.selector}`);
        }
        text = (await loc.innerText({ timeout: args.timeout ?? 5000, signal })) || '';
      } else {
        text = await withAbort(
          page.evaluate(() => (document.body ? document.body.innerText : '')),
          signal
        );
      }
      const sliced = sliceWithMeta(text, offset, limit);
      return {
        text: sliced.content,
        totalLength: sliced.totalLength,
        offset: sliced.offset,
        end: sliced.end,
        truncated: sliced.truncated,
      };
    },

    async html(args, signal) {
      session.assertNoPendingDialog();
      const limit = nonNegInt(args.limit, 50000, 'limit');
      const offset = nonNegInt(args.offset, 0, 'offset');
      const page = await session.ensurePage(signal);
      throwIfAborted(signal);

      let html;
      const loc = resolveLocator(page, args, { required: false, defaultVisible: false });
      if (loc) {
        if (args.selector && (await withAbort(loc.count(), signal)) === 0) {
          throw new Error(`selector not found: ${args.selector}`);
        }
        html = await loc.evaluate((node) => node.outerHTML, undefined, {
          timeout: args.timeout ?? 5000,
          signal,
        });
      } else {
        html = await withAbort(page.content(), signal);
      }
      const sliced = sliceWithMeta(html, offset, limit);
      return {
        html: sliced.content,
        totalLength: sliced.totalLength,
        offset: sliced.offset,
        end: sliced.end,
        truncated: sliced.truncated,
      };
    },

    async eval(args, signal) {
      const timeout = args.timeout ?? 30000;
      const outcome = await session.runAction(
        async () => {
          const page = await session.ensurePage(signal);
          throwIfAborted(signal);
          const value = await withAbort(
            withTimeout(page.evaluate(String(args.expression)), timeout, 'browser_eval'),
            signal
          );
          if (value !== null && typeof value === 'object') return { value: JSON.stringify(value) };
          return { value: String(value) };
        },
        { dialog: args.dialog, promptText: args.promptText },
        signal
      );
      return attachActionMeta(outcome.result, outcome);
    },

    async screenshot(args, signal) {
      session.assertNoPendingDialog();
      const page = await session.ensurePage(signal);
      const loc = resolveLocator(page, args, { required: false, defaultVisible: false });
      if (loc && args.fullPage) {
        throw new Error('fullPage cannot be combined with selector or ref');
      }
      return captureScreenshot(ctx, page, args, signal, loc);
    },

    async close(_args, signal) {
      const was = await session.disconnect(signal);
      return { ok: true, detached: was === 'attached' };
    },
  };
}
