import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { InstanceSpec } from './types';
import { browserHarnessJsCommand, controllerBrowserEnv, ensureHarnessWorkspace } from './drivers';

export interface SpawnedProcess {
  pid: number;
  child: ChildProcess;
}

export function isProcessAlive(pid: number | undefined): boolean {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

export async function terminatePid(pid: number | undefined, graceMs = 2000): Promise<void> {
  if (!pid || !isProcessAlive(pid)) return;
  try { process.kill(pid, 'SIGTERM'); } catch { /* already gone */ }
  try {
    process.kill(-pid, 'SIGTERM');
  } catch { /* process may not be a process-group leader */ }
  await delay(graceMs);
  if (!isProcessAlive(pid)) return;
  try { process.kill(pid, 'SIGKILL'); } catch { /* already gone */ }
  try {
    process.kill(-pid, 'SIGKILL');
  } catch { /* process may not be a process-group leader */ }
}

interface ProcessRow {
  pid: number;
  ppid: number;
  command: string;
}

function listProcesses(): ProcessRow[] {
  const result = spawnSync('ps', ['-axo', 'pid,ppid,command'], { encoding: 'utf-8' });
  if (result.status !== 0 || !result.stdout) return [];
  return result.stdout.split('\n').flatMap((line) => {
    const match = line.trim().match(/^(\d+)\s+(\d+)\s+(.+)$/);
    if (!match) return [];
    return [{ pid: Number(match[1]), ppid: Number(match[2]), command: match[3] }];
  });
}

export function findBrowserHostPids(instance: InstanceSpec, opts?: { requireProfile?: boolean }): number[] {
  const rows = listProcesses();
  if (instance.browser.provider === 'chrome') {
    return rows
      .filter((row) => row.command.includes(`--remote-debugging-port=${instance.port}`))
      .filter((row) => row.command.includes(`--user-data-dir=${instance.profileDir}`))
      .map((row) => row.pid);
  }

  const parentRows = rows
    .filter((row) => row.command.includes(`--remote-debugging-port=${instance.port}`))
    .filter((row) => row.command.includes('local-agent-controller/.build/') && row.command.includes('electronHostMain.js'));
  const parentsWithProfile = parentRows.filter((parent) => rows.some((row) => (
    row.ppid === parent.pid && row.command.includes(`--user-data-dir=${instance.profileDir}`)
  )));
  if (opts?.requireProfile) return parentsWithProfile.map((row) => row.pid);
  return (parentsWithProfile.length > 0 ? parentsWithProfile : parentRows).map((row) => row.pid);
}

export function findPortListenerPids(port: number): number[] {
  const result = spawnSync('lsof', ['-nP', '-tiTCP@127.0.0.1:' + String(port), '-sTCP:LISTEN'], { encoding: 'utf-8' });
  if (result.status !== 0 || !result.stdout) return [];
  return result.stdout.split('\n')
    .map((line) => Number(line.trim()))
    .filter((pid) => Number.isInteger(pid) && pid > 0);
}

export async function terminateBrowserHost(instance: InstanceSpec, statePid?: number, opts?: { includePortListeners?: boolean }): Promise<void> {
  const pids = new Set<number>();
  if (statePid) pids.add(statePid);
  for (const pid of findBrowserHostPids(instance)) pids.add(pid);
  if (opts?.includePortListeners) {
    for (const pid of findPortListenerPids(instance.port)) pids.add(pid);
  }
  for (const pid of pids) await terminatePid(pid);
}

export function findUnexpectedChromePids(instance: InstanceSpec): number[] {
  const rows = listProcesses();
  const profileRoot = path.join(os.homedir(), '.browser-harness');
  return rows
    .filter((row) => row.command.includes('/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'))
    .filter((row) => (
      row.command.includes(`--remote-debugging-port=${instance.port}`) ||
      row.command.includes(`--user-data-dir=${path.join(profileRoot, instance.name)}`) ||
      row.command.includes(`--user-data-dir=${path.join(profileRoot, `${instance.name}-local`)}`)
    ))
    .map((row) => row.pid);
}

export async function terminateUnexpectedChrome(instance: InstanceSpec): Promise<number[]> {
  const pids = findUnexpectedChromePids(instance);
  for (const pid of pids) await terminatePid(pid);
  return pids;
}

export function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function ensureDir(dir: string): void {
  fs.mkdirSync(dir, { recursive: true });
}

export function openAppendLog(filePath: string): number {
  ensureDir(path.dirname(filePath));
  return fs.openSync(filePath, 'a');
}

export function findChromeExecutable(explicit?: string): string {
  if (explicit) {
    if (!fs.existsSync(explicit)) throw new Error(`browser executable does not exist: ${explicit}`);
    return explicit;
  }
  const candidates = process.platform === 'darwin'
    ? [
        '/Applications/Chromium.app/Contents/MacOS/Chromium',
        '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
        path.join(os.homedir(), 'Applications/Chromium.app/Contents/MacOS/Chromium'),
        path.join(os.homedir(), 'Applications/Google Chrome.app/Contents/MacOS/Google Chrome'),
      ]
    : process.platform === 'win32'
      ? [
          path.join(process.env.PROGRAMFILES ?? 'C:\\Program Files', 'Google\\Chrome\\Application\\chrome.exe'),
          path.join(process.env['PROGRAMFILES(X86)'] ?? 'C:\\Program Files (x86)', 'Google\\Chrome\\Application\\chrome.exe'),
        ]
      : [
          '/usr/bin/chromium',
          '/usr/bin/chromium-browser',
          '/usr/bin/google-chrome',
          '/usr/bin/google-chrome-stable',
        ];
  const found = candidates.find((candidate) => fs.existsSync(candidate));
  if (!found) throw new Error('No Chromium/Chrome executable found; set browser.executable');
  return found;
}

export function findElectronExecutable(explicit?: string): string {
  if (explicit) {
    if (!fs.existsSync(explicit)) throw new Error(`electron executable does not exist: ${explicit}`);
    return explicit;
  }
  const repoRoot = findRepoRoot();
  const modulePath = path.join(repoRoot, 'app/node_modules/electron');
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const electronPath = require(modulePath) as string;
    if (fs.existsSync(electronPath)) return electronPath;
  } catch {
    // Fall through to platform guesses.
  }
  const candidates = process.platform === 'darwin'
    ? [path.join(repoRoot, 'app/node_modules/electron/dist/BrowserUse.app/Contents/MacOS/Electron')]
    : process.platform === 'win32'
      ? [path.join(repoRoot, 'app/node_modules/electron/dist/electron.exe')]
      : [path.join(repoRoot, 'app/node_modules/electron/dist/electron')];
  const found = candidates.find((candidate) => fs.existsSync(candidate));
  if (!found) throw new Error('No Electron executable found; run app install or set browser.executable');
  return found;
}

