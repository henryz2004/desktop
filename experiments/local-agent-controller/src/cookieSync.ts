import { spawn, type ChildProcess } from 'node:child_process';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import type { InstanceSpec } from './types';
import { delay, ensureDir, httpPostJson, openAppendLog } from './processes';

const nodeRequire = createRequire(
  fs.existsSync(path.resolve(process.cwd(), 'app/package.json'))
    ? path.resolve(process.cwd(), 'app/package.json')
    : path.resolve(__dirname, '../../../app/package.json'),
);
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const WebSocket = nodeRequire('ws') as any;

const CDP_STARTUP_TIMEOUT_MS = 15000;
const CDP_COOKIE_TIMEOUT_MS = 10000;

const SKIP_DIRS = new Set([
  'Service Worker',
  'Extensions',
  'IndexedDB',
  'Local Extension Settings',
  'Local Storage',
  'GPUCache',
  'Shared Dictionary',
  'SharedCache',
]);
const SKIP_FILES = new Set([
  'SingletonLock',
  'SingletonSocket',
  'SingletonCookie',
  'lockfile',
  'RunningChromeVersion',
  'History',
]);

interface BrowserInstall {
  key: string;
  name: string;
  path: string;
  userDataDir: string;
}

interface ResolvedChromeProfile extends BrowserInstall {
  id: string;
  profileDir: string;
  profilePath: string;
}

interface CdpCookie {
  name: string;
  value: string;
  domain: string;
  path: string;
  expires?: number;
  httpOnly?: boolean;
  secure?: boolean;
  session?: boolean;
  sameSite?: 'Strict' | 'Lax' | 'None';
}

export interface CookieSyncResult {
  profileId: string;
  browserName: string;
  totalSourceCookies: number;
  imported: number;
  skipped: number;
  domains: string[];
  cookieNames: string[];
  xAuthCookieNames: string[];
}

function browserInstalls(): BrowserInstall[] {
  const home = os.homedir();
  const candidates: BrowserInstall[] = process.platform === 'darwin'
    ? [
        {
          key: 'google-chrome',
          name: 'Google Chrome',
          path: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
          userDataDir: path.join(home, 'Library/Application Support/Google/Chrome'),
        },
        {
          key: 'brave',
          name: 'Brave Browser',
          path: '/Applications/Brave Browser.app/Contents/MacOS/Brave Browser',
          userDataDir: path.join(home, 'Library/Application Support/BraveSoftware/Brave-Browser'),
        },
        {
          key: 'chromium',
          name: 'Chromium',
          path: '/Applications/Chromium.app/Contents/MacOS/Chromium',
          userDataDir: path.join(home, 'Library/Application Support/Chromium'),
        },
        {
          key: 'microsoft-edge',
          name: 'Microsoft Edge',
          path: '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
          userDataDir: path.join(home, 'Library/Application Support/Microsoft Edge'),
        },
      ]
    : [
        {
          key: 'google-chrome',
          name: 'Google Chrome',
          path: '/usr/bin/google-chrome',
          userDataDir: path.join(home, '.config/google-chrome'),
        },
        {
          key: 'chromium',
          name: 'Chromium',
          path: '/usr/bin/chromium',
          userDataDir: path.join(home, '.config/chromium'),
        },
      ];
  return candidates.filter((candidate) => fs.existsSync(candidate.path) && fs.existsSync(candidate.userDataDir));
}

function parseProfileId(profileId: string): { browserKey: string; profileDir: string } {
  const separator = profileId.indexOf(':');
  if (separator < 1) return { browserKey: 'google-chrome', profileDir: profileId };
  const browserKey = profileId.slice(0, separator);
  const profileDir = decodeURIComponent(profileId.slice(separator + 1));
  if (!browserKey || !profileDir || path.isAbsolute(profileDir) || profileDir.includes('/') || profileDir.includes('\\')) {
    throw new Error(`invalid Chrome profile id: ${profileId}`);
  }
  return { browserKey, profileDir };
}

