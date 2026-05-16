import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import fs from 'node:fs';
import { app, BrowserWindow, session, WebContentsView } from 'electron';
import type { Cookie } from 'electron';

interface DiagnosticEvent {
  at: string;
  type: string;
  data: Record<string, unknown>;
}

const MAX_RECENT_DIAGNOSTICS = 120;
const diagnostics: DiagnosticEvent[] = [];
const diagnosticsLogPath = process.env.LAC_DIAGNOSTICS_LOG;
let debuggerListenerInstalled = false;

function boolEnv(name: string): boolean {
  return process.env[name] === '1' || process.env[name] === 'true';
}

function redact(value: unknown): unknown {
  if (typeof value === 'string') {
    return value
      .replace(/(auth_token=)[^;\s]+/giu, '$1<redacted>')
      .replace(/(ct0=)[^;\s]+/giu, '$1<redacted>')
      .replace(/(twid=)[^;\s]+/giu, '$1<redacted>')
      .replace(/(cookie:\s*)[^\n\r]+/giu, '$1<redacted>')
      .slice(0, 4000);
  }
  if (Array.isArray(value)) return value.map(redact);
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(Object.entries(value as Record<string, unknown>).map(([key, entry]) => [key, redact(entry)]));
}

function recordDiagnostic(type: string, data: Record<string, unknown>): void {
  const event: DiagnosticEvent = {
    at: new Date().toISOString(),
    type,
    data: redact(data) as Record<string, unknown>,
  };
  diagnostics.push(event);
  while (diagnostics.length > MAX_RECENT_DIAGNOSTICS) diagnostics.shift();
  if (!diagnosticsLogPath) return;
  try {
    if (fs.existsSync(diagnosticsLogPath) && fs.statSync(diagnosticsLogPath).size > 1024 * 1024) {
      fs.truncateSync(diagnosticsLogPath, 0);
    }
    fs.appendFileSync(diagnosticsLogPath, `${JSON.stringify(event)}\n`, 'utf-8');
  } catch {
    // Diagnostics should never break the browser host.
  }
}

function stripElectronUserAgent(view: WebContentsView): void {
  try {
    const defaultUa = view.webContents.getUserAgent();
    const cleanedUa = defaultUa
      .replace(/\sElectron\/\S+/, '')
      .replace(/\s[A-Za-z][\w-]*\/\d+\.\d+\.\d+(?=\sChrome\/)/, '');
    if (cleanedUa !== defaultUa) view.webContents.setUserAgent(cleanedUa);
  } catch {
    // Best-effort anti-detection parity with Desktop's BrowserPool.
  }
}

function hideWebdriver(view: WebContentsView): void {
  if (view.webContents.isDestroyed()) return;
  view.webContents.executeJavaScript(
    "try{Object.defineProperty(Navigator.prototype,'webdriver',{get:()=>undefined,configurable:true})}catch(e){}",
    true,
  ).catch(() => { /* navigation races are fine */ });
}

function setHiddenFrameRate(view: WebContentsView, hidden: boolean): void {
  try {
    (view.webContents as unknown as { setFrameRate?: (frameRate: number) => void }).setFrameRate?.(hidden ? 4 : 60);
  } catch {
    // Best effort only.
  }
}

function applyViewBounds(window: BrowserWindow, view: WebContentsView): void {
  const bounds = window.getContentBounds();
  view.setBounds({
    x: 0,
    y: 0,
    width: Math.max(320, bounds.width || 1280),
    height: Math.max(240, bounds.height || 900),
  });
}

async function attachDiagnosticsDebugger(view: WebContentsView): Promise<void> {
  try {
    if (!view.webContents.debugger.isAttached()) view.webContents.debugger.attach('1.3');
    if (!debuggerListenerInstalled) {
      debuggerListenerInstalled = true;
      view.webContents.debugger.on('message', (_event, method, params) => {
        if (method === 'Network.loadingFailed') {
          const payload = params as Record<string, unknown>;
          recordDiagnostic('network.loadingFailed', {
            requestId: payload.requestId,
            errorText: payload.errorText,
            type: payload.type,
            blockedReason: payload.blockedReason,
          });
        }
        if (method === 'Runtime.exceptionThrown') {
          const payload = params as Record<string, unknown>;
          recordDiagnostic('runtime.exceptionThrown', { exceptionDetails: payload.exceptionDetails });
        }
      });
    }
    await view.webContents.debugger.sendCommand('Network.enable').catch(() => undefined);
    await view.webContents.debugger.sendCommand('Runtime.enable').catch(() => undefined);
    recordDiagnostic('debugger.attached', {});
  } catch (err) {
    recordDiagnostic('debugger.attach_failed', { error: (err as Error).message });
  }
}

