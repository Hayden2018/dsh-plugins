import path from 'node:path';
import { fileURLToPath } from 'node:url';

const packageDir = path.dirname(fileURLToPath(import.meta.url));
const defaultShotDir = path.resolve(packageDir, '..', 'shots');

/** PW_LANG names the launch locale; without it the host locale applies. */
function resolveLocale() {
  const raw = process.env.PW_LANG ? String(process.env.PW_LANG).trim() : '';
  if (raw) return raw === 'en' ? 'en-US' : raw;
  try {
    return Intl.DateTimeFormat().resolvedOptions().locale || 'en-US';
  } catch {
    return 'en-US';
  }
}

function resolveMaxShots() {
  if (process.env.PW_MAX_SHOTS === undefined || process.env.PW_MAX_SHOTS === '') return 200;
  const parsed = Number(process.env.PW_MAX_SHOTS);
  return Number.isInteger(parsed) && parsed >= 0 ? parsed : 200;
}

export const SHOT_DIR = path.resolve(process.env.PW_SHOT_DIR || defaultShotDir);
export const CHROMIUM_PATH = process.env.PW_CHROMIUM_PATH || undefined;
export const CDP_ENDPOINT = process.env.PW_CDP_ENDPOINT || undefined;
export const CDP_PAGE = process.env.PW_CDP_PAGE || undefined;
export const CONNECT_TIMEOUT_MS =
  Number(process.env.PW_CDP_TIMEOUT) > 0 ? Number(process.env.PW_CDP_TIMEOUT) : 90000;
export const FAST_TIMEOUT_MS = 3000;
export const RTT_BUDGET_MS =
  Number(process.env.PW_RTT_TIMEOUT) > 0 ? Number(process.env.PW_RTT_TIMEOUT) : 1500;
export const CLOSE_BUDGET_MS = 10000;
export const BROWSER_LOCALE = resolveLocale();
/** Auto-named screenshots kept in SHOT_DIR; 0 disables pruning. */
export const MAX_SHOT_FILES = resolveMaxShots();
/** Ring-buffer size for captured console, page-error, and network entries. */
export const MAX_LOG_ENTRIES = 200;
export const MAX_LOG_TEXT_CHARS = 2000;
