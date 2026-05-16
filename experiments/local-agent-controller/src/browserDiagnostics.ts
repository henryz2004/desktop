import type { InstanceSpec, InstanceState, TerminalResult } from './types';

export type RenderFailureKind =
  | 'script_load_failure'
  | 'javascript_unavailable'
  | 'empty_x_timeline'
  | 'chunk_load_failure'
  | 'renderer_gone'
  | 'browser_render_blocked';

export interface RenderFailure {
  kind: RenderFailureKind;
  reason: string;
}

const X_DOMAINS = ['x.com', 'twitter.com'];

function compactReason(text: string): string {
  return text.replace(/\s+/gu, ' ').trim().slice(0, 500);
}

export function instanceTargetsX(instance: InstanceSpec): boolean {
  const domains = instance.health?.cookieSync?.domains ?? [];
  return domains.some((domain) => {
    const normalized = domain.replace(/^\./u, '').toLowerCase();
    return X_DOMAINS.some((xDomain) => normalized === xDomain || normalized.endsWith(`.${xDomain}`));
  });
}

export function classifyRenderFailureFromText(raw: string): RenderFailure | undefined {
  const text = raw.toLowerCase();
  if (!text) return undefined;
  if (text.includes('scriptloadfailure') || text.includes('script load failure')) {
    return { kind: 'script_load_failure', reason: compactReason(raw) };
  }
  if (text.includes('javascript is not available') || text.includes('javascript unavailable')) {
    return { kind: 'javascript_unavailable', reason: compactReason(raw) };
  }
  if (
    text.includes('chunkloaderror') ||
    text.includes('loading chunk') ||
    text.includes('failed to load resource') && text.includes('/responsive-web/client-web') ||
    text.includes('net::err') && text.includes('client-web')
  ) {
    return { kind: 'chunk_load_failure', reason: compactReason(raw) };
  }
  if (
    text.includes('render process gone') ||
    text.includes('render-process-gone') ||
    text.includes('renderer crash') ||
    text.includes('renderer crashed')
  ) {
    return { kind: 'renderer_gone', reason: compactReason(raw) };
  }
  if (
    text.includes('empty tweet') ||
    text.includes('empty timeline') ||
    text.includes('tweet count stays at 0') ||
    text.includes('no tweets loaded') ||
    text.includes('x_browser_not_loading_tweets')
  ) {
    return { kind: 'empty_x_timeline', reason: compactReason(raw) };
  }
  if (
    text.includes('browser_render_blocked') ||
    text.includes('browser_react_rendering_failure') ||
    text.includes('x render') && text.includes('blocked')
  ) {
    return { kind: 'browser_render_blocked', reason: compactReason(raw) };
  }
  return undefined;
}

export function classifyRenderFailureFromTerminal(terminal?: TerminalResult): RenderFailure | undefined {
  if (!terminal || terminal.status !== 'halted') return undefined;
  return classifyRenderFailureFromText([
    terminal.reason,
    terminal.summary,
    terminal.needsHumanAction ?? '',
  ].join('\n'));
}

export function classifyRenderFailureFromDiagnostics(diagnostics: unknown): RenderFailure | undefined {
  if (!diagnostics || typeof diagnostics !== 'object') return undefined;
  const record = diagnostics as Record<string, unknown>;
  const page = record.page && typeof record.page === 'object' ? record.page as Record<string, unknown> : {};
  const url = typeof page.url === 'string' ? page.url : '';
  const isXUrl = /^https?:\/\/([^/]+\.)?(x|twitter)\.com(\/|$)/iu.test(url);
  const x = page.x && typeof page.x === 'object' ? page.x as Record<string, unknown> : {};
  if (x.scriptLoadFailure === true) return { kind: 'script_load_failure', reason: `X page reported ScriptLoadFailure at ${url}` };
  if (x.javascriptUnavailable === true) return { kind: 'javascript_unavailable', reason: `X page reported JavaScript unavailable at ${url}` };
  const textFailure = classifyRenderFailureFromText([
    typeof page.title === 'string' ? page.title : '',
    typeof page.textSample === 'string' ? page.textSample : '',
  ].join('\n'));
  if (textFailure) return textFailure;
  if (!isXUrl) return undefined;
  const recentEvents = Array.isArray(record.recentEvents) ? record.recentEvents : [];
  for (const event of recentEvents.slice(-20)) {
    const failure = classifyRenderFailureFromText(JSON.stringify(event));
    if (failure) return failure;
  }
  return undefined;
}

export function mergeBrowserHealthState(
  state: InstanceState,
  health: {
    browserPid?: number;
    cdpAlive: boolean;
    controlAlive: boolean;
    status?: 'alive' | 'missing' | 'starting' | 'stopped';
    checkedAt: string;
  },
): InstanceState {
  const browserAlive = health.cdpAlive || health.controlAlive || Boolean(health.browserPid);
  return {
    ...state,
    chromePid: browserAlive ? health.browserPid : undefined,
    browserStatus: health.status ?? (browserAlive ? 'alive' : 'missing'),
    cdpAlive: health.cdpAlive,
    controlAlive: health.controlAlive,
    lastBrowserHealthAt: health.checkedAt,
  };
}