async function wakeLifecycle(view: WebContentsView): Promise<void> {
  setHiddenFrameRate(view, false);
  hideWebdriver(view);
  try {
    if (view.webContents.debugger.isAttached()) {
      await view.webContents.debugger.sendCommand('Page.setWebLifecycleState', { state: 'active' }).catch(() => undefined);
    }
  } catch {
    // Best effort only.
  }
}

function installDiagnostics(view: WebContentsView): void {
  view.webContents.on('console-message', (_event, level, message, line, sourceId) => {
    recordDiagnostic('console', { level, message, line, sourceId });
  });
  view.webContents.on('did-fail-load', (_event, errorCode, errorDescription, validatedURL, isMainFrame) => {
    recordDiagnostic('did-fail-load', { errorCode, errorDescription, validatedURL, isMainFrame });
  });
  view.webContents.on('render-process-gone', (_event, details) => {
    recordDiagnostic('render-process-gone', details as unknown as Record<string, unknown>);
  });
  view.webContents.on('unresponsive', () => recordDiagnostic('unresponsive', {}));
  view.webContents.on('responsive', () => recordDiagnostic('responsive', {}));
  view.webContents.on('dom-ready', () => {
    hideWebdriver(view);
    void attachDiagnosticsDebugger(view);
  });
}

async function pageDiagnostics(window: BrowserWindow, view: WebContentsView): Promise<Record<string, unknown>> {
  let page: Record<string, unknown> = {};
  try {
    page = await view.webContents.executeJavaScript(`(() => {
      const text = document.body?.innerText || '';
      const href = location.href;
      const xHost = /(^|\\.)((x)|(twitter))\\.com$/i.test(location.hostname);
      const scripts = [...document.scripts].map((script) => script.src).filter(Boolean).slice(-40);
      const linkCount = document.querySelectorAll('a[href]').length;
      const tweetCount = document.querySelectorAll('[data-testid="tweet"], article[data-testid="tweet"]').length;
      const markers = {
        scriptLoadFailure: Boolean(document.getElementById('ScriptLoadFailure')) || text.includes('ScriptLoadFailure'),
        javascriptUnavailable: text.includes('JavaScript is not available'),
        reactRootPresent: Boolean(document.getElementById('react-root')),
        placeholderPresent: Boolean(document.getElementById('placeholder')),
        tweetCount,
        emptyAuthenticatedTimeline: xHost && !text.includes('Sign in') && !text.includes('Log in') && tweetCount === 0 && linkCount > 0,
      };
      return {
        url: href,
        title: document.title,
        readyState: document.readyState,
        userAgent: navigator.userAgent,
        webdriver: navigator.webdriver,
        textSample: text.slice(0, 2000),
        scripts,
        x: markers,
      };
    })()`, true) as Record<string, unknown>;
  } catch (err) {
    page = { error: (err as Error).message };
  }
  return {
    ok: true,
    visible: window.isVisible(),
    focused: window.isFocused(),
    bounds: window.getBounds(),
    page,
    recentEvents: diagnostics.slice(-60),
  };
}

async function repairXStorage(view: WebContentsView): Promise<Record<string, unknown>> {
  const origins = ['https://x.com', 'https://twitter.com', 'https://mobile.twitter.com'];
  const storages = ['appcache', 'filesystem', 'indexdb', 'localstorage', 'shadercache', 'websql', 'serviceworkers', 'cachestorage'] as const;
  for (const origin of origins) {
    await session.defaultSession.clearStorageData({ origin, storages } as unknown as Parameters<typeof session.defaultSession.clearStorageData>[0]).catch((err: unknown) => {
      recordDiagnostic('repair.clear_storage_failed', { origin, error: (err as Error).message });
    });
  }
  await view.webContents.loadURL('about:blank').catch((err: unknown) => {
    recordDiagnostic('repair.load_blank_failed', { error: (err as Error).message });
  });
  recordDiagnostic('repair.x_storage_cleared', { origins, storages });
  return { ok: true, origins, storages };
}

function sendJson(res: ServerResponse, status: number, body: Record<string, unknown>): void {
  const raw = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json',
    'content-length': Buffer.byteLength(raw),
  });
  res.end(raw);
}

function readBody(req: IncomingMessage, maxBytes = 64 * 1024): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    let raw = '';
    let bytes = 0;
    req.setEncoding('utf-8');
    req.on('data', (chunk: string) => {
      bytes += Buffer.byteLength(chunk);
      if (bytes > maxBytes) {
        reject(new Error('request body too large'));
        req.destroy();
        return;
      }
      raw += chunk;
    });
    req.on('end', () => {
      if (!raw.trim()) {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(raw) as Record<string, unknown>);
      } catch {
        reject(new Error('request body must be JSON'));
      }
    });
    req.on('error', reject);
  });
}

