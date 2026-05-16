import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { browserHarnessJsCommand, buildDriverLaunch, refreshHarnessWorkspace } from './drivers';
import { readDriverTelemetry } from './driverMonitor';
import {
  classifyRenderFailureFromDiagnostics,
  classifyRenderFailureFromTerminal,
  instanceTargetsX,
  mergeBrowserHealthState,
  type RenderFailure,
} from './browserDiagnostics';
import {
  aggregateTask,
  attachRunPid,
  adoptRun,
  createRun,
  latestDriverLogPath,
  loadTask,
  readRun,
  updateRunTelemetry,
  writeTask,
  type LedgerPaths,
} from './ledger';
import { controllerHome, expandConfig, hashText, readGoalText } from './config';
import { syncChromeCookiesToInstance } from './cookieSync';
import {
  commandExists,
  delay,
  ensureDir,
  findBrowserHostPids,
  findChromeExecutable,
  findElectronExecutable,
  findPortListenerPids,
  getAssignedTargetId,
  getPageDiagnostics,
  httpPostJson,
  isCdpAlive,
  isControlAlive,
  isProcessAlive,
  openAppendLog,
  repairXBrowserState,
  runHarnessSmoke,
  spawnBrowser,
  stopHarness,
  terminateBrowserHost,
  terminatePid,
  terminateUnexpectedChrome,
  waitForCdp,
} from './processes';
import type { ExpandedConfig, InstanceSpec, InstanceState, InstanceStatus, RunRecord, TaskLedger } from './types';

interface ControllerPaths {
  home: string;
  stateDir: string;
  logsDir: string;
  tasksDir: string;
  runsDir: string;
  statusPath: string;
  pidPath: string;
}

function paths(): ControllerPaths {
  const home = controllerHome();
  return {
    home,
    stateDir: path.join(home, 'state'),
    logsDir: path.join(home, 'logs'),
    tasksDir: path.join(home, 'tasks'),
    runsDir: path.join(home, 'runs'),
    statusPath: path.join(home, 'status.json'),
    pidPath: path.join(home, 'controller.pid'),
  };
}

function ledgerPaths(controllerPaths: ControllerPaths): LedgerPaths {
  return { tasksDir: controllerPaths.tasksDir, runsDir: controllerPaths.runsDir };
}

function nowIso(): string {
  return new Date().toISOString();
}

function statePathFor(stateDir: string, name: string): string {
  return path.join(stateDir, `${name}.json`);
}

function readState(stateDir: string, instance: InstanceSpec): InstanceState {
  try {
    const parsed = JSON.parse(fs.readFileSync(statePathFor(stateDir, instance.name), 'utf-8')) as InstanceState;
      return {
        ...parsed,
        desired: true,
        status: parsed.status === 'needs_human' ? 'halted' : parsed.status,
        port: instance.port,
      cdpUrl: instance.cdpUrl,
      controlPort: instance.controlPort,
      controlUrl: instance.controlUrl,
      profileDir: instance.profileDir,
    };
  } catch {
    return {
      name: instance.name,
      desired: true,
      status: 'starting',
      port: instance.port,
      cdpUrl: instance.cdpUrl,
      controlPort: instance.controlPort,
      controlUrl: instance.controlUrl,
      profileDir: instance.profileDir,
      consecutiveFailures: 0,
      updatedAt: nowIso(),
    };
  }
}

function writeState(stateDir: string, state: InstanceState): void {
  ensureDir(stateDir);
  const next = { ...state, updatedAt: nowIso() };
  fs.writeFileSync(statePathFor(stateDir, state.name), `${JSON.stringify(next, null, 2)}\n`, 'utf-8');
}

function writeStatus(expanded: ExpandedConfig, allStates: InstanceState[], controllerPaths: ControllerPaths): void {
  ensureDir(controllerPaths.home);
  const status = {
    updatedAt: nowIso(),
    configPath: expanded.config.configPath,
    instances: allStates,
  };
  fs.writeFileSync(controllerPaths.statusPath, `${JSON.stringify(status, null, 2)}\n`, 'utf-8');
}

async function killControllerProcess(pid: number): Promise<void> {
  if (!isProcessAlive(pid)) return;
  try { process.kill(pid, 'SIGKILL'); } catch { /* already gone */ }
  await delay(500);
}

function statusWithError(state: InstanceState, status: InstanceStatus, error: unknown): InstanceState {
  return {
    ...state,
    status,
    lastError: error instanceof Error ? error.message : String(error),
    lastHealthAt: nowIso(),
  };
}

function backoffState(instance: InstanceSpec, state: InstanceState, error: unknown): InstanceState {
  const failures = state.consecutiveFailures + 1;
  if (failures >= instance.restart.maxConsecutiveFailures) {
    return {
      ...statusWithError(state, 'failed', error),
      consecutiveFailures: failures,
      backoffUntil: undefined,
    };
  }
  const until = new Date(Date.now() + instance.restart.backoffSeconds * 1000).toISOString();
  return {
    ...statusWithError(state, 'backing_off', error),
    consecutiveFailures: failures,
    backoffUntil: until,
  };
}

export function isBudgeted(instance: InstanceSpec): boolean {
  return instance.driver.maxCostUsd != null;
}

export function isBudgetExhausted(instance: InstanceSpec, task: Pick<TaskLedger, 'totalCostUsd'>): boolean {
  return instance.driver.maxCostUsd != null && task.totalCostUsd >= instance.driver.maxCostUsd;
}

export function isHardModelHalt(task: Pick<TaskLedger, 'terminalResult'>): boolean {
  const terminal = task.terminalResult;
  if (terminal?.status !== 'halted') return false;
  if (terminal.needsHumanAction && !/^none$/iu.test(terminal.needsHumanAction.trim())) return true;
  return /auth|login|logged.?out|cookie|provider|quota|rate.?limit|render.?blocked|browser.?render|cost.?budget/iu.test([
    terminal.reason,
    terminal.summary,
  ].join('\n'));
}