function resolveChromeProfile(profileId: string): ResolvedChromeProfile {
  const parsed = parseProfileId(profileId);
  const browser = browserInstalls().find((item) => item.key === parsed.browserKey);
  if (!browser) throw new Error(`Chrome profile browser not found: ${parsed.browserKey}`);
  const profilePath = path.resolve(browser.userDataDir, parsed.profileDir);
  const userDataRoot = path.resolve(browser.userDataDir);
  if (!profilePath.startsWith(`${userDataRoot}${path.sep}`) || !fs.existsSync(profilePath)) {
    throw new Error(`Chrome profile not found: ${profileId}`);
  }
  return {
    ...browser,
    id: `${browser.key}:${encodeURIComponent(parsed.profileDir)}`,
    profileDir: parsed.profileDir,
    profilePath,
  };
}

async function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      if (!addr || typeof addr === 'string') {
        server.close();
        reject(new Error('could not allocate port'));
        return;
      }
      const port = addr.port;
      server.close(() => resolve(port));
    });
    server.on('error', reject);
  });
}

function cookieStorePaths(profilePath: string): string[] {
  return [
    path.join(profilePath, 'Cookies'),
    path.join(profilePath, 'Network', 'Cookies'),
  ];
}

function isReadableFile(filePath: string): boolean {
  try {
    const stat = fs.statSync(filePath);
    if (!stat.isFile()) return false;
    fs.accessSync(filePath, fs.constants.R_OK);
    return true;
  } catch {
    return false;
  }
}

async function copyProfileToTemp(source: ResolvedChromeProfile): Promise<string> {
  const tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'lac-chrome-profile-'));
  const destProfile = path.join(tempDir, 'Default');

  async function copyDir(src: string, dst: string): Promise<void> {
    await fsp.mkdir(dst, { recursive: true });
    let entries: fs.Dirent[];
    try {
      entries = await fsp.readdir(src, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.isDirectory()) {
        if (!SKIP_DIRS.has(entry.name)) await copyDir(path.join(src, entry.name), path.join(dst, entry.name));
        continue;
      }
      if (SKIP_FILES.has(entry.name)) continue;
      try {
        await pipeline(fs.createReadStream(path.join(src, entry.name)), fs.createWriteStream(path.join(dst, entry.name)));
      } catch {
        // Chrome may hold ancillary files open; the cookie DB is checked below.
      }
    }
  }

  await copyDir(source.profilePath, destProfile);
  try {
    await pipeline(
      fs.createReadStream(path.join(source.userDataDir, 'Local State')),
      fs.createWriteStream(path.join(tempDir, 'Local State')),
    );
  } catch {
    // Some Chromium installs can still decrypt cookies without this.
  }
  if (!cookieStorePaths(destProfile).some(isReadableFile)) {
    await fsp.rm(tempDir, { recursive: true, force: true });
    throw new Error(`could not copy readable Chrome cookie store from ${source.id}`);
  }
  return tempDir;
}

async function launchSourceChrome(source: ResolvedChromeProfile, tempUserDataDir: string, port: number): Promise<ChildProcess> {
  const child = spawn(source.path, [
    '--headless=new',
    '--disable-gpu',
    '--no-first-run',
    '--no-default-browser-check',
    `--remote-debugging-port=${port}`,
    `--user-data-dir=${tempUserDataDir}`,
  ], {
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  let stderr = '';
  child.stderr?.on('data', (chunk: Buffer) => {
    stderr += chunk.toString();
  });
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error(`${source.name} cookie export did not start: ${stderr.slice(0, 500)}`));
    }, CDP_STARTUP_TIMEOUT_MS);
    child.stderr?.on('data', (chunk: Buffer) => {
      if (chunk.toString().includes('DevTools listening on')) {
        clearTimeout(timer);
        resolve();
      }
    });
    child.on('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`${source.name} cookie export exited ${code}: ${stderr.slice(0, 500)}`));
    });
  });
  return child;
}

async function browserWsUrl(port: number): Promise<string> {
  const res = await fetch(`http://127.0.0.1:${port}/json/version`);
  if (!res.ok) throw new Error(`CDP version failed on ${port}: HTTP ${res.status}`);
  const parsed = await res.json() as { webSocketDebuggerUrl?: string };
  if (!parsed.webSocketDebuggerUrl) throw new Error(`CDP on ${port} did not expose webSocketDebuggerUrl`);
  return parsed.webSocketDebuggerUrl;
}

