/** English presentation only; page-derived text and values are never translated. */
import { scaledNote } from './screenshot.js';

const titleLabel = (r) => (r.unresponsive ? '(not responding)' : '(untitled)');
const pageTitle = (r) => r.title || titleLabel(r);

function formatTruncated(body, meta) {
  if (!meta || !meta.truncated) return body;
  if (meta.end < meta.totalLength) {
    return `${body}\n… [chars ${meta.offset}–${meta.end} of ${meta.totalLength}; pass offset=${meta.end} to continue]`;
  }
  return `${body}\n… [chars ${meta.offset}–${meta.end} of ${meta.totalLength} (end)]`;
}

function tabsHint(count) {
  return (
    `\nNote: ${count} tab(s) did not respond within the title-read budget (possible causes include a stuck renderer or a paused debugger). ` +
    'Switch tabs or inspect the browser before retrying page operations.'
  );
}

function formatTabs(rows) {
  const stuck = rows.filter((t) => t.unresponsive).length;
  const lines = rows.map(
    (t) => `[${t.index}]${t.current ? '*' : ' '}${t.agentOpened ? '[agent] ' : ' '}${pageTitle(t)} — ${t.url}`
  );
  return `${rows.length} open tab(s) (* = current):\n${lines.join('\n')}` + (stuck ? tabsHint(stuck) : '');
}

function formatIssuesLine(issues) {
  if (!issues) return '';
  const parts = [];
  if (issues.consoleErrors) parts.push(`${issues.consoleErrors} console error(s)`);
  if (issues.pageErrors) parts.push(`${issues.pageErrors} page error(s)`);
  if (issues.networkErrors) parts.push(`${issues.networkErrors} network failure(s)`);
  return parts.length ? `\nRecent issues: ${parts.join(', ')}` : '';
}

function formatStatus(r) {
  if (r.error) return `Error: ${r.error}`;
  if (r.open) {
    const conn = r.mode === 'attached' ? `attached (${r.endpoint})` : 'headless launched';
    const pending = r.pendingDialog
      ? `\nPending dialog (${r.pendingDialog.type}): "${r.pendingDialog.message}" — call browser_act({ op: "dialog", action: "accept"|"dismiss" })`
      : '';
    return (
      `Browser online (${conn})\nURL: ${r.url}\nTitle: ${pageTitle(r)}\nTabs: ${r.tabs} (agent-opened: ${r.agentOpenedTabs || 0})` +
      (r.matched ? `\nMatched: "${r.matched}"` : '') +
      pending +
      formatIssuesLine(r.issues)
    );
  }
  if (r.stalePage) {
    return `Browser online, tracked tab closed (${r.tabs} tab(s) open; agent-opened: ${r.agentOpenedTabs || 0}).`;
  }
  return r.needAttach
    ? `Not attached yet (configured: ${r.configured}).`
    : 'Browser offline (next navigation launches clean headless Chromium).';
}

function formatLogs(r) {
  const header =
    `Logs: ${r.entries.length} of ${r.totalMatched}` +
    (r.cleared ? ` (cleared; ${r.remaining} remaining)` : '');
  if (!r.entries.length) return header;
  const lines = r.entries.map((e) => {
    if (e.kind === 'network') {
      const detail =
        e.status !== undefined
          ? `HTTP ${e.status}${e.statusText ? ` ${e.statusText}` : ''}`
          : e.failure || 'failed';
      return `[${e.ts}] [network/${e.level}] ${e.method} ${e.url} — ${detail}`;
    }
    return `[${e.ts}] [${e.kind}/${e.level}] ${e.text}`;
  });
  return `${header}\n${lines.join('\n')}`;
}

function formatActionAnnotations(r) {
  const notes = [];
  if (r.dialogs && r.dialogs.length) {
    for (const d of r.dialogs) notes.push(`dialog ${d.handled}: ${d.type} "${d.message}"`);
  }
  if (r.openedTabs && r.openedTabs.length) {
    for (const t of r.openedTabs) notes.push(`popup tab [${t.index}]: ${t.url}`);
  }
  if (r.cleanup) {
    const closedInfo = r.cleanup.closedTabs ? `, closed ${r.cleanup.closedTabs} agent tab(s)` : '';
    notes.push(r.cleanup.detached ? `disconnected${closedInfo}` : 'browser closed');
  }
  return notes.length ? ` (${notes.join('; ')})` : '';
}

function formatDialogPaused(d) {
  const def = d.type === 'prompt' && d.defaultValue ? ` [default: "${d.defaultValue}"]` : '';
  return (
    `Dialog open (${d.type}): "${d.message}"${def}\n` +
    'Resolve via browser_act({ op: "dialog", action: "accept" | "dismiss" }).'
  );
}

