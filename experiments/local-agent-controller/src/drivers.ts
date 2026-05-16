import path from 'node:path';
import fs from 'node:fs';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { buildSkillIndexPrompt } from '../../../app/src/main/hl/engines/skillIndexPrompt';
import {
  collectRawTreeEntries,
  ensureDir,
  materializeRawTree,
  removePathIfExists,
  writeManagedFile,
} from '../../../app/src/main/hl/harnessBootstrap';
import type { DriverLaunch, InstanceSpec } from './types';

interface PlaceholderContext {
  goalText: string;
  goalFile?: string;
  instance: string;
  cdpUrl: string;
  buName: string;
  port: number;
  profileDir: string;
}

const SECRET_ENV_RE = /(TOKEN|KEY|SECRET|PASSWORD|AUTH|CREDENTIAL)/i;
const CREDENTIALS_SERVICE = 'com.browser-use.desktop.credentials';
const DEFAULT_ACCOUNT = 'default';

function repoRoot(): string {
  const candidates = [
    process.cwd(),
    path.resolve(__dirname, '../../..'),
    path.resolve(__dirname, '../../../../..'),
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(path.join(candidate, 'app/src/main/hl/stock/AGENTS.md'))) return candidate;
  }
  let current = __dirname;
  for (let depth = 0; depth < 8; depth++) {
    if (fs.existsSync(path.join(current, 'app/src/main/hl/stock/AGENTS.md'))) return current;
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return process.cwd();
}

function stockHarnessRoot(): string {
  return path.join(repoRoot(), 'app/src/main/hl/stock');
}

function stockBrowserHarnessJsDir(): string {
  return path.join(stockHarnessRoot(), 'browser-harness-js');
}

function stockAgentSkillDir(): string {
  return path.join(stockHarnessRoot(), 'agent-skill');
}

function stockAgentsPath(): string {
  return path.join(stockHarnessRoot(), 'AGENTS.md');
}

function stockHelpersPath(): string {
  return path.join(stockHarnessRoot(), 'helpers.js');
}

function stockInteractionSkillsDir(): string {
  return path.join(stockHarnessRoot(), 'interaction-skills');
}

function stockDomainSkillsDir(): string {
  return path.join(stockHarnessRoot(), 'domain-skills');
}

function stockAgentWorkspaceReadmePath(): string {
  return path.join(stockHarnessRoot(), 'agent-workspace', 'README.md');
}

export function browserHarnessJsSdkDir(instance: InstanceSpec): string {
  return path.join(instance.harnessDir, 'browser-harness-js', 'sdk');
}

export function browserHarnessJsCommand(instance: InstanceSpec): string {
  return path.join(browserHarnessJsSdkDir(instance), process.platform === 'win32' ? 'browser-harness-js.cmd' : 'browser-harness-js');
}

function agentSkillDir(instance: InstanceSpec): string {
  return path.join(instance.harnessDir, 'agent-skill');
}

function controllerRepoRoot(instance: InstanceSpec): string {
  return path.resolve(instance.driver.cwd ?? repoRoot());
}

function stableReplPort(instance: InstanceSpec): string {
  return String(18000 + instance.port);
}

function stockManifestHash(): string {
  const hash = createHash('sha256');
  const trees = [
    ['browser-harness-js', stockBrowserHarnessJsDir()],
    ['agent-skill', stockAgentSkillDir()],
    ['interaction-skills', stockInteractionSkillsDir()],
    ['domain-skills', stockDomainSkillsDir()],
  ] as const;
  hash.update(`AGENTS.md\0${fs.readFileSync(stockAgentsPath(), 'utf-8')}\0`);
  hash.update(`helpers.js\0${fs.readFileSync(stockHelpersPath(), 'utf-8')}\0`);
  hash.update(`agent-workspace/README.md\0${fs.readFileSync(stockAgentWorkspaceReadmePath(), 'utf-8')}\0`);
  for (const [name, root] of trees) {
    for (const entry of collectRawTreeEntries(root)) {
      hash.update(`${name}/${entry.relPath}\0${entry.content}\0`);
    }
  }
  return hash.digest('hex');
}

