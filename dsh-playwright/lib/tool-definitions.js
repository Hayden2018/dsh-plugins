import { throwIfAborted } from './async.js';
import { formatResult } from './results.js';
import { OBSERVATION_OUTPUT } from './screenshot.js';

const OBSERVE_ENUM = ['none', 'diff', 'interactive', 'snapshot', 'text', 'screenshot'];

const SCOPE_SCHEMA = {
  type: 'object',
  description: 'Optional scoping/pagination for observation output',
  properties: {
    selector: { type: 'string', description: 'CSS/Playwright selector to scope observation' },
    ref: { type: 'string', description: 'Element ref from previous snapshot' },
    nth: { type: 'integer', description: 'Zero-based match index when using selector' },
    depth: { type: 'integer', description: 'Max ARIA tree depth' },
    boxes: { type: 'boolean', description: 'Include viewport bounding boxes' },
    limit: {
      type: 'integer',
      description: 'Max output characters (default 10000 interactive / 12000 snapshot / 15000 text)',
    },
    offset: { type: 'integer', description: 'Character offset for pagination' },
    fullPage: {
      type: 'boolean',
      description: 'Full-page screenshot (only when observe="screenshot" and unscoped)',
    },
    filename: { type: 'string', description: 'Optional PNG filename/path for screenshot' },
    timeout: { type: 'number', description: 'Observation timeout in ms' },
  },
};

const SETTLE_SCHEMA = {
  description:
    'Adaptive post-action DOM+network settle: true (default, 250ms quiet / 2500ms cap), false to skip, or { quietMs, maxMs }',
  oneOf: [
    { type: 'boolean' },
    {
      type: 'object',
      properties: {
        quietMs: { type: 'number', description: 'DOM quiet window in ms (default 250)' },
        maxMs: { type: 'number', description: 'Max settle cap in ms (default 2500)' },
      },
    },
  ],
};

const STEP_SCHEMA = {
  type: 'object',
  required: ['op'],
  properties: {
    op: {
      type: 'string',
      enum: ['click', 'fill', 'type', 'select', 'press', 'upload', 'wait', 'scroll', 'dialog'],
      description: 'Action kind',
    },
    ref: { type: 'string', description: 'Snapshot ref (e.g. "e12" or iframe "f1e3")' },
    selector: { type: 'string', description: 'CSS/Playwright selector (omit when using ref)' },
    nth: { type: 'integer', description: 'Zero-based match index for selector' },
    visibleOnly: { type: 'boolean', description: 'Filter selector matches to visible elements' },
    action: {
      type: 'string',
      description: 'For click: click|dblclick|rightclick|hover; for dialog: accept|dismiss',
    },
    text: { type: 'string', description: 'Text for fill/type, or text to wait for in op:"wait"' },
    delay: { type: 'number', description: 'Keystroke delay in ms for op:"type"' },
    key: { type: 'string', description: 'Key or chord for op:"press" (e.g. Enter, Escape, Control+a)' },
    values: { type: 'array', items: { type: 'string' }, description: 'Values/labels/indices for op:"select"' },
    by: { type: 'string', enum: ['value', 'label', 'index'], description: 'Match mode for op:"select"' },
    files: { type: 'array', items: { type: 'string' }, description: 'Local file paths for op:"upload"' },
    triggerClick: {
      type: 'boolean',
      description: 'For op:"upload": click dynamic upload button and intercept filechooser',
    },
    state: {
      type: 'string',
      enum: ['visible', 'hidden', 'attached', 'detached'],
      description: 'Element state for op:"wait"',
    },
    url: { type: 'string', description: 'URL substring or glob for op:"wait"' },
    loadState: {
      type: 'string',
      enum: ['domcontentloaded', 'load', 'networkidle'],
      description: 'Load state for op:"wait"',
    },
    ms: { type: 'number', description: 'Sleep ms for op:"wait" when no condition given' },
    direction: {
      type: 'string',
      enum: ['down', 'up', 'top', 'bottom', 'into_view'],
      description: 'Scroll direction for op:"scroll"',
    },
    amount: { type: 'number', description: 'Scroll pixels for op:"scroll" (default 600)' },
    promptText: { type: 'string', description: 'Text for prompt() dialog when op:"dialog" action:"accept"' },
    timeout: { type: 'number', description: 'Step timeout in ms (default 10000)' },
  },
};

const TEXT_OUTPUT = {
  schema: { type: 'string' },
  render: (_args, value) => [{ type: 'text', text: String(value) }],
};

