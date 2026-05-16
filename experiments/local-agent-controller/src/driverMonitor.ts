import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import type { InstanceSpec, TerminalResult } from './types';

export type ProviderIssueKind = 'quota' | 'rate_limit' | 'auth' | 'provider_error';

export interface ProviderIssue {
  kind: ProviderIssueKind;
  message: string;
  source: string;
}

export interface DriverTelemetry {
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
  completed: boolean;
  halted: boolean;
  terminalResult?: TerminalResult;
  terminalError?: string;
  providerIssue?: ProviderIssue;
}

const EVENT_TYPES = new Set(['text', 'reasoning', 'step_start', 'step_finish', 'tool_use', 'error']);
const MAX_LOG_BYTES = 2 * 1024 * 1024;
const MAX_PROVIDER_LOG_BYTES = 512 * 1024;

function readTail(filePath: string, maxBytes: number): string {
  const stat = fs.statSync(filePath);
  const start = Math.max(0, stat.size - maxBytes);
  const fd = fs.openSync(filePath, 'r');
  try {
    const buf = Buffer.alloc(stat.size - start);
    fs.readSync(fd, buf, 0, buf.length, start);
    return buf.toString('utf-8');
  } finally {
    fs.closeSync(fd);
  }
}

function isoFromTimestamp(value: unknown): string | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value)) return undefined;
  const date = new Date(value);
  return Number.isNaN(date.valueOf()) ? undefined : date.toISOString();
}

function partRecord(event: Record<string, unknown>): Record<string, unknown> {
  return event.part && typeof event.part === 'object' ? event.part as Record<string, unknown> : {};
}

function nestedRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' ? value as Record<string, unknown> : {};
}

function textFromPart(part: Record<string, unknown>): string {
  return typeof part.text === 'string' ? part.text : '';
}

function parseTerminalResult(text: string): TerminalResult | undefined {
  const marker = 'LOCAL_AGENT_CONTROLLER_RESULT:';
  const index = text.lastIndexOf(marker);
  if (index < 0) return undefined;
  const raw = text.slice(index + marker.length).trim();
  const match = raw.match(/\{[\s\S]*\}/u);
  if (!match) return undefined;
  try {
    const parsed = JSON.parse(match[0]) as Record<string, unknown>;
    const status = parsed.status;
    const reason = parsed.reason;
    const summary = parsed.summary;
    if ((status !== 'completed' && status !== 'halted') || typeof reason !== 'string' || typeof summary !== 'string') {
      return undefined;
    }
    const publishedUrls = Array.isArray(parsed.publishedUrls)
      ? parsed.publishedUrls.filter((item): item is string => typeof item === 'string')
      : undefined;
    const needsHumanAction = typeof parsed.needsHumanAction === 'string' ? parsed.needsHumanAction : undefined;
    return {
      status,
      reason,
      summary,
      ...(publishedUrls && publishedUrls.length > 0 ? { publishedUrls } : {}),
      ...(needsHumanAction ? { needsHumanAction } : {}),
    };
  } catch {
    return undefined;
  }
}

function eventMessage(event: Record<string, unknown>): string | undefined {
  if (event.type === 'error') {
    const error = nestedRecord(event.error);
    return typeof error.message === 'string' ? error.message : JSON.stringify(event.error ?? event);
  }
  return undefined;
}