function manifestPath(instance: InstanceSpec): string {
  return path.join(instance.harnessDir, '.bootstrap-manifest.json');
}

function lockPath(instance: InstanceSpec): string {
  return path.join(instance.harnessDir, '.bootstrap.lock');
}

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function withBootstrapLock(instance: InstanceSpec, fn: () => void): void {
  ensureDir(instance.harnessDir);
  const lock = lockPath(instance);
  const deadline = Date.now() + 10000;
  for (;;) {
    try {
      fs.mkdirSync(lock);
      break;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
      try {
        const ageMs = Date.now() - fs.statSync(lock).mtimeMs;
        if (ageMs > 30000) {
          fs.rmSync(lock, { recursive: true, force: true });
          continue;
        }
      } catch {
        // Retry below if the lock disappeared between exists/stat.
      }
      if (Date.now() > deadline) throw new Error(`timed out waiting for harness bootstrap lock: ${lock}`);
      sleepSync(50);
    }
  }

  try {
    fn();
  } finally {
    fs.rmSync(lock, { recursive: true, force: true });
  }
}

function hasMaterializedStock(instance: InstanceSpec): boolean {
  return fs.existsSync(path.join(instance.harnessDir, 'browser-harness-js', 'SKILL.md'))
    && fs.existsSync(browserHarnessJsCommand(instance))
    && fs.existsSync(path.join(instance.harnessDir, 'agent-skill', process.platform === 'win32' ? 'agent-skill.cmd' : 'agent-skill'))
    && fs.existsSync(path.join(instance.harnessDir, 'interaction-skills'))
    && fs.existsSync(path.join(instance.harnessDir, 'domain-skills'));
}

function ensureWritableWorkspace(instance: InstanceSpec, mode: 'refresh' | 'ensure'): void {
  ensureDir(instance.harnessDir);
  ensureDir(instance.runtimeDir);
  ensureDir(instance.tmpDir);
  ensureDir(path.join(instance.runtimeDir, 'outputs'));

  const managedMode = mode === 'refresh' ? 'always' : 'if-missing';
  writeManagedFile({
    filePath: path.join(instance.harnessDir, 'AGENTS.md'),
    content: fs.readFileSync(stockAgentsPath(), 'utf-8'),
    mode: managedMode,
  });
  writeManagedFile({
    filePath: path.join(instance.harnessDir, 'helpers.js'),
    content: fs.readFileSync(stockHelpersPath(), 'utf-8'),
    mode: managedMode,
  });
  writeManagedFile({
    filePath: path.join(instance.agentWorkspaceDir, 'README.md'),
    content: fs.readFileSync(stockAgentWorkspaceReadmePath(), 'utf-8'),
    mode: 'if-missing',
  });
  ensureDir(path.join(instance.harnessDir, 'skills'));
  ensureDir(path.join(instance.agentWorkspaceDir, 'helpers'));

  const binDir = path.join(instance.harnessDir, 'bin');
  ensureDir(binDir);
  const blocker = path.join(binDir, process.platform === 'win32' ? 'browser-harness.cmd' : 'browser-harness');
  if (process.platform === 'win32') {
    writeManagedFile({
      filePath: blocker,
      content: [
        '@echo off',
        'echo Python browser-harness is disabled for local-agent-controller. Use browser-harness-js. 1>&2',
        'exit /b 127',
        '',
      ].join('\r\n'),
      mode: mode === 'refresh' ? 'always' : 'if-missing',
    });
  } else {
    writeManagedFile({
      filePath: blocker,
      content: [
        '#!/usr/bin/env sh',
        'echo "Python browser-harness is disabled for local-agent-controller. Use browser-harness-js." >&2',
        'exit 127',
        '',
      ].join('\n'),
      mode: mode === 'refresh' ? 'always' : 'if-missing',
      executable: true,
    });
  }
}

