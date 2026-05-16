import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import type {
  AgentSetConfig,
  BrowserConfig,
  BrowserProvider,
  ControllerConfig,
  DriverConfig,
  DriverType,
  ExpandedConfig,
  GoalConfig,
  GoalReload,
  HealthConfig,
  InstanceSpec,
  RestartConfig,
  CookieSyncConfig,
} from './types';

const nodeRequire = createRequire(
  fs.existsSync(path.resolve(process.cwd(), 'app/package.json'))
    ? path.resolve(process.cwd(), 'app/package.json')
    : path.resolve(__dirname, '../../../app/package.json'),
);
const yaml = nodeRequire('js-yaml') as { load(raw: string): unknown };

const DRIVER_TYPES = new Set<DriverType>(['codex', 'claude-code', 'kimi', 'minimax', 'custom']);
const GOAL_RELOADS = new Set<GoalReload>(['on-restart', 'on-change']);
const BROWSER_PROVIDERS = new Set<BrowserProvider>(['electron', 'chrome']);

export function expandHome(input: string): string {
  if (input === '~') return os.homedir();
  if (input.startsWith('~/')) return path.join(os.homedir(), input.slice(2));
  return input;
}

function asRecord(value: unknown, label: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`${label} must be an object`);
  }
  return value as Record<string, unknown>;
}

function asString(value: unknown, label: string, opts?: { optional?: boolean }): string | undefined {
  if (value == null && opts?.optional) return undefined;
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new Error(`${label} must be a non-empty string`);
  }
  return value;
}

function asInteger(value: unknown, label: string, fallback?: number): number {
  const candidate = value == null ? fallback : value;
  if (!Number.isInteger(candidate)) throw new Error(`${label} must be an integer`);
  return candidate as number;
}

function asBoolean(value: unknown, label: string, fallback: boolean): boolean {
  if (value == null) return fallback;
  if (typeof value !== 'boolean') throw new Error(`${label} must be a boolean`);
  return value;
}

function asNumber(value: unknown, label: string, opts?: { optional?: boolean }): number | undefined {
  if (value == null && opts?.optional) return undefined;
  if (typeof value !== 'number' || !Number.isFinite(value)) throw new Error(`${label} must be a finite number`);
  return value;
}

function resolveMaybeRelative(value: string, baseDir: string): string {
  const expanded = expandHome(value);
  return path.isAbsolute(expanded) ? path.resolve(expanded) : path.resolve(baseDir, expanded);
}

function parseGoal(raw: unknown, baseDir: string, label: string): GoalConfig {
  const obj = asRecord(raw, `${label}.goal`);
  const text = asString(obj.text, `${label}.goal.text`, { optional: true });
  const fileRaw = asString(obj.file, `${label}.goal.file`, { optional: true });
  if ((text ? 1 : 0) + (fileRaw ? 1 : 0) !== 1) {
    throw new Error(`${label}.goal must set exactly one of text or file`);
  }
  const reloadRaw = obj.reload == null ? 'on-restart' : asString(obj.reload, `${label}.goal.reload`);
  if (!GOAL_RELOADS.has(reloadRaw as GoalReload)) {
    throw new Error(`${label}.goal.reload must be on-restart or on-change`);
  }
  return {
    ...(text ? { text } : {}),
    ...(fileRaw ? { file: resolveMaybeRelative(fileRaw, baseDir) } : {}),
    reload: reloadRaw as GoalReload,
  };
}

function parseEnv(raw: unknown, label: string): Record<string, string> {
  if (raw == null) return {};
  const obj = asRecord(raw, label);
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(obj)) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) throw new Error(`${label}.${key} is not a valid env var name`);
    env[key] = String(value);
  }
  return env;
}

function parseStringArray(raw: unknown, label: string): string[] | undefined {
  if (raw == null) return undefined;
  if (typeof raw === 'string') return [raw];
  if (!Array.isArray(raw) || raw.some((item) => typeof item !== 'string')) {
    throw new Error(`${label} must be an array of strings`);
  }
  return raw as string[];
}

function parseDriver(raw: unknown, baseDir: string, label: string): DriverConfig {
  const obj = asRecord(raw, `${label}.driver`);
  const type = asString(obj.type, `${label}.driver.type`) as DriverType;
  if (!DRIVER_TYPES.has(type)) throw new Error(`${label}.driver.type is not supported: ${type}`);
  const command = asString(obj.command, `${label}.driver.command`, { optional: true });
  if ((type === 'custom' || type === 'kimi' || type === 'minimax') && !command) {
    throw new Error(`${label}.driver.command is required for ${type}`);
  }
  const cwdRaw = asString(obj.cwd, `${label}.driver.cwd`, { optional: true });
  const progressTimeoutSeconds = asInteger(obj.progressTimeoutSeconds, `${label}.driver.progressTimeoutSeconds`, 600);
  if (progressTimeoutSeconds < 30) throw new Error(`${label}.driver.progressTimeoutSeconds must be >= 30`);
  const maxCostUsd = asNumber(obj.maxCostUsd, `${label}.driver.maxCostUsd`, { optional: true });
  if (maxCostUsd != null && maxCostUsd <= 0) throw new Error(`${label}.driver.maxCostUsd must be > 0`);
  return {
    type,
    model: asString(obj.model, `${label}.driver.model`, { optional: true }),
    cwd: cwdRaw ? resolveMaybeRelative(cwdRaw, baseDir) : undefined,
    env: parseEnv(obj.env, `${label}.driver.env`),
    command,
    args: parseStringArray(obj.args, `${label}.driver.args`),
    progressTimeoutSeconds,
    maxCostUsd,
  };
}