interface ImportCookie {
  name: string;
  value: string;
  domain: string;
  path?: string;
  expires?: number;
  httpOnly?: boolean;
  secure?: boolean;
  session?: boolean;
  sameSite?: 'Strict' | 'Lax' | 'None';
}

function normalizedDomain(domain: string): string {
  return domain.replace(/^\./u, '').toLowerCase();
}

function cdpSameSiteToElectron(value?: string): 'unspecified' | 'no_restriction' | 'lax' | 'strict' {
  switch (value) {
    case 'Strict': return 'strict';
    case 'Lax': return 'lax';
    case 'None': return 'no_restriction';
    default: return 'unspecified';
  }
}

function parseCookieList(value: unknown): ImportCookie[] {
  if (!Array.isArray(value)) throw new Error('cookies must be an array');
  return value.flatMap((item): ImportCookie[] => {
    if (!item || typeof item !== 'object') return [];
    const cookie = item as Record<string, unknown>;
    if (
      typeof cookie.name !== 'string' ||
      typeof cookie.value !== 'string' ||
      typeof cookie.domain !== 'string' ||
      cookie.name.length === 0 ||
      cookie.domain.length === 0
    ) {
      return [];
    }
    return [{
      name: cookie.name,
      value: cookie.value,
      domain: cookie.domain,
      path: typeof cookie.path === 'string' && cookie.path ? cookie.path : '/',
      expires: typeof cookie.expires === 'number' ? cookie.expires : undefined,
      httpOnly: Boolean(cookie.httpOnly),
      secure: Boolean(cookie.secure),
      session: Boolean(cookie.session),
      sameSite: cookie.sameSite === 'Strict' || cookie.sameSite === 'Lax' || cookie.sameSite === 'None' ? cookie.sameSite : undefined,
    }];
  });
}

function parseDomainList(value: unknown, cookies: ImportCookie[]): string[] {
  const domains = Array.isArray(value)
    ? value.filter((item): item is string => typeof item === 'string' && item.length > 0)
    : cookies.map((cookie) => cookie.domain);
  return Array.from(new Set(domains.map(normalizedDomain).filter(Boolean)));
}

async function importCookiesIntoElectronSession(body: Record<string, unknown>): Promise<Record<string, unknown>> {
  const cookies = parseCookieList(body.cookies);
  const domains = parseDomainList(body.domains, cookies);
  const cookieJar = session.defaultSession.cookies;
  let cleared = 0;
  let imported = 0;
  let failed = 0;
  const errorReasons: Record<string, number> = {};

  for (const domain of domains) {
    let existing: Cookie[] = [];
    try {
      existing = await cookieJar.get({ domain });
    } catch {
      existing = [];
    }
    for (const cookie of existing) {
      const host = normalizedDomain(cookie.domain ?? domain);
      if (!host) continue;
      const cookiePath = cookie.path ?? '/';
      const scheme = cookie.secure ? 'https' : 'http';
      try {
        await cookieJar.remove(`${scheme}://${host}${cookiePath}`, cookie.name);
        cleared++;
      } catch {
        // Best effort. A later set can still overwrite matching cookies.
      }
    }
  }

  for (const cookie of cookies) {
    const host = normalizedDomain(cookie.domain);
    const path = cookie.path || '/';
    const scheme = cookie.secure ? 'https' : 'http';
    try {
      await cookieJar.set({
        url: `${scheme}://${host}${path}`,
        name: cookie.name,
        value: cookie.value,
        domain: cookie.domain,
        path,
        secure: Boolean(cookie.secure),
        httpOnly: Boolean(cookie.httpOnly),
        sameSite: cdpSameSiteToElectron(cookie.sameSite),
        ...(cookie.session || !cookie.expires || cookie.expires <= 0 ? {} : { expirationDate: cookie.expires }),
      });
      imported++;
    } catch (err) {
      failed++;
      const reason = (err as Error).message || 'Unknown error';
      errorReasons[reason] = (errorReasons[reason] ?? 0) + 1;
    }
  }

  const cookieNames = new Set<string>();
  const domainCounts: Record<string, number> = {};
  for (const domain of domains) {
    let stored: Cookie[] = [];
    try {
      stored = await cookieJar.get({ domain });
    } catch {
      stored = [];
    }
    domainCounts[domain] = stored.length;
    for (const cookie of stored) cookieNames.add(cookie.name);
  }
  const sortedCookieNames = [...cookieNames].sort();
  const xAuthCookieNames = sortedCookieNames.filter((name) => ['auth_token', 'ct0', 'twid'].includes(name));
  return {
    ok: failed === 0,
    imported,
    failed,
    cleared,
    domains,
    errorReasons,
    verification: {
      domainCounts,
      cookieNames: sortedCookieNames,
      xAuthCookieNames,
    },
  };
}