export function refreshHarnessWorkspace(instance: InstanceSpec): void {
  withBootstrapLock(instance, () => {
    ensureWritableWorkspace(instance, 'refresh');
    const hash = stockManifestHash();
    try {
      const existing = JSON.parse(fs.readFileSync(manifestPath(instance), 'utf-8')) as { hash?: unknown };
      if (existing.hash === hash && hasMaterializedStock(instance)) return;
    } catch {
      // Missing or unreadable manifest means the stock tree needs a refresh.
    }

    removePathIfExists(path.join(instance.harnessDir, 'TOOLS.json'));
    materializeRawTree({
      target: path.join(instance.harnessDir, 'browser-harness-js'),
      entries: collectRawTreeEntries(stockBrowserHarnessJsDir()),
      executableBasenames: new Set(['browser-harness-js']),
    });
    materializeRawTree({
      target: path.join(instance.harnessDir, 'agent-skill'),
      entries: collectRawTreeEntries(stockAgentSkillDir()),
      executableBasenames: new Set(['agent-skill']),
    });
    materializeRawTree({
      target: path.join(instance.harnessDir, 'interaction-skills'),
      entries: collectRawTreeEntries(stockInteractionSkillsDir()),
    });
    materializeRawTree({
      target: path.join(instance.harnessDir, 'domain-skills'),
      entries: collectRawTreeEntries(stockDomainSkillsDir()),
    });

    fs.writeFileSync(manifestPath(instance), `${JSON.stringify({ version: 1, hash, updatedAt: new Date().toISOString() }, null, 2)}\n`, 'utf-8');
  });
}

export function ensureHarnessWorkspace(instance: InstanceSpec): void {
  ensureWritableWorkspace(instance, 'ensure');
  if (!hasMaterializedStock(instance)) refreshHarnessWorkspace(instance);
}

export function prepareHarnessWorkspace(instance: InstanceSpec): void {
  ensureHarnessWorkspace(instance);
}

export function controllerBrowserEnv(instance: InstanceSpec, targetId?: string): Record<string, string> {
  if (!instance.cdpUrl) throw new Error(`${instance.name} cannot start without explicit BU_CDP_URL`);
  const pathPrefix = [
    path.join(instance.harnessDir, 'bin'),
    agentSkillDir(instance),
    browserHarnessJsSdkDir(instance),
  ].join(path.delimiter);
  return {
    BU_NAME: instance.name,
    BU_CDP_URL: instance.cdpUrl,
    BU_CDP_PORT: String(instance.port),
    ...(targetId ? { BU_TARGET_ID: targetId } : {}),
    BH_HARNESS_DIR: instance.harnessDir,
    BH_AGENT_WORKSPACE_DIR: instance.agentWorkspaceDir,
    BH_REPO_ROOT: controllerRepoRoot(instance),
    BH_RUNTIME_DIR: instance.runtimeDir,
    BH_TMP_DIR: instance.tmpDir,
    CDP_REPL_PORT: stableReplPort(instance),
    CDP_REPL_LOG: path.join(instance.runtimeDir, 'browser-harness-js.log'),
    BU_SESSION_ID: instance.name,
    BU_OUTPUTS_DIR: path.join(instance.runtimeDir, 'outputs'),
    BROWSER_USE_CONTROLLER_INSTANCE: instance.name,
    BROWSER_USE_CONTROLLER_PORT: String(instance.port),
    BROWSER_USE_CONTROLLER_PROFILE_DIR: instance.profileDir,
    PATH: process.env.PATH ? `${pathPrefix}${path.delimiter}${process.env.PATH}` : pathPrefix,
  };
}