function parseBrowser(raw: unknown, baseDir: string, label: string): BrowserConfig {
  const obj = asRecord(raw, `${label}.browser`);
  const providerRaw = obj.provider == null ? 'electron' : asString(obj.provider, `${label}.browser.provider`)!;
  if (!BROWSER_PROVIDERS.has(providerRaw as BrowserProvider)) {
    throw new Error(`${label}.browser.provider must be electron or chrome`);
  }
  const provider = providerRaw as BrowserProvider;
  const basePort = asInteger(obj.basePort, `${label}.browser.basePort`);
  if (basePort < 1024 || basePort > 65535) throw new Error(`${label}.browser.basePort must be between 1024 and 65535`);
  if (basePort === 9222 || basePort === 9223) {
    throw new Error(`${label}.browser.basePort must not be 9222 or 9223`);
  }
  const controlBasePort = provider === 'electron'
    ? asInteger(obj.controlBasePort, `${label}.browser.controlBasePort`, basePort + 1000)
    : undefined;
  if (controlBasePort != null && (controlBasePort < 1024 || controlBasePort > 65535)) {
    throw new Error(`${label}.browser.controlBasePort must be between 1024 and 65535`);
  }
  if (controlBasePort === 9222 || controlBasePort === 9223) {
    throw new Error(`${label}.browser.controlBasePort must not be 9222 or 9223`);
  }
  const profileRootRaw = asString(obj.profileRoot, `${label}.browser.profileRoot`)!;
  const executableRaw = asString(obj.executable, `${label}.browser.executable`, { optional: true });
  return {
    provider,
    basePort,
    controlBasePort,
    profileRoot: resolveMaybeRelative(profileRootRaw, baseDir),
    executable: executableRaw ? resolveMaybeRelative(executableRaw, baseDir) : undefined,
    headless: provider === 'chrome' ? asBoolean(obj.headless, `${label}.browser.headless`, false) : undefined,
    visible: provider === 'electron' ? asBoolean(obj.visible, `${label}.browser.visible`, false) : undefined,
  };
}

function parseRestart(raw: unknown, label: string): RestartConfig {
  const obj = raw == null ? {} : asRecord(raw, `${label}.restart`);
  const maxConsecutiveFailures = asInteger(obj.maxConsecutiveFailures, `${label}.restart.maxConsecutiveFailures`, 3);
  const backoffSeconds = asInteger(obj.backoffSeconds, `${label}.restart.backoffSeconds`, 30);
  if (maxConsecutiveFailures < 1) throw new Error(`${label}.restart.maxConsecutiveFailures must be >= 1`);
  if (backoffSeconds < 0) throw new Error(`${label}.restart.backoffSeconds must be >= 0`);
  return { maxConsecutiveFailures, backoffSeconds };
}

function defaultCookieDomains(checkUrl?: string): string[] {
  if (!checkUrl) return [];
  try {
    const host = new URL(checkUrl).hostname.toLowerCase();
    const bare = host.startsWith('www.') ? host.slice(4) : host;
    return Array.from(new Set([host, bare]));
  } catch {
    return [];
  }
}

function parseCookieSync(raw: unknown, label: string, checkUrl?: string): CookieSyncConfig | undefined {
  if (raw == null) return undefined;
  const obj = typeof raw === 'boolean' ? { enabled: raw } : asRecord(raw, label);
  const enabled = asBoolean(obj.enabled, `${label}.enabled`, true);
  const profileId = asString(obj.profileId, `${label}.profileId`, { optional: true }) ?? 'google-chrome:Default';
  const domains = parseStringArray(obj.domains, `${label}.domains`) ?? defaultCookieDomains(checkUrl);
  const maxAttempts = asInteger(obj.maxAttempts, `${label}.maxAttempts`, 2);
  const cooldownSeconds = asInteger(obj.cooldownSeconds, `${label}.cooldownSeconds`, 300);
  if (maxAttempts < 1) throw new Error(`${label}.maxAttempts must be >= 1`);
  if (cooldownSeconds < 0) throw new Error(`${label}.cooldownSeconds must be >= 0`);
  if (enabled && domains.length === 0) throw new Error(`${label}.domains must be set when no health.checkUrl host can be inferred`);
  return { enabled, profileId, domains, maxAttempts, cooldownSeconds };
}

