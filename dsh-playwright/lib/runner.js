import vm from 'node:vm';
import { throwIfAborted, withAbort } from './async.js';
import { DEFAULT_RUN_RETURN_LIMIT } from './settings.js';

const ALLOWED_PAGE_METHODS = [
  'reload',
  'goBack',
  'goForward',
  'url',
  'title',
  'content',
  'locator',
  'getByRole',
  'getByLabel',
  'getByText',
  'getByPlaceholder',
  'getByTestId',
  'getByTitle',
  'getByAltText',
  'getByRef',
  'frameLocator',
  'frames',
  'mainFrame',
  'evaluate',
  'waitForSelector',
  'waitForURL',
  'waitForLoadState',
  'waitForTimeout',
  'waitForFunction',
  'ariaSnapshot',
  'isClosed',
  'bringToFront',
  'viewportSize',
  'setViewportSize',
];

const ALLOWED_PAGE_PROPS = ['keyboard', 'mouse', 'touchscreen'];

export function createSafePageFacade(page, { validateUrl, captureShot, signal }) {
  const facade = {
    async goto(rawUrl, opts = {}) {
      throwIfAborted(signal);
      const safeUrl = validateUrl(rawUrl);
      return page.goto(safeUrl, { waitUntil: 'domcontentloaded', ...opts, signal });
    },
    async screenshot(opts = {}) {
      throwIfAborted(signal);
      const shot = await captureShot(page, opts, signal);
      return { path: shot.path, bytes: shot.bytes };
    },
  };

  for (const name of ALLOWED_PAGE_METHODS) {
    if (typeof page[name] === 'function') {
      facade[name] = (...fnArgs) => {
        throwIfAborted(signal);
        return page[name](...fnArgs);
      };
    }
  }
  for (const prop of ALLOWED_PAGE_PROPS) {
    if (page[prop] !== undefined) {
      facade[prop] = page[prop];
    }
  }
  return Object.freeze(facade);
}

function withTimeout(promise, ms, label) {
  if (!ms || ms <= 0) return promise;
  let timer;
  const expired = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms);
  });
  return Promise.race([promise, expired]).finally(() => clearTimeout(timer));
}

function formatScriptResult(value, maxChars) {
  let raw;
  if (value === undefined) raw = 'undefined';
  else if (value === null) raw = 'null';
  else if (typeof value === 'string') raw = value;
  else {
    try {
      raw = JSON.stringify(value, null, 2);
    } catch {
      raw = String(value);
    }
  }
  if (raw.length > maxChars) {
    return {
      text: `${raw.slice(0, maxChars)}\n… [truncated ${raw.length - maxChars} chars; total ${raw.length}]`,
      truncated: true,
      totalLength: raw.length,
    };
  }
  return { text: raw, truncated: false, totalLength: raw.length };
}

/**
 * Execute an async Playwright script inside a restricted node:vm context.
 * Accepts either:
 *   1. Function body statements: `await page.getByRole('button').click(); return await page.title();`
 *   2. Arrow/function expression: `async ({ page, settle }) => { ... }`
 */
export async function executePlaywrightScript(code, api, options = {}, signal) {
  throwIfAborted(signal);
  const source = String(code || '').trim();
  if (!source) throw new Error('code is required');

  const timeoutMs = Math.min(Math.max(Number(options.timeout ?? 30000), 100), 120000);
  const maxReturnChars =
    Number.isInteger(options.maxReturnChars) && options.maxReturnChars >= 0
      ? options.maxReturnChars
      : DEFAULT_RUN_RETURN_LIMIT;

  const consoleLogs = [];
  const pushConsole = (level, parts) => {
    if (consoleLogs.length >= 100) return;
    const msg = parts
      .map((p) => {
        if (typeof p === 'string') return p;
        try {
          return JSON.stringify(p);
        } catch {
          return String(p);
        }
      })
      .join(' ');
    consoleLogs.push(`[${level}] ${msg.slice(0, 500)}`);
  };

  const sandboxConsole = Object.freeze({
    log: (...a) => pushConsole('log', a),
    info: (...a) => pushConsole('info', a),
    warn: (...a) => pushConsole('warn', a),
    error: (...a) => pushConsole('error', a),
  });

  const sandbox = vm.createContext({
    console: sandboxConsole,
    URL,
    URLSearchParams,
    TextEncoder,
    TextDecoder,
    AbortController,
    AbortSignal,
    setTimeout,
    clearTimeout,
  });

  const looksLikeFunctionExpr =
    /^(?:async\s+)?(?:\([^)]*\)|[a-zA-Z_$][\w$]*)\s*=>|^async\s+function\b|^function\b/.test(source);

  const wrapped = looksLikeFunctionExpr
    ? `(async (__api) => {\n  const __fn = (${source});\n  return await __fn(__api);\n})`
    : `(async ({ page, openTab, tabs, switchTab, closeOpenedTabs, settle, snapshot, extract, sleep }) => {\n${source}\n})`;

  let compiled;
  try {
    compiled = vm.runInContext(wrapped, sandbox, {
      filename: 'browser_run.mjs',
      timeout: 5000,
    });
  } catch (syntaxErr) {
    throw new Error(`browser_run syntax error: ${syntaxErr.message}`);
  }

  const execution = Promise.resolve().then(() => compiled(api));
  const value = await withAbort(withTimeout(execution, timeoutMs, 'browser_run'), signal);
  const formatted = formatScriptResult(value, maxReturnChars);

  return {
    value: formatted.text,
    truncated: formatted.truncated,
    totalLength: formatted.totalLength,
    logs: consoleLogs,
  };
}
