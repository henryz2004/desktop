import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { expandConfig, hashText, loadControllerConfig } from '../../../experiments/local-agent-controller/src/config';
import {
  isBudgetExhausted,
  isHardModelHalt,
  resyncCookiesAndRestartStoppedHalted,
  terminalTaskCanAutoRerun,
} from '../../../experiments/local-agent-controller/src/controller';
import { browserHarnessJsCommand, buildDriverLaunch, prepareHarnessWorkspace, redactEnv, refreshHarnessWorkspace } from '../../../experiments/local-agent-controller/src/drivers';
import { classifyProviderIssueFromText, detectProviderIssue, parseDriverLog } from '../../../experiments/local-agent-controller/src/driverMonitor';
import { aggregateTask, writeRun } from '../../../experiments/local-agent-controller/src/ledger';
import { classifyRenderFailureFromDiagnostics, classifyRenderFailureFromText, mergeBrowserHealthState } from '../../../experiments/local-agent-controller/src/browserDiagnostics';
import type { RunRecord, TaskLedger } from '../../../experiments/local-agent-controller/src/types';

function tempDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'local-agent-controller-test-'));
}

function writeConfig(dir: string, body: string): string {
  const file = path.join(dir, 'controller.yaml');
  fs.writeFileSync(file, body, 'utf-8');
  return file;
}

let previousControllerHome: string | undefined;
let activeControllerHome: string;

beforeEach(() => {
  previousControllerHome = process.env.BROWSER_USE_CONTROLLER_HOME;
  activeControllerHome = tempDir();
  process.env.BROWSER_USE_CONTROLLER_HOME = activeControllerHome;
});

afterEach(() => {
  if (previousControllerHome === undefined) {
    delete process.env.BROWSER_USE_CONTROLLER_HOME;
  } else {
    process.env.BROWSER_USE_CONTROLLER_HOME = previousControllerHome;
  }
  fs.rmSync(activeControllerHome, { recursive: true, force: true });
});