export function terminalTaskCanAutoRerun(
  instance: InstanceSpec,
  state: InstanceState,
  task: TaskLedger,
  goalHash: string,
): boolean {
  if (!isBudgeted(instance) || isBudgetExhausted(instance, task)) return false;
  if (state.goalHash !== goalHash) return false;
  if (state.status === 'completed') return true;
  return state.status === 'halted' && task.terminalResult?.status === 'halted' && !isHardModelHalt(task);
}

function terminalStateCanHold(instance: InstanceSpec, state: InstanceState, task: TaskLedger, goalHash: string): boolean {
  const budgetUnchanged = state.maxCostUsd == null || state.maxCostUsd === instance.driver.maxCostUsd;
  if (!budgetUnchanged || state.goalHash !== goalHash) return false;
  if (['failed', 'infra_blocked'].includes(state.status)) return true;
  if (isBudgetExhausted(instance, task)) return true;
  if (state.status === 'completed') return !terminalTaskCanAutoRerun(instance, state, task, goalHash);
  if (state.status === 'halted') return !terminalTaskCanAutoRerun(instance, state, task, goalHash);
  return false;
}

function restartableStoppedOrHalted(status: InstanceStatus): boolean {
  return status === 'stopped' || status === 'halted' || status === 'failed' || status === 'needs_human' || status === 'infra_blocked';
}

function applyTaskToState(state: InstanceState, task: TaskLedger): InstanceState {
  const liveRunOwnsProgress = task.status === 'running' && Boolean(task.currentRunId);
  return {
    ...state,
    lastDriverEventAt: liveRunOwnsProgress ? task.lastDriverEventAt : (task.lastDriverEventAt ?? state.lastDriverEventAt),
    lastDriverLogAt: liveRunOwnsProgress ? task.lastDriverLogAt : (task.lastDriverLogAt ?? state.lastDriverLogAt),
    lastDriverSummary: liveRunOwnsProgress ? task.lastDriverSummary : (task.lastDriverSummary ?? state.lastDriverSummary),
    driverEventCount: task.driverEventCount,
    driverStepCount: task.driverStepCount,
    totalCostUsd: task.totalCostUsd,
    currentRunId: task.currentRunId,
    currentRunCostUsd: task.currentRunCostUsd,
    currentRunStepCount: task.currentRunStepCount,
    runCount: task.runCount,
    restartCount: task.restartCount,
    lastRunError: task.lastRunError,
    terminalResult: task.terminalResult,
    controllerHoldReason: task.controllerHoldReason ?? state.controllerHoldReason,
    controllerHoldSummary: task.controllerHoldSummary ?? state.controllerHoldSummary,
    controllerHoldAt: task.controllerHoldAt ?? state.controllerHoldAt,
    controllerHoldAction: task.controllerHoldAction ?? state.controllerHoldAction,
    maxCostUsd: state.maxCostUsd,
    inputTokens: task.inputTokens,
    outputTokens: task.outputTokens,
    cachedInputTokens: task.cachedInputTokens,
  };
}

function clearControllerHold<T extends InstanceState | TaskLedger>(value: T): T {
  const next = { ...value };
  delete next.controllerHoldReason;
  delete next.controllerHoldSummary;
  delete next.controllerHoldAt;
  delete next.controllerHoldAction;
  return next;
}

function withControllerHold<T extends InstanceState | TaskLedger>(
  value: T,
  reason: string,
  summary: string,
  action?: string,
): T {
  return {
    ...value,
    status: 'infra_blocked',
    controllerHoldReason: reason,
    controllerHoldSummary: summary,
    controllerHoldAt: nowIso(),
    ...(action ? { controllerHoldAction: action } : {}),
  };
}

function budgetExceededMessage(instance: InstanceSpec, task: Pick<TaskLedger, 'totalCostUsd'>): string {
  return `Cost budget exceeded: $${task.totalCostUsd.toFixed(4)} >= $${instance.driver.maxCostUsd?.toFixed(4) ?? 'unset'}`;
}

function driverProgressAgeMs(state: InstanceState): number | undefined {
  const at = state.lastDriverEventAt ?? state.lastDriverLogAt ?? state.lastStartedAt;
  if (!at) return undefined;
  const parsed = Date.parse(at);
  if (Number.isNaN(parsed)) return undefined;
  return Math.max(0, Date.now() - parsed);
}

function refreshLatestDriverLog(logsDir: string, instanceName: string, runLogPath: string): void {
  const latestPath = latestDriverLogPath(logsDir, instanceName);
  try {
    if (fs.existsSync(latestPath) || fs.lstatSync(latestPath).isSymbolicLink()) fs.unlinkSync(latestPath);
  } catch {
    // The latest alias is best-effort; run-specific logs are authoritative.
  }
  try {
    fs.symlinkSync(path.relative(path.dirname(latestPath), runLogPath), latestPath);
  } catch {
    fs.closeSync(fs.openSync(latestPath, 'a'));
  }
}

async function refreshBrowserHealth(instance: InstanceSpec, state: InstanceState): Promise<InstanceState> {
  const [cdpAlive, controlAlive] = await Promise.all([
    isCdpAlive(instance.port),
    isControlAlive(instance),
  ]);
  let browserPid: number | undefined;
  if (cdpAlive || controlAlive) {
    const matchingHostPids = findBrowserHostPids(instance, { requireProfile: true });
    browserPid = matchingHostPids[0] ?? (isProcessAlive(state.chromePid) ? state.chromePid : undefined);
  }
  return mergeBrowserHealthState(state, {
    browserPid,
    cdpAlive,
    controlAlive,
    checkedAt: nowIso(),
    status: cdpAlive || controlAlive ? 'alive' : 'missing',
  });
}

async function refreshPageDiagnostics(
  instance: InstanceSpec,
  state: InstanceState,
): Promise<{ state: InstanceState; failure?: RenderFailure }> {
  const diagnostics = await getPageDiagnostics(instance);
  if (!diagnostics) return { state };
  const failure = instanceTargetsX(instance) ? classifyRenderFailureFromDiagnostics(diagnostics) : undefined;
  return {
    state: {
      ...state,
      lastBrowserDiagnosticAt: nowIso(),
      ...(failure ? { lastRenderFailure: failure.reason, lastRenderFailureAt: nowIso() } : {}),
    },
    failure,
  };
}