function redactProviderText(text: string): string {
  return text
    .replace(/<ak-[^>]+>/giu, '<redacted-api-key>')
    .replace(/("set-cookie"\s*:\s*")[^"]+"/giu, '$1<redacted-cookie>"')
    .slice(0, 1000);
}

function issueMessage(raw: string, lower: string): string {
  const needles = ['insufficient balance', 'exceeded_current_quota', 'rate limit', 'rate_limit', 'invalid api key', 'unauthorized', 'permission_denied', 'ai_apicallerror'];
  const hit = needles.map((needle) => lower.indexOf(needle)).filter((index) => index >= 0).sort((a, b) => a - b)[0] ?? 0;
  const start = Math.max(0, hit - 300);
  return redactProviderText(raw.slice(start, start + 2000));
}

export function classifyProviderIssueFromText(raw: string, source = 'log'): ProviderIssue | undefined {
  const lower = raw.toLowerCase();
  const message = issueMessage(raw, lower);
  if (lower.includes('insufficient balance') || lower.includes('exceeded_current_quota') || lower.includes('exceeded current quota')) {
    return { kind: 'quota', message, source };
  }
  if (lower.includes('invalid api key') || lower.includes('unauthorized') || lower.includes('authentication') || lower.includes('permission_denied')) {
    return { kind: 'auth', message, source };
  }
  if (lower.includes('rate limit') || lower.includes('rate_limit') || lower.includes('"statuscode":429') || lower.includes('statuscode=429') || lower.includes(' 429 ')) {
    return { kind: 'rate_limit', message, source };
  }
  if (lower.includes('ai_apicallerror') || lower.includes('provider') && lower.includes('error')) {
    return { kind: 'provider_error', message, source };
  }
  return undefined;
}

function parseDriverEvent(line: string): Record<string, unknown> | undefined {
  if (!line.startsWith('{')) return undefined;
  try {
    const parsed = JSON.parse(line) as unknown;
    return parsed && typeof parsed === 'object' ? parsed as Record<string, unknown> : undefined;
  } catch {
    return undefined;
  }
}

export function parseDriverLog(logPath: string): DriverTelemetry {
  const stat = fs.statSync(logPath);
  const raw = readTail(logPath, MAX_LOG_BYTES);
  const telemetry: DriverTelemetry = {
    lastDriverLogAt: stat.mtime.toISOString(),
    driverEventCount: 0,
    driverStepCount: 0,
    totalCostUsd: 0,
    inputTokens: 0,
    outputTokens: 0,
    cachedInputTokens: 0,
    completed: false,
    halted: false,
  };
  let lastNarrative: string | undefined;
  for (const line of raw.split(/\r?\n/u)) {
    const event = parseDriverEvent(line);
    if (!event) {
      const issue = classifyProviderIssueFromText(line, logPath);
      if (issue) telemetry.providerIssue = issue;
      continue;
    }
    const type = typeof event.type === 'string' ? event.type : '';
    if (EVENT_TYPES.has(type)) {
      telemetry.driverEventCount += 1;
      const at = isoFromTimestamp(event.timestamp);
      if (at) telemetry.lastDriverEventAt = at;
    }
    if (typeof event.model === 'string') telemetry.currentModel = event.model;
    const part = partRecord(event);
    if (typeof part.model === 'string') telemetry.currentModel = part.model;
    if (type === 'text' || type === 'reasoning') {
      const text = textFromPart(part).trim();
      if (text) {
        lastNarrative = text;
        const terminalResult = parseTerminalResult(text);
        if (terminalResult) {
          telemetry.terminalResult = terminalResult;
          telemetry.lastDriverSummary = terminalResult.summary;
          telemetry.completed = terminalResult.status === 'completed';
          telemetry.halted = terminalResult.status === 'halted';
        }
      }
    }
    if (type === 'step_start') telemetry.driverStepCount += 1;
    if (type === 'step_finish') {
      const tokens = nestedRecord(part.tokens);
      const cache = nestedRecord(tokens.cache);
      telemetry.inputTokens += typeof tokens.input === 'number' ? tokens.input : 0;
      telemetry.outputTokens += typeof tokens.output === 'number' ? tokens.output : 0;
      telemetry.cachedInputTokens += typeof cache.read === 'number' ? cache.read : 0;
      telemetry.totalCostUsd += typeof part.cost === 'number' ? part.cost : 0;
    }
    const msg = eventMessage(event);
    if (msg) {
      telemetry.terminalError = msg;
      const issue = classifyProviderIssueFromText(msg, logPath);
      if (issue) telemetry.providerIssue = issue;
    }
  }
  return telemetry;
}

function openFilesForPid(pid: number): string[] {
  const result = spawnSync('lsof', ['-nP', '-p', String(pid)], { encoding: 'utf-8' });
  if (result.status !== 0 || !result.stdout) return [];
  return result.stdout.split(/\r?\n/u)
    .map((line) => line.match(/\s+(\/.+)$/u)?.[1])
    .filter((item): item is string => Boolean(item));
}

function bcodeLogCandidates(pid?: number): string[] {
  if (!pid) return [];
  const candidates = new Set<string>();
  for (const filePath of openFilesForPid(pid)) {
    if (/\/\.local\/share\/bcode\/log\/.+\.log$/u.test(filePath)) {
      candidates.add(filePath);
    }
  }
  return [...candidates];
}

export function detectProviderIssue(pid?: number): ProviderIssue | undefined {
  for (const filePath of bcodeLogCandidates(pid)) {
    try {
      const raw = readTail(filePath, MAX_PROVIDER_LOG_BYTES);
      const lines = raw.split(/\r?\n/u).reverse();
      for (const line of lines) {
        const issue = classifyProviderIssueFromText(line, filePath);
        if (issue) return issue;
      }
    } catch {
      // Ignore rotated or deleted logs.
    }
  }
  return undefined;
}

export function readDriverTelemetry(instance: InstanceSpec, logsDir: string, driverPid?: number, overrideLogPath?: string): DriverTelemetry {
  const logPath = overrideLogPath ?? path.join(logsDir, `${instance.name}.driver.log`);
  const telemetry = fs.existsSync(logPath)
    ? parseDriverLog(logPath)
    : {
        driverEventCount: 0,
        driverStepCount: 0,
        totalCostUsd: 0,
        inputTokens: 0,
        outputTokens: 0,
        cachedInputTokens: 0,
        completed: false,
        halted: false,
      };
  void driverPid;
  return telemetry;
}