describe('local agent controller config', () => {
  it('expands replicas into stable isolated instances', () => {
    const dir = tempDir();
    const configPath = writeConfig(dir, `
agentSets:
  - name: reddit-monitor
    replicas: 2
    goal:
      file: ./goal.md
      reload: on-change
    driver:
      type: codex
      model: gpt-5.2
      cwd: .
      maxCostUsd: 1.25
      env:
        SAFE_FLAG: 1
    browser:
      basePort: 19442
      profileRoot: ./profiles
`);
    fs.writeFileSync(path.join(dir, 'goal.md'), 'watch reddit', 'utf-8');
    const expanded = expandConfig(configPath);
    expect(expanded.instances.map((instance) => instance.name)).toEqual(['reddit-monitor-0', 'reddit-monitor-1']);
    expect(expanded.instances.map((instance) => instance.port)).toEqual([19442, 19443]);
    expect(expanded.instances.map((instance) => instance.controlPort)).toEqual([20442, 20443]);
    expect(expanded.instances[0].cdpUrl).toBe('http://127.0.0.1:19442');
    expect(expanded.instances[0].controlUrl).toBe('http://127.0.0.1:20442');
    expect(expanded.instances[0].profileDir).toBe(path.join(dir, 'profiles', 'reddit-monitor-0'));
    expect(expanded.instances[0].harnessDir).toContain(path.join('harness', 'sets', 'reddit-monitor'));
    expect(expanded.instances[0].harnessDir).toContain(activeControllerHome);
    expect(expanded.instances[0].agentWorkspaceDir).toBe(path.join(expanded.instances[0].harnessDir, 'agent-workspace'));
    expect(expanded.instances[0].browser.provider).toBe('electron');
    expect(expanded.instances[0].browser.visible).toBe(false);
    expect(expanded.instances[0].driver.progressTimeoutSeconds).toBe(600);
    expect(expanded.instances[0].driver.maxCostUsd).toBe(1.25);
    expect(expanded.instances[0].goal.file).toBe(path.join(dir, 'goal.md'));
    expect(expanded.instances[0].driver.cwd).toBe(dir);
  });

  it('parses bounded Chrome cookie sync recovery config', () => {
    const dir = tempDir();
    const configPath = writeConfig(dir, `
agentSets:
  - name: reddit-monitor
    goal: { text: hi }
    driver: { type: codex }
    browser: { basePort: 19442, profileRoot: ./profiles }
    health:
      cookieSync:
        profileId: google-chrome:Default
        domains: [reddit.com]
        maxAttempts: 2
        cooldownSeconds: 60
`);
    const instance = expandConfig(configPath).instances[0];
    expect(instance.health?.cookieSync).toEqual({
      enabled: true,
      profileId: 'google-chrome:Default',
      domains: ['reddit.com'],
      maxAttempts: 2,
      cooldownSeconds: 60,
    });
  });

  it('rejects missing or ambiguous goals', () => {
    const dir = tempDir();
    const missing = writeConfig(dir, `
agentSets:
  - name: bad
    driver: { type: codex }
    browser: { basePort: 19442, profileRoot: ./profiles }
    goal: {}
`);
    expect(() => loadControllerConfig(missing)).toThrow(/exactly one/);

    const both = writeConfig(dir, `
agentSets:
  - name: bad
    driver: { type: codex }
    browser: { basePort: 19442, profileRoot: ./profiles }
    goal:
      text: hi
      file: ./goal.md
`);
    expect(() => loadControllerConfig(both)).toThrow(/exactly one/);
  });

  it('rejects protected and duplicate ports', () => {
    const dir = tempDir();
    const protectedPort = writeConfig(dir, `
agentSets:
  - name: bad
    goal: { text: hi }
    driver: { type: codex }
    browser: { basePort: 9222, profileRoot: ./profiles }
`);
    expect(() => expandConfig(protectedPort)).toThrow(/9222/);

    const duplicate = writeConfig(dir, `
agentSets:
  - name: a
    replicas: 2
    goal: { text: hi }
    driver: { type: codex }
    browser: { basePort: 19442, profileRoot: ./profiles }
  - name: b
    replicas: 1
    goal: { text: hi }
    driver: { type: codex }
    browser: { basePort: 19443, profileRoot: ./profiles }
`);
    expect(() => expandConfig(duplicate)).toThrow(/duplicate port 19443/);

    const duplicateControl = writeConfig(dir, `
agentSets:
  - name: a
    goal: { text: hi }
    driver: { type: codex }
    browser: { basePort: 19442, controlBasePort: 20442, profileRoot: ./profiles }
  - name: b
    goal: { text: hi }
    driver: { type: codex }
    browser: { basePort: 20442, profileRoot: ./profiles }
`);
    expect(() => expandConfig(duplicateControl)).toThrow(/duplicate port 20442/);
  });

  it('requires command for command-based drivers', () => {
    const dir = tempDir();
    const configPath = writeConfig(dir, `
agentSets:
  - name: kimi-agent
    goal: { text: hi }
    driver: { type: kimi }
    browser: { basePort: 19442, profileRoot: ./profiles }
`);
    expect(() => loadControllerConfig(configPath)).toThrow(/driver.command is required/);
  });

  it('validates driver progress timeout', () => {
    const dir = tempDir();
    const configPath = writeConfig(dir, `
agentSets:
  - name: bad-timeout
    goal: { text: hi }
    driver:
      type: codex
      progressTimeoutSeconds: 10
    browser: { basePort: 19442, profileRoot: ./profiles }
`);
    expect(() => loadControllerConfig(configPath)).toThrow(/progressTimeoutSeconds must be >= 30/);
  });

  it('validates driver cost budget', () => {
    const dir = tempDir();
    const configPath = writeConfig(dir, `
agentSets:
  - name: bad-budget
    goal: { text: hi }
    driver:
      type: codex
      maxCostUsd: 0
    browser: { basePort: 19442, profileRoot: ./profiles }
`);
    expect(() => loadControllerConfig(configPath)).toThrow(/maxCostUsd must be > 0/);
  });
});

