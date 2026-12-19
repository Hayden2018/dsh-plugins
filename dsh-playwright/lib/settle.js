import { throwIfAborted, withAbort, withBudget } from './async.js';
import { DEFAULT_SETTLE_MAX_MS, DEFAULT_SETTLE_QUIET_MS } from './settings.js';

/**
 * Adaptive post-action settle: waits for a short DOM-mutation + active-XHR quiet window
 * instead of forcing the LLM to emit blind multi-second wait turns.
 *
 * Returns quickly (~quietMs) on calm pages, caps cleanly at maxMs on chatty SPAs,
 * and never throws if a navigation interrupts the in-page observer.
 */
export async function settlePage(page, options = {}, signal, getPendingRequests = () => 0) {
  throwIfAborted(signal);
  if (!page || page.isClosed()) return { settled: false, elapsedMs: 0, reason: 'closed' };
  if (options === false) return { settled: true, elapsedMs: 0, reason: 'skipped' };

  const cfg = typeof options === 'object' && options !== null ? options : {};
  const quietMs = clampNumber(cfg.quietMs, DEFAULT_SETTLE_QUIET_MS, 50, 2000);
  const maxMs = clampNumber(cfg.maxMs, DEFAULT_SETTLE_MAX_MS, quietMs, 10000);
  const startedAt = Date.now();
  const deadline = startedAt + maxMs;

  const domQuiet = async () => {
    while (Date.now() < deadline) {
      throwIfAborted(signal);
      if (page.isClosed()) return 'closed';

      const remaining = deadline - Date.now();
      if (remaining <= 0) return 'max_ms';

      const pending = safePending(getPendingRequests, page);
      if (pending > 0) {
        await sleepAbort(Math.min(80, remaining), signal);
        continue;
      }

      const sliceBudget = Math.min(remaining, Math.max(quietMs + 150, 400));
      const domResult = await withBudget(
        page.evaluate(
          ({ quiet, budget }) =>
            new Promise((resolve) => {
              if (!document.body) {
                setTimeout(() => resolve('no_body'), Math.min(quiet, budget));
                return;
              }
              let done = false;
              let quietTimer = null;
              let maxTimer = null;
              let observer = null;
              const finish = (reason) => {
                if (done) return;
                done = true;
                if (quietTimer) clearTimeout(quietTimer);
                if (maxTimer) clearTimeout(maxTimer);
                if (observer) observer.disconnect();
                resolve(reason);
              };
              const arm = () => {
                if (quietTimer) clearTimeout(quietTimer);
                quietTimer = setTimeout(() => finish('quiet'), quiet);
              };
              observer = new MutationObserver(() => arm());
              observer.observe(document.body, {
                childList: true,
                subtree: true,
                attributes: true,
                attributeFilter: [
                  'aria-busy',
                  'aria-expanded',
                  'aria-selected',
                  'aria-hidden',
                  'disabled',
                  'open',
                  'class',
                  'style',
                ],
              });
              maxTimer = setTimeout(() => finish('slice_cap'), budget);
              arm();
            }),
          { quiet: quietMs, budget: sliceBudget }
        ),
        sliceBudget + 250,
        'nav_or_timeout'
      );

      if (domResult === 'quiet') {
        if (safePending(getPendingRequests, page) === 0) {
          return 'quiet';
        }
        continue;
      }
      if (domResult === 'nav_or_timeout') {
        await sleepAbort(Math.min(120, Math.max(0, deadline - Date.now())), signal);
        continue;
      }
      if (domResult === 'slice_cap') {
        continue;
      }
      return domResult;
    }
    return 'max_ms';
  };

  const reason = await withAbort(domQuiet(), signal);
  return {
    settled: reason === 'quiet',
    elapsedMs: Date.now() - startedAt,
    reason,
  };
}

function clampNumber(val, fallback, min, max) {
  const n = Number(val);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.round(n)));
}

function safePending(fn, page) {
  try {
    return Number(fn(page)) || 0;
  } catch {
    return 0;
  }
}

function sleepAbort(ms, signal) {
  if (ms <= 0) return Promise.resolve();
  return withAbort(new Promise((resolve) => setTimeout(resolve, ms)), signal);
}
