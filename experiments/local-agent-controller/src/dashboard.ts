import fs from 'node:fs';
import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import path from 'node:path';
import { controllerHome, expandConfig } from './config';
import { restartBrowserAndResyncCookies, resyncCookiesAndRestartStoppedHalted } from './controller';
import { ensureDir, httpPostJson, isCdpAlive, isControlAlive } from './processes';
import type { ExpandedConfig, InstanceSpec, InstanceState, RunRecord } from './types';

interface DashboardPaths {
  home: string;
  stateDir: string;
  logsDir: string;
  runsDir: string;
  statusPath: string;
}

function paths(): DashboardPaths {
  const home = controllerHome();
  return {
    home,
    stateDir: path.join(home, 'state'),
    logsDir: path.join(home, 'logs'),
    runsDir: path.join(home, 'runs'),
    statusPath: path.join(home, 'status.json'),
  };
}

function send(res: ServerResponse, status: number, body: string, contentType: string): void {
  res.writeHead(status, {
    'content-type': contentType,
    'content-length': Buffer.byteLength(body),
    'cache-control': 'no-store',
  });
  res.end(body);
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  send(res, status, JSON.stringify(body, null, 2), 'application/json; charset=utf-8');
}

function safeName(value: string): string {
  if (!/^[A-Za-z0-9_-]+$/u.test(value)) throw new Error('invalid instance name');
  return value;
}

function findInstance(expanded: ExpandedConfig, name: string): InstanceSpec {
  const instance = expanded.instances.find((item) => item.name === name);
  if (!instance) throw new Error(`unknown instance: ${name}`);
  return instance;
}

function readState(stateDir: string, instance: InstanceSpec): InstanceState {
  const filePath = path.join(stateDir, `${instance.name}.json`);
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf-8')) as InstanceState;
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
      updatedAt: new Date().toISOString(),
    };
  }
}

function readRuns(runsDir: string, name: string): RunRecord[] {
  const dir = path.join(runsDir, safeName(name));
  try {
    return fs.readdirSync(dir)
      .filter((entry) => entry.endsWith('.json'))
      .map((entry) => JSON.parse(fs.readFileSync(path.join(dir, entry), 'utf-8')) as RunRecord)
      .sort((a, b) => b.startedAt.localeCompare(a.startedAt));
  } catch {
    return [];
  }
}

function readStatus(configPath: string): { updatedAt: string; configPath: string; instances: InstanceState[] } {
  const expanded = expandConfig(configPath);
  const p = paths();
  const instances = expanded.instances.map((instance) => readState(p.stateDir, instance));
  return {
    updatedAt: new Date().toISOString(),
    configPath: expanded.config.configPath,
    instances,
  };
}