describe('local agent controller drivers', () => {
  it('builds codex command with explicit browser env', () => {
    const dir = tempDir();
    const configPath = writeConfig(dir, `
agentSets:
  - name: codex-agent
    goal: { text: "do it" }
    driver:
      type: codex
      model: gpt-5.2
    browser: { basePort: 19442, profileRoot: ./profiles }
`);
    const instance = expandConfig(configPath).instances[0];
    const launch = buildDriverLaunch(instance, 'do it', 'target-123');
    expect(launch.command).toBe('codex');
    expect(launch.args).toContain('--model');
    expect(launch.args).toContain('gpt-5.2');
    expect(launch.cwd).toBe(instance.harnessDir);
    expect(launch.env.BU_NAME).toBe('codex-agent-0');
    expect(launch.env.BU_CDP_URL).toBe('http://127.0.0.1:19442');
    expect(launch.env.BU_CDP_PORT).toBe('19442');
    expect(launch.env.BU_TARGET_ID).toBe('target-123');
    expect(launch.env.BH_HARNESS_DIR).toBe(instance.harnessDir);
    expect(launch.env.BH_AGENT_WORKSPACE_DIR).toBe(instance.agentWorkspaceDir);
    expect(launch.env.PATH).toContain('browser-harness-js/sdk');
    expect(launch.stdin).toContain('Read `$BH_HARNESS_DIR/AGENTS.md` before acting.');
    expect(launch.stdin).toContain('agent-skill view core/cdp');
    expect(launch.stdin).toContain('There is no direct `browser-harness-js` tool');
    expect(launch.stdin).toContain('LOCAL_AGENT_CONTROLLER_RESULT');
    const blocker = path.join(instance.harnessDir, 'bin', process.platform === 'win32' ? 'browser-harness.cmd' : 'browser-harness');
    expect(fs.readFileSync(blocker, 'utf-8')).toContain('Python browser-harness is disabled');
    expect(fs.existsSync(browserHarnessJsCommand(instance))).toBe(true);
  });

  it('renders placeholders for custom drivers', () => {
    const dir = tempDir();
    const configPath = writeConfig(dir, `
agentSets:
  - name: custom-agent
    goal: { file: ./goal.md }
    driver:
      type: custom
      command: echo
      args: ["{instance}", "{cdpUrl}", "{goalFile}"]
    browser: { basePort: 19450, profileRoot: ./profiles }
`);
    fs.writeFileSync(path.join(dir, 'goal.md'), 'hello', 'utf-8');
    const instance = expandConfig(configPath).instances[0];
    const launch = buildDriverLaunch(instance, 'hello');
    expect(launch.args).toEqual(['custom-agent-0', 'http://127.0.0.1:19450', path.join(dir, 'goal.md')]);
    expect(launch.stdin).toContain('Goal:');
  });

  it('redacts secret env values in display helpers', () => {
    expect(redactEnv({ API_KEY: 'abcdef', NORMAL: 'value' })).toEqual({
      API_KEY: '<redacted:6ch>',
      NORMAL: 'value',
    });
  });

  it('hashes goal text stably', () => {
    expect(hashText('abc')).toBe(hashText('abc'));
    expect(hashText('abc')).not.toBe(hashText('abcd'));
  });

  it('shares a harness workspace per set while keeping runtime state per replica', () => {
    const dir = tempDir();
    const configPath = writeConfig(dir, `
agentSets:
  - name: shared-set
    replicas: 2
    goal: { text: "do it" }
    driver: { type: codex }
    browser: { basePort: 19442, profileRoot: ./profiles }
  - name: other-set
    goal: { text: "do it" }
    driver: { type: codex }
    browser: { basePort: 19542, profileRoot: ./profiles }
`);
    const expanded = expandConfig(configPath);
    const [a, b, c] = expanded.instances;
    expect(a.harnessDir).toBe(b.harnessDir);
    expect(a.agentWorkspaceDir).toBe(b.agentWorkspaceDir);
    expect(a.runtimeDir).not.toBe(b.runtimeDir);
    expect(a.profileDir).not.toBe(b.profileDir);
    expect(a.harnessDir).not.toBe(c.harnessDir);
  });

  it('preserves writable skills and helpers across harness refreshes', () => {
    const dir = tempDir();
    const configPath = writeConfig(dir, `
agentSets:
  - name: reusable
    goal: { text: "do it" }
    driver: { type: codex }
    browser: { basePort: 19442, profileRoot: ./profiles }
`);
    const instance = expandConfig(configPath).instances[0];
    prepareHarnessWorkspace(instance);

    const skillPath = path.join(instance.harnessDir, 'skills', 'workflow', 'saved', 'SKILL.md');
    fs.mkdirSync(path.dirname(skillPath), { recursive: true });
    fs.writeFileSync(skillPath, '# Saved\n', 'utf-8');

    const helperPath = path.join(instance.agentWorkspaceDir, 'helpers', 'reuse.js');
    fs.mkdirSync(path.dirname(helperPath), { recursive: true });
    fs.writeFileSync(helperPath, 'export const ok = true;\n', 'utf-8');

    prepareHarnessWorkspace(instance);

    expect(fs.existsSync(path.join(instance.harnessDir, 'AGENTS.md'))).toBe(true);
    expect(fs.existsSync(path.join(instance.harnessDir, 'browser-harness-js', 'SKILL.md'))).toBe(true);
    expect(fs.existsSync(path.join(instance.harnessDir, 'agent-skill', 'agent-skill'))).toBe(true);
    expect(fs.readFileSync(skillPath, 'utf-8')).toContain('Saved');
    expect(fs.readFileSync(helperPath, 'utf-8')).toContain('export const ok = true;');
    expect(fs.readFileSync(path.join(instance.agentWorkspaceDir, 'README.md'), 'utf-8')).toContain('Agent Workspace');
  });

  it('does not rewrite shared stock trees from the hot workspace ensure path', () => {
    const dir = tempDir();
    const configPath = writeConfig(dir, `
agentSets:
  - name: reusable
    replicas: 2
    goal: { text: "do it" }
    driver: { type: codex }
    browser: { basePort: 19442, profileRoot: ./profiles }
`);
    const instance = expandConfig(configPath).instances[0];
    refreshHarnessWorkspace(instance);

    const marker = path.join(instance.harnessDir, 'browser-harness-js', 'live-marker.txt');
    fs.writeFileSync(marker, 'live process sentinel\n', 'utf-8');

    prepareHarnessWorkspace(instance);

    expect(fs.readFileSync(marker, 'utf-8')).toContain('live process sentinel');
    expect(fs.existsSync(browserHarnessJsCommand(instance))).toBe(true);
    expect(fs.existsSync(path.join(instance.runtimeDir, 'outputs'))).toBe(true);
  });

  it('materializes controller-safe core cdp guidance', () => {
    const dir = tempDir();
    const configPath = writeConfig(dir, `
agentSets:
  - name: safe-cdp
    goal: { text: "do it" }
    driver: { type: codex }
    browser: { basePort: 19442, profileRoot: ./profiles }
`);
    const instance = expandConfig(configPath).instances[0];
    prepareHarnessWorkspace(instance);

    const skill = fs.readFileSync(path.join(instance.harnessDir, 'browser-harness-js', 'SKILL.md'), 'utf-8');
    expect(skill).toMatch(/Connect to that\s+target and nothing else/);
    expect(skill).toMatch(/External browser discovery is a\s+diagnostic escape hatch only/);
    expect(skill).not.toContain('chrome://inspect');
    expect(skill).not.toContain('127.0.0.1:9222');
  });
});