function appendObservation(obs, textParts, imageRef) {
  if (!obs) return;
  if (obs.kind === 'screenshot' && obs.shot) {
    textParts.push(`Screenshot saved: ${obs.shot.path}${scaledNote(obs.shot.image)}`);
    if (obs.shot.image) {
      imageRef.image = obs.shot.image;
    }
    return;
  }
  if (obs.kind === 'diff') {
    textParts.push(`[diff]\n${formatTruncated(obs.content, obs)}`);
    return;
  }
  if (obs.kind === 'interactive') {
    const ratio =
      obs.rawLength && obs.compactLength
        ? ` (${obs.compactLength}/${obs.rawLength} chars)`
        : '';
    const note = obs.diffReason ? ` [full: ${obs.diffReason}]` : '';
    textParts.push(`[interactive${ratio}]${note}\n${formatTruncated(obs.content, obs)}`);
    return;
  }
  if (obs.kind === 'snapshot') {
    textParts.push(`[snapshot]\n${formatTruncated(obs.content, obs)}`);
    return;
  }
  if (obs.kind === 'text') {
    textParts.push(`[text]\n${formatTruncated(obs.content, obs)}`);
    return;
  }
  if (obs.kind === 'html') {
    textParts.push(`[html]\n${formatTruncated(obs.content, obs)}`);
  }
}

/** Format raw operation output into DSH TEXT_OUTPUT or OBSERVATION_OUTPUT values. */
export function formatResult(op, result) {
  if (op === 'session') {
    if (result === null || result === undefined) return '(empty result)';
    switch (result.action) {
      case 'status':
        return formatStatus(result);
      case 'attach':
        return `Attached: ${result.endpoint}\nURL: ${result.url}\nTitle: ${pageTitle(result)}\nTabs: ${result.tabs}`;
      case 'launch':
        return 'Switched to clean headless browser (starts on next action).';
      case 'tabs':
        return formatTabs(result.tabs || []);
      case 'switch':
        return `Switched tab: ${result.url}\nTitle: ${pageTitle(result)}`;
      case 'close_tab':
        if (result.closed) return `Closed ${result.closedCount || 1} tab(s).`;
        if (result.closeTimedOut) return 'Closing tab timed out (renderer unresponsive).';
        return `Failed to close tab: ${result.closeFailed || 'unknown'}`;
      case 'close':
        return result.detached
          ? `Disconnected from live browser (closed ${result.closedTabs || 0} agent tab(s); your browser keeps running).`
          : 'Headless browser closed.';
      default:
        return JSON.stringify(result);
    }
  }

  if (result === null || result === undefined) {
    return { text: '(empty result)' };
  }

  if (result.dialogPaused) {
    const extra = formatActionAnnotations(result);
    const done =
      result.completedSteps !== undefined
        ? `Paused after ${result.completedSteps}/${result.totalSteps} step(s).\n`
        : '';
    return { text: `${done}${formatDialogPaused(result.dialogPaused)}${extra}` };
  }

  const textParts = [];
  const imageRef = { image: null };

  switch (op) {
    case 'navigate': {
      const prefix = result.newTab ? 'Opened (new tab)' : 'Opened';
      const settleTag =
        result.settle && result.settle.reason !== 'skipped'
          ? ` | settle: ${result.settle.reason} ${result.settle.elapsedMs}ms`
          : '';
      textParts.push(
        `${prefix}: ${result.url}\nTitle: ${pageTitle(result)}${settleTag}${formatActionAnnotations(result)}`
      );
      appendObservation(result.observation, textParts, imageRef);
      break;
    }

    case 'act': {
      if (result.failedStep) {
        textParts.push(
          `FAILED at step ${result.failedStep.index} (${result.failedStep.op}): ${result.failedStep.error}\n` +
            `Completed ${result.completedSteps}/${result.totalSteps} step(s). URL: ${result.url}${formatActionAnnotations(result)}`
        );
        if (result.observation) {
          textParts.push('--- Fresh recovery state ---');
          appendObservation(result.observation, textParts, imageRef);
        }
      } else {
        const opsList = (result.stepResults || []).map((s) => s.op).join(' → ');
        const settleTag =
          result.settle && result.settle.reason !== 'skipped'
            ? ` | settle: ${result.settle.reason} ${result.settle.elapsedMs}ms`
            : '';
        textParts.push(
          `OK (${result.completedSteps}/${result.totalSteps}: ${opsList})${settleTag}${formatActionAnnotations(result)}` +
            (result.url ? `\nURL: ${result.url}` : '')
        );
        if (result.dialogHandled && result.dialogHandled.nextDialog) {
          textParts.push(formatDialogPaused(result.dialogHandled.nextDialog));
        }
        appendObservation(result.observation, textParts, imageRef);
      }
      break;
    }

    case 'inspect': {
      const s = result.sections || {};
      if (s.status) textParts.push(formatStatus(s.status));
      if (s.tabs && s.tabs.tabs) textParts.push(formatTabs(s.tabs.tabs));
      for (const k of ['interactive', 'diff', 'snapshot', 'text', 'html', 'screenshot']) {
        if (s[k]) appendObservation(s[k], textParts, imageRef);
      }
      if (s.logs) textParts.push(formatLogs(s.logs));
      const cleanNote = formatActionAnnotations(result).trim();
      if (cleanNote) textParts.push(cleanNote);
      break;
    }

    case 'run': {
      const header = `OK: browser_run${result.url ? ` (${result.url})` : ''}${formatActionAnnotations(result)}`;
      textParts.push(header);
      if (result.logs && result.logs.length) {
        textParts.push(`[console]\n${result.logs.join('\n')}`);
      }
      textParts.push(`[result]\n${result.value}`);
      appendObservation(result.observation, textParts, imageRef);
      break;
    }

    default:
      textParts.push(JSON.stringify(result));
  }

  return imageRef.image
    ? { text: textParts.join('\n\n'), image: imageRef.image }
    : { text: textParts.join('\n\n') };
}