function startControlServer(window: BrowserWindow, view: WebContentsView): http.Server | null {
  const rawPort = process.env.LAC_CONTROL_PORT;
  if (!rawPort) return null;
  const port = Number(rawPort);
  if (!Number.isInteger(port) || port < 1024 || port > 65535) {
    throw new Error(`invalid LAC_CONTROL_PORT=${rawPort}`);
  }

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', `http://127.0.0.1:${port}`);
    try {
      if (req.method === 'GET' && url.pathname === '/status') {
        sendJson(res, 200, {
          ok: true,
          visible: window.isVisible(),
          focused: window.isFocused(),
          bounds: window.getBounds(),
          url: view.webContents.getURL(),
          title: view.webContents.getTitle(),
          destroyed: view.webContents.isDestroyed(),
        });
        return;
      }
      if (req.method === 'GET' && url.pathname === '/diagnostics/page') {
        sendJson(res, 200, await pageDiagnostics(window, view));
        return;
      }

      if (req.method !== 'POST') {
        sendJson(res, 404, { ok: false, error: 'not_found' });
        return;
      }

      const body = await readBody(req, url.pathname === '/cookies/import' ? 16 * 1024 * 1024 : 64 * 1024);
      if (url.pathname === '/show') {
        if (process.platform === 'darwin') app.dock?.show();
        window.show();
        applyViewBounds(window, view);
        window.focus();
        await wakeLifecycle(view);
        sendJson(res, 200, { ok: true, visible: window.isVisible() });
        return;
      }
      if (url.pathname === '/hide') {
        setHiddenFrameRate(view, true);
        window.hide();
        if (process.platform === 'darwin') app.dock?.hide();
        sendJson(res, 200, { ok: true, visible: window.isVisible() });
        return;
      }
      if (url.pathname === '/focus') {
        if (process.platform === 'darwin') app.dock?.show();
        window.show();
        applyViewBounds(window, view);
        window.focus();
        await wakeLifecycle(view);
        sendJson(res, 200, { ok: true, focused: window.isFocused() });
        return;
      }
      if (url.pathname === '/resize') {
        const width = Number(body.width);
        const height = Number(body.height);
        if (!Number.isFinite(width) || !Number.isFinite(height) || width < 320 || height < 240) {
          sendJson(res, 400, { ok: false, error: 'width and height must be >= 320x240' });
          return;
        }
        window.setSize(Math.round(width), Math.round(height));
        applyViewBounds(window, view);
        sendJson(res, 200, { ok: true, bounds: window.getBounds() });
        return;
      }
      if (url.pathname === '/cookies/import') {
        sendJson(res, 200, await importCookiesIntoElectronSession(body));
        return;
      }
      if (url.pathname === '/repair/x') {
        sendJson(res, 200, await repairXStorage(view));
        return;
      }

      sendJson(res, 404, { ok: false, error: 'not_found' });
    } catch (err) {
      sendJson(res, 400, { ok: false, error: (err as Error).message });
    }
  });

  server.listen(port, '127.0.0.1', () => {
    console.error(`[local-agent-controller] control listening on http://127.0.0.1:${port}`);
  });
  return server;
}

async function main(): Promise<void> {
  const visible = boolEnv('LAC_VISIBLE');
  const profileDir = process.env.LAC_PROFILE_DIR;
  if (profileDir) app.setPath('userData', profileDir);
  if (process.platform === 'darwin' && !visible) app.dock?.hide();

  await app.whenReady();

  const window = new BrowserWindow({
    show: visible,
    width: 1280,
    height: 900,
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      backgroundThrottling: false,
    },
  });

  const view = new WebContentsView({
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      backgroundThrottling: false,
    },
  });
  window.on('resize', () => applyViewBounds(window, view));
  window.on('show', () => {
    applyViewBounds(window, view);
    void wakeLifecycle(view);
  });
  window.on('hide', () => setHiddenFrameRate(view, true));
  window.on('focus', () => void wakeLifecycle(view));
  window.contentView.addChildView(view);
  view.setBounds({ x: 0, y: 0, width: 1280, height: 900 });
  stripElectronUserAgent(view);
  installDiagnostics(view);
  setHiddenFrameRate(view, !visible);
  await view.webContents.loadURL('about:blank');
  const controlServer = startControlServer(window, view);

  const shutdown = (): void => {
    controlServer?.close();
    app.quit();
  };
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
}

void main().catch((err) => {
  console.error(err instanceof Error ? err.stack || err.message : String(err));
  app.exit(1);
});