async function ensureBrowser(instance: InstanceSpec, state: InstanceState, logsDir: string): Promise<InstanceState> {
  if (isProcessAlive(state.chromePid) && await isCdpAlive(instance.port)) {
    return refreshBrowserHealth(instance, state);
  }

  const matchingHostPids = findBrowserHostPids(instance, { requireProfile: true });
  if (matchingHostPids.length > 0 && await isCdpAlive(instance.port)) {
    return refreshBrowserHealth(instance, {
      ...state,
      chromePid: matchingHostPids[0],
      controlPort: instance.controlPort,
      controlUrl: instance.controlUrl,
      status: 'starting',
      lastError: null,
    });
  }

  const knownHostPids = findBrowserHostPids(instance);
  if (state.chromePid || knownHostPids.length > 0) await terminateBrowserHost(instance, state.chromePid);

  if (await isCdpAlive(instance.port)) {
    const listeners = findPortListenerPids(instance.port);
    throw new Error(`port ${instance.port} is already serving CDP but is not a controller-owned ${instance.browser.provider} host${listeners.length > 0 ? ` (listener pids: ${listeners.join(', ')})` : ''}`);
  }

  const spawned = spawnBrowser(instance, logsDir);
  await waitForCdp(instance.port);
  const actualPids = findBrowserHostPids(instance);
  return refreshBrowserHealth(instance, {
    ...state,
    chromePid: actualPids[0] ?? spawned.pid,
    controlPort: instance.controlPort,
    controlUrl: instance.controlUrl,
    status: 'starting',
    lastStartedAt: nowIso(),
    lastError: null,
  });
}

function spawnDriver(instance: InstanceSpec, goalText: string, logsDir: string, targetId: string, run: RunRecord): number {
  const launch = buildDriverLaunch(instance, goalText, targetId);
  refreshLatestDriverLog(logsDir, instance.name, run.logPath);
  const out = openAppendLog(run.logPath);
  const child = spawn(launch.command, launch.args, {
    cwd: launch.cwd,
    env: { ...process.env, ...launch.env },
    detached: true,
    stdio: [launch.stdin ? 'pipe' : 'ignore', out, out],
  });
  if (launch.stdin && child.stdin) child.stdin.end(launch.stdin);
  child.unref();
  if (!child.pid) throw new Error(`failed to spawn driver for ${instance.name}`);
  fs.appendFileSync(run.logPath, `\n[controller] spawned ${launch.displayCommand}\n`, 'utf-8');
  return child.pid;
}

async function maybeRecoverRenderFailure(
  instance: InstanceSpec,
  state: InstanceState,
  task: TaskLedger,
  ledger: LedgerPaths,
  logsDir: string,
  failure?: RenderFailure,
): Promise<{ state: InstanceState; task: TaskLedger; recovered: boolean }> {
  if (!failure || !instanceTargetsX(instance)) return { state, task, recovered: false };

  const attempts = state.renderFailureRecoveryAttempts ?? 0;
  const failedState: InstanceState = {
    ...state,
    lastRenderFailure: failure.reason,
    lastRenderFailureAt: nowIso(),
    lastError: failure.reason,
  };

  if (attempts >= 1) {
    await terminatePid(failedState.driverPid, 500);
    if (task.currentRunId) {
      const currentRun = readRun(ledger, instance.name, task.currentRunId);
      if (currentRun?.status === 'running') {
        const telemetry = currentRun.logPath && fs.existsSync(currentRun.logPath)
          ? readDriverTelemetry(instance, logsDir, failedState.driverPid, currentRun.logPath)
          : readDriverTelemetry(instance, logsDir, failedState.driverPid);
        updateRunTelemetry(ledger, currentRun, telemetry, {
          status: 'halted',
          endedAt: nowIso(),
          exitReason: 'browser_render_blocked',
          lastError: failure.reason,
        });
      }
    }
    const blockedTask: TaskLedger = withControllerHold({
      ...aggregateTask(ledger, task),
      currentRunId: undefined,
      lastRunError: failure.reason,
    }, 'browser_render_blocked', failure.reason, 'Inspect the kept-alive browser, then restart browser plus resync cookies or rerun intentionally.');
    writeTask(ledger, blockedTask);
    return {
      state: {
        ...withControllerHold({ ...failedState, driverPid: undefined }, 'browser_render_blocked', failure.reason, 'Inspect the kept-alive browser, then restart browser plus resync cookies or rerun intentionally.'),
        lastError: failure.reason,
        lastHealthAt: nowIso(),
      },
      task: blockedTask,
      recovered: false,
    };
  }

  await terminatePid(failedState.driverPid, 500);
  if (task.currentRunId) {
    const currentRun = readRun(ledger, instance.name, task.currentRunId);
    if (currentRun?.status === 'running') {
      const telemetry = currentRun.logPath && fs.existsSync(currentRun.logPath)
        ? readDriverTelemetry(instance, logsDir, failedState.driverPid, currentRun.logPath)
        : readDriverTelemetry(instance, logsDir, failedState.driverPid);
      updateRunTelemetry(ledger, currentRun, telemetry, {
        status: 'halted',
        endedAt: nowIso(),
        exitReason: 'browser_render_repair',
        lastError: failure.reason,
      });
    }
  }

  await stopHarness(instance, logsDir).catch(() => undefined);
  await terminateBrowserHost(instance, failedState.chromePid, { includePortListeners: true });
  let nextState: InstanceState = {
    ...failedState,
    status: 'starting',
    driverPid: undefined,
    chromePid: undefined,
    consecutiveFailures: 0,
    backoffUntil: undefined,
    renderFailureRecoveryAttempts: attempts + 1,
    lastError: null,
    lastHealthAt: nowIso(),
  };
  nextState = await ensureBrowser(instance, nextState, logsDir);
  await repairXBrowserState(instance).catch(() => undefined);

  if (instance.health?.cookieSync?.enabled) {
    try {
      const result = await syncChromeCookiesToInstance(instance, logsDir);
      nextState = {
        ...nextState,
        lastCookieSyncAt: nowIso(),
        lastCookieSyncImported: result.imported,
        lastCookieSyncTotal: result.totalSourceCookies,
        lastCookieSyncDomains: result.domains,
        lastCookieSyncCookieNames: result.cookieNames,
        lastCookieSyncXAuthCookies: result.xAuthCookieNames,
        lastCookieSyncError: undefined,
      };
    } catch (syncErr) {
      nextState = {
        ...nextState,
        lastCookieSyncAt: nowIso(),
        lastCookieSyncError: (syncErr as Error).message,
      };
    }
  }

  const nextTask: TaskLedger = {
    ...clearControllerHold(aggregateTask(ledger, task)),
    status: 'starting',
    currentRunId: undefined,
    terminalResult: undefined,
    lastRunError: undefined,
  };
  writeTask(ledger, nextTask);
  return { state: nextState, task: nextTask, recovered: true };
}