function findRepoRoot(): string {
  const candidates = [
    process.cwd(),
    path.resolve(__dirname, '../../..'),
    path.resolve(__dirname, '../../../../..'),
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(path.join(candidate, 'app/node_modules/electron'))) return candidate;
  }
  let current = __dirname;
  for (let depth = 0; depth < 8; depth++) {
    if (fs.existsSync(path.join(current, 'app/node_modules/electron'))) return current;
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return process.cwd();
}

export function spawnBrowser(instance: InstanceSpec, logsDir: string): SpawnedProcess {
  return instance.browser.provider === 'chrome'
    ? spawnChrome(instance, logsDir)
    : spawnElectronHost(instance, logsDir);
}

function spawnChrome(instance: InstanceSpec, logsDir: string): SpawnedProcess {
  ensureDir(instance.profileDir);
  const executable = findChromeExecutable(instance.browser.executable);
  const out = openAppendLog(path.join(logsDir, `${instance.name}.chrome.log`));
  const args = [
    `--remote-debugging-port=${instance.port}`,
    '--remote-allow-origins=*',
    `--user-data-dir=${instance.profileDir}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-background-networking',
  ];
  if (instance.browser.headless) {
    args.push('--headless=new', '--disable-gpu', 'about:blank');
  } else {
    args.push('--new-window', 'about:blank');
  }
  const child = spawn(executable, args, {
    detached: true,
    stdio: ['ignore', out, out],
  });
  child.unref();
  if (!child.pid) throw new Error(`failed to spawn Chromium for ${instance.name}`);
  return { pid: child.pid, child };
}

function spawnElectronHost(instance: InstanceSpec, logsDir: string): SpawnedProcess {
  ensureDir(instance.profileDir);
  const executable = findElectronExecutable(instance.browser.executable);
  const out = openAppendLog(path.join(logsDir, `${instance.name}.chrome.log`));
  const hostMain = path.join(__dirname, 'electronHostMain.js');
  const child = spawn(executable, [
    `--remote-debugging-port=${instance.port}`,
    hostMain,
  ], {
    detached: true,
    env: {
      ...process.env,
      LAC_INSTANCE_NAME: instance.name,
      LAC_PROFILE_DIR: instance.profileDir,
      LAC_VISIBLE: instance.browser.visible ? '1' : '0',
      LAC_CONTROL_PORT: instance.controlPort == null ? '' : String(instance.controlPort),
      LAC_DIAGNOSTICS_LOG: path.join(logsDir, `${instance.name}.diagnostics.log`),
    },
    stdio: ['ignore', out, out],
  });
  child.unref();
  if (!child.pid) throw new Error(`failed to spawn Electron browser host for ${instance.name}`);
  return { pid: child.pid, child };
}

export function httpGetText(url: string, timeoutMs = 3000): Promise<string> {
  return new Promise((resolve, reject) => {
    const req = http.get(url, { timeout: timeoutMs }, (res) => {
      let body = '';
      res.setEncoding('utf-8');
      res.on('data', (chunk) => { body += chunk; });
      res.on('end', () => {
        if ((res.statusCode ?? 0) >= 400) reject(new Error(`HTTP ${res.statusCode} from ${url}`));
        else resolve(body);
      });
    });
    req.on('timeout', () => {
      req.destroy(new Error(`timeout fetching ${url}`));
    });
    req.on('error', reject);
  });
}

export async function httpGetJson(url: string, timeoutMs = 3000): Promise<Record<string, unknown>> {
  const raw = await httpGetText(url, timeoutMs);
  return raw.trim() ? JSON.parse(raw) as Record<string, unknown> : {};
}

export function httpPostJson(url: string, body: Record<string, unknown> = {}, timeoutMs = 3000): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const raw = JSON.stringify(body);
    const parsed = new URL(url);
    const req = http.request({
      hostname: parsed.hostname,
      port: parsed.port,
      path: `${parsed.pathname}${parsed.search}`,
      method: 'POST',
      timeout: timeoutMs,
      headers: {
        'content-type': 'application/json',
        'content-length': Buffer.byteLength(raw),
      },
    }, (res) => {
      let response = '';
      res.setEncoding('utf-8');
      res.on('data', (chunk) => { response += chunk; });
      res.on('end', () => {
        let decoded: Record<string, unknown> = {};
        if (response.trim()) {
          try {
            decoded = JSON.parse(response) as Record<string, unknown>;
          } catch {
            decoded = { raw: response };
          }
        }
        if ((res.statusCode ?? 0) >= 400) reject(new Error(`HTTP ${res.statusCode} from ${url}: ${response}`));
        else resolve(decoded);
      });
    });
    req.on('timeout', () => {
      req.destroy(new Error(`timeout posting ${url}`));
    });
    req.on('error', reject);
    req.end(raw);
  });
}

export async function isCdpAlive(port: number): Promise<boolean> {
  try {
    const raw = await httpGetText(`http://127.0.0.1:${port}/json/version`, 1000);
    JSON.parse(raw);
    return true;
  } catch {
    return false;
  }
}

