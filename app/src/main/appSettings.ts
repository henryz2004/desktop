import { app } from 'electron';
import fs from 'fs';
import path from 'path';
import { mainLogger } from './logger';

const SETTINGS_FILE = 'app-settings.json';
const SETTINGS_VERSION = 2;
const LEGACY_DEFAULT_MAX_CONCURRENT_AGENTS = 10;
const DEFAULT_MAX_CONCURRENT_AGENTS = 20;
const MIN_MAX_CONCURRENT_AGENTS = 1;
const MAX_MAX_CONCURRENT_AGENTS = 50;

export interface RuntimeAppSettings {
  maxConcurrentAgents: number;
  focusBrowserOnAttach: boolean;
}

interface StoredRuntimeAppSettings extends Partial<RuntimeAppSettings> {
  settingsVersion?: number;
}

const DEFAULT_SETTINGS: RuntimeAppSettings = {
  maxConcurrentAgents: DEFAULT_MAX_CONCURRENT_AGENTS,
  focusBrowserOnAttach: false,
};

function settingsPath(): string {
  return path.join(app.getPath('userData'), SETTINGS_FILE);
}

function clampConcurrentAgents(value: unknown, fallback = DEFAULT_MAX_CONCURRENT_AGENTS): number {
  const numeric = typeof value === 'string' ? Number(value.trim()) : Number(value);
  if (!Number.isFinite(numeric)) return fallback;
  return Math.max(MIN_MAX_CONCURRENT_AGENTS, Math.min(MAX_MAX_CONCURRENT_AGENTS, Math.round(numeric)));
}

function envMaxConcurrentAgents(): number | null {
  const raw = process.env.BU_MAX_CONCURRENT_AGENTS ?? process.env.AGB_MAX_CONCURRENT_AGENTS;
  if (raw == null || raw.trim() === '') return null;
  return clampConcurrentAgents(raw);
}

export function readRuntimeAppSettings(): RuntimeAppSettings {
  const envCap = envMaxConcurrentAgents();
  let stored: StoredRuntimeAppSettings = {};
  try {
    const raw = fs.readFileSync(settingsPath(), 'utf-8');
    stored = JSON.parse(raw) as StoredRuntimeAppSettings;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code && code !== 'ENOENT') {
      mainLogger.warn('appSettings.read.failed', { error: (err as Error).message });
    }
  }

  const storedMaxConcurrent = stored.settingsVersion == null && stored.maxConcurrentAgents === LEGACY_DEFAULT_MAX_CONCURRENT_AGENTS
    ? DEFAULT_SETTINGS.maxConcurrentAgents
    : stored.maxConcurrentAgents;

  return {
    maxConcurrentAgents: envCap ?? clampConcurrentAgents(storedMaxConcurrent, DEFAULT_SETTINGS.maxConcurrentAgents),
    focusBrowserOnAttach: typeof stored.focusBrowserOnAttach === 'boolean'
      ? stored.focusBrowserOnAttach
      : DEFAULT_SETTINGS.focusBrowserOnAttach,
  };
}

export function writeRuntimeAppSettings(patch: Partial<RuntimeAppSettings>): RuntimeAppSettings {
  const current = readRuntimeAppSettings();
  const envCap = envMaxConcurrentAgents();
  const next: RuntimeAppSettings = {
    maxConcurrentAgents: envCap ?? (
      patch.maxConcurrentAgents == null
        ? current.maxConcurrentAgents
        : clampConcurrentAgents(patch.maxConcurrentAgents, current.maxConcurrentAgents)
    ),
    focusBrowserOnAttach: patch.focusBrowserOnAttach == null
      ? current.focusBrowserOnAttach
      : patch.focusBrowserOnAttach === true,
  };

  try {
    fs.writeFileSync(settingsPath(), JSON.stringify({ settingsVersion: SETTINGS_VERSION, ...next }, null, 2), 'utf-8');
  } catch (err) {
    mainLogger.warn('appSettings.write.failed', { error: (err as Error).message });
  }

  return readRuntimeAppSettings();
}

export function runtimeAppSettingsBounds(): {
  maxConcurrentAgents: { min: number; max: number; defaultValue: number; envLocked: boolean };
} {
  return {
    maxConcurrentAgents: {
      min: MIN_MAX_CONCURRENT_AGENTS,
      max: MAX_MAX_CONCURRENT_AGENTS,
      defaultValue: DEFAULT_MAX_CONCURRENT_AGENTS,
      envLocked: envMaxConcurrentAgents() !== null,
    },
  };
}