async function reconcileInstance(instance: InstanceSpec, controllerPaths: ControllerPaths): Promise<InstanceState> {
  const { stateDir, logsDir } = controllerPaths;
  const ledger = ledgerPaths(controllerPaths);
  let state = readState(stateDir, instance);
  const backoffUntilMs = state.backoffUntil ? Date.parse(state.backoffUntil) : 0;
  if ((state.status === 'backing_off' || state.status === 'stalled') && backoffUntilMs > Date.now()) {
    state.lastHealthAt = nowIso();
    writeState(stateDir, state);
    return state;
  }

  try {
    const goalText = readGoalText(instance.goal);
    const goalHash = hashText(goalText);
    let task = loadTask(ledger, instance.name, goalHash, state);
    state = applyTaskToState(state, task);
    const statusBeforeBrowserEnsure = state.status;
    state = await ensureBrowser(instance, state, logsDir);
    state.status = statusBeforeBrowserEnsure;
    const terminalDiagnostics = await refreshPageDiagnostics(instance, state);
    state = terminalDiagnostics.state;
    if (state.driverPid && isProcessAlive(state.driverPid) && task.currentRunId) {
      const liveRun = readRun(ledger, instance.name, task.currentRunId);
      if (liveRun?.status === 'running' && task.status !== 'running') {
        task = {
          ...task,
          status: 'running',
          terminalResult: undefined,
          lastRunError: undefined,
        };
        writeTask(ledger, task);
        state = applyTaskToState({ ...state, status: 'running', terminalResult: undefined, lastError: null }, task);
      }
    }
    if (isBudgetExhausted(instance, task)) {
      const summary = budgetExceededMessage(instance, task);
      if (state.driverPid && isProcessAlive(state.driverPid)) {
        const currentRun = task.currentRunId ? readRun(ledger, instance.name, task.currentRunId) : undefined;
        const telemetry = currentRun?.logPath && fs.existsSync(currentRun.logPath)
          ? readDriverTelemetry(instance, logsDir, state.driverPid, currentRun.logPath)
          : readDriverTelemetry(instance, logsDir, state.driverPid);
        await terminatePid(state.driverPid, 500);
        if (currentRun) {
          updateRunTelemetry(ledger, currentRun, telemetry, {
            status: 'halted',
            endedAt: nowIso(),
            exitReason: 'cost_budget',
            lastError: summary,
          });
        }
      }
      task = aggregateTask(ledger, task);
      task = withControllerHold({ ...task, currentRunId: undefined, lastRunError: summary }, 'cost_budget', summary, 'Increase the task budget or rerun intentionally.');
      writeTask(ledger, task);
      state = {
        ...withControllerHold({ ...state, driverPid: undefined }, 'cost_budget', summary, 'Increase the task budget or rerun intentionally.'),
        lastError: summary,
        lastHealthAt: nowIso(),
      };
      writeState(stateDir, state);
      return state;
    }
    if (terminalStateCanHold(instance, state, task, goalHash)) {
      const terminalFailure = classifyRenderFailureFromTerminal(task.terminalResult);
      state = {
        ...state,
        ...(terminalFailure ? { lastRenderFailure: terminalFailure.reason, lastRenderFailureAt: state.lastRenderFailureAt ?? nowIso() } : {}),
        lastHealthAt: nowIso(),
      };
      writeState(stateDir, state);
      return state;
    }

    const targetId = await getAssignedTargetId(instance.port);
    const unexpectedBefore = await terminateUnexpectedChrome(instance);
    if (unexpectedBefore.length > 0) {
      throw new Error(`unexpected Google Chrome process for ${instance.name}: killed ${unexpectedBefore.join(', ')}`);
    }

    const driverAlive = isProcessAlive(state.driverPid);
    let currentRun = task.currentRunId ? readRun(ledger, instance.name, task.currentRunId) : undefined;
    if (driverAlive && state.driverPid && !currentRun) {
      currentRun = adoptRun(ledger, logsDir, task, state.driverPid, state.lastStartedAt);
      task = aggregateTask(ledger, { ...task, currentRunId: currentRun.runId, status: 'running' });
      state = applyTaskToState(state, task);
    }

    const goalChanged = state.goalHash && state.goalHash !== goalHash;
    if (driverAlive && goalChanged && instance.goal.reload === 'on-change') {
      await terminatePid(state.driverPid);
      state.driverPid = undefined;
    }

    if (currentRun && fs.existsSync(currentRun.logPath)) {
      const telemetry = readDriverTelemetry(instance, logsDir, state.driverPid, currentRun.logPath);
      currentRun = updateRunTelemetry(ledger, currentRun, telemetry);
      task = aggregateTask(ledger, task);
      state = applyTaskToState(state, task);
    }

    if (!driverAlive && currentRun?.status === 'running') {
      const telemetry = currentRun.logPath && fs.existsSync(currentRun.logPath)
        ? readDriverTelemetry(instance, logsDir, state.driverPid, currentRun.logPath)
        : readDriverTelemetry(instance, logsDir, state.driverPid);
      const terminal = telemetry.terminalResult;
      if (!terminal) {
        currentRun = updateRunTelemetry(ledger, currentRun, telemetry, {
          status: 'failed',
          endedAt: nowIso(),
          exitReason: 'missing_terminal_result',
          lastError: 'driver exited without LOCAL_AGENT_CONTROLLER_RESULT',
        });
        task = {
          ...aggregateTask(ledger, { ...task, status: 'failed' }),
          status: 'failed',
          currentRunId: undefined,
          lastRunError: 'driver exited without LOCAL_AGENT_CONTROLLER_RESULT',
          terminalResult: undefined,
        };
        writeTask(ledger, task);
        state = applyTaskToState({ ...state, driverPid: undefined }, task);
        state = backoffState(instance, { ...state, goalHash }, 'driver exited without LOCAL_AGENT_CONTROLLER_RESULT');
        writeState(stateDir, state);
        return state;
      }
      const status = terminal?.status ?? 'halted';
      currentRun = updateRunTelemetry(ledger, currentRun, telemetry, {
        status,
        endedAt: nowIso(),
        exitReason: terminal.reason,
        lastError: undefined,
      });
      task = {
        ...aggregateTask(ledger, { ...task, status }),
        status,
        terminalResult: terminal,
        lastRunError: undefined,
      };
      writeTask(ledger, task);
      state = applyTaskToState({ ...state, driverPid: undefined }, task);
      state = {
        ...state,
        status,
        goalHash,
        lastError: status === 'completed' ? null : task.lastRunError ?? terminal?.needsHumanAction ?? terminal?.summary ?? null,
        backoffUntil: undefined,
        lastHealthAt: nowIso(),
      };
      if (terminalStateCanHold(instance, state, task, goalHash)) {
        writeState(stateDir, state);
        return state;
      }
      task = clearControllerHold({
        ...task,
        status: 'starting',
        currentRunId: undefined,
        terminalResult: undefined,
        lastRunError: undefined,
      });
      writeTask(ledger, task);
      state = clearControllerHold({
        ...state,
        status: 'starting',
        terminalResult: undefined,
        lastError: null,
      });
    }

    if (!isProcessAlive(state.driverPid)) {
      if (state.driverPid && state.status === 'running') {
        state = backoffState(instance, state, 'driver process exited');
        writeState(stateDir, state);
        return state;
      }
      await runHarnessSmoke(instance, logsDir, targetId);
      task = clearControllerHold(task);
      const run = createRun(ledger, logsDir, task);
      const driverPid = spawnDriver(instance, goalText, logsDir, targetId, run);
      attachRunPid(ledger, run, driverPid);
      task = aggregateTask(ledger, { ...task, currentRunId: run.runId, status: 'running' });
      state = {
        ...applyTaskToState(state, task),
        driverPid,
        status: 'running',
        consecutiveFailures: 0,
        backoffUntil: undefined,
        goalHash,
        lastError: null,
        lastStartedAt: nowIso(),
        maxCostUsd: instance.driver.maxCostUsd,
        lastProviderIssue: undefined,
        lastProviderIssueKind: undefined,
        lastProviderIssueAt: undefined,
        controllerHoldReason: undefined,
        controllerHoldSummary: undefined,
        controllerHoldAt: undefined,
        controllerHoldAction: undefined,
      };
    } else {
      state = {
        ...state,
        status: 'running',
        goalHash,
        lastError: null,
      };
    }

    currentRun = task.currentRunId ? readRun(ledger, instance.name, task.currentRunId) : undefined;
    const telemetry = readDriverTelemetry(instance, logsDir, state.driverPid, currentRun?.logPath);
    if (currentRun) updateRunTelemetry(ledger, currentRun, telemetry);
    task = aggregateTask(ledger, task);
    state = applyTaskToState(state, task);
    if (instance.driver.maxCostUsd != null) state.maxCostUsd = instance.driver.maxCostUsd;
    const runningDiagnostics = await refreshPageDiagnostics(instance, state);
    state = runningDiagnostics.state;
    if (runningDiagnostics.failure) {
      const renderRecovered = await maybeRecoverRenderFailure(instance, state, task, ledger, logsDir, runningDiagnostics.failure);
      state = renderRecovered.state;
      if (renderRecovered.recovered || state.status === 'infra_blocked') {
        writeState(stateDir, state);
        return state;
      }
    }
    if (telemetry.terminalResult) {
      await terminatePid(state.driverPid, 500);
      if (currentRun) {
        updateRunTelemetry(ledger, currentRun, telemetry, {
          status: telemetry.terminalResult.status,
          endedAt: nowIso(),
          exitReason: telemetry.terminalResult.reason,
        });
      }
      task = {
        ...aggregateTask(ledger, { ...task, status: telemetry.terminalResult.status }),
        status: telemetry.terminalResult.status,
        terminalResult: telemetry.terminalResult,
      };
      writeTask(ledger, task);
      state = applyTaskToState(state, task);
      state = {
        ...state,
        status: telemetry.terminalResult.status,
        driverPid: undefined,
        lastError: telemetry.terminalResult.status === 'completed' ? null : telemetry.terminalResult.needsHumanAction ?? telemetry.terminalResult.summary,
        backoffUntil: undefined,
        lastHealthAt: nowIso(),
      };
      if (terminalStateCanHold(instance, state, task, goalHash)) {
        writeState(stateDir, state);
        return state;
      }
      task = clearControllerHold({
        ...task,
        status: 'starting',
        currentRunId: undefined,
        terminalResult: undefined,
        lastRunError: undefined,
      });
      writeTask(ledger, task);
      state = clearControllerHold({
        ...state,
        status: 'starting',
        terminalResult: undefined,
        lastError: null,
      });
      writeState(stateDir, state);
      return state;
    }
    if (instance.driver.maxCostUsd != null && task.totalCostUsd >= instance.driver.maxCostUsd) {
      const summary = budgetExceededMessage(instance, task);
      await terminatePid(state.driverPid, 500);
      if (currentRun) {
        updateRunTelemetry(ledger, currentRun, telemetry, {
          status: 'halted',
          endedAt: nowIso(),
          exitReason: 'cost_budget',
          lastError: summary,
        });
      }
      state.driverPid = undefined;
      task = withControllerHold({
        ...aggregateTask(ledger, { ...task, status: 'infra_blocked' }),
        currentRunId: undefined,
        lastRunError: summary,
      }, 'cost_budget', summary, 'Increase the task budget or rerun intentionally.');
      writeTask(ledger, task);
      state = applyTaskToState(state, task);
      state = {
        ...withControllerHold(state, 'cost_budget', summary, 'Increase the task budget or rerun intentionally.'),
        lastError: summary,
        lastHealthAt: nowIso(),
      };
      writeState(stateDir, state);
      return state;
    }
    if (telemetry.providerIssue) {
      await terminatePid(state.driverPid, 500);
      if (currentRun) {
        updateRunTelemetry(ledger, currentRun, telemetry, {
          status: telemetry.providerIssue.kind === 'rate_limit' || telemetry.providerIssue.kind === 'provider_error' ? 'failed' : 'halted',
          endedAt: nowIso(),
          exitReason: `provider_${telemetry.providerIssue.kind}`,
          lastError: telemetry.providerIssue.message,
        });
      }
      state.driverPid = undefined;
      if (telemetry.providerIssue.kind === 'quota' || telemetry.providerIssue.kind === 'auth' || telemetry.providerIssue.kind === 'rate_limit') {
        const action = telemetry.providerIssue.kind === 'auth'
          ? 'Fix provider credentials or auth, then rerun.'
          : telemetry.providerIssue.kind === 'quota'
            ? 'Fix provider quota or balance, then rerun.'
            : 'Wait for provider rate limits to recover, then rerun.';
        state = {
          ...withControllerHold(state, `provider_${telemetry.providerIssue.kind}`, telemetry.providerIssue.message, action),
          lastError: telemetry.providerIssue.message,
          lastHealthAt: nowIso(),
        };
        task = withControllerHold({
          ...aggregateTask(ledger, { ...task, status: 'infra_blocked' }),
          currentRunId: undefined,
          lastRunError: telemetry.providerIssue.message,
          terminalResult: undefined,
        }, `provider_${telemetry.providerIssue.kind}`, telemetry.providerIssue.message, action);
        writeTask(ledger, task);
      } else {
        state = backoffState(instance, state, telemetry.providerIssue.message);
      }
      writeState(stateDir, state);
      return state;
    }
    const progressAgeMs = driverProgressAgeMs(state);
    if (isProcessAlive(state.driverPid) && progressAgeMs != null && progressAgeMs > instance.driver.progressTimeoutSeconds * 1000) {
      await terminatePid(state.driverPid, 500);
      if (currentRun) {
        updateRunTelemetry(ledger, currentRun, telemetry, {
          status: 'failed',
          endedAt: nowIso(),
          exitReason: 'progress_timeout',
          lastError: `driver made no progress for ${Math.round(progressAgeMs / 1000)}s`,
        });
      }
      state.driverPid = undefined;
      const backedOff = backoffState(instance, state, `driver made no progress for ${Math.round(progressAgeMs / 1000)}s`);
      state = backedOff.status === 'failed' ? backedOff : { ...backedOff, status: 'stalled' };
      writeState(stateDir, state);
      return state;
    }

    const unexpectedAfter = await terminateUnexpectedChrome(instance);
    if (unexpectedAfter.length > 0) {
      await terminatePid(state.driverPid);
      state.driverPid = undefined;
      state = backoffState(instance, state, `driver spawned unexpected Google Chrome process: killed ${unexpectedAfter.join(', ')}`);
      writeState(stateDir, state);
      return state;
    }
    state.lastHealthAt = nowIso();
  } catch (err) {
    state = backoffState(instance, state, err);
  }

  writeState(stateDir, state);
  return state;
}

