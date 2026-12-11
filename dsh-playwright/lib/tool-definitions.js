import { throwIfAborted } from './async.js';
import { formatResult } from './results.js';
import { SHOT_OUTPUT } from './screenshot.js';

const DESCRIPTIONS = {
  open: 'Open a URL and wait for the page to load; returns the final address and page title.',
  status:
    'Report the browser and current page state without opening a connection: whether it is online, attached to your running browser or plugin-launched, the current URL and title, the tab count, any open JavaScript dialog, and counts of recent console, page, and network errors.',
  tabs: 'Manage open tabs. Pass {} to list all tabs (* marks the current one); if every field is required, pass {"index":null,"url":null,"close":false} to list, not index:0 as an omission placeholder. To switch, pass exactly one of index or url (a URL or title substring); add close:true to close that target. Passing both selectors or close:true without a target is an error. In attach mode this takes over a page you opened by hand. A stuck renderer is marked (not responding), and a title-based match that misses says so in the error.',
  attach:
    'Attach to an already-running browser over CDP, reusing its logins, cookies, extensions and open tabs — no DSH restart needed. Without endpoint: keep the current endpoint if already attached, else use PW_CDP_ENDPOINT (auto when unset).',
  snapshot:
    'Capture an accessibility snapshot of the page or a subtree, as a compact tree with element refs such as [ref=e2] and iframe refs such as [ref=f1e3]. The other browser_* tools take a ref as their target. Refs belong to the latest snapshot only: take a new one after the page changes. For long prose, use browser_extract instead.',
  click: 'Click, double-click, right-click, or hover an element, and report any tab the action opens.',
  type: 'Click an element, then type text character by character — for inputs that react to individual keystrokes (optional delay simulates human typing speed).',
  fill: 'Fill a text input or textarea in one step (faster than type; clears and writes once, no per-character simulation).',
  select: 'Select one or more options in a native <select> dropdown.',
  upload:
    'Attach local files to a file input, including one hidden behind a styled button, or to a button that opens a file chooser when clicked.',
  press: 'Press a keyboard key or chord on the page, e.g. Enter, Tab, Escape, ArrowDown, Control+a.',
  dialog:
    'Accept or dismiss the confirm, prompt, or beforeunload dialog that paused a previous action. alert dialogs are accepted automatically.',
  wait: 'Wait for a condition — an element reaching a state, a URL match, or a load state — or for a fixed time when no condition is given.',
  extract:
    'Extract visible text from the page or one element. Long text is returned in pages of limit characters starting at offset.',
  html: "Extract the HTML of the page or one element's outerHTML. Long HTML is returned in pages of limit characters starting at offset.",
  eval: 'Execute a JavaScript expression in the page context and return the result (for DOM diagnostics, scrolling, or reading structured data).',
  logs: 'Read recent console messages, uncaught page errors, and failed or 4xx/5xx requests from the open tabs, most recent last.',
  screenshot:
    'Take a PNG screenshot of the viewport, the full page, or one element, save it to disk, and return the absolute file path; a model that accepts image input also sees the image itself (otherwise you get the path only, viewable with read_image).',
  close:
    'Close the browser instance to free resources (the next browser_open restarts it automatically). In attach mode this only disconnects; it never closes your browser.',
};

// Keep parameter rules and nullable optional values identical across all tools.
const TARGET_PROPS = {
  selector: {
    type: 'string',
    description: 'CSS selector or Playwright selector (e.g. text=Login); omit when using ref',
  },
  ref: {
    type: 'string',
    description: 'Element ref from browser_snapshot (e.g. "e12" or iframe ref "f1e3"); omit when using selector',
  },
  nth: {
    type: 'integer',
    description: 'Zero-based match index when selector matches multiple elements (cannot be combined with ref)',
  },
  visibleOnly: {
    type: 'boolean',
    description: 'Filter selector matches to visible elements before picking (default true)',
  },
};

