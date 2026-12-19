import { DEFAULT_INTERACTIVE_LIMIT, DEFAULT_SNAPSHOT_LIMIT } from './settings.js';

const INTERACTIVE_ROLES = new Set([
  'button',
  'link',
  'textbox',
  'searchbox',
  'combobox',
  'listbox',
  'option',
  'checkbox',
  'radio',
  'switch',
  'tab',
  'tabpanel',
  'menuitem',
  'menuitemcheckbox',
  'menuitemradio',
  'slider',
  'spinbutton',
  'treeitem',
  'gridcell',
  'row',
  'columnheader',
  'rowheader',
]);

const SIGNAL_ROLES = new Set([
  'heading',
  'dialog',
  'alertdialog',
  'alert',
  'status',
  'progressbar',
  'main',
  'form',
  'region',
  'table',
  'iframe',
  'banner',
  'navigation',
  'contentinfo',
  'complementary',
  'toolbar',
  'tablist',
  'menu',
  'menubar',
  'tree',
  'img',
]);

const COLLAPSIBLE_WRAPPERS = new Set([
  'generic',
  'group',
  'list',
  'listitem',
  'none',
  'presentation',
  'paragraph',
  'section',
  'article',
]);

const CHROME_LANDMARKS = new Set(['navigation', 'banner', 'contentinfo']);

const LINE_RE = /^(\s*)-\s+(.*)$/;
const ROLE_RE = /^([a-zA-Z0-9_-]+)(?:\s+"((?:\\.|[^"\\])*)")?/;

function parseTree(raw) {
  const lines = String(raw || '').split(/\r?\n/);
  const root = { indent: -2, body: '', role: 'root', name: '', isMeta: false, children: [] };
  const stack = [root];

  for (const line of lines) {
    if (!line.trim()) continue;
    const match = LINE_RE.exec(line);
    if (!match) {
      stack[stack.length - 1].children.push({
        indent: stack[stack.length - 1].indent + 2,
        body: line.trim(),
        role: 'text',
        name: '',
        hasRef: false,
        isMeta: false,
        children: [],
      });
      continue;
    }

    const indent = match[1].length;
    const body = match[2];
    const isMeta = body.startsWith('/');
    let role = 'text';
    let name = '';
    const hasRef = /\[ref=[^\]]+\]/.test(body);

    if (!isMeta) {
      const rm = ROLE_RE.exec(body);
      if (rm) {
        role = rm[1].toLowerCase();
        name = rm[2] || '';
      }
    } else {
      role = 'meta';
    }

    const node = { indent, body, role, name, hasRef, isMeta, children: [] };
    while (stack.length > 1 && stack[stack.length - 1].indent >= indent) {
      stack.pop();
    }
    stack[stack.length - 1].children.push(node);
    stack.push(node);
  }
  return root;
}

function hasDescendantRole(node, roleSet) {
  for (const child of node.children) {
    if (roleSet.has(child.role) || hasDescendantRole(child, roleSet)) return true;
  }
  return false;
}

function countInteractive(node) {
  let count = INTERACTIVE_ROLES.has(node.role) ? 1 : 0;
  for (const child of node.children) count += countInteractive(child);
  return count;
}

function hasInlineValue(body) {
  const colonIdx = body.lastIndexOf(': ');
  if (colonIdx === -1) return false;
  const tail = body.slice(colonIdx + 2).trim();
  return tail.length > 0;
}

function isInteractiveLike(node) {
  if (INTERACTIVE_ROLES.has(node.role)) return true;
  if (node.hasRef && /\[cursor=pointer\]/.test(node.body)) return true;
  return false;
}