export async function runController(configPath: string): Promise<void> {
  const controllerPaths = paths();
  ensureDir(controllerPaths.stateDir);
  ensureDir(controllerPaths.logsDir);
  ensureDir(controllerPaths.tasksDir);
  ensureDir(controllerPaths.runsDir);
  fs.writeFileSync(controllerPaths.pidPath, `${process.pid}\n`, 'utf-8');
  const refreshedSets = new Set<string>();
  try {
    for (;;) {
      const expanded = expandConfig(configPath);
      for (const instance of expanded.instances) {
        if (refreshedSets.has(instance.setName)) continue;
        refreshHarnessWorkspace(instance);
        refreshedSets.add(instance.setName);
      }
      const states: InstanceState[] = [];
      for (const instance of expanded.instances) {
        states.push(await reconcileInstance(instance, controllerPaths));
      }
      writeStatus(expanded, states, controllerPaths);
      await delay(10000);
    }
  } finally {
    try {
      const raw = fs.readFileSync(controllerPaths.pidPath, 'utf-8').trim();
      if (raw === String(process.pid)) fs.rmSync(controllerPaths.pidPath, { force: true });
    } catch {
      // Best effort cleanup only.
    }
  }
}

export function printStatus(configPath: string): void {
  const expanded = expandConfig(configPath);
  const controllerPaths = paths();
  const states = expanded.instances.map((instance) => readState(controllerPaths.stateDir, instance));
  writeStatus(expanded, states, controllerPaths);
  console.log(JSON.stringify({ statusPath: controllerPaths.statusPath, instances: states }, null, 2));
}