function tailFile(filePath: string, maxBytes: number): string {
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

function compact(value: unknown, max = 700): string {
  if (value == null) return '';
  const text = typeof value === 'string' ? value : JSON.stringify(value);
  return text.replace(/\s+/gu, ' ').trim().slice(0, max);
}

function eventTime(event: Record<string, unknown>): string {
  return typeof event.timestamp === 'number'
    ? new Date(event.timestamp).toISOString().slice(11, 19)
    : '--:--:--';
}

function driverEventSummary(event: Record<string, unknown>): string {
  const type = String(event.type ?? 'event');
  const part = event.part && typeof event.part === 'object' ? event.part as Record<string, unknown> : {};
  if (type === 'text' || type === 'reasoning') {
    return `[${eventTime(event)}] ${type}: ${compact(part.text, 1200)}`;
  }
  if (type === 'step_start') return `[${eventTime(event)}] step started`;
  if (type === 'step_finish') {
    const tokens = part.tokens && typeof part.tokens === 'object' ? part.tokens as Record<string, unknown> : {};
    return `[${eventTime(event)}] step finished: reason=${part.reason ?? 'unknown'} cost=$${Number(part.cost ?? 0).toFixed(4)} tokens=${tokens.total ?? '-'}`;
  }
  if (type === 'tool_use') {
    const state = part.state && typeof part.state === 'object' ? part.state as Record<string, unknown> : {};
    const input = state.input && typeof state.input === 'object' ? state.input as Record<string, unknown> : {};
    const label = compact(state.title ?? input.description ?? part.tool ?? 'tool', 180);
    const output = compact(state.output, 900);
    return `[${eventTime(event)}] ${part.tool ?? 'tool'} ${state.status ?? 'unknown'}: ${label}${output ? `\n  ${output}` : ''}`;
  }
  if (type === 'error') return `[${eventTime(event)}] error: ${compact(event.error ?? event, 1200)}`;
  return `[${eventTime(event)}] ${type}: ${compact(event, 1000)}`;
}

function formatDriverLog(raw: string): string {
  const lines = raw.split(/\r?\n/u);
  if (lines.length > 1 && !lines[0]?.startsWith('{')) lines.shift();
  const formatted = lines.map((line) => {
    if (!line.trim()) return '';
    if (!line.startsWith('{')) return line;
    try {
      const parsed = JSON.parse(line) as unknown;
      if (!parsed || typeof parsed !== 'object') return line;
      return driverEventSummary(parsed as Record<string, unknown>);
    } catch {
      return line;
    }
  });
  return formatted.join('\n\n').trim();
}

function logPath(logsDir: string, name: string, kind: string): string {
  if (!['driver', 'diagnostics', 'harness', 'chrome', 'cookie-sync'].includes(kind)) throw new Error('unknown log kind');
  return path.join(logsDir, `${safeName(name)}.${kind}.log`);
}

function listOutputs(instance: InstanceSpec): Array<{ name: string; path: string; size: number; mtime: string }> {
  const outputsDir = path.join(instance.runtimeDir, 'outputs');
  try {
    return fs.readdirSync(outputsDir, { withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map((entry) => {
        const filePath = path.join(outputsDir, entry.name);
        const stat = fs.statSync(filePath);
        return {
          name: entry.name,
          path: filePath,
          size: stat.size,
          mtime: stat.mtime.toISOString(),
        };
      })
      .sort((a, b) => b.mtime.localeCompare(a.mtime))
      .slice(0, 80);
  } catch {
    return [];
  }
}

function html(): string {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Local Agent Controller</title>
  <style>
    :root {
      color-scheme: light;
      --bg: #f6f7f9;
      --panel: #ffffff;
      --panel-2: #eef1f5;
      --text: #161a22;
      --muted: #5e6675;
      --line: #d8dde6;
      --ok: #13795b;
      --warn: #9a5b00;
      --bad: #b42318;
      --idle: #596579;
      --accent: #2557d6;
      --shadow: 0 1px 2px rgba(19, 24, 32, 0.08);
      font-family: Inter, ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
    }
    * { box-sizing: border-box; }
    body { margin: 0; background: var(--bg); color: var(--text); font-size: 14px; }
    button, select { font: inherit; }
    .app { min-height: 100vh; display: grid; grid-template-rows: auto 1fr; }
    .topbar {
      height: 56px; display: flex; align-items: center; justify-content: space-between;
      padding: 0 18px; border-bottom: 1px solid var(--line); background: var(--panel);
      position: sticky; top: 0; z-index: 2;
    }
    .brand { display: flex; align-items: center; gap: 12px; min-width: 0; }
    .brand h1 { margin: 0; font-size: 15px; font-weight: 700; letter-spacing: 0; }
    .brand span { color: var(--muted); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; max-width: 58vw; }
    .toolbar { display: flex; align-items: center; gap: 8px; }
    .btn {
      border: 1px solid var(--line); background: var(--panel); color: var(--text);
      min-height: 32px; padding: 0 10px; border-radius: 7px; cursor: pointer;
    }
    .btn:hover { border-color: #b9c1cf; background: #fafbfc; }
    .btn:disabled { opacity: 0.55; cursor: not-allowed; }
    .btn.primary { background: var(--accent); border-color: var(--accent); color: #fff; }
    .btn.danger { color: var(--bad); }
    .toggle { display: inline-flex; align-items: center; gap: 6px; color: var(--muted); }
    .main { display: grid; grid-template-columns: minmax(520px, 1.15fr) minmax(420px, 0.85fr); gap: 14px; padding: 14px; }
    .section { min-width: 0; }
    .summary { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 10px; margin-bottom: 12px; }
    .metric { background: var(--panel); border: 1px solid var(--line); border-radius: 8px; padding: 12px; box-shadow: var(--shadow); }
    .metric .label { color: var(--muted); font-size: 12px; }
    .metric .value { margin-top: 4px; font-size: 22px; font-weight: 750; letter-spacing: 0; }
    .panel { background: var(--panel); border: 1px solid var(--line); border-radius: 8px; box-shadow: var(--shadow); min-width: 0; }
    .panel-header { display: flex; align-items: center; justify-content: space-between; gap: 10px; padding: 11px 12px; border-bottom: 1px solid var(--line); }
    .panel-title { font-weight: 700; }
    .table-wrap { overflow: auto; }
    table { width: 100%; border-collapse: collapse; table-layout: fixed; }
    th, td { text-align: left; padding: 9px 10px; border-bottom: 1px solid #edf0f4; vertical-align: middle; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    th { color: var(--muted); font-size: 12px; font-weight: 650; background: #fafbfc; position: sticky; top: 0; }
    tr { cursor: pointer; }
    tr:hover td { background: #fafbff; }
    tr.selected td { background: #eef4ff; }
    .name { font-weight: 650; }
    .pill { display: inline-flex; align-items: center; height: 22px; padding: 0 8px; border-radius: 999px; font-size: 12px; font-weight: 650; background: var(--panel-2); color: var(--idle); }
    .pill.running, .pill.completed, .pill.alive { color: var(--ok); background: #e8f5ef; }
    .pill.backing_off, .pill.stalled, .pill.starting, .pill.infra_blocked { color: var(--warn); background: #fff5df; }
    .pill.needs_human, .pill.halted, .pill.failed { color: var(--bad); background: #fdeceb; }
    .detail { display: grid; gap: 12px; }
    .kv { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 8px; padding: 12px; }
    .kv div { min-width: 0; }
    .kv .k { color: var(--muted); font-size: 12px; margin-bottom: 3px; }
    .kv .v { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .tabs { display: flex; gap: 6px; }
    .tab { border: 1px solid var(--line); background: var(--panel); border-radius: 7px; min-height: 30px; padding: 0 10px; cursor: pointer; color: var(--muted); }
    .tab.active { color: #fff; border-color: var(--text); background: var(--text); }
    pre.log {
      margin: 0; padding: 12px; height: 360px; overflow: auto; background: #101318; color: #e5e9f0;
      border-radius: 0 0 8px 8px; font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
      font-size: 12px; line-height: 1.45; white-space: pre-wrap; overflow-wrap: anywhere;
    }
    .outputs { max-height: 220px; overflow: auto; }
    .output-row { display: grid; grid-template-columns: 1fr auto; gap: 10px; padding: 8px 12px; border-bottom: 1px solid #edf0f4; }
    .output-row a { color: var(--accent); text-decoration: none; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .runs { max-height: 220px; overflow: auto; }
    .run-row { display: grid; grid-template-columns: 1fr 84px 76px 76px; gap: 10px; padding: 8px 12px; border-bottom: 1px solid #edf0f4; align-items: center; }
    .run-row .id { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: 12px; }
    .muted { color: var(--muted); }
    .action-status { max-width: 560px; overflow-wrap: anywhere; color: var(--muted); font-size: 12px; line-height: 1.35; }
    .error { color: var(--bad); overflow-wrap: anywhere; }
    @media (max-width: 980px) {
      .main { grid-template-columns: 1fr; }
      .summary { grid-template-columns: repeat(2, minmax(0, 1fr)); }
      .brand span { display: none; }
    }
  </style>
</head>
<body>
  <div class="app">
    <header class="topbar">
      <div class="brand">
        <h1>Local Agent Controller</h1>
        <span id="configPath"></span>
      </div>
      <div class="toolbar">
        <span id="bulkActionStatus" class="action-status"></span>
        <button id="bulkCookieRestartBtn" class="btn primary">Sync Cookies & Restart</button>
        <label class="toggle"><input id="autoRefresh" type="checkbox" checked /> live</label>
        <button id="refreshBtn" class="btn">Refresh</button>
      </div>
    </header>
    <main class="main">
      <section class="section">
        <div class="summary">
          <div class="metric"><div class="label">Running</div><div class="value" id="metricRunning">0</div></div>
          <div class="metric"><div class="label">Attention</div><div class="value" id="metricAttention">0</div></div>
          <div class="metric"><div class="label">Total Cost</div><div class="value" id="metricCost">$0.000</div></div>
          <div class="metric"><div class="label">Recent Events</div><div class="value" id="metricEvents">0</div></div>
        </div>
        <div class="panel">
          <div class="panel-header">
            <div class="panel-title">Agents</div>
            <div class="muted" id="updatedAt"></div>
          </div>
          <div class="table-wrap">
            <table>
              <thead>
                <tr>
                  <th style="width: 25%">Name</th>
                  <th style="width: 12%">Status</th>
                  <th style="width: 11%">Browser</th>
                  <th style="width: 11%">Age</th>
                  <th style="width: 10%">Task Cost</th>
                  <th style="width: 9%">Runs</th>
                  <th style="width: 11%">Cookies</th>
                  <th style="width: 11%">Error</th>
                </tr>
              </thead>
              <tbody id="agentRows"></tbody>
            </table>
          </div>
        </div>
      </section>
      <section class="section detail">
        <div class="panel">
          <div class="panel-header">
            <div class="panel-title" id="detailTitle">Select an agent</div>
            <div class="toolbar">
              <button id="restartBrowserCookiesBtn" class="btn primary">Restart Browser + Cookies</button>
              <button id="peekBtn" class="btn">Peek</button>
              <button id="hideBtn" class="btn">Hide</button>
            </div>
          </div>
          <div class="kv" id="detailKv"></div>
        </div>
        <div class="panel">
          <div class="panel-header">
            <div class="tabs" id="logTabs"></div>
            <button id="copyLogBtn" class="btn">Copy Log</button>
          </div>
          <pre class="log" id="logText">No agent selected.</pre>
        </div>
        <div class="panel">
          <div class="panel-header"><div class="panel-title">Outputs</div></div>
          <div class="outputs" id="outputs"></div>
        </div>
        <div class="panel">
          <div class="panel-header"><div class="panel-title">Run History</div></div>
          <div class="runs" id="runs"></div>
        </div>
      </section>
    </main>
  </div>
  <script>
    const state = { status: null, selected: null, logKind: 'driver', timer: null };
    const logKinds = ['driver', 'diagnostics', 'harness', 'cookie-sync', 'chrome'];
    const $ = (id) => document.getElementById(id);
    const fmtAge = (iso) => {
      if (!iso) return '-';
      const s = Math.max(0, Math.round((Date.now() - Date.parse(iso)) / 1000));
      if (s < 60) return s + 's';
      const m = Math.floor(s / 60);
      if (m < 60) return m + 'm';
      return Math.floor(m / 60) + 'h';
    };
    const lastAt = (i) => i.lastDriverEventAt || i.lastDriverLogAt || i.updatedAt;
    const money = (n) => '$' + Number(n || 0).toFixed(3);
    const esc = (v) => String(v == null ? '' : v).replace(/[&<>"']/g, (c) => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
    const attentionStatuses = new Set(['needs_human', 'halted', 'failed', 'stalled', 'backing_off', 'infra_blocked']);

    async function api(path, opts) {
      const res = await fetch(path, opts);
      if (!res.ok) throw new Error(await res.text());
      return res.headers.get('content-type')?.includes('application/json') ? res.json() : res.text();
    }

    function renderStatus() {
      const data = state.status;
      if (!data) return;
      $('configPath').textContent = data.configPath;
      $('updatedAt').textContent = 'updated ' + new Date(data.updatedAt).toLocaleTimeString();
      const instances = data.instances || [];
      $('metricRunning').textContent = instances.filter((i) => i.status === 'running').length;
      $('metricAttention').textContent = instances.filter((i) => attentionStatuses.has(i.status)).length;
      $('metricCost').textContent = money(instances.reduce((sum, i) => sum + Number(i.totalCostUsd || 0), 0));
      $('metricEvents').textContent = instances.reduce((sum, i) => sum + Number(i.driverEventCount || 0), 0);
      if (!state.selected && instances[0]) state.selected = instances[0].name;
      $('agentRows').innerHTML = instances.map((i) => {
        const selected = i.name === state.selected ? ' selected' : '';
        const cookies = i.lastCookieSyncImported ? i.lastCookieSyncImported + ' synced' : '-';
        const browser = i.browserStatus || (i.cdpAlive || i.controlAlive ? 'alive' : '-');
        return '<tr class="' + selected + '" data-name="' + esc(i.name) + '">' +
          '<td class="name">' + esc(i.name) + '</td>' +
          '<td><span class="pill ' + esc(i.status) + '">' + esc(i.status) + '</span></td>' +
          '<td><span class="pill ' + esc(browser) + '">' + esc(browser) + '</span></td>' +
          '<td>' + fmtAge(lastAt(i)) + '</td>' +
          '<td>' + money(i.totalCostUsd) + '</td>' +
          '<td>' + esc(i.runCount || 0) + '</td>' +
          '<td>' + esc(cookies) + '</td>' +
          '<td class="' + (i.lastError ? 'error' : 'muted') + '">' + esc(i.lastError || '') + '</td>' +
        '</tr>';
      }).join('');
      document.querySelectorAll('#agentRows tr').forEach((row) => {
        row.addEventListener('click', () => {
          state.selected = row.dataset.name;
          renderStatus();
          void refreshDetail();
        });
      });
      renderDetail();
    }

    function renderDetail() {
      const i = state.status?.instances?.find((item) => item.name === state.selected);
      if (!i) return;
      $('detailTitle').textContent = i.name;
      const pairs = [
        ['Status', i.status],
        ['Browser alive', i.browserStatus || '-'],
        ['CDP alive', i.cdpAlive ? 'yes' : 'no'],
        ['Control alive', i.controlAlive ? 'yes' : 'no'],
        ['Last progress', fmtAge(lastAt(i)) + ' ago'],
        ['Driver PID', i.driverPid || '-'],
        ['Browser PID', i.chromePid || '-'],
        ['CDP', i.cdpUrl],
        ['Control', i.controlUrl || '-'],
        ['Task Cost', money(i.totalCostUsd) + (i.maxCostUsd ? ' / ' + money(i.maxCostUsd) : '')],
        ['Current Run Cost', money(i.currentRunCostUsd)],
        ['Runs', (i.runCount || 0) + ' total / ' + (i.restartCount || 0) + ' restarts'],
        ['Current Run', i.currentRunId || '-'],
        ['Terminal', i.terminalResult ? i.terminalResult.status + ' / ' + i.terminalResult.reason : '-'],
        ['Terminal Summary', i.terminalResult?.summary || '-'],
        ['Human Action', i.terminalResult?.needsHumanAction || '-'],
        ['Controller Hold', i.controllerHoldReason || '-'],
        ['Hold Summary', i.controllerHoldSummary || '-'],
        ['Hold Action', i.controllerHoldAction || '-'],
        ['Last render failure', i.lastRenderFailure || '-'],
        ['Render repair attempts', i.renderFailureRecoveryAttempts || 0],
        ['Tokens', (i.inputTokens || 0) + ' in / ' + (i.outputTokens || 0) + ' out'],
        ['Cookie sync', i.lastCookieSyncAt ? fmtAge(i.lastCookieSyncAt) + ' ago, ' + (i.lastCookieSyncImported || 0) + ' imported' : '-'],
        ['Cookie names', (i.lastCookieSyncCookieNames || []).join(', ') || '-'],
        ['X auth cookies', (i.lastCookieSyncXAuthCookies || []).join(', ') || '-'],
        ['Profile', i.profileDir],
      ];
      $('detailKv').innerHTML = pairs.map(([k, v]) => '<div><div class="k">' + esc(k) + '</div><div class="v" title="' + esc(v) + '">' + esc(v) + '</div></div>').join('');
    }

    function renderTabs() {
      $('logTabs').innerHTML = logKinds.map((kind) => '<button class="tab ' + (kind === state.logKind ? 'active' : '') + '" data-kind="' + kind + '">' + kind + '</button>').join('');
      document.querySelectorAll('#logTabs .tab').forEach((tab) => {
        tab.addEventListener('click', () => {
          state.logKind = tab.dataset.kind;
          renderTabs();
          void refreshLog();
        });
      });
    }

    async function refreshStatus() {
      state.status = await api('/api/status');
      renderStatus();
    }

    async function refreshLog() {
      if (!state.selected) return;
      try {
      const format = state.logKind === 'driver' ? '&format=pretty' : '';
      const text = await api('/api/instances/' + encodeURIComponent(state.selected) + '/log?kind=' + encodeURIComponent(state.logKind) + format);
        $('logText').textContent = text || 'Log is empty.';
      } catch (err) {
        $('logText').textContent = String(err.message || err);
      }
    }

    async function refreshOutputs() {
      if (!state.selected) return;
      try {
        const data = await api('/api/instances/' + encodeURIComponent(state.selected) + '/outputs');
        $('outputs').innerHTML = data.outputs.length ? data.outputs.map((item) =>
          '<div class="output-row"><a title="' + esc(item.path) + '" href="/api/file?path=' + encodeURIComponent(item.path) + '" target="_blank">' + esc(item.name) + '</a><span class="muted">' + Math.round(item.size / 1024) + ' KB</span></div>'
        ).join('') : '<div class="output-row"><span class="muted">No outputs yet.</span><span></span></div>';
      } catch (err) {
        $('outputs').innerHTML = '<div class="output-row"><span class="error">' + esc(err.message || err) + '</span><span></span></div>';
      }
    }

    async function refreshRuns() {
      if (!state.selected) return;
      try {
        const data = await api('/api/instances/' + encodeURIComponent(state.selected) + '/runs');
        $('runs').innerHTML = data.runs.length ? data.runs.map((run) => {
          const cost = money(run.telemetry?.totalCostUsd || 0);
          const steps = run.telemetry?.driverStepCount || 0;
          const reason = run.exitReason || run.lastError || '';
          return '<div class="run-row">' +
            '<div class="id" title="' + esc(run.runId) + '">' + esc(run.runId) + '</div>' +
            '<span class="pill ' + esc(run.status) + '">' + esc(run.status) + '</span>' +
            '<span>' + cost + '</span>' +
            '<span title="' + esc(reason) + '">' + esc(steps) + ' steps</span>' +
          '</div>';
        }).join('') : '<div class="output-row"><span class="muted">No runs yet.</span><span></span></div>';
      } catch (err) {
        $('runs').innerHTML = '<div class="output-row"><span class="error">' + esc(err.message || err) + '</span><span></span></div>';
      }
    }

    async function refreshDetail() {
      await Promise.all([refreshLog(), refreshOutputs(), refreshRuns()]);
    }

    async function refreshAll() {
      await refreshStatus();
      await refreshDetail();
    }

    async function action(name) {
      if (!state.selected) return;
      try {
        await api('/api/instances/' + encodeURIComponent(state.selected) + '/' + name, { method: 'POST' });
        $('bulkActionStatus').textContent = name + ' ok';
      } catch (err) {
        const message = String(err.message || err);
        $('bulkActionStatus').textContent = message;
        $('bulkActionStatus').title = message;
      }
      await refreshStatus();
    }

    async function restartSelectedBrowserCookies() {
      if (!state.selected) return;
      const btn = $('restartBrowserCookiesBtn');
      btn.disabled = true;
      $('bulkActionStatus').textContent = 'restarting ' + state.selected + '...';
      try {
        const result = await api('/api/instances/' + encodeURIComponent(state.selected) + '/restart-browser-cookies', { method: 'POST' });
        const item = result.result || {};
        const message = item.status + ': ' + (item.cookieSync || 'not_configured') + (item.imported ? ', ' + item.imported + ' cookies' : '') + (item.error ? ', ' + item.error : '');
        $('bulkActionStatus').textContent = message;
        $('bulkActionStatus').title = message;
        await refreshAll();
      } catch (err) {
        const message = String(err.message || err);
        $('bulkActionStatus').textContent = message;
        $('bulkActionStatus').title = message;
      } finally {
        btn.disabled = false;
      }
    }

    async function bulkCookieRestart() {
      const btn = $('bulkCookieRestartBtn');
      btn.disabled = true;
      $('bulkActionStatus').textContent = 'syncing cookies...';
      try {
        const result = await api('/api/actions/resync-cookies-restart', { method: 'POST' });
        const results = result.results || [];
        const queued = results.filter((item) => item.status === 'restart_queued').length;
        const failures = results.filter((item) => item.status === 'failed');
        const failed = failures.length;
        const synced = results.filter((item) => item.cookieSync === 'synced').reduce((sum, item) => sum + Number(item.imported || 0), 0);
        const failureText = failures.map((item) => item.name + ': ' + (item.error || 'unknown error')).join('; ');
        const message = queued + ' queued, ' + synced + ' cookies' + (failed ? ', ' + failed + ' failed: ' + failureText : '');
        $('bulkActionStatus').textContent = message;
        $('bulkActionStatus').title = message;
        await refreshAll();
      } catch (err) {
        const message = String(err.message || err);
        $('bulkActionStatus').textContent = message;
        $('bulkActionStatus').title = message;
      } finally {
        btn.disabled = false;
      }
    }

    $('refreshBtn').addEventListener('click', () => void refreshAll());
    $('bulkCookieRestartBtn').addEventListener('click', () => void bulkCookieRestart());
    $('restartBrowserCookiesBtn').addEventListener('click', () => void restartSelectedBrowserCookies());
    $('peekBtn').addEventListener('click', () => void action('peek'));
    $('hideBtn').addEventListener('click', () => void action('hide'));
    $('copyLogBtn').addEventListener('click', async () => {
      await navigator.clipboard.writeText($('logText').textContent || '');
    });
    $('autoRefresh').addEventListener('change', () => {
      if (state.timer) clearInterval(state.timer);
      state.timer = $('autoRefresh').checked ? setInterval(() => void refreshAll(), 3000) : null;
    });
    renderTabs();
    state.timer = setInterval(() => void refreshAll(), 3000);
    void refreshAll();
  </script>
</body>
</html>`;
}

function parsePort(raw: string | undefined): number {
  const port = raw == null ? 19777 : Number(raw);
  if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error('--port must be an integer between 1024 and 65535');
  return port;
}

export async function serveDashboard(configPath: string, rawPort?: string): Promise<void> {
  const port = parsePort(rawPort);
  const expanded = expandConfig(configPath);
  const p = paths();
  ensureDir(p.home);
  ensureDir(p.logsDir);

  const server = http.createServer(async (req: IncomingMessage, res: ServerResponse) => {
    const url = new URL(req.url ?? '/', `http://127.0.0.1:${port}`);
    try {
      if (req.method === 'GET' && url.pathname === '/') {
        send(res, 200, html(), 'text/html; charset=utf-8');
        return;
      }
      if (req.method === 'GET' && url.pathname === '/api/status') {
        sendJson(res, 200, readStatus(configPath));
        return;
      }
      if (req.method === 'POST' && url.pathname === '/api/actions/resync-cookies-restart') {
        sendJson(res, 200, await resyncCookiesAndRestartStoppedHalted(configPath));
        return;
      }
      const instanceMatch = url.pathname.match(/^\/api\/instances\/([^/]+)\/([^/]+)$/u);
      if (instanceMatch) {
        const name = safeName(decodeURIComponent(instanceMatch[1]));
        const actionName = instanceMatch[2];
        const instance = findInstance(expanded, name);
        if (req.method === 'GET' && actionName === 'log') {
          const kind = url.searchParams.get('kind') ?? 'driver';
          const bytes = Math.min(1024 * 1024, Math.max(4096, Number(url.searchParams.get('bytes') ?? 96 * 1024)));
          const filePath = logPath(p.logsDir, name, kind);
          const raw = fs.existsSync(filePath) ? tailFile(filePath, bytes) : '';
          const text = kind === 'driver' && url.searchParams.get('format') !== 'raw' ? formatDriverLog(raw) : raw;
          send(res, 200, text, 'text/plain; charset=utf-8');
          return;
        }
        if (req.method === 'GET' && actionName === 'outputs') {
          sendJson(res, 200, { outputs: listOutputs(instance) });
          return;
        }
        if (req.method === 'GET' && actionName === 'runs') {
          sendJson(res, 200, { runs: readRuns(p.runsDir, name) });
          return;
        }
        if (req.method === 'POST' && (actionName === 'peek' || actionName === 'hide')) {
          if (!instance.controlUrl) throw new Error(`${instance.name} has no control URL`);
          const controlAlive = await isControlAlive(instance);
          const cdpAlive = await isCdpAlive(instance.port);
          if (!controlAlive) {
            throw new Error(`${instance.name} browser host control port is not reachable at ${instance.controlUrl}; CDP ${cdpAlive ? 'is' : 'is not'} reachable at ${instance.cdpUrl}. Use Restart Browser + Cookies.`);
          }
          const result = await httpPostJson(`${instance.controlUrl}/${actionName === 'peek' ? 'focus' : 'hide'}`);
          sendJson(res, 200, { ok: true, result });
          return;
        }
        if (req.method === 'POST' && actionName === 'restart-browser-cookies') {
          sendJson(res, 200, await restartBrowserAndResyncCookies(configPath, name));
          return;
        }
      }
      if (req.method === 'GET' && url.pathname === '/api/file') {
        const rawPath = url.searchParams.get('path');
        if (!rawPath) throw new Error('missing path');
        const filePath = path.resolve(rawPath);
        const allowedRoots = expanded.instances.map((instance) => path.resolve(instance.runtimeDir, 'outputs'));
        if (!allowedRoots.some((root) => filePath === root || filePath.startsWith(`${root}${path.sep}`))) {
          throw new Error('file is outside controller outputs');
        }
        if (!fs.existsSync(filePath)) throw new Error('file not found');
        res.writeHead(200, { 'content-type': 'application/octet-stream', 'cache-control': 'no-store' });
        fs.createReadStream(filePath).pipe(res);
        return;
      }
      sendJson(res, 404, { error: 'not_found' });
    } catch (err) {
      sendJson(res, 400, { error: (err as Error).message });
    }
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', resolve);
  });
  console.log(`dashboard: http://127.0.0.1:${port}`);
}