function parseHealth(raw: unknown, label: string): HealthConfig | undefined {
  if (raw == null) return undefined;
  const obj = asRecord(raw, `${label}.health`);
  const checkUrl = asString(obj.checkUrl, `${label}.health.checkUrl`, { optional: true });
  const cookieSync = parseCookieSync(obj.cookieSync, `${label}.health.cookieSync`, checkUrl);
  return checkUrl || cookieSync ? { checkUrl, cookieSync } : undefined;
}

function parseAgentSet(raw: unknown, baseDir: string, index: number): AgentSetConfig {
  const label = `agentSets[${index}]`;
  const obj = asRecord(raw, label);
  const name = asString(obj.name, `${label}.name`)!;
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/.test(name)) {
    throw new Error(`${label}.name may only contain letters, numbers, dash, and underscore`);
  }
  const replicas = asInteger(obj.replicas, `${label}.replicas`, 1);
  if (replicas < 1 || replicas > 100) throw new Error(`${label}.replicas must be between 1 and 100`);
  return {
    name,
    replicas,
    goal: parseGoal(obj.goal, baseDir, label),
    driver: parseDriver(obj.driver, baseDir, label),
    browser: parseBrowser(obj.browser, baseDir, label),
    restart: parseRestart(obj.restart, label),
    health: parseHealth(obj.health, label),
  };
}

export function loadControllerConfig(configPath: string): ControllerConfig {
  const resolved = path.resolve(expandHome(configPath));
  if (!fs.existsSync(resolved)) {
    const hint = resolved === '/controller.yaml'
      ? ' This often means $tmp was not set in this shell or tmux pane; export CONTROLLER_CONFIG=/path/to/controller.yaml and reuse that.'
      : '';
    throw new Error(`config file not found: ${resolved}.${hint}`);
  }
  const raw = fs.readFileSync(resolved, 'utf-8');
  const parsed = yaml.load(raw);
  const obj = asRecord(parsed, 'config');
  if (!Array.isArray(obj.agentSets) || obj.agentSets.length === 0) {
    throw new Error('config.agentSets must be a non-empty array');
  }
  const configDir = path.dirname(resolved);
  return {
    configPath: resolved,
    configDir,
    agentSets: obj.agentSets.map((item, index) => parseAgentSet(item, configDir, index)),
  };
}

export function controllerHome(): string {
  return path.resolve(expandHome(process.env.BROWSER_USE_CONTROLLER_HOME || '~/.browser-use-controller'));
}

export function expandConfig(configPath: string): ExpandedConfig {
  const config = loadControllerConfig(configPath);
  const usedPorts = new Map<number, string>();
  const usedNames = new Set<string>();
  const harnessSetsRoot = path.join(controllerHome(), 'harness', 'sets');
  const runtimeRoot = path.join(controllerHome(), 'runtime');
  const tmpRoot = path.join(controllerHome(), 'tmp');
  const instances: InstanceSpec[] = [];

  for (const set of config.agentSets) {
    for (let index = 0; index < set.replicas; index += 1) {
      const name = `${set.name}-${index}`;
      const port = set.browser.basePort + index;
      const controlPort = set.browser.provider === 'electron' && set.browser.controlBasePort != null
        ? set.browser.controlBasePort + index
        : undefined;
      if (port > 65535) throw new Error(`${name} port ${port} is outside valid TCP range`);
      if (port === 9222 || port === 9223) throw new Error(`${name} must not use protected port ${port}`);
      const existing = usedPorts.get(port);
      if (existing) throw new Error(`duplicate port ${port} used by ${existing} and ${name}`);
      if (controlPort != null) {
        if (controlPort > 65535) throw new Error(`${name} control port ${controlPort} is outside valid TCP range`);
        if (controlPort === 9222 || controlPort === 9223) throw new Error(`${name} must not use protected control port ${controlPort}`);
        const existingControl = usedPorts.get(controlPort);
        if (existingControl) throw new Error(`duplicate port ${controlPort} used by ${existingControl} and ${name} control`);
      }
      if (usedNames.has(name)) throw new Error(`duplicate instance name ${name}`);
      usedPorts.set(port, name);
      if (controlPort != null) usedPorts.set(controlPort, `${name} control`);
      usedNames.add(name);
      instances.push({
        name,
        setName: set.name,
        replicaIndex: index,
        port,
        cdpUrl: `http://127.0.0.1:${port}`,
        controlPort,
        controlUrl: controlPort == null ? undefined : `http://127.0.0.1:${controlPort}`,
        profileDir: path.join(set.browser.profileRoot, name),
        goal: set.goal,
        driver: set.driver,
        browser: set.browser,
        restart: set.restart,
        health: set.health,
        harnessDir: path.join(harnessSetsRoot, set.name),
        agentWorkspaceDir: path.join(harnessSetsRoot, set.name, 'agent-workspace'),
        runtimeDir: path.join(runtimeRoot, name),
        tmpDir: path.join(tmpRoot, name),
      });
    }
  }

  return { config, instances };
}

export function readGoalText(goal: GoalConfig): string {
  if (goal.text) return goal.text;
  if (!goal.file) throw new Error('goal has neither text nor file');
  return fs.readFileSync(goal.file, 'utf-8');
}

export function hashText(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}
