import fs from 'node:fs';
import path from 'node:path';
import type { DriverTelemetry } from './driverMonitor';
import type { InstanceState, RunRecord, RunStatus, TaskLedger } from './types';

export interface LedgerPaths {
  tasksDir: string;
  runsDir: string;
}

function nowIso(): string {
  return new Date().toISOString();
}

function ensureDir(dir: string): void {
  fs.mkdirSync(dir, { recursive: true });
}

function safeName(name: string): string {
  return name.replace(/[^a-zA-Z0-9_.-]/gu, '_');
}

function taskPath(paths: LedgerPaths, instanceName: string): string {
  return path.join(paths.tasksDir, `${safeName(instanceName)}.json`);
}

function runDir(paths: LedgerPaths, instanceName: string): string {
  return path.join(paths.runsDir, safeName(instanceName));
}

export function runPath(paths: LedgerPaths, instanceName: string, runId: string): string {
  return path.join(runDir(paths, instanceName), `${safeName(runId)}.json`);
}

export function runLogPath(logsDir: string, instanceName: string, runId: string): string {
  return path.join(logsDir, 'runs', safeName(instanceName), `${safeName(runId)}.driver.log`);
}

export function latestDriverLogPath(logsDir: string, instanceName: string): string {
  return path.join(logsDir, `${safeName(instanceName)}.driver.log`);
}

function emptyTask(instanceName: string, goalHash: string): TaskLedger {
  return {
    instanceName,
    goalHash,
    status: 'starting',
    runIds: [],
    runCount: 0,
    restartCount: 0,
    totalCostUsd: 0,
    driverEventCount: 0,
    driverStepCount: 0,
    inputTokens: 0,
    outputTokens: 0,
    cachedInputTokens: 0,
    currentRunCostUsd: 0,
    currentRunStepCount: 0,
    updatedAt: nowIso(),
  };
}

function legacyRunFromState(paths: LedgerPaths, instanceName: string, goalHash: string, state?: InstanceState): RunRecord | undefined {
  if (!state || state.goalHash !== goalHash) return undefined;
  const hasTelemetry = Boolean(
    state.totalCostUsd ||
    state.driverEventCount ||
    state.driverStepCount ||
    state.inputTokens ||
    state.outputTokens ||
    state.cachedInputTokens,
  );
  if (!hasTelemetry) return undefined;
  const runId = 'legacy';
  return {
    runId,
    instanceName,
    goalHash,
    status: state.status === 'completed' ? 'completed' : state.status === 'failed' ? 'failed' : 'halted',
    logPath: '',
    startedAt: state.lastStartedAt ?? state.updatedAt,
    endedAt: state.lastDriverEventAt ?? state.lastDriverLogAt ?? state.updatedAt,
    exitReason: 'legacy_state_import',
    lastError: state.lastError ?? undefined,
    telemetry: {
      lastDriverEventAt: state.lastDriverEventAt,
      lastDriverLogAt: state.lastDriverLogAt,
      lastDriverSummary: state.lastDriverSummary,
      driverEventCount: state.driverEventCount ?? 0,
      driverStepCount: state.driverStepCount ?? 0,
      totalCostUsd: state.totalCostUsd ?? 0,
      inputTokens: state.inputTokens ?? 0,
      outputTokens: state.outputTokens ?? 0,
      cachedInputTokens: state.cachedInputTokens ?? 0,
      currentModel: state.currentModel,
      terminalResult: state.terminalResult,
    },
  };
}

export function writeTask(paths: LedgerPaths, task: TaskLedger): void {
  ensureDir(paths.tasksDir);
  fs.writeFileSync(taskPath(paths, task.instanceName), `${JSON.stringify({ ...task, updatedAt: nowIso() }, null, 2)}\n`, 'utf-8');
}

export function writeRun(paths: LedgerPaths, run: RunRecord): void {
  ensureDir(runDir(paths, run.instanceName));
  fs.writeFileSync(runPath(paths, run.instanceName, run.runId), `${JSON.stringify(run, null, 2)}\n`, 'utf-8');
}

export function readRun(paths: LedgerPaths, instanceName: string, runId: string): RunRecord | undefined {
  try {
    return JSON.parse(fs.readFileSync(runPath(paths, instanceName, runId), 'utf-8')) as RunRecord;
  } catch {
    return undefined;
  }
}