const DIALOG_POLICY_PROPS = {
  dialog: { type: 'string', enum: ['accept', 'dismiss'], description: 'Auto-handle confirm/prompt/beforeunload dialogs' },
  promptText: { type: 'string', description: 'Text to enter when accepting a prompt() dialog' },
};

function stripNulls(value, requiredKeys = null) {
  if (Array.isArray(value)) {
    return value.map((item) => (item && typeof item === 'object' ? stripNulls(item) : item));
  }
  if (!value || typeof value !== 'object') return value;
  const out = {};
  for (const [key, val] of Object.entries(value)) {
    if (val === null && !(requiredKeys && requiredKeys.has(key))) continue;
    out[key] = val && typeof val === 'object' ? stripNulls(val) : val;
  }
  return out;
}

const TOOL_SPECS = [
  {
    op: 'navigate',
    output: OBSERVATION_OUTPUT,
    description:
      'Open a URL in one turn: optionally attaches to live Chrome/Edge or headless mode, opens a tracked new tab when attached to a user tab, waits for optional condition + adaptive DOM settle, and returns an initial observation (default: compact interactive ARIA snapshot).',
    required: ['url'],
    properties: {
      url: { type: 'string', description: 'Full URL to open (http/https/file/chrome-extension/about:blank)' },
      mode: {
        type: 'string',
        description: '"current" (default), "headless", "chrome", "msedge", "auto", or custom CDP URL',
      },
      newTab: {
        type: 'boolean',
        description:
          'Open in a new tracked tab (auto-defaults to true when attached to a pre-existing user tab, false when reusing an agent tab)',
      },
      waitUntil: {
        type: 'string',
        enum: ['commit', 'domcontentloaded', 'load', 'networkidle'],
        description: 'Navigation waitUntil (default domcontentloaded)',
      },
      waitFor: {
        type: 'object',
        description: 'Optional post-navigation wait condition: { selector?, text?, url?, loadState?, state?, ms?, timeout? }',
        properties: {
          selector: { type: 'string' },
          text: { type: 'string' },
          url: { type: 'string' },
          loadState: { type: 'string', enum: ['domcontentloaded', 'load', 'networkidle'] },
          state: { type: 'string', enum: ['visible', 'hidden', 'attached', 'detached'] },
          ms: { type: 'number' },
          timeout: { type: 'number' },
        },
      },
      settle: SETTLE_SCHEMA,
      observe: {
        type: 'string',
        enum: OBSERVE_ENUM,
        description: 'Initial page observation to return (default "interactive")',
      },
      scope: SCOPE_SCHEMA,
      cleanup: { type: 'boolean', description: 'If true, close agent tabs & disconnect after capturing observation' },
      timeout: { type: 'number', description: 'Navigation timeout in ms (default 30000)' },
      attachTimeout: { type: 'number', description: 'CDP attach timeout in ms (default 20000)' },
      ...DIALOG_POLICY_PROPS,
    },
  },
  {
    op: 'act',
    output: OBSERVATION_OUTPUT,
    description:
      'Execute a single page action OR an ordered steps[] batch serially with fail-fast recovery, adaptive DOM settle, and automatic post-action observation (default: compact diff vs previous snapshot). Eliminates separate wait/snapshot turns.',
    required: [],
    properties: {
      steps: {
        type: 'array',
        items: STEP_SCHEMA,
        description: 'Ordered list of actions to run serially (click, fill, type, select, press, upload, wait, scroll, dialog)',
      },
      ...STEP_SCHEMA.properties,
      settle: SETTLE_SCHEMA,
      observe: {
        type: 'string',
        enum: OBSERVE_ENUM,
        description: 'Post-action observation (default "diff", auto-falls back to "interactive" on URL/major change)',
      },
      scope: SCOPE_SCHEMA,
      cleanup: { type: 'boolean', description: 'If true, close agent tabs & disconnect after capturing observation' },
      timeout: { type: 'number', description: 'Default per-step timeout in ms (default 10000)' },
      ...DIALOG_POLICY_PROPS,
    },
  },
  {
    op: 'inspect',
    output: OBSERVATION_OUTPUT,
    description:
      'Unified read-only browser inspection. Pass include:[...] to fetch one or more signals in a single call (interactive, diff, snapshot, text, html, screenshot, logs, status, tabs).',
    required: [],
    properties: {
      include: {
        type: 'array',
        items: {
          type: 'string',
          enum: ['interactive', 'diff', 'snapshot', 'text', 'html', 'screenshot', 'logs', 'status', 'tabs'],
        },
        description: 'Signals to return (default ["interactive"])',
      },
      ...SCOPE_SCHEMA.properties,
      logTypes: { type: 'array', items: { type: 'string', enum: ['console', 'pageerror', 'network'] } },
      logLimit: { type: 'integer' },
      clearLogs: { type: 'boolean' },
      cleanup: { type: 'boolean', description: 'If true, close agent tabs & disconnect after capturing inspection' },
    },
  },
  {
    op: 'run',
    output: OBSERVATION_OUTPUT,
    description:
      'Programmatic Playwright execution in one turn: runs an async JS script in a sandbox with { page, openTab, tabs, switchTab, closeOpenedTabs, settle, snapshot, extract, sleep }. Ideal for multi-step wizards, dynamic loops, scroll-and-scrape, and multi-page audits.',
    required: ['code'],
    properties: {
      code: {
        type: 'string',
        description:
          'Async JS function body (with page/openTab/settle/snapshot/extract/sleep in scope) or async ({ page }) => { ... } expression; return any JSON-serializable result.',
      },
      mode: {
        type: 'string',
        description: '"current" (default), "headless", "chrome", "msedge", "auto", or custom CDP URL',
      },
      timeout: { type: 'number', description: 'Script timeout in ms (default 30000, max 120000)' },
      maxReturnChars: { type: 'integer', description: 'Max chars of returned value (default 12000)' },
      observe: {
        type: 'string',
        enum: OBSERVE_ENUM,
        description: 'Optional post-script observation (default "none")',
      },
      scope: SCOPE_SCHEMA,
      cleanup: { type: 'boolean', description: 'If true, close agent tabs & disconnect after script finishes' },
      attachTimeout: { type: 'number' },
      ...DIALOG_POLICY_PROPS,
    },
  },
  {
    op: 'session',
    output: TEXT_OUTPUT,
    description:
      'Manage browser lifecycle & tabs: status, attach, launch (headless), tabs (list), switch, close_tab, or close (defaults closeOpenedTabs:true in attach mode so all agent-opened tabs close and CDP disconnects in 1 call).',
    required: ['action'],
    properties: {
      action: {
        type: 'string',
        enum: ['status', 'attach', 'launch', 'tabs', 'switch', 'close_tab', 'close'],
        description: 'Session/tab lifecycle action',
      },
      endpoint: { type: 'string', description: 'For attach: chrome | msedge | auto | http://... | ws://...' },
      page: { type: 'string', description: 'For attach: pick tab by URL/title substring' },
      index: { type: 'integer', description: 'For switch/close_tab: zero-based tab index' },
      url: { type: 'string', description: 'For switch/close_tab: URL or title substring' },
      agentOpened: { type: 'boolean', description: 'For close_tab: true closes all tabs opened by this agent' },
      closeOpenedTabs: {
        type: 'boolean',
        description: 'For close: whether to close all agent-opened tabs before disconnecting (default true in attach mode)',
      },
      timeout: { type: 'number', description: 'For attach: CDP connect timeout in ms (default 20000)' },
    },
  },
];