export async function isControlAlive(instance: InstanceSpec): Promise<boolean> {
  if (!instance.controlUrl) return false;
  try {
    const status = await httpGetJson(`${instance.controlUrl}/status`, 1000);
    return status.ok === true;
  } catch {
    return false;
  }
}

export async function getPageDiagnostics(instance: InstanceSpec): Promise<Record<string, unknown> | undefined> {
  if (!instance.controlUrl) return undefined;
  try {
    return await httpGetJson(`${instance.controlUrl}/diagnostics/page`, 5000);
  } catch {
    return undefined;
  }
}

export async function repairXBrowserState(instance: InstanceSpec): Promise<Record<string, unknown> | undefined> {
  if (!instance.controlUrl) return undefined;
  return httpPostJson(`${instance.controlUrl}/repair/x`, {}, 10000);
}

export async function waitForCdp(port: number, timeoutMs = 15000): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (await isCdpAlive(port)) return;
    await delay(250);
  }
  throw new Error(`CDP did not become ready on port ${port}`);
}

export async function getAssignedTargetId(port: number): Promise<string> {
  const raw = await httpGetText(`http://127.0.0.1:${port}/json/list`, 3000);
  const targets = JSON.parse(raw) as Array<{ id?: unknown; type?: unknown; url?: unknown }>;
  const page = targets.find((target) => target.type === 'page' && typeof target.id === 'string')
    ?? targets.find((target) => typeof target.id === 'string');
  if (!page || typeof page.id !== 'string') throw new Error(`no CDP page target found on port ${port}`);
  return page.id;
}