describe('local agent controller dashboard actions', () => {
  it('queues stopped and halted agents for restart from the isolated controller home', async () => {
    const dir = tempDir();
    const configPath = writeConfig(dir, `
agentSets:
  - name: restartable
    replicas: 2
    goal: { text: "do it" }
    driver:
      type: custom
      command: /bin/sh
      args: ["-c", "sleep 1"]
    browser: { basePort: 19442, profileRoot: ./profiles }
`);
    const expanded = expandConfig(configPath);
    const stateDir = path.join(activeControllerHome, 'state');
    fs.mkdirSync(stateDir, { recursive: true });
    for (const [index, instance] of expanded.instances.entries()) {
      fs.writeFileSync(path.join(stateDir, `${instance.name}.json`), `${JSON.stringify({
        name: instance.name,
        desired: true,
        status: index === 0 ? 'halted' : 'stopped',
        port: instance.port,
        cdpUrl: instance.cdpUrl,
        profileDir: instance.profileDir,
        consecutiveFailures: 2,
        lastError: 'old terminal hold',
        goalHash: hashText('do it'),
        terminalResult: {
          status: 'halted',
          reason: 'auth',
          summary: 'old auth block',
        },
        updatedAt: new Date().toISOString(),
      }, null, 2)}\n`, 'utf-8');
    }

    const result = await resyncCookiesAndRestartStoppedHalted(configPath);

    expect(result.results.map((item) => item.status)).toEqual(['restart_queued', 'restart_queued']);
    expect(result.results.map((item) => item.cookieSync)).toEqual(['not_configured', 'not_configured']);
    for (const instance of expanded.instances) {
      const state = JSON.parse(fs.readFileSync(path.join(stateDir, `${instance.name}.json`), 'utf-8')) as Record<string, unknown>;
      expect(state.status).toBe('starting');
      expect(state.lastError).toBeNull();
      expect(state.terminalResult).toBeUndefined();
      expect(String(instance.harnessDir)).toContain(activeControllerHome);
    }
  });
});