const DIALOG_OVERRIDE_PROPS = {
  dialog: {
    type: 'string',
    enum: ['accept', 'dismiss'],
    description:
      'How to settle a confirm, prompt, or beforeunload dialog this action triggers; omit to pause and resolve it with browser_dialog',
  },
  promptText: {
    type: 'string',
    description: 'Text to submit when dialog is "accept" on a prompt() dialog',
  },
};

const ELEMENT_TIMEOUT = {
  type: 'number',
  description: 'Element action timeout in ms, default 10000; 0 disables the timeout',
};

const TEXT_OUTPUT = {
  schema: { type: 'string' },
  render: (_args, value) => [{ type: 'text', text: String(value) }],
};

/** Register the public browser_* contracts without exposing session internals. */
export function registerBrowserTools(ctx, ops) {
  function registerTool(op, description, props, required = [], output = TEXT_OUTPUT) {
    const requiredKeys = new Set(required);
    const properties = {};
    for (const [key, spec] of Object.entries(props)) {
      const { description: parameterDescription, ...schema } = spec;
      properties[key] = requiredKeys.has(key)
        ? { ...schema, description: parameterDescription }
        : {
            oneOf: [schema, { type: 'null' }],
            description: parameterDescription + ' Optional; omit or pass null to use the default behavior.',
          };
    }
    ctx.tools.register({
      name: 'browser_' + op,
      description,
      parameters: { type: 'object', additionalProperties: false, properties, required },
      output,
      async execute(args, exec) {
        const signal = exec && exec.signal;
        throwIfAborted(signal);
        // Some model APIs require every property. Optional nulls mean omission,
        // never tab 0 or the literal string "null"; required fields stay required.
        const resolved = Object.fromEntries(
          Object.entries(args || {}).filter(([key, value]) => value !== null || requiredKeys.has(key))
        );
        return formatResult(op, await ops[op](resolved, signal));
      },
    });
  }

  registerTool(
    'open',
    DESCRIPTIONS.open,
    {
      url: {
        type: 'string',
        description:
          'Full URL to open (with protocol, e.g. https://www.baidu.com); http, https, file, chrome-extension, and about:blank are allowed',
      },
      waitUntil: {
        type: 'string',
        enum: ['commit', 'domcontentloaded', 'load', 'networkidle'],
        description: 'Wait strategy: commit / domcontentloaded / load / networkidle; default domcontentloaded',
      },
      timeout: { type: 'number', description: 'Load timeout in ms, default 30000; 0 disables the timeout' },
      newTab: {
        type: 'boolean',
        description:
          'When true, opens the URL in a new tab and selects it, leaving existing tabs untouched; use this in attach mode to avoid navigating a tab the user is reading',
      },
      ...DIALOG_OVERRIDE_PROPS,
    },
    ['url']
  );
  registerTool('status', DESCRIPTIONS.status, {});
  registerTool('attach', DESCRIPTIONS.attach, {
    endpoint: {
      type: 'string',
      description:
        'CDP endpoint: a channel name (chrome / msedge), http://127.0.0.1:9222, ws://…; comma-separate for fallbacks, auto = chrome then 9222; the special value launch switches back to a plugin-launched browser',
    },
    page: {
      type: 'string',
      description:
        'Pick the tab to drive by URL or title substring (overrides PW_CDP_PAGE); a miss is an error rather than an arbitrary pick',
    },
  });
  registerTool('tabs', DESCRIPTIONS.tabs, {
    index: {
      type: 'integer',
      description:
        'Zero-based non-negative integer from the browser_tabs list; omit or pass null to list tabs or match by url',
    },
    url: {
      type: 'string',
      description: 'Match a tab by non-empty URL or title substring; omit or pass null when selecting by index or listing',
    },
    close: {
      type: 'boolean',
      description: 'With index/url: true closes that target (destructive); false, null or omission does not close it',
    },
  });
  registerTool('snapshot', DESCRIPTIONS.snapshot, {
    selector: { type: 'string', description: 'CSS selector to scope the snapshot to a subtree' },
    ref: { type: 'string', description: 'Element ref from a previous snapshot to scope to a subtree' },
    nth: { type: 'integer', description: 'Zero-based match index when scoping by selector' },
    depth: { type: 'integer', description: 'Maximum tree depth to include' },
    boxes: {
      type: 'boolean',
      description: "When true, appends each element's viewport bounding box as [box=x,y,width,height]",
    },
    limit: {
      type: 'integer',
      description: 'Max characters of returned snapshot (non-negative integer), default 30000; 0 returns an empty result',
    },
    offset: { type: 'integer', description: 'Character offset for paginating a truncated snapshot, default 0' },
    timeout: { type: 'number', description: 'Timeout in ms, default 10000' },
  });
  registerTool('click', DESCRIPTIONS.click, {
    ...TARGET_PROPS,
    action: {
      type: 'string',
      enum: ['click', 'dblclick', 'rightclick', 'hover'],
      description: 'Pointer action to perform, default "click"',
    },
    timeout: ELEMENT_TIMEOUT,
    ...DIALOG_OVERRIDE_PROPS,
  });
  registerTool(
    'type',
    DESCRIPTIONS.type,
    {
      ...TARGET_PROPS,
      text: { type: 'string', description: 'Text to input' },
      delay: { type: 'number', description: 'Delay between keystrokes in ms, default 0' },
      timeout: ELEMENT_TIMEOUT,
      ...DIALOG_OVERRIDE_PROPS,
    },
    ['text']
  );
  registerTool(
    'fill',
    DESCRIPTIONS.fill,
    {
      ...TARGET_PROPS,
      text: { type: 'string', description: 'Text to fill' },
      timeout: ELEMENT_TIMEOUT,
      ...DIALOG_OVERRIDE_PROPS,
    },
    ['text']
  );
  registerTool(
    'select',
    DESCRIPTIONS.select,
    {
      ...TARGET_PROPS,
      values: {
        type: 'array',
        items: { type: 'string' },
        description: 'Option value(s), label(s), or zero-based index string(s) to select',
      },
      by: {
        type: 'string',
        enum: ['value', 'label', 'index'],
        description: 'How to match values: "value", "label", or "index" (omit to match by value or label automatically)',
      },
      timeout: ELEMENT_TIMEOUT,
      ...DIALOG_OVERRIDE_PROPS,
    },
    ['values']
  );
  registerTool(
    'upload',
    DESCRIPTIONS.upload,
    {
      ...TARGET_PROPS,
      visibleOnly: {
        type: 'boolean',
        description:
          'Filter selector matches to visible elements (defaults to false for an <input type="file">, true when triggerClick is true)',
      },
      triggerClick: {
        type: 'boolean',
        description:
          'When true, clicks the target and uses the file chooser it opens (for apps that create the file input dynamically). Default false: sets files on the existing <input type="file"> with no click side effects',
      },
      files: {
        type: 'array',
        items: { type: 'string' },
        description:
          'Local file path(s) to upload. Files inside credential directories (such as .ssh, .aws, .gnupg), browser profile directories, or the Windows system directory are refused',
      },
      timeout: {
        type: 'number',
        description:
          'Element/filechooser timeout in ms (default 10000, or 3000 for the filechooser wait); 0 disables the timeout',
      },
      ...DIALOG_OVERRIDE_PROPS,
    },
    ['files']
  );
  registerTool(
    'press',
    DESCRIPTIONS.press,
    {
      key: { type: 'string', description: 'Key name or chord, e.g. Enter / Tab / Escape / ArrowDown / Control+a' },
      ...DIALOG_OVERRIDE_PROPS,
    },
    ['key']
  );
  registerTool(
    'dialog',
    DESCRIPTIONS.dialog,
    {
      action: {
        type: 'string',
        enum: ['accept', 'dismiss'],
        description: 'Whether to accept (OK) or dismiss (Cancel) the open dialog',
      },
      promptText: { type: 'string', description: 'Text to enter when accepting a prompt() dialog' },
    },
    ['action']
  );
  registerTool('wait', DESCRIPTIONS.wait, {
    ms: { type: 'number', description: 'Milliseconds to wait when no condition is given, default 1000; 0 does not wait' },
    selector: { type: 'string', description: 'CSS/Playwright selector to wait for' },
    ref: { type: 'string', description: 'Element ref from browser_snapshot to wait for' },
    nth: { type: 'integer', description: 'Zero-based match index when waiting on selector' },
    state: {
      type: 'string',
      enum: ['visible', 'hidden', 'attached', 'detached'],
      description: 'Target element state when waiting on selector or ref, default "visible"',
    },
    url: {
      type: 'string',
      description: 'Wait until the page URL contains this substring (or matches this glob when it contains *)',
    },
    loadState: {
      type: 'string',
      enum: ['domcontentloaded', 'load', 'networkidle'],
      description: 'Wait for the page load state to settle',
    },
    timeout: { type: 'number', description: 'Condition timeout in ms, default 10000; 0 disables the timeout' },
  });
  registerTool('extract', DESCRIPTIONS.extract, {
    selector: { type: 'string', description: 'CSS selector; defaults to the whole page text' },
    ref: { type: 'string', description: 'Element ref from browser_snapshot' },
    nth: { type: 'integer', description: 'Zero-based match index when using selector' },
    limit: {
      type: 'integer',
      description: 'Max characters of returned text (non-negative integer), default 20000; 0 returns an empty result',
    },
    offset: { type: 'integer', description: 'Character offset for paginating truncated text, default 0' },
    timeout: { type: 'number', description: 'Element timeout in ms, default 5000' },
  });
  registerTool('html', DESCRIPTIONS.html, {
    selector: { type: 'string', description: 'CSS selector; defaults to the whole page HTML' },
    ref: { type: 'string', description: 'Element ref from browser_snapshot' },
    nth: { type: 'integer', description: 'Zero-based match index when using selector' },
    limit: {
      type: 'integer',
      description: 'Max characters of returned HTML (non-negative integer), default 50000; 0 returns an empty result',
    },
    offset: { type: 'integer', description: 'Character offset for paginating truncated HTML, default 0' },
    timeout: { type: 'number', description: 'Element timeout in ms, default 5000' },
  });
  registerTool(
    'eval',
    DESCRIPTIONS.eval,
    {
      expression: { type: 'string', description: 'JS expression to evaluate, e.g. document.title or an IIFE' },
      timeout: { type: 'number', description: 'Evaluation timeout in ms, default 30000; 0 disables the timeout' },
      ...DIALOG_OVERRIDE_PROPS,
    },
    ['expression']
  );
  registerTool('logs', DESCRIPTIONS.logs, {
    types: {
      type: 'array',
      items: { type: 'string', enum: ['console', 'pageerror', 'network'] },
      description: 'Filter to specific log categories; omit to return all categories',
    },
    limit: { type: 'integer', description: 'Max recent entries to return (non-negative integer), default 50' },
    clear: { type: 'boolean', description: 'When true, clears the returned log categories after reading' },
  });
  registerTool(
    'screenshot',
    DESCRIPTIONS.screenshot,
    {
      filename: {
        type: 'string',
        description:
          'PNG output path or filename (use a .png suffix); absolute paths are used directly, relative paths resolve under PW_SHOT_DIR (default: plugin shots dir); default shot-<timestamp>.png',
      },
      fullPage: {
        type: 'boolean',
        description: 'Whether to capture the full page; default is viewport only (cannot be combined with selector or ref)',
      },
      selector: { type: 'string', description: 'CSS selector to screenshot a single element' },
      ref: { type: 'string', description: 'Element ref from browser_snapshot to screenshot a single element' },
      nth: { type: 'integer', description: 'Zero-based match index when using selector' },
      timeout: { type: 'number', description: 'Element screenshot timeout in ms, default 10000' },
    },
    undefined,
    SHOT_OUTPUT
  );
  registerTool('close', DESCRIPTIONS.close, {});
}