/** Register the 5 public browser_* tools without exposing session internals. */
export function registerBrowserTools(ctx, ops) {
  for (const spec of TOOL_SPECS) {
    const requiredKeys = new Set(spec.required);
    const properties = {};
    for (const [key, propSpec] of Object.entries(spec.properties)) {
      const { description: parameterDescription, ...schema } = propSpec;
      if (requiredKeys.has(key)) {
        properties[key] = parameterDescription ? { ...schema, description: parameterDescription } : schema;
      } else {
        const branches = Array.isArray(schema.oneOf) ? [...schema.oneOf, { type: 'null' }] : [schema, { type: 'null' }];
        properties[key] = {
          oneOf: branches,
          description:
            (parameterDescription ? parameterDescription + ' ' : '') +
            'Optional; omit or pass null to use the default behavior.',
        };
      }
    }

    ctx.tools.register({
      name: 'browser_' + spec.op,
      description: spec.description,
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties,
        required: spec.required,
      },
      output: spec.output,
      async execute(args, exec) {
        const signal = exec && exec.signal;
        throwIfAborted(signal);
        const resolved = stripNulls(args || {}, requiredKeys);
        const raw = await ops[spec.op](resolved, signal);
        const formatted = formatResult(spec.op, raw);
        if (spec.op === 'act' && raw && raw.failedStep) {
          throw new Error(formatted.text);
        }
        return formatted;
      },
    });
  }
}