describe('local agent controller budgeted rerun policy', () => {
  function task(status: TaskLedger['status'], totalCostUsd: number, terminalResult?: TaskLedger['terminalResult']): TaskLedger {
    return {
      instanceName: 'agent-0',
      goalHash: 'goal',
      status,
      runIds: [],
      runCount: 0,
      restartCount: 0,
      totalCostUsd,
      driverEventCount: 0,
      driverStepCount: 0,
      inputTokens: 0,
      outputTokens: 0,
      cachedInputTokens: 0,
      currentRunCostUsd: 0,
      currentRunStepCount: 0,
      terminalResult,
      updatedAt: '2026-05-14T00:00:00.000Z',
    };
  }

  it('auto-reruns completed and soft-halted budgeted tasks under budget', () => {
    const dir = tempDir();
    const configPath = writeConfig(dir, `
agentSets:
  - name: budgeted
    goal: { text: "do it" }
    driver: { type: codex, maxCostUsd: 1 }
    browser: { basePort: 19442, profileRoot: ./profiles }
`);
    const instance = expandConfig(configPath).instances[0];
    const completed = task('completed', 0.5, { status: 'completed', reason: 'done', summary: 'done' });
    expect(terminalTaskCanAutoRerun(instance, { name: instance.name, desired: true, status: 'completed', port: instance.port, cdpUrl: instance.cdpUrl, profileDir: instance.profileDir, consecutiveFailures: 0, goalHash: 'goal', updatedAt: 'now' }, completed, 'goal')).toBe(true);

    const softHalt = task('halted', 0.5, { status: 'halted', reason: 'no_more_candidates', summary: 'No candidates right now' });
    expect(terminalTaskCanAutoRerun(instance, { name: instance.name, desired: true, status: 'halted', port: instance.port, cdpUrl: instance.cdpUrl, profileDir: instance.profileDir, consecutiveFailures: 0, goalHash: 'goal', updatedAt: 'now' }, softHalt, 'goal')).toBe(true);
  });

  it('holds unbudgeted terminal tasks and hard model halts', () => {
    const dir = tempDir();
    const configPath = writeConfig(dir, `
agentSets:
  - name: plain
    goal: { text: "do it" }
    driver: { type: codex }
    browser: { basePort: 19442, profileRoot: ./profiles }
`);
    const plain = expandConfig(configPath).instances[0];
    const completed = task('completed', 0.01, { status: 'completed', reason: 'done', summary: 'done' });
    expect(terminalTaskCanAutoRerun(plain, { name: plain.name, desired: true, status: 'completed', port: plain.port, cdpUrl: plain.cdpUrl, profileDir: plain.profileDir, consecutiveFailures: 0, goalHash: 'goal', updatedAt: 'now' }, completed, 'goal')).toBe(false);

    expect(isHardModelHalt(task('halted', 0.2, { status: 'halted', reason: 'auth', summary: 'Please log in' }))).toBe(true);
    expect(isHardModelHalt(task('halted', 0.2, { status: 'halted', reason: 'rate_limit', summary: 'Provider 429' }))).toBe(true);
    expect(isHardModelHalt(task('halted', 0.2, { status: 'halted', reason: 'blocked', summary: 'Need user', needsHumanAction: 'Fix login' }))).toBe(true);
    expect(isHardModelHalt(task('halted', 0.2, { status: 'halted', reason: 'no_candidates', summary: 'No candidates' }))).toBe(false);
  });

  it('uses aggregate task cost for budget exhaustion', () => {
    const dir = tempDir();
    const configPath = writeConfig(dir, `
agentSets:
  - name: budgeted
    goal: { text: "do it" }
    driver: { type: codex, maxCostUsd: 1 }
    browser: { basePort: 19442, profileRoot: ./profiles }
`);
    const instance = expandConfig(configPath).instances[0];
    expect(isBudgetExhausted(instance, task('running', 0.99))).toBe(false);
    expect(isBudgetExhausted(instance, task('running', 1))).toBe(true);
    expect(isBudgetExhausted(instance, task('running', 1.25))).toBe(true);
  });
});