async function pageWsUrl(port: number): Promise<string> {
  const res = await fetch(`http://127.0.0.1:${port}/json/list`);
  if (!res.ok) throw new Error(`CDP target list failed on ${port}: HTTP ${res.status}`);
  const targets = await res.json() as Array<{ type?: string; webSocketDebuggerUrl?: string }>;
  const page = targets.find((target) => target.type === 'page' && target.webSocketDebuggerUrl)
    ?? targets.find((target) => target.webSocketDebuggerUrl);
  if (!page?.webSocketDebuggerUrl) throw new Error(`CDP on ${port} did not expose a page WebSocket`);
  return page.webSocketDebuggerUrl;
}

function cdpCall<T>(wsUrl: string, method: string, params: Record<string, unknown> = {}, timeoutMs = CDP_COOKIE_TIMEOUT_MS): Promise<T> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl);
    const timer = setTimeout(() => {
      ws.close();
      reject(new Error(`CDP ${method} timed out`));
    }, timeoutMs);
    ws.on('open', () => {
      ws.send(JSON.stringify({ id: 1, method, params }));
    });
    ws.on('message', (data: Buffer | string) => {
      try {
        const msg = JSON.parse(data.toString()) as { id?: number; result?: T; error?: { message?: string } };
        if (msg.id !== 1) return;
        clearTimeout(timer);
        ws.close();
        if (msg.error) reject(new Error(`CDP ${method} error: ${msg.error.message ?? 'unknown'}`));
        else resolve(msg.result as T);
      } catch (err) {
        clearTimeout(timer);
        ws.close();
        reject(err);
      }
    });
    ws.on('error', (err: Error) => {
      clearTimeout(timer);
      reject(err);
    });
  });
}

async function sourceCookies(profileId: string): Promise<{ source: ResolvedChromeProfile; cookies: CdpCookie[] }> {
  const source = resolveChromeProfile(profileId);
  const tempDir = await copyProfileToTemp(source);
  const port = await getFreePort();
  let child: ChildProcess | undefined;
  try {
    child = await launchSourceChrome(source, tempDir, port);
    const result = await cdpCall<{ cookies: CdpCookie[] }>(await browserWsUrl(port), 'Storage.getCookies');
    return { source, cookies: result.cookies ?? [] };
  } finally {
    if (child) {
      child.kill();
      await Promise.race([
        new Promise<void>((resolve) => child?.once('close', () => resolve())),
        delay(2000),
      ]);
    }
    await fsp.rm(tempDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 250 });
  }
}

function normalizedDomain(domain: string): string {
  return domain.replace(/^\./u, '').toLowerCase();
}

function domainMatches(cookieDomain: string, domains: string[]): boolean {
  const host = normalizedDomain(cookieDomain);
  return domains.some((domain) => host === normalizedDomain(domain) || host.endsWith(`.${normalizedDomain(domain)}`));
}

function toSetCookieParam(cookie: CdpCookie): Record<string, unknown> {
  return {
    name: cookie.name,
    value: cookie.value,
    domain: cookie.domain,
    path: cookie.path || '/',
    secure: !!cookie.secure,
    httpOnly: !!cookie.httpOnly,
    sameSite: cookie.sameSite,
    ...(cookie.session || !cookie.expires || cookie.expires <= 0 ? {} : { expires: cookie.expires }),
  };
}

function summarizeCookieNames(cookies: CdpCookie[], domains: string[]): { cookieNames: string[]; xAuthCookieNames: string[] } {
  const names = new Set<string>();
  for (const cookie of cookies) {
    if (cookie.name && cookie.domain && domainMatches(cookie.domain, domains)) names.add(cookie.name);
  }
  const cookieNames = [...names].sort();
  return {
    cookieNames,
    xAuthCookieNames: cookieNames.filter((name) => ['auth_token', 'ct0', 'twid'].includes(name)),
  };
}

function parseHostVerification(value: unknown): { cookieNames: string[]; xAuthCookieNames: string[] } {
  if (!value || typeof value !== 'object') return { cookieNames: [], xAuthCookieNames: [] };
  const record = value as Record<string, unknown>;
  const cookieNames = Array.isArray(record.cookieNames)
    ? record.cookieNames.filter((item): item is string => typeof item === 'string').sort()
    : [];
  const xAuthCookieNames = Array.isArray(record.xAuthCookieNames)
    ? record.xAuthCookieNames.filter((item): item is string => typeof item === 'string').sort()
    : cookieNames.filter((name) => ['auth_token', 'ct0', 'twid'].includes(name));
  return { cookieNames, xAuthCookieNames };
}