export function loadTask(paths: LedgerPaths, instanceName: string, goalHash: string, legacyState?: InstanceState): TaskLedger {
  try {
    const parsed = JSON.parse(fs.readFileSync(taskPath(paths, instanceName), 'utf-8')) as TaskLedger;
    if (parsed.goalHash === goalHash) return aggregateTask(paths, parsed);
  } catch {
    // Missing or invalid ledgers start fresh below.
  }

  const task = emptyTask(instanceName, goalHash);
  const legacyRun = legacyRunFromState(paths, instanceName, goalHash, legacyState);
  if (legacyRun) {
    task.runIds = [legacyRun.runId];
    writeRun(paths, legacyRun);
  }
  const aggregated = aggregateTask(paths, task);
  writeTask(paths, aggregated);
  return aggregated;
}

export function createRun(paths: LedgerPaths, logsDir: string, task: TaskLedger): RunRecord {
  const stamp = new Date().toISOString().replace(/[:.]/gu, '-');
  const runId = `${stamp}-${Math.random().toString(36).slice(2, 8)}`;
  const logPath = runLogPath(logsDir, task.instanceName, runId);
  ensureDir(path.dirname(logPath));
  const run: RunRecord = {
    runId,
    instanceName: task.instanceName,
    goalHash: task.goalHash,
    status: 'running',
    logPath,
    startedAt: nowIso(),
  };
  task.runIds.push(runId);
  task.currentRunId = runId;
  task.status = 'running';
  writeRun(paths, run);
  writeTask(paths, aggregateTask(paths, task));
  return run;
}

export function adoptRun(paths: LedgerPaths, logsDir: string, task: TaskLedger, pid: number, startedAt?: string): RunRecord {
  const runId = `adopted-${pid}`;
  if (!task.runIds.includes(runId)) task.runIds.push(runId);
  task.currentRunId = runId;
  task.status = 'running';
  const run: RunRecord = {
    runId,
    instanceName: task.instanceName,
    goalHash: task.goalHash,
    pid,
    status: 'running',
    logPath: latestDriverLogPath(logsDir, task.instanceName),
    startedAt: startedAt ?? nowIso(),
  };
  writeRun(paths, run);
  writeTask(paths, aggregateTask(paths, task));
  return run;
}

export function attachRunPid(paths: LedgerPaths, run: RunRecord, pid: number): RunRecord {
  const next = { ...run, pid };
  writeRun(paths, next);
  return next;
}

export function updateRunTelemetry(
  paths: LedgerPaths,
  run: RunRecord,
  telemetry: DriverTelemetry,
  patch: Partial<Pick<RunRecord, 'status' | 'endedAt' | 'exitReason' | 'lastError'>> = {},
): RunRecord {
  const next: RunRecord = {
    ...run,
    ...patch,
    telemetry: {
      lastDriverEventAt: telemetry.lastDriverEventAt,
      lastDriverLogAt: telemetry.lastDriverLogAt,
      lastDriverSummary: telemetry.lastDriverSummary,
      driverEventCount: telemetry.driverEventCount,
      driverStepCount: telemetry.driverStepCount,
      totalCostUsd: Number(telemetry.totalCostUsd.toFixed(6)),
      inputTokens: telemetry.inputTokens,
      outputTokens: telemetry.outputTokens,
      cachedInputTokens: telemetry.cachedInputTokens,
      currentModel: telemetry.currentModel,
      terminalResult: telemetry.terminalResult,
    },
  };
  writeRun(paths, next);
  return next;
}