function pruneForInteractive(node, opts) {
  const { collapseChrome } = opts;

  if (node.isMeta) {
    return [node];
  }

  if (collapseChrome && CHROME_LANDMARKS.has(node.role)) {
    const interactiveCount = countInteractive(node);
    if (interactiveCount > 8) {
      const label = node.name ? ` "${node.name}"` : '';
      const refMatch = /\[ref=[^\]]+\]/.exec(node.body);
      const refPart = refMatch ? ` ${refMatch[0]}` : '';
      return [
        {
          ...node,
          body: `${node.role}${label}${refPart} [collapsed: ${interactiveCount} controls; use include:["snapshot"] or scope to expand]`,
          children: [],
        },
      ];
    }
  }

  const keptChildren = [];
  for (const child of node.children) {
    keptChildren.push(...pruneForInteractive(child, opts));
  }

  const interactive = isInteractiveLike(node);
  const signal = SIGNAL_ROLES.has(node.role);

  if (COLLAPSIBLE_WRAPPERS.has(node.role) && !interactive) {
    const inlineText = hasInlineValue(node.body);
    if (!keptChildren.length) {
      if (node.role === 'text' || inlineText) {
        const trimmed = node.body.trim();
        if (trimmed.length > 0 && trimmed.length <= 160 && !/^generic(\s+\[ref=[^\]]+\])?:?$/.test(trimmed)) {
          return [{ ...node, children: [] }];
        }
      }
      return [];
    }
    if (!node.name && !inlineText) {
      return keptChildren;
    }
  }

  if (node.role === 'text') {
    const trimmed = node.body.trim();
    if (!trimmed) return [];
    if (trimmed.length > 160) {
      return [{ ...node, body: `${trimmed.slice(0, 157)}...`, children: [] }];
    }
    return [{ ...node, children: [] }];
  }

  if (interactive || signal || keptChildren.length > 0) {
    let body = node.body;
    if (!keptChildren.length && body.endsWith(':')) {
      body = body.slice(0, -1);
    }
    return [{ ...node, body, children: keptChildren }];
  }

  return [];
}

function renderTree(nodes, depth = 0, out = []) {
  const pad = '  '.repeat(depth);
  for (const node of nodes) {
    out.push(`${pad}- ${node.body}`);
    if (node.children && node.children.length) {
      renderTree(node.children, depth + 1, out);
    }
  }
  return out;
}

export function compactInteractiveSnapshot(rawAria, { scoped = false } = {}) {
  const root = parseTree(rawAria);
  const hasPrimary = !scoped && hasDescendantRole(root, new Set(['main', 'dialog', 'alertdialog']));
  const kept = [];
  for (const child of root.children) {
    kept.push(...pruneForInteractive(child, { collapseChrome: hasPrimary }));
  }
  const lines = renderTree(kept);
  return lines.join('\n');
}

export function sliceText(str, offset = 0, limit = DEFAULT_SNAPSHOT_LIMIT) {
  const full = String(str ?? '');
  const totalLength = full.length;
  const sliced = limit === 0 ? '' : full.slice(offset, offset + limit);
  const end = offset + sliced.length;
  const truncated = offset > 0 || end < totalLength;
  return { content: sliced, totalLength, offset, end, truncated };
}

/**
 * Compute a compact diff between a previous interactive snapshot and the current one.
 * Falls back to full interactive snapshot if URL changed, no baseline exists, or >65% changed.
 */
export function buildSnapshotDiff(prevEntry, currUrl, currText) {
  if (!prevEntry || !prevEntry.text) {
    return { kind: 'full', text: currText, reason: 'no_baseline' };
  }
  if (normalizeUrlPath(prevEntry.url) !== normalizeUrlPath(currUrl)) {
    return { kind: 'full', text: currText, reason: 'url_changed' };
  }

  const prevLines = prevEntry.text.split('\n').filter(Boolean);
  const currLines = currText.split('\n').filter(Boolean);
  if (prevEntry.text === currText) {
    return { kind: 'diff', text: '(no visible interactive changes)', addedCount: 0, removedCount: 0 };
  }

  const prevSet = new Set(prevLines.map((l) => l.trim()));
  const currSet = new Set(currLines.map((l) => l.trim()));

  const added = [];
  const removed = [];
  for (const line of currLines) {
    if (!prevSet.has(line.trim())) added.push(line);
  }
  for (const line of prevLines) {
    if (!currSet.has(line.trim())) removed.push(line);
  }

  const changeRatio = currLines.length > 0 ? added.length / currLines.length : 1;
  if (changeRatio > 0.65 || added.length > 120) {
    return { kind: 'full', text: currText, reason: 'major_change' };
  }

  const out = [];
  if (added.length) {
    out.push(`+ Added/changed (${added.length}):`);
    for (const line of added) out.push(`+ ${line}`);
  }
  if (removed.length) {
    const shownRemoved = removed.slice(0, 20);
    out.push(`- Removed (${removed.length}${removed.length > 20 ? ', showing first 20' : ''}):`);
    for (const line of shownRemoved) out.push(`- ${line}`);
  }
  return {
    kind: 'diff',
    text: out.join('\n'),
    addedCount: added.length,
    removedCount: removed.length,
  };
}

function normalizeUrlPath(url) {
  try {
    const u = new URL(url);
    return `${u.origin}${u.pathname}`;
  } catch {
    return String(url || '');
  }
}

export function defaultLimitForMode(mode) {
  return mode === 'interactive' || mode === 'diff' ? DEFAULT_INTERACTIVE_LIMIT : DEFAULT_SNAPSHOT_LIMIT;
}
