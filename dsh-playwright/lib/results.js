/** English presentation only; page-derived text and values are never translated. */
const titleLabel = (result) => (result.unresponsive ? '(not responding)' : '(untitled)');
const pageTitle = (result) => result.title || titleLabel(result);

function tabsHint(count) {
  return (
    `\nNote: ${count} tab(s) did not respond within the title-read budget (possible causes include a stuck renderer or a paused debugger). ` +
    'Switch tabs or inspect the browser before retrying page operations.'
  );
}

function formatTabs(rows) {
  const stuck = rows.filter((tab) => tab.unresponsive).length;
  return (
    `${rows.length} open tab(s) (* = current):\n` +
    rows.map((tab) => `[${tab.index}]${tab.current ? '*' : ' '} ${pageTitle(tab)} — ${tab.url}`).join('\n') +
    (stuck ? tabsHint(stuck) : '')
  );
}

function formatIssuesLine(issues) {
  if (!issues) return '';
  const parts = [];
  if (issues.consoleErrors) parts.push(`${issues.consoleErrors} console error(s)`);
  if (issues.pageErrors) parts.push(`${issues.pageErrors} page error(s)`);
  if (issues.networkErrors) parts.push(`${issues.networkErrors} network failure(s)`);
  return parts.length ? `\nRecent issues: ${parts.join(', ')} (call browser_logs to inspect)` : '';
}

function formatDialogPaused(dialog) {
  const def = dialog.type === 'prompt' && dialog.defaultValue ? ` [default: "${dialog.defaultValue}"]` : '';
  return (
    `Dialog open (${dialog.type}): "${dialog.message}"${def}\n` +
    'Call browser_dialog({ action: "accept" | "dismiss" }) before running other page actions.'
  );
}

function formatActionAnnotations(result) {
  const notes = [];
  if (result.dialogs && result.dialogs.length) {
    for (const d of result.dialogs) {
      notes.push(`dialog ${d.handled}: ${d.type} "${d.message}"`);
    }
  }
  if (result.openedTabs && result.openedTabs.length) {
    for (const tab of result.openedTabs) {
      notes.push(`opened new tab [${tab.index}]: ${tab.url}`);
    }
  }
  return notes.length ? ` (${notes.join('; ')})` : '';
}

function formatTruncated(body, result) {
  if (!result.truncated) return body;
  if (result.end < result.totalLength) {
    return `${body}\n… [showing chars ${result.offset}–${result.end} of ${result.totalLength}; pass offset=${result.end} to continue]`;
  }
  return `${body}\n… [showing chars ${result.offset}–${result.end} of ${result.totalLength} (end)]`;
}

function formatLogs(result) {
  const header = `Logs: ${result.entries.length} shown of ${result.totalMatched} matched` +
    (result.cleared ? ` (cleared; ${result.remaining} remaining)` : '');
  if (!result.entries.length) return header;
  const lines = result.entries.map((entry) => {
    if (entry.kind === 'network') {
      const detail = entry.status !== undefined
        ? `HTTP ${entry.status}${entry.statusText ? ` ${entry.statusText}` : ''}`
        : entry.failure || 'failed';
      return `[${entry.ts}] [network/${entry.level}] ${entry.method} ${entry.url} — ${detail}`;
    }
    return `[${entry.ts}] [${entry.kind}/${entry.level}] ${entry.text}`;
  });
  return `${header}\n${lines.join('\n')}`;
}