export function commandExists(command: string): boolean {
  const check = process.platform === 'win32'
    ? spawnSync('where', [command], { stdio: 'ignore' })
    : spawnSync('command', ['-v', command], { shell: true, stdio: 'ignore' });
  return check.status === 0;
}

export async function runHarnessSmoke(instance: InstanceSpec, logsDir: string, targetId: string): Promise<void> {
  if (!instance.cdpUrl) throw new Error(`${instance.name} missing explicit BU_CDP_URL`);
  ensureHarnessWorkspace(instance);
  ensureDir(instance.runtimeDir);
  ensureDir(instance.tmpDir);
  const out = openAppendLog(path.join(logsDir, `${instance.name}.harness.log`));
  const command = browserHarnessJsCommand(instance);
  await runHarnessCommand(command, ['--restart'], instance, targetId, out, `browser-harness-js restart timed out for ${instance.name}`);
  const code = [
    'await connectToAssignedTarget()',
    'const title = (await session.Runtime.evaluate({ expression: "document.title", returnByValue: true })).result.value',
    'return { ok: true, title }',
  ].join('\n');
  await runHarnessCommand(command, [code], instance, targetId, out, `browser-harness-js smoke timed out for ${instance.name}`);
}

function runHarnessCommand(
  command: string,
  args: string[],
  instance: InstanceSpec,
  targetId: string | undefined,
  out: number,
  timeoutMessage: string,
): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const child = spawn(command, args, {
      env: { ...process.env, ...controllerBrowserEnv(instance, targetId) },
      stdio: ['ignore', out, out],
    });
    const timer = setTimeout(() => {
      child.kill('SIGTERM');
      reject(new Error(timeoutMessage));
    }, 20000);
    child.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (code === 0) resolve();
      else reject(new Error(`browser-harness-js ${args[0] === '--restart' ? 'restart' : 'smoke'} exited ${code}`));
    });
  });
}

export async function stopHarness(instance: InstanceSpec, logsDir: string, targetId?: string): Promise<void> {
  ensureHarnessWorkspace(instance);
  const out = openAppendLog(path.join(logsDir, `${instance.name}.harness.log`));
  const command = browserHarnessJsCommand(instance);
  await runHarnessCommand(command, ['--stop'], instance, targetId, out, `browser-harness-js stop timed out for ${instance.name}`)
    .catch(() => undefined);
}
