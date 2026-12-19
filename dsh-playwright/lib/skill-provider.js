/**
 * playwright-browser-tips — bundled English browser-automation tips skill provider.
 *
 * The guidance is code-owned in assets/skill-template.en.md.
 *
 * Requires a profile with the `skills` service. Base-backed profiles such as
 * web, headless, acp, and sdk-app provide it.
 */

import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

const ASSETS_DIR = fileURLToPath(new URL('../assets/', import.meta.url));
const TEMPLATE_URL = new URL('../assets/skill-template.en.md', import.meta.url);
// Mirrors @deepseek-ai/dsh-skill BUNDLED_SKILL_RANK (600) without importing
// the harness package: same precedence layer as other packaged providers,
// still overridable by same-name project/user skills.
const RANK = 600;
const INVOCATION = { modelInvocable: true, userInvocable: true };
const DESCRIPTION =
  'Tactical playbook for playwright-browser (5-tool Playwright automation): single-turn navigation, ordered browser_act batches, compact interactive/diff observations, sandboxed browser_run scripts, strict-mode locator hygiene, and zero-turn attach-mode cleanup. Use before automating a site for the first time, when a browser_* tool fails or returns empty, or when automating search or login flows.';

const CANDIDATE = {
  name: 'playwright-browser-tips',
  description: DESCRIPTION,
  invocation: INVOCATION,
  provider: 'playwright-browser-tips',
  source: 'bundled',
  resourceBase: { kind: 'directory', path: ASSETS_DIR },
  rank: RANK,
  locator: TEMPLATE_URL,
};

const provider = {
  name: 'playwright-browser-tips',
  list: () => Promise.resolve([CANDIDATE]),
  async get(_candidate) {
    return {
      name: CANDIDATE.name,
      description: CANDIDATE.description,
      invocation: CANDIDATE.invocation,
      provider: CANDIDATE.provider,
      source: CANDIDATE.source,
      resourceBase: CANDIDATE.resourceBase,
      content: await readFile(TEMPLATE_URL, 'utf8'),
    };
  },
};

/** Cordis plugin name. */
export const name = 'playwright-browser-tips';
/** Service required by the skill registry. */
export const inject = ['skills'];

/** Register the tips provider on ctx.skills. */
export function apply(ctx) {
  ctx.skills.registerProvider(() => provider);
}
