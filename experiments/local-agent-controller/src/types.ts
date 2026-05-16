export type DriverType = 'codex' | 'claude-code' | 'kimi' | 'minimax' | 'custom';
export type GoalReload = 'on-restart' | 'on-change';
export type InstanceStatus = 'starting' | 'running' | 'backing_off' | 'halted' | 'needs_human' | 'stopped' | 'completed' | 'stalled' | 'failed' | 'infra_blocked';
export type BrowserProvider = 'electron' | 'chrome';
export type TerminalStatus = 'completed' | 'halted';
export type RunStatus = 'running' | 'completed' | 'halted' | 'failed';

export interface ControllerConfig {
  configPath: string;
  configDir: string;
  agentSets: AgentSetConfig[];
}

export interface AgentSetConfig {
  name: string;
  replicas: number;
  goal: GoalConfig;
  driver: DriverConfig;
  browser: BrowserConfig;
  restart: RestartConfig;
  health?: HealthConfig;
}

export interface GoalConfig {
  text?: string;
  file?: string;
  reload: GoalReload;
}

export interface DriverConfig {
  type: DriverType;
  model?: string;
  cwd?: string;
  env: Record<string, string>;
  command?: string;
  args?: string[];
  progressTimeoutSeconds: number;
  maxCostUsd?: number;
}

export interface BrowserConfig {
  provider: BrowserProvider;
  basePort: number;
  controlBasePort?: number;
  profileRoot: string;
  executable?: string;
  headless?: boolean;
  visible?: boolean;
}

export interface RestartConfig {
  maxConsecutiveFailures: number;
  backoffSeconds: number;
}

export interface HealthConfig {
  checkUrl?: string;
  cookieSync?: CookieSyncConfig;
}

export interface CookieSyncConfig {
  enabled: boolean;
  profileId: string;
  domains: string[];
  maxAttempts: number;
  cooldownSeconds: number;
}

export interface TerminalResult {
  status: TerminalStatus;
  reason: string;
  summary: string;
  publishedUrls?: string[];
  needsHumanAction?: string;
}

export interface InstanceSpec {
  name: string;
  setName: string;
  replicaIndex: number;
  port: number;
  cdpUrl: string;
  controlPort?: number;
  controlUrl?: string;
  profileDir: string;
  goal: GoalConfig;
  driver: DriverConfig;
  browser: BrowserConfig;
  restart: RestartConfig;
  health?: HealthConfig;
  harnessDir: string;
  agentWorkspaceDir: string;
  runtimeDir: string;
  tmpDir: string;
}

export interface InstanceState {
  name: string;
  desired: boolean;
  status: InstanceStatus;
  chromePid?: number;
  driverPid?: number;
  port: number;
  cdpUrl: string;
  controlPort?: number;
  controlUrl?: string;
  profileDir: string;
  browserStatus?: 'alive' | 'missing' | 'starting' | 'stopped';
  cdpAlive?: boolean;
  controlAlive?: boolean;
  lastBrowserHealthAt?: string;
  lastBrowserDiagnosticAt?: string;
  lastRenderFailure?: string;
  lastRenderFailureAt?: string;
  renderFailureRecoveryAttempts?: number;
  consecutiveFailures: number;
  lastHealthAt?: string;
  lastStartedAt?: string;
  lastError?: string | null;
  backoffUntil?: string;
  goalHash?: string;
  lastDriverEventAt?: string;
  lastDriverLogAt?: string;
  lastDriverSummary?: string;
  driverEventCount?: number;
  driverStepCount?: number;
  totalCostUsd?: number;
  currentRunId?: string;
  currentRunCostUsd?: number;
  currentRunStepCount?: number;
  runCount?: number;
  restartCount?: number;
  lastRunError?: string;
  terminalResult?: TerminalResult;
  controllerHoldReason?: string;
  controllerHoldSummary?: string;
  controllerHoldAt?: string;
  controllerHoldAction?: string;
  maxCostUsd?: number;
  inputTokens?: number;
  outputTokens?: number;
  cachedInputTokens?: number;
  currentModel?: string;
  lastProviderIssue?: string;
  lastProviderIssueKind?: 'quota' | 'rate_limit' | 'auth' | 'provider_error';
  lastProviderIssueAt?: string;
  cookieSyncAttempts?: number;
  lastCookieSyncAt?: string;
  lastCookieSyncImported?: number;
  lastCookieSyncTotal?: number;
  lastCookieSyncDomains?: string[];
  lastCookieSyncCookieNames?: string[];
  lastCookieSyncXAuthCookies?: string[];
  lastCookieSyncError?: string;
  updatedAt: string;
}

export interface ExpandedConfig {
  config: ControllerConfig;
  instances: InstanceSpec[];
}

export interface DriverLaunch {
  command: string;
  args: string[];
  env: Record<string, string>;
  stdin?: string;
  cwd?: string;
  displayCommand: string;
}

export interface RunRecord {
  runId: string;
  instanceName: string;
  goalHash: string;
  pid?: number;
  status: RunStatus;
  logPath: string;
  startedAt: string;
  endedAt?: string;
  exitReason?: string;
  lastError?: string;
  telemetry?: {
    lastDriverEventAt?: string;
    lastDriverLogAt?: string;
    lastDriverSummary?: string;
    driverEventCount: number;
    driverStepCount: number;
    totalCostUsd: number;
    inputTokens: number;
    outputTokens: number;
    cachedInputTokens: number;
    currentModel?: string;
    terminalResult?: TerminalResult;
  };
}

export interface TaskLedger {
  instanceName: string;
  goalHash: string;
  status: InstanceStatus;
  runIds: string[];
  currentRunId?: string;
  runCount: number;
  restartCount: number;
  totalCostUsd: number;
  driverEventCount: number;
  driverStepCount: number;
  inputTokens: number;
  outputTokens: number;
  cachedInputTokens: number;
  currentRunCostUsd: number;
  currentRunStepCount: number;
  lastDriverEventAt?: string;
  lastDriverLogAt?: string;
  lastDriverSummary?: string;
  lastRunError?: string;
  terminalResult?: TerminalResult;
  controllerHoldReason?: string;
  controllerHoldSummary?: string;
  controllerHoldAt?: string;
  controllerHoldAction?: string;
  updatedAt: string;
}