export function aggregateTask(paths: LedgerPaths, task: TaskLedger): TaskLedger {
  let totalCostUsd = 0;
  let driverEventCount = 0;
  let driverStepCount = 0;
  let inputTokens = 0;
  let outputTokens = 0;
  let cachedInputTokens = 0;
  let historicalLastDriverEventAt: string | undefined;
  let historicalLastDriverLogAt: string | undefined;
  let historicalLastDriverSummary: string | undefined;
  let historicalLastRunError: string | undefined;
  let historicalTerminalResult: TaskLedger['terminalResult'];
  let currentLastDriverEventAt: string | undefined;
  let currentLastDriverLogAt: string | undefined;
  let currentLastDriverSummary: string | undefined;
  let currentLastRunError: string | undefined;
  let currentTerminalResult: TaskLedger['terminalResult'];
  let currentRunCostUsd = 0;
  let currentRunStepCount = 0;
  let currentRunStillRunning = false;

  for (const runId of task.runIds) {
    const run = readRun(paths, task.instanceName, runId);
    if (!run) continue;
    const isCurrentRun = runId === task.currentRunId;
    if (isCurrentRun && run.status === 'running') currentRunStillRunning = true;
    if (run.lastError) {
      historicalLastRunError = run.lastError;
      if (isCurrentRun) currentLastRunError = run.lastError;
    }
    if (!run.telemetry) continue;
    totalCostUsd += run.telemetry.totalCostUsd;
    driverEventCount += run.telemetry.driverEventCount;
    driverStepCount += run.telemetry.driverStepCount;
    inputTokens += run.telemetry.inputTokens;
    outputTokens += run.telemetry.outputTokens;
    cachedInputTokens += run.telemetry.cachedInputTokens;
    if (run.telemetry.lastDriverEventAt) {
      historicalLastDriverEventAt = run.telemetry.lastDriverEventAt;
      if (isCurrentRun) currentLastDriverEventAt = run.telemetry.lastDriverEventAt;
    }
    if (run.telemetry.lastDriverLogAt) {
      historicalLastDriverLogAt = run.telemetry.lastDriverLogAt;
      if (isCurrentRun) currentLastDriverLogAt = run.telemetry.lastDriverLogAt;
    }
    if (run.telemetry.lastDriverSummary) {
      historicalLastDriverSummary = run.telemetry.lastDriverSummary;
      if (isCurrentRun) currentLastDriverSummary = run.telemetry.lastDriverSummary;
    }
    if (run.telemetry.terminalResult) {
      historicalTerminalResult = run.telemetry.terminalResult;
      if (isCurrentRun) currentTerminalResult = run.telemetry.terminalResult;
    }
    if (runId === task.currentRunId) {
      currentRunCostUsd = run.telemetry.totalCostUsd;
      currentRunStepCount = run.telemetry.driverStepCount;
      currentRunStillRunning = run.status === 'running';
    }
  }

  const runCount = task.runIds.length;
  const lastDriverEventAt = currentRunStillRunning
    ? currentLastDriverEventAt
    : (task.lastDriverEventAt ?? historicalLastDriverEventAt);
  const lastDriverLogAt = currentRunStillRunning
    ? currentLastDriverLogAt
    : (task.lastDriverLogAt ?? historicalLastDriverLogAt);
  const canUseHistoricalTerminal = task.status === 'completed' || task.status === 'halted';
  const terminalResult = currentRunStillRunning
    ? currentTerminalResult
    : (task.terminalResult ?? (canUseHistoricalTerminal ? historicalTerminalResult : undefined));
  const lastDriverSummary = currentRunStillRunning
    ? (currentTerminalResult?.summary ?? currentLastDriverSummary)
    : (
        task.terminalResult?.summary
        ?? task.lastDriverSummary
        ?? (canUseHistoricalTerminal ? historicalTerminalResult?.summary : undefined)
        ?? historicalLastDriverSummary
      );
  const lastRunError = currentRunStillRunning
    ? currentLastRunError
    : (task.lastRunError ?? historicalLastRunError);
  return {
    ...task,
    currentRunId: currentRunStillRunning ? task.currentRunId : undefined,
    runCount,
    restartCount: Math.max(0, runCount - 1),
    totalCostUsd: Number(totalCostUsd.toFixed(6)),
    driverEventCount,
    driverStepCount,
    inputTokens,
    outputTokens,
    cachedInputTokens,
    currentRunCostUsd: Number(currentRunCostUsd.toFixed(6)),
    currentRunStepCount,
    lastDriverEventAt,
    lastDriverLogAt,
    lastDriverSummary: terminalResult?.summary ?? lastDriverSummary,
    lastRunError,
    terminalResult,
    updatedAt: nowIso(),
  };
}

export function finalizeRunStatus(status: 'completed' | 'halted' | 'failed'): RunStatus {
  return status;
}