function formatStatus(result) {
  if (result.error) return `Error: ${result.error}`;
  if (result.open) {
    const connection =
      result.mode === 'attached'
        ? `attached to your running browser: ${result.endpoint}`
        : 'plugin-launched instance';
    const pendingLine = result.pendingDialog
      ? `\nPending dialog (${result.pendingDialog.type}): "${result.pendingDialog.message}" — call browser_dialog to resolve`
      : '';
    return (
      `Browser online (${connection})\nCurrent URL: ${result.url}\nPage title: ${pageTitle(result)}\nTabs: ${result.tabs}` +
      (result.matched ? `\n(tab selected by "${result.matched}")` : '') +
      pendingLine +
      formatIssuesLine(result.issues)
    );
  }
  if (result.stalePage) {
    return (
      `The browser is still online, but the tab it was tracking has been closed (${result.tabs} tab(s) open).\n` +
      "The next page operation will select or create a tab; browser_attach's page argument selects a specific existing one."
    );
  }
  if (result.needAttach) {
    return (
      `Not attached yet (configured endpoint: ${result.configured}).\n` +
      'The next page operation attaches to that endpoint; a status query deliberately does NOT open a CDP connection.\n' +
      'Call browser_attach to connect. If Chrome shows an "Allow remote debugging?" dialog, click Allow.'
    );
  }
  return (
    "Browser is not open (no CDP endpoint is configured, so the next page operation launches the plugin's own browser).\n" +
    'A status query deliberately does not open any connection.'
  );
}

/** Preserve ordinary string outputs and the screenshot's structured value. */
export function formatResult(op, result) {
  if (result === null || result === undefined) return '(empty result)';
  // A paused action reports its dialog instead of a value; the action resumes with browser_dialog.
  if (result.dialogPaused) {
    return `${formatDialogPaused(result.dialogPaused)}${formatActionAnnotations(result)}`;
  }
  switch (op) {
    case 'open': {
      const prefix = result.newTab ? 'Page opened in new tab' : 'Page opened';
      return `${prefix}: ${result.url}\nPage title: ${pageTitle(result)}${formatActionAnnotations(result)}`;
    }
    case 'status':
      return formatStatus(result);
    case 'attach':
      return result.attached
        ? `Attached to browser\nEndpoint: ${result.endpoint}\nCurrent URL: ${result.url}\nPage title: ${pageTitle(result)}\nTabs: ${result.tabs}`
        : 'Switched to a plugin-launched browser (starts on the next action; your own browser is untouched)';
    case 'tabs':
      if (result.tabs) return formatTabs(result.tabs);
      if (result.closed) return 'Tab closed';
      if (result.closeTimedOut)
        return 'Closing the tab timed out (its renderer may be unresponsive); it may still be open';
      if (result.closeFailed) return `Failed to close the tab: ${result.closeFailed}`;
      return `Current tab switched: ${result.url}\nPage title: ${pageTitle(result)}`;
    case 'snapshot':
      return formatTruncated(`URL: ${result.url}\n${String(result.snapshot || '')}`, result);
    case 'extract':
      return formatTruncated(String(result.text || ''), result);
    case 'html':
      return formatTruncated(String(result.html || ''), result);
    case 'eval':
      return `${String(result.value || '')}${formatActionAnnotations(result)}`;
    case 'screenshot':
      return result;
    case 'click': {
      const label = result.action && result.action !== 'click' ? result.action : 'click';
      return `OK: ${label}${formatActionAnnotations(result)}`;
    }
    case 'select': {
      const chosen = Array.isArray(result.selected) ? result.selected.join(', ') : '';
      return `OK: select (${chosen || 'none'})${formatActionAnnotations(result)}`;
    }
    case 'upload': {
      const count = Array.isArray(result.files) ? result.files.length : 0;
      return `OK: upload (${count} file(s))${formatActionAnnotations(result)}`;
    }
    case 'dialog': {
      const text = `Dialog ${result.handled} (${result.type}): "${result.message}"`;
      return result.nextDialog ? `${text}\n${formatDialogPaused(result.nextDialog)}` : text;
    }
    case 'logs':
      return formatLogs(result);
    case 'type':
    case 'fill':
    case 'press':
      return `OK: ${op}${formatActionAnnotations(result)}`;
    case 'wait':
      return result.waited === 'condition' ? `OK: wait (${result.url})` : 'OK: wait';
    case 'close':
      return result.detached
        ? 'Disconnected from your browser (it was NOT closed and keeps running)'
        : 'Browser instance closed (the next page operation starts it again)';
    default:
      return JSON.stringify(result);
  }
}