describe('local agent controller browser diagnostics', () => {
  it('classifies X render failures without treating auth text as infrastructure failure', () => {
    expect(classifyRenderFailureFromText('ScriptLoadFailure: failed to load client bundle')?.kind).toBe('script_load_failure');
    expect(classifyRenderFailureFromText('JavaScript is not available in this browser')?.kind).toBe('javascript_unavailable');
    expect(classifyRenderFailureFromText('ChunkLoadError: Loading chunk client-web failed')?.kind).toBe('chunk_load_failure');
    expect(classifyRenderFailureFromText('render-process-gone: renderer crashed')?.kind).toBe('renderer_gone');
    expect(classifyRenderFailureFromText('Please log in to continue')).toBeUndefined();
  });

  it('does not keep reclassifying old X events once the repaired page is blank', () => {
    const failure = classifyRenderFailureFromDiagnostics({
      ok: true,
      page: {
        url: 'about:blank',
        title: '',
        textSample: '',
        x: {
          scriptLoadFailure: false,
          javascriptUnavailable: false,
          emptyAuthenticatedTimeline: false,
        },
      },
      recentEvents: [
        { type: 'console', data: { message: 'ScriptLoadFailure from the old X page' } },
      ],
    });
    expect(failure).toBeUndefined();
  });

  it('does not treat a temporarily empty X timeline as render-blocked by itself', () => {
    const failure = classifyRenderFailureFromDiagnostics({
      ok: true,
      page: {
        url: 'https://x.com/home',
        title: 'Home / X',
        textSample: 'Home For you Following',
        x: {
          scriptLoadFailure: false,
          javascriptUnavailable: false,
          emptyAuthenticatedTimeline: true,
          tweetCount: 0,
        },
      },
      recentEvents: [],
    });
    expect(failure).toBeUndefined();
  });

  it('clears stale browser pids when CDP and control ports are both down', () => {
    const state = mergeBrowserHealthState({
      name: 'x-agent-0',
      desired: true,
      status: 'halted',
      chromePid: 12345,
      port: 19600,
      cdpUrl: 'http://127.0.0.1:19600',
      controlUrl: 'http://127.0.0.1:20600',
      profileDir: '/tmp/profile',
      consecutiveFailures: 0,
      updatedAt: '2026-05-14T00:00:00.000Z',
    }, {
      cdpAlive: false,
      controlAlive: false,
      checkedAt: '2026-05-14T00:01:00.000Z',
      status: 'missing',
    });
    expect(state.chromePid).toBeUndefined();
    expect(state.browserStatus).toBe('missing');
    expect(state.cdpAlive).toBe(false);
    expect(state.controlAlive).toBe(false);
  });
});