function renderTemplate(value: string, ctx: PlaceholderContext): string {
  return value
    .replaceAll('{goalText}', ctx.goalText)
    .replaceAll('{goalFile}', ctx.goalFile ?? '')
    .replaceAll('{instance}', ctx.instance)
    .replaceAll('{cdpUrl}', ctx.cdpUrl)
    .replaceAll('{buName}', ctx.buName)
    .replaceAll('{port}', String(ctx.port))
    .replaceAll('{profileDir}', ctx.profileDir);
}

function driverModel(instance: InstanceSpec): string | undefined {
  if (instance.driver.model) return instance.driver.model;
  const args = instance.driver.args ?? [];
  const modelFlag = args.findIndex((arg) => arg === '--model' || arg === '-m');
  if (modelFlag >= 0) return args[modelFlag + 1];
  return args.find((arg) => /^[a-z0-9_-]+\/[^/\s]+/iu.test(arg));
}

function browserCodeProviderId(instance: InstanceSpec): string | undefined {
  if (instance.driver.type === 'minimax') return 'minimax';
  if (instance.driver.type === 'kimi') return 'moonshotai';
  const model = driverModel(instance);
  return model?.includes('/') ? model.split('/')[0] : undefined;
}

function loadBrowserCodeApiKey(providerId: string): string | undefined {
  if (process.platform !== 'darwin') return undefined;
  const result = spawnSync('security', [
    'find-generic-password',
    '-s', CREDENTIALS_SERVICE,
    '-a', DEFAULT_ACCOUNT,
    '-w',
  ], {
    encoding: 'utf-8',
    stdio: ['ignore', 'pipe', 'ignore'],
  });
  if (result.status !== 0 || !result.stdout) return undefined;
  try {
    const parsed = JSON.parse(result.stdout) as {
      browserCode?: {
        keys?: Record<string, { apiKey?: unknown }>;
      };
    };
    const apiKey = parsed.browserCode?.keys?.[providerId]?.apiKey;
    return typeof apiKey === 'string' && apiKey.trim() ? apiKey.trim() : undefined;
  } catch {
    return undefined;
  }
}

function applyBrowserCodeAuthEnv(instance: InstanceSpec, env: Record<string, string>): Record<string, string> {
  if (env.OPENCODE_AUTH_CONTENT) return env;
  const providerId = browserCodeProviderId(instance);
  if (!providerId) return env;
  const apiKey = loadBrowserCodeApiKey(providerId);
  if (!apiKey) return env;
  return {
    ...env,
    OPENCODE_AUTH_CONTENT: JSON.stringify({
      [providerId]: { type: 'api', key: apiKey },
    }),
  };
}

function wrapGoal(instance: InstanceSpec, goalText: string): string {
  const skillIndex = buildSkillIndexPrompt(instance.harnessDir);
  const lines = [
    'You are running under the Browser Use local agent controller.',
    `Instance: ${instance.name}`,
    `Assigned browser: ${instance.cdpUrl}`,
    '',
    'Controller invariants:',
    '- Read `$BH_HARNESS_DIR/AGENTS.md` before acting.',
    '- There is no direct `browser-harness-js` tool. Run `browser-harness-js` through your shell/terminal tool.',
    '- Before serious browser work, run `agent-skill view core/cdp`.',
    '- Use only the assigned browser target from BU_TARGET_ID and BU_CDP_PORT.',
    '- Do not connect to localhost:9222 or localhost:9223.',
    '- Do not use the user’s normal Chrome profile.',
    '',
    'Canonical browser examples:',
    '- `browser-harness-js \'await connectToAssignedTarget()\'`',
    '- `browser-harness-js \'await session.Page.navigate({ url: \"https://example.com\" })\'`',
    '- `connectToAssignedTarget()` gives you a persistent CDP session. Navigate with `session.Page.navigate(...)`, not `goTo()`, `navigateTo()`, or a made-up client wrapper.',
    '',
    'Task result contract:',
    '- End every run with exactly one machine-readable final marker on its own line.',
    '- Use `completed` only when the requested task is genuinely done and can be safely rerun.',
    '- Use `halted` when you are blocked, including login/auth/cookie issues, quota/rate limits, missing permissions, or uncertainty.',
    '- Marker format:',
    'LOCAL_AGENT_CONTROLLER_RESULT: {"status":"completed|halted","reason":"short_snake_case","summary":"one sentence","publishedUrls":[],"needsHumanAction":"optional action for Henry"}',
  ];
  if (skillIndex) lines.push('', skillIndex);
  lines.push('', 'Goal:', goalText);
  return lines.join('\n');
}