export async function stopController(configPath: string): Promise<void> {
  const expanded = expandConfig(configPath);
  const controllerPaths = paths();
  ensureDir(controllerPaths.stateDir);
  let controllerPid: number | undefined;
  try {
    const rawPid = Number(fs.readFileSync(controllerPaths.pidPath, 'utf-8').trim());
    if (Number.isInteger(rawPid) && rawPid > 0 && rawPid !== process.pid) controllerPid = rawPid;
  } catch {
    // No live controller pid file.
  }
  if (controllerPid) {
    await killControllerProcess(controllerPid);
    fs.rmSync(controllerPaths.pidPath, { force: true });
  }
  const states: InstanceState[] = [];
  for (const instance of expanded.instances) {
    const state = readState(controllerPaths.stateDir, instance);
    await terminatePid(state.driverPid);
    await stopHarness(instance, controllerPaths.logsDir);
    await terminateUnexpectedChrome(instance);
    await terminateBrowserHost(instance, state.chromePid);
    const stopped: InstanceState = {
      ...state,
      status: 'stopped',
      desired: false,
      driverPid: undefined,
      chromePid: undefined,
      lastHealthAt: nowIso(),
      lastError: null,
      backoffUntil: undefined,
      controllerHoldReason: undefined,
      controllerHoldSummary: undefined,
      controllerHoldAt: undefined,
      controllerHoldAction: undefined,
    };
    writeState(controllerPaths.stateDir, stopped);
    states.push(stopped);
  }
  for (let attempt = 0; attempt < 3; attempt += 1) {
    await delay(500);
    for (const instance of expanded.instances) {
      await terminateUnexpectedChrome(instance);
      await terminateBrowserHost(instance, undefined, { includePortListeners: true });
    }
  }
  for (const state of states) {
    writeState(controllerPaths.stateDir, {
      ...state,
      status: 'stopped',
      desired: false,
      driverPid: undefined,
      chromePid: undefined,
      lastHealthAt: nowIso(),
      lastError: null,
      backoffUntil: undefined,
      controllerHoldReason: undefined,
      controllerHoldSummary: undefined,
      controllerHoldAt: undefined,
      controllerHoldAction: undefined,
    });
  }
  writeStatus(expanded, states, controllerPaths);
}

