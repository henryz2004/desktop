/**
 * Harness directory bootstrap: seeds `<userData>/harness/` with the Browser
 * Harness JS runtime, provider-neutral agent-skill CLI, and app-specific
 * AGENTS.md. Agents drive the assigned browser target through the vendored
 * `browser-harness-js` CLI. Skills are discovered/created through
 * `agent-skill`.
 *
 * Stock content is bundled via Vite's `?raw` import modifier.
 *
 * Domain skills (`./stock/domain-skills/`) and interaction skills
 * (`./stock/interaction-skills/`) are separate, read-only reference folders.
 * They are fully re-materialized on every launch — the agent consults them but
 * must not edit them (upgrades will clobber any changes).
 *
 * User-created skills live under `<userData>/harness/skills/` and are
 * persistent. They are never replaced by bootstrap.
 */

import fs from 'node:fs';
import path from 'node:path';
import { app } from 'electron';
import { mainLogger } from '../logger';
import {
  globRawTreeEntries,
  materializeRawTree as materializeRawTreeFs,
  removePathIfExists,
  writeManagedFile,
} from './harnessBootstrap';

import STOCK_HELPERS_JS from './stock/helpers.js?raw';
import STOCK_SKILL_MD from './stock/AGENTS.md?raw';

// Bundled domain-skills tree. Vite eagerly inlines every file under
// stock/domain-skills/ as a raw string at build time. Keys are the full
// module path; strip the prefix to get the in-tree relative path.
const DOMAIN_SKILLS_PREFIX = './stock/domain-skills/';
const STOCK_DOMAIN_SKILLS = import.meta.glob('./stock/domain-skills/**/*', {
  query: '?raw',
  import: 'default',
  eager: true,
}) as Record<string, string>;
const INTERACTION_SKILLS_PREFIX = './stock/interaction-skills/';
const STOCK_INTERACTION_SKILLS = import.meta.glob('./stock/interaction-skills/**/*', {
  query: '?raw',
  import: 'default',
  eager: true,
}) as Record<string, string>;
const BROWSER_HARNESS_JS_PREFIX = './stock/browser-harness-js/';
const STOCK_BROWSER_HARNESS_JS = import.meta.glob('./stock/browser-harness-js/**/*', {
  query: '?raw',
  import: 'default',
  eager: true,
}) as Record<string, string>;
const AGENT_SKILL_PREFIX = './stock/agent-skill/';
const STOCK_AGENT_SKILL = import.meta.glob('./stock/agent-skill/**/*', {
  query: '?raw',
  import: 'default',
  eager: true,
}) as Record<string, string>;

export function harnessDir(): string {
  return path.join(app.getPath('userData'), 'harness');
}

export function helpersPath(): string { return path.join(harnessDir(), 'helpers.js'); }
export function toolsPath(): string { return path.join(harnessDir(), 'TOOLS.json'); }
export function skillPath(): string { return path.join(harnessDir(), 'AGENTS.md'); }
export function domainSkillsDir(): string { return path.join(harnessDir(), 'domain-skills'); }
export function interactionSkillsDir(): string { return path.join(harnessDir(), 'interaction-skills'); }
export function browserHarnessJsDir(): string { return path.join(harnessDir(), 'browser-harness-js'); }
export function agentSkillDir(): string { return path.join(harnessDir(), 'agent-skill'); }
export function userSkillsDir(): string { return path.join(harnessDir(), 'skills'); }
export function coreSkillPath(rootDir: string = harnessDir()): string { return path.join(rootDir, 'browser-harness-js', 'SKILL.md'); }

/**
 * Skill IDs are `<domain>/<topic>` strings (e.g. `core/cdp`,
 * `user/fun/page-word-count`, `domain/github/repo`, `interaction/cookies`).
 * The on-disk layout differs per domain - these helpers are the single source
 * of truth for the conversion so the engine post-processor and any IPC handler
 * stay aligned.
 */
export interface SkillId { domain: string; topic: string }

export function skillPathFromMeta(meta: SkillId, rootDir: string = harnessDir()): string | null {
  const topic = meta.topic.replace(/\.md$/i, '');
  if (!topic) return null;
  if (meta.domain === 'core' && topic === 'cdp') return coreSkillPath(rootDir);
  if (meta.domain === 'user') return path.join(rootDir, 'skills', topic, 'SKILL.md');
  if (meta.domain === 'domain') return path.join(rootDir, 'domain-skills', topic + '.md');
  if (meta.domain === 'interaction') return path.join(rootDir, 'interaction-skills', topic + '.md');
  return null;
}

export function skillMetaFromPath(resolved: string, rootDir: string = harnessDir()): SkillId | null {
  const rel = path.relative(rootDir, resolved).split(path.sep).join('/');
  if (rel === 'browser-harness-js/SKILL.md') {
    return { domain: 'core', topic: 'cdp' };
  }
  if (rel.startsWith('domain-skills/') && rel.endsWith('.md')) {
    return { domain: 'domain', topic: rel.slice('domain-skills/'.length, -'.md'.length) };
  }
  if (rel.startsWith('interaction-skills/') && rel.endsWith('.md')) {
    return { domain: 'interaction', topic: rel.slice('interaction-skills/'.length, -'.md'.length) };
  }
  if (rel.startsWith('skills/') && rel.endsWith('/SKILL.md')) {
    return { domain: 'user', topic: rel.slice('skills/'.length, -'/SKILL.md'.length) };
  }
  return null;
}