describe('local agent controller driver monitoring', () => {
  it('parses BrowserCode-style NDJSON progress, explicit completion, and cost', () => {
    const dir = tempDir();
    const logPath = path.join(dir, 'agent.driver.log');
    fs.writeFileSync(logPath, [
      JSON.stringify({
        type: 'text',
        timestamp: 1778764800000,
        part: {
          text: 'done with the task\nLOCAL_AGENT_CONTROLLER_RESULT: {"status":"completed","reason":"done","summary":"done with the task","publishedUrls":["https://example.com/post"]}',
        },
      }),
      JSON.stringify({ type: 'step_start', timestamp: 1778764801000, part: {} }),
      JSON.stringify({
        type: 'step_finish',
        timestamp: 1778764802000,
        part: {
          reason: 'stop',
          tokens: { input: 100, output: 20, cache: { read: 50 } },
          cost: 0.0123,
        },
      }),
      '',
    ].join('\n'), 'utf-8');

    const telemetry = parseDriverLog(logPath);
    expect(telemetry.completed).toBe(true);
    expect(telemetry.halted).toBe(false);
    expect(telemetry.terminalResult).toEqual({
      status: 'completed',
      reason: 'done',
      summary: 'done with the task',
      publishedUrls: ['https://example.com/post'],
    });
    expect(telemetry.lastDriverSummary).toBe('done with the task');
    expect(telemetry.driverEventCount).toBe(3);
    expect(telemetry.driverStepCount).toBe(1);
    expect(telemetry.inputTokens).toBe(100);
    expect(telemetry.outputTokens).toBe(20);
    expect(telemetry.cachedInputTokens).toBe(50);
    expect(telemetry.totalCostUsd).toBe(0.0123);
    expect(telemetry.lastDriverEventAt).toBe('2026-05-14T13:20:02.000Z');
  });

  it('does not treat step_finish stop as completion without a terminal marker', () => {
    const dir = tempDir();
    const logPath = path.join(dir, 'agent.driver.log');
    fs.writeFileSync(logPath, [
      JSON.stringify({ type: 'text', timestamp: 1778764800000, part: { text: 'I think I am done' } }),
      JSON.stringify({ type: 'step_finish', timestamp: 1778764802000, part: { reason: 'stop', cost: 0.01 } }),
      '',
    ].join('\n'), 'utf-8');

    const telemetry = parseDriverLog(logPath);
    expect(telemetry.completed).toBe(false);
    expect(telemetry.terminalResult).toBeUndefined();
    expect(telemetry.totalCostUsd).toBe(0.01);
  });

  it('aggregates task cost and restart counts across runs', () => {
    const dir = tempDir();
    const paths = { tasksDir: path.join(dir, 'tasks'), runsDir: path.join(dir, 'runs') };
    const task: TaskLedger = {
      instanceName: 'agent-0',
      goalHash: 'goal',
      status: 'running',
      runIds: ['run-1', 'run-2'],
      currentRunId: 'run-2',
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
      updatedAt: '2026-05-14T00:00:00.000Z',
    };
    const run = (runId: string, status: RunRecord['status'], cost: number, steps: number): RunRecord => ({
      runId,
      instanceName: 'agent-0',
      goalHash: 'goal',
      status,
      logPath: path.join(dir, `${runId}.log`),
      startedAt: '2026-05-14T00:00:00.000Z',
      telemetry: {
        driverEventCount: steps * 3,
        driverStepCount: steps,
        totalCostUsd: cost,
        inputTokens: steps * 10,
        outputTokens: steps,
        cachedInputTokens: 0,
      },
    });
    writeRun(paths, run('run-1', 'halted', 0.2, 2));
    writeRun(paths, run('run-2', 'running', 0.35, 3));

    const aggregated = aggregateTask(paths, task);
    expect(aggregated.totalCostUsd).toBe(0.55);
    expect(aggregated.currentRunCostUsd).toBe(0.35);
    expect(aggregated.currentRunStepCount).toBe(3);
    expect(aggregated.runCount).toBe(2);
    expect(aggregated.restartCount).toBe(1);
    expect(aggregated.driverStepCount).toBe(5);
  });

  it('does not revive stale progress or auth halts onto a fresh running run', () => {
    const dir = tempDir();
    const paths = { tasksDir: path.join(dir, 'tasks'), runsDir: path.join(dir, 'runs') };
    const task: TaskLedger = {
      instanceName: 'agent-0',
      goalHash: 'goal',
      status: 'running',
      runIds: ['run-1', 'run-2'],
      currentRunId: 'run-2',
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
      lastDriverEventAt: '2026-05-14T10:00:00.000Z',
      lastDriverLogAt: '2026-05-14T10:00:00.000Z',
      lastDriverSummary: 'old auth halt',
      lastRunError: 'stale auth error',
      terminalResult: {
        status: 'halted',
        reason: 'auth',
        summary: 'Please log in',
      },
      updatedAt: '2026-05-14T10:00:00.000Z',
    };

    writeRun(paths, {
      runId: 'run-1',
      instanceName: 'agent-0',
      goalHash: 'goal',
      status: 'halted',
      logPath: path.join(dir, 'run-1.log'),
      startedAt: '2026-05-14T09:55:00.000Z',
      endedAt: '2026-05-14T10:00:00.000Z',
      lastError: 'stale auth error',
      telemetry: {
        lastDriverEventAt: '2026-05-14T10:00:00.000Z',
        lastDriverLogAt: '2026-05-14T10:00:00.000Z',
        lastDriverSummary: 'old auth halt',
        driverEventCount: 4,
        driverStepCount: 1,
        totalCostUsd: 0.15,
        inputTokens: 100,
        outputTokens: 20,
        cachedInputTokens: 0,
        terminalResult: {
          status: 'halted',
          reason: 'auth',
          summary: 'Please log in',
        },
      },
    });
    writeRun(paths, {
      runId: 'run-2',
      instanceName: 'agent-0',
      goalHash: 'goal',
      status: 'running',
      logPath: path.join(dir, 'run-2.log'),
      startedAt: '2026-05-14T10:01:00.000Z',
      telemetry: {
        driverEventCount: 0,
        driverStepCount: 0,
        totalCostUsd: 0,
        inputTokens: 0,
        outputTokens: 0,
        cachedInputTokens: 0,
      },
    });

    const aggregated = aggregateTask(paths, task);
    expect(aggregated.currentRunId).toBe('run-2');
    expect(aggregated.lastDriverEventAt).toBeUndefined();
    expect(aggregated.lastDriverLogAt).toBeUndefined();
    expect(aggregated.lastDriverSummary).toBeUndefined();
    expect(aggregated.lastRunError).toBeUndefined();
    expect(aggregated.terminalResult).toBeUndefined();
    expect(aggregated.totalCostUsd).toBe(0.15);
    expect(aggregated.currentRunCostUsd).toBe(0);
    expect(aggregated.runCount).toBe(2);
    expect(aggregated.restartCount).toBe(1);
  });

  it('keeps the last terminal result once no run is active', () => {
    const dir = tempDir();
    const paths = { tasksDir: path.join(dir, 'tasks'), runsDir: path.join(dir, 'runs') };
    const task: TaskLedger = {
      instanceName: 'agent-0',
      goalHash: 'goal',
      status: 'halted',
      runIds: ['run-1'],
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
      updatedAt: '2026-05-14T10:00:00.000Z',
    };

    writeRun(paths, {
      runId: 'run-1',
      instanceName: 'agent-0',
      goalHash: 'goal',
      status: 'halted',
      logPath: path.join(dir, 'run-1.log'),
      startedAt: '2026-05-14T09:55:00.000Z',
      endedAt: '2026-05-14T10:00:00.000Z',
      lastError: 'manual stop',
      telemetry: {
        lastDriverEventAt: '2026-05-14T10:00:00.000Z',
        lastDriverLogAt: '2026-05-14T10:00:00.000Z',
        lastDriverSummary: 'blocked on login',
        driverEventCount: 4,
        driverStepCount: 1,
        totalCostUsd: 0.15,
        inputTokens: 100,
        outputTokens: 20,
        cachedInputTokens: 0,
        terminalResult: {
          status: 'halted',
          reason: 'auth',
          summary: 'blocked on login',
        },
      },
    });

    const aggregated = aggregateTask(paths, task);
    expect(aggregated.currentRunId).toBeUndefined();
    expect(aggregated.lastDriverEventAt).toBe('2026-05-14T10:00:00.000Z');
    expect(aggregated.lastDriverSummary).toBe('blocked on login');
    expect(aggregated.lastRunError).toBe('manual stop');
    expect(aggregated.terminalResult).toEqual({
      status: 'halted',
      reason: 'auth',
      summary: 'blocked on login',
    });
  });

  it('does not revive an old terminal result while queued for an automatic rerun', () => {
    const dir = tempDir();
    const paths = { tasksDir: path.join(dir, 'tasks'), runsDir: path.join(dir, 'runs') };
    const task: TaskLedger = {
      instanceName: 'agent-0',
      goalHash: 'goal',
      status: 'starting',
      runIds: ['run-1'],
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
      updatedAt: '2026-05-14T10:00:00.000Z',
    };

    writeRun(paths, {
      runId: 'run-1',
      instanceName: 'agent-0',
      goalHash: 'goal',
      status: 'completed',
      logPath: path.join(dir, 'run-1.log'),
      startedAt: '2026-05-14T09:55:00.000Z',
      endedAt: '2026-05-14T10:00:00.000Z',
      telemetry: {
        lastDriverSummary: 'completed previous pass',
        driverEventCount: 4,
        driverStepCount: 1,
        totalCostUsd: 0.15,
        inputTokens: 100,
        outputTokens: 20,
        cachedInputTokens: 0,
        terminalResult: {
          status: 'completed',
          reason: 'done',
          summary: 'completed previous pass',
        },
      },
    });

    const aggregated = aggregateTask(paths, task);
    expect(aggregated.currentRunId).toBeUndefined();
    expect(aggregated.terminalResult).toBeUndefined();
    expect(aggregated.lastDriverSummary).toBe('completed previous pass');
    expect(aggregated.totalCostUsd).toBe(0.15);
  });

  it('classifies quota and rate-limit provider failures without leaking key ids', () => {
    const quota = classifyProviderIssueFromText('statusCode=429 exceeded_current_quota_error insufficient balance <ak-secret123>', 'bcode.log');
    expect(quota?.kind).toBe('quota');
    expect(quota?.message).toContain('<redacted-api-key>');
    expect(quota?.message).not.toContain('ak-secret123');

    const rate = classifyProviderIssueFromText('AI_APICallError statusCode=429 rate limit exceeded', 'bcode.log');
    expect(rate?.kind).toBe('rate_limit');
  });

  it('finds provider quota details even after very large request payloads', () => {
    const issue = classifyProviderIssueFromText(`${'x'.repeat(5000)} {"statusCode":429,"responseBody":"exceeded_current_quota_error insufficient balance <ak-secret123>"}`, 'bcode.log');
    expect(issue?.kind).toBe('quota');
    expect(issue?.message).toContain('insufficient balance');
    expect(issue?.message).not.toContain('ak-secret123');
  });

  it('does not scan unrelated global BrowserCode logs without a live driver pid', () => {
    expect(detectProviderIssue()).toBeUndefined();
  });
});