export interface BulkCookieRestartResult {
  name: string;
  status: 'restart_queued' | 'skipped' | 'failed';
  previousStatus: InstanceStatus;
  cookieSync: 'synced' | 'not_configured' | 'failed';
  imported?: number;
  total?: number;
  domains?: string[];
  error?: string;
}

export async function resyncCookiesAndRestartStoppedHalted(configPath: string): Promise<{ updatedAt: string; results: BulkCookieRestartResult[] }> {
  const expanded = expandConfig(configPath);
  const controllerPaths = paths();
  const ledger = ledgerPaths(controllerPaths);
  ensureDir(controllerPaths.stateDir);
  ensureDir(controllerPaths.logsDir);
  ensureDir(controllerPaths.tasksDir);
  ensureDir(controllerPaths.runsDir);

  const states: InstanceState[] = [];
  const results: BulkCookieRestartResult[] = [];

  for (const instance of expanded.instances) {
    let state = readState(controllerPaths.stateDir, instance);
    const previousStatus = state.status;
    if (!restartableStoppedOrHalted(previousStatus)) {
      states.push(state);
      results.push({
        name: instance.name,
        status: 'skipped',
        previousStatus,
        cookieSync: 'not_configured',
        error: `status is ${previousStatus}`,
      });
      continue;
    }

    try {
      const goalText = readGoalText(instance.goal);
      const goalHash = hashText(goalText);
      const task = loadTask(ledger, instance.name, goalHash, state);

      await terminatePid(state.driverPid, 500);
      await stopHarness(instance, controllerPaths.logsDir).catch(() => undefined);
      await terminateBrowserHost(instance, state.chromePid, { includePortListeners: true });
      state = {
        ...state,
        desired: true,
        status: 'starting',
        driverPid: undefined,
        chromePid: undefined,
        consecutiveFailures: 0,
        backoffUntil: undefined,
        lastError: null,
        goalHash,
        terminalResult: undefined,
        lastRunError: undefined,
        controllerHoldReason: undefined,
        controllerHoldSummary: undefined,
        controllerHoldAt: undefined,
        controllerHoldAction: undefined,
        renderFailureRecoveryAttempts: 0,
        lastHealthAt: nowIso(),
      };

      let cookieSync: BulkCookieRestartResult['cookieSync'] = 'not_configured';
      let imported: number | undefined;
      let total: number | undefined;
      let domains: string[] | undefined;

      if (instance.health?.cookieSync?.enabled) {
        state = await ensureBrowser(instance, state, controllerPaths.logsDir);
        const result = await syncChromeCookiesToInstance(instance, controllerPaths.logsDir);
        cookieSync = 'synced';
        imported = result.imported;
        total = result.totalSourceCookies;
        domains = result.domains;
        state = {
          ...state,
          cookieSyncAttempts: 0,
          lastCookieSyncAt: nowIso(),
          lastCookieSyncImported: result.imported,
          lastCookieSyncTotal: result.totalSourceCookies,
          lastCookieSyncDomains: result.domains,
          lastCookieSyncCookieNames: result.cookieNames,
          lastCookieSyncXAuthCookies: result.xAuthCookieNames,
          lastCookieSyncError: undefined,
        };
      }

      writeTask(ledger, {
        ...clearControllerHold(task),
        status: 'starting',
        currentRunId: undefined,
        terminalResult: undefined,
        lastRunError: undefined,
      });
      writeState(controllerPaths.stateDir, state);
      states.push(state);
      results.push({
        name: instance.name,
        status: 'restart_queued',
        previousStatus,
        cookieSync,
        imported,
        total,
        domains,
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      state = statusWithError(state, 'halted', `bulk cookie resync/restart failed: ${message}`);
      state.lastCookieSyncAt = nowIso();
      state.lastCookieSyncError = message;
      writeState(controllerPaths.stateDir, state);
      states.push(state);
      results.push({
        name: instance.name,
        status: 'failed',
        previousStatus,
        cookieSync: 'failed',
        error: message,
      });
    }
  }

  writeStatus(expanded, states, controllerPaths);
  return { updatedAt: nowIso(), results };
}

export async function restartBrowserAndResyncCookies(
  configPath: string,
  instanceName: string,
): Promise<{ updatedAt: string; result: BulkCookieRestartResult }> {
  const expanded = expandConfig(configPath);
  const instance = findInstance(expanded, instanceName);
  const controllerPaths = paths();
  const ledger = ledgerPaths(controllerPaths);
  ensureDir(controllerPaths.stateDir);
  ensureDir(controllerPaths.logsDir);
  ensureDir(controllerPaths.tasksDir);
  ensureDir(controllerPaths.runsDir);

  let state = readState(controllerPaths.stateDir, instance);
  const previousStatus = state.status;
  try {
    const goalText = readGoalText(instance.goal);
    const goalHash = hashText(goalText);
    const task = loadTask(ledger, instance.name, goalHash, state);
    if (task.currentRunId) {
      const run = readRun(ledger, instance.name, task.currentRunId);
      if (run?.status === 'running') {
        const telemetry = run.logPath && fs.existsSync(run.logPath)
          ? readDriverTelemetry(instance, controllerPaths.logsDir, state.driverPid, run.logPath)
          : readDriverTelemetry(instance, controllerPaths.logsDir, state.driverPid);
        updateRunTelemetry(ledger, run, telemetry, {
          status: 'halted',
          endedAt: nowIso(),
          exitReason: 'manual_browser_cookie_restart',
          lastError: 'Manual browser restart and cookie resync requested from dashboard.',
        });
      }
    }

    await terminatePid(state.driverPid, 500);
    await stopHarness(instance, controllerPaths.logsDir).catch(() => undefined);
    await terminateBrowserHost(instance, state.chromePid, { includePortListeners: true });
      state = {
        ...state,
        desired: true,
        status: 'starting',
      driverPid: undefined,
      chromePid: undefined,
      consecutiveFailures: 0,
      backoffUntil: undefined,
      lastError: null,
      goalHash,
        terminalResult: undefined,
        lastRunError: undefined,
        controllerHoldReason: undefined,
        controllerHoldSummary: undefined,
        controllerHoldAt: undefined,
        controllerHoldAction: undefined,
        renderFailureRecoveryAttempts: 0,
        lastHealthAt: nowIso(),
      };
    state = await ensureBrowser(instance, state, controllerPaths.logsDir);
    if (instanceTargetsX(instance)) await repairXBrowserState(instance).catch(() => undefined);

    let cookieSync: BulkCookieRestartResult['cookieSync'] = 'not_configured';
    let imported: number | undefined;
    let total: number | undefined;
    let domains: string[] | undefined;
    if (instance.health?.cookieSync?.enabled) {
      const result = await syncChromeCookiesToInstance(instance, controllerPaths.logsDir);
      cookieSync = 'synced';
      imported = result.imported;
      total = result.totalSourceCookies;
      domains = result.domains;
      state = {
        ...state,
        cookieSyncAttempts: 0,
        lastCookieSyncAt: nowIso(),
        lastCookieSyncImported: result.imported,
        lastCookieSyncTotal: result.totalSourceCookies,
        lastCookieSyncDomains: result.domains,
        lastCookieSyncCookieNames: result.cookieNames,
        lastCookieSyncXAuthCookies: result.xAuthCookieNames,
        lastCookieSyncError: undefined,
      };
    }

    writeTask(ledger, {
      ...clearControllerHold(aggregateTask(ledger, task)),
      status: 'starting',
      currentRunId: undefined,
      terminalResult: undefined,
      lastRunError: undefined,
    });
    writeState(controllerPaths.stateDir, state);
    writeStatus(expanded, expanded.instances.map((item) => (
      item.name === instance.name ? state : readState(controllerPaths.stateDir, item)
    )), controllerPaths);
    return {
      updatedAt: nowIso(),
      result: { name: instance.name, status: 'restart_queued', previousStatus, cookieSync, imported, total, domains },
    };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    state = statusWithError(state, 'halted', `browser restart/cookie resync failed: ${message}`);
    state.lastCookieSyncAt = nowIso();
    state.lastCookieSyncError = message;
    writeState(controllerPaths.stateDir, state);
    return {
      updatedAt: nowIso(),
      result: { name: instance.name, status: 'failed', previousStatus, cookieSync: 'failed', error: message },
    };
  }
}

function findInstance(expanded: ExpandedConfig, instanceName: string): InstanceSpec {
  const instance = expanded.instances.find((item) => item.name === instanceName);
  if (!instance) throw new Error(`instance not found in config: ${instanceName}`);
  return instance;
}

export async function peekInstance(configPath: string, instanceName: string): Promise<void> {
  const expanded = expandConfig(configPath);
  const instance = findInstance(expanded, instanceName);
  if (!instance.controlUrl) throw new Error(`${instance.name} does not expose a control URL; use browser.provider: electron`);
  const result = await httpPostJson(`${instance.controlUrl}/focus`);
  console.log(JSON.stringify({ instance: instance.name, controlUrl: instance.controlUrl, ...result }, null, 2));
}

export async function hideInstance(configPath: string, instanceName: string): Promise<void> {
  const expanded = expandConfig(configPath);
  const instance = findInstance(expanded, instanceName);
  if (!instance.controlUrl) throw new Error(`${instance.name} does not expose a control URL; use browser.provider: electron`);
  const result = await httpPostJson(`${instance.controlUrl}/hide`);
  console.log(JSON.stringify({ instance: instance.name, controlUrl: instance.controlUrl, ...result }, null, 2));
}

export function doctor(configPath: string): void {
  const expanded = expandConfig(configPath);
  const rows: Array<{ check: string; ok: boolean; detail: string }> = [];
  try {
    const first = expanded.instances[0];
    const executable = first?.browser.provider === 'chrome'
      ? findChromeExecutable(first.browser.executable)
      : findElectronExecutable(first?.browser.executable);
    rows.push({ check: 'browser executable', ok: true, detail: executable });
  } catch (err) {
    rows.push({ check: 'browser executable', ok: false, detail: (err as Error).message });
  }
  const first = expanded.instances[0];
  if (first) refreshHarnessWorkspace(first);
  const harnessCommand = first ? browserHarnessJsCommand(first) : '<missing>';
  rows.push({ check: 'browser-harness-js command', ok: first ? commandExists(harnessCommand) : false, detail: harnessCommand });
  for (const instance of expanded.instances) {
    rows.push({ check: `${instance.name} cdp explicit`, ok: Boolean(instance.cdpUrl) && !instance.cdpUrl.includes(':9222') && !instance.cdpUrl.includes(':9223'), detail: instance.cdpUrl });
    const driverCommand = instance.driver.type === 'codex'
      ? (instance.driver.command ?? 'codex')
      : instance.driver.type === 'claude-code'
        ? (instance.driver.command ?? 'claude')
        : instance.driver.command ?? '';
    rows.push({ check: `${instance.name} driver command`, ok: Boolean(driverCommand) && commandExists(driverCommand), detail: driverCommand || '<missing>' });
  }
  for (const row of rows) {
    console.log(`${row.ok ? 'ok  ' : 'fail'} ${row.check}: ${row.detail}`);
  }
  if (rows.some((row) => !row.ok)) process.exitCode = 1;
}