export function skillIdToPath(skillId: string, rootDir: string = harnessDir()): string | null {
  const cleaned = skillId.replace(/['"]+$/g, '');
  if (!cleaned || cleaned.startsWith('--')) return null;
  const parts = cleaned.split('/').filter(Boolean);
  if (parts.length < 2) return null;
  const [domain, ...rest] = parts;
  return skillPathFromMeta({ domain, topic: rest.join('/') }, rootDir);
}

/**
 * Ensure `<userData>/harness/` exists and contains the stock files.
 * - Writes helpers.js if missing OR if the on-disk version predates the
 *   browser-harness-js bridge.
 * - Writes AGENTS.md if missing or stale.
 * - Removes stale TOOLS.json from the legacy dispatcher path.
 * - Fully replaces Browser Harness JS runtime, domain skills, and interaction
 *   skills from the bundle.
 * Manual edits to the up-to-date helpers.js / AGENTS.md are preserved as an
 * escape hatch, but app-spawned agents should normally use the bundled CLI.
 */
export function bootstrapHarness(): void {
  const dir = harnessDir();
  try {
    fs.mkdirSync(dir, { recursive: true });
  } catch (err) {
    mainLogger.error('harness.bootstrap.mkdir.failed', { dir, error: (err as Error).message });
    throw err;
  }

  const hp = helpersPath();
  if (writeManagedFile({
    filePath: hp,
    content: STOCK_HELPERS_JS as string,
    mode: 'sentinel',
    sentinel: 'browser-harness-js bridge',
  })) {
    mainLogger.info('harness.bootstrap.wroteHelpers', { path: hp, bytes: (STOCK_HELPERS_JS as string).length });
  }

  const sp = skillPath();
  // Staleness marker bumps force a one-time rewrite of AGENTS.md for
  // existing users. AGENTS.md is the harness manual, not agent-editable
  // state — safe to overwrite so new sections (domain-skills, etc.) land
  // without the user deleting their userData.
  const sentinel = 'agent-skill search';
  if (writeManagedFile({
    filePath: sp,
    content: STOCK_SKILL_MD as string,
    mode: 'sentinel',
    sentinel,
  })) {
    mainLogger.info('harness.bootstrap.wroteSkill', { path: sp, bytes: (STOCK_SKILL_MD as string).length });
  }

  removeLegacyToolsJson();

  ensureUserSkillsDir();
  materializeAgentSkill();
  materializeBrowserHarnessJs();
  materializeInteractionSkills();
  materializeDomainSkills();
}

/**
 * Wipe and rewrite `<userData>/harness/domain-skills/` from the bundled
 * stock. Domain skills are upstream-owned reference material; full replace
 * on every launch keeps users in lockstep with whatever shipped in this
 * app version and lets us delete retired skills.
 */
function materializeDomainSkills(): void {
  materializeRawTree({
    target: domainSkillsDir(),
    entries: globRawTreeEntries(DOMAIN_SKILLS_PREFIX, STOCK_DOMAIN_SKILLS),
    logName: 'domainSkills',
  });
}

function materializeInteractionSkills(): void {
  materializeRawTree({
    target: interactionSkillsDir(),
    entries: globRawTreeEntries(INTERACTION_SKILLS_PREFIX, STOCK_INTERACTION_SKILLS),
    logName: 'interactionSkills',
  });
}

function materializeBrowserHarnessJs(): void {
  materializeRawTree({
    target: browserHarnessJsDir(),
    entries: globRawTreeEntries(BROWSER_HARNESS_JS_PREFIX, STOCK_BROWSER_HARNESS_JS),
    logName: 'browserHarnessJs',
    executableBasenames: new Set(['browser-harness-js']),
  });
}

function materializeAgentSkill(): void {
  materializeRawTree({
    target: agentSkillDir(),
    entries: globRawTreeEntries(AGENT_SKILL_PREFIX, STOCK_AGENT_SKILL),
    logName: 'agentSkill',
    executableBasenames: new Set(['agent-skill']),
  });
}

function ensureUserSkillsDir(): void {
  const target = userSkillsDir();
  try {
    fs.mkdirSync(target, { recursive: true });
  } catch (err) {
    mainLogger.error('harness.bootstrap.userSkills.mkdir.failed', { target, error: (err as Error).message });
    throw err;
  }
}

function removeLegacyToolsJson(): void {
  const tp = toolsPath();
  try {
    if (removePathIfExists(tp)) mainLogger.info('harness.bootstrap.removedLegacyTools', { path: tp });
  } catch (err) {
    mainLogger.warn('harness.bootstrap.removeLegacyTools.failed', { path: tp, error: (err as Error).message });
  }
}

function materializeRawTree(opts: {
  target: string;
  entries: Array<{ relPath: string; content: string }>;
  logName: string;
  executableBasenames?: Set<string>;
}): void {
  const { target, entries, logName, executableBasenames } = opts;
  if (entries.length === 0) {
    mainLogger.warn(`harness.bootstrap.${logName}.empty`, {});
    return;
  }

  try {
    materializeRawTreeFs({ target, entries, executableBasenames });
  } catch (err) {
    mainLogger.error(`harness.bootstrap.${logName}.clear.failed`, { target, error: (err as Error).message });
    throw err;
  }

  let bytes = 0;
  for (const entry of entries) {
    bytes += entry.content.length;
  }

  mainLogger.info(`harness.bootstrap.${logName}.wrote`, { target, files: entries.length, bytes });
}