async function syncCookiesViaElectronHost(instance: InstanceSpec, cookies: CdpCookie[], domains: string[]): Promise<{ imported: number; failed: number; cleared: number; cookieNames: string[]; xAuthCookieNames: string[] }> {
  if (!instance.controlUrl) throw new Error(`${instance.name} has no Electron control URL for cookie import`);
  const result = await httpPostJson(`${instance.controlUrl}/cookies/import`, {
    domains,
    cookies: cookies.map(toSetCookieParam),
  }, 30000);
  const imported = Number(result.imported ?? 0);
  const failed = Number(result.failed ?? 0);
  const cleared = Number(result.cleared ?? 0);
  if (failed > 0) throw new Error(`Electron cookie import failed for ${failed} cookies: ${JSON.stringify(result.errorReasons ?? {})}`);
  const verification = parseHostVerification(result.verification);
  return { imported, failed, cleared, ...verification };
}

async function syncCookiesViaCdp(instance: InstanceSpec, cookies: CdpCookie[], domains: string[]): Promise<{ imported: number; cleared: number; cookieNames: string[]; xAuthCookieNames: string[] }> {
  const targetBrowserWs = await browserWsUrl(instance.port);
  const targetPageWs = await pageWsUrl(instance.port);
  const existing = await cdpCall<{ cookies: CdpCookie[] }>(targetBrowserWs, 'Storage.getCookies');
  let cleared = 0;
  for (const cookie of existing.cookies ?? []) {
    if (!domainMatches(cookie.domain, domains)) continue;
    await cdpCall(targetPageWs, 'Network.deleteCookies', {
      name: cookie.name,
      domain: cookie.domain,
      path: cookie.path || '/',
    });
    cleared++;
  }

  const batchSize = 150;
  let imported = 0;
  for (let index = 0; index < cookies.length; index += batchSize) {
    const batch = cookies.slice(index, index + batchSize).map(toSetCookieParam);
    await cdpCall(targetBrowserWs, 'Storage.setCookies', { cookies: batch });
    imported += batch.length;
  }
  const verified = await cdpCall<{ cookies: CdpCookie[] }>(targetBrowserWs, 'Storage.getCookies');
  return { imported, cleared, ...summarizeCookieNames(verified.cookies ?? [], domains) };
}

export async function syncChromeCookiesToInstance(instance: InstanceSpec, logsDir: string): Promise<CookieSyncResult> {
  const config = instance.health?.cookieSync;
  if (!config?.enabled) throw new Error(`${instance.name} has no enabled health.cookieSync config`);
  ensureDir(logsDir);
  const logPath = path.join(logsDir, `${instance.name}.cookie-sync.log`);
  const out = openAppendLog(logPath);
  const log = (message: string): void => {
    fs.writeSync(out, `${new Date().toISOString()} ${message}\n`);
  };

  try {
    log(`start profile=${config.profileId} domains=${config.domains.join(',')}`);
    const { source, cookies } = await sourceCookies(config.profileId);
    const filtered = cookies.filter((cookie) => (
      cookie.name &&
      cookie.value &&
      cookie.domain &&
      domainMatches(cookie.domain, config.domains)
    ));
    const targetDomains = Array.from(new Set([
      ...config.domains.map(normalizedDomain),
      ...filtered.map((cookie) => normalizedDomain(cookie.domain)),
    ].filter(Boolean)));

    const target = instance.browser.provider === 'electron' && instance.controlUrl
      ? await syncCookiesViaElectronHost(instance, filtered, targetDomains)
      : await syncCookiesViaCdp(instance, filtered, targetDomains);
    log(`done browser="${source.name}" target=${instance.browser.provider}${instance.browser.provider === 'electron' && instance.controlUrl ? ':electron-session' : ':cdp'} sourceCookies=${cookies.length} imported=${target.imported} cleared=${target.cleared} domains=${targetDomains.join(',')} verifiedCookieNames=${target.cookieNames.length} xAuthCookieNames=${target.xAuthCookieNames.join(',') || '-'}`);
    return {
      profileId: source.id,
      browserName: source.name,
      totalSourceCookies: cookies.length,
      imported: target.imported,
      skipped: cookies.length - filtered.length,
      domains: targetDomains,
      cookieNames: target.cookieNames,
      xAuthCookieNames: target.xAuthCookieNames,
    };
  } catch (err) {
    log(`failed ${(err as Error).message}`);
    throw err;
  } finally {
    fs.closeSync(out);
    await delay(250);
  }
}