export function buildDriverLaunch(instance: InstanceSpec, goalText: string, targetId?: string): DriverLaunch {
  if (!instance.cdpUrl) throw new Error(`${instance.name} has no explicit CDP URL`);
  ensureHarnessWorkspace(instance);
  const env = applyBrowserCodeAuthEnv(instance, {
    ...controllerBrowserEnv(instance, targetId),
    ...instance.driver.env,
  });
  const wrappedPrompt = wrapGoal(instance, goalText);
  const cwd = instance.driver.cwd ?? instance.harnessDir;
  const placeholderCtx: PlaceholderContext = {
    goalText: wrappedPrompt,
    goalFile: instance.goal.file,
    instance: instance.name,
    cdpUrl: instance.cdpUrl,
    buName: instance.name,
    port: instance.port,
    profileDir: instance.profileDir,
  };

  if (instance.driver.type === 'codex') {
    const args = ['exec', '--json', '--dangerously-bypass-approvals-and-sandbox'];
    if (instance.driver.model) args.push('--model', instance.driver.model);
    args.push('-');
    return {
      command: instance.driver.command ?? 'codex',
      args,
      env,
      stdin: wrappedPrompt,
      cwd,
      displayCommand: formatDisplayCommand(instance.driver.command ?? 'codex', args, env),
    };
  }

  if (instance.driver.type === 'claude-code') {
    const args = [
      '-p',
      '--output-format', 'stream-json',
      '--include-partial-messages',
      '--verbose',
      '--dangerously-skip-permissions',
    ];
    if (instance.driver.model) args.push('--model', instance.driver.model);
    args.push(wrappedPrompt);
    return {
      command: instance.driver.command ?? 'claude',
      args,
      env,
      cwd,
      displayCommand: formatDisplayCommand(instance.driver.command ?? 'claude', [...args.slice(0, -1), '<prompt>'], env),
    };
  }

  const command = instance.driver.command;
  if (!command) throw new Error(`${instance.name} driver.command is required for ${instance.driver.type}`);
  const args = (instance.driver.args ?? []).map((arg) => renderTemplate(arg, placeholderCtx));
  const stdin = instance.driver.args?.some((arg) => arg.includes('{goalText}')) ? undefined : wrappedPrompt;
  return {
    command,
    args,
    env,
    stdin,
    cwd,
    displayCommand: formatDisplayCommand(command, args, env),
  };
}

export function redactEnv(env: Record<string, string>): Record<string, string> {
  const redacted: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) {
    redacted[key] = SECRET_ENV_RE.test(key) ? `<redacted:${value.length}ch>` : value;
  }
  return redacted;
}

export function formatDisplayCommand(command: string, args: string[], env: Record<string, string>): string {
  const safeEnv = redactEnv(env);
  const envPrefix = Object.entries(safeEnv)
    .filter(([key]) => key.startsWith('BU_') || key.startsWith('BH_') || key.startsWith('BROWSER_USE_CONTROLLER_'))
    .map(([key, value]) => `${key}=${JSON.stringify(value)}`)
    .join(' ');
  return `${envPrefix ? `${envPrefix} ` : ''}${[command, ...args].map((part) => JSON.stringify(part)).join(' ')}`;
}
