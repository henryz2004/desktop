# Local Agent Controller V1

Experimental desired-state controller for running isolated local browser agents.

Each replica owns:

- one embedded Electron Chromium host with a unique `--remote-debugging-port`
- one persistent profile directory
- one `browser-harness-js` runtime with `BU_TARGET_ID` and `BU_CDP_PORT`
- one explicit CDP endpoint via `BU_CDP_URL`

The controller refuses protected ports `9222` and `9223` so it does not attach to normal Chrome or Browser Use Desktop.

The controller also tails driver output and BrowserCode provider logs. It records progress timestamps, token/cost totals, run history, terminal summaries, and provider issues in `state/<instance>.json` plus top-level `status.json`. Quota/auth failures halt the task with a clear reason; transient provider/rate-limit failures back off instead of silently retrying forever.

The default browser provider is `electron`: headed Chromium embedded in a hidden Electron `WebContentsView`, matching Browser Use Desktop's shape more closely than headless Chrome. Set `browser.visible: true` when you explicitly want to watch or log in manually. Use `browser.provider: chrome` only when you intentionally want an external Chrome/Chromium process.

Agents should use the bundled `browser-harness-js` CLI. The controller shadows Python `browser-harness` inside each agent environment so it cannot accidentally spawn a separate Google Chrome profile under `~/.browser-harness`.

## Run

```bash
experiments/local-agent-controller/bin/local-agent-controller.cjs doctor --config experiments/local-agent-controller/examples/controller.yaml
experiments/local-agent-controller/bin/local-agent-controller.cjs run --config experiments/local-agent-controller/examples/controller.yaml
```

In another terminal:

```bash
experiments/local-agent-controller/bin/local-agent-controller.cjs status --config experiments/local-agent-controller/examples/controller.yaml
experiments/local-agent-controller/bin/local-agent-controller.cjs dashboard --config experiments/local-agent-controller/examples/controller.yaml --port 19777
experiments/local-agent-controller/bin/local-agent-controller.cjs peek --config experiments/local-agent-controller/examples/controller.yaml --instance example-codex-0
experiments/local-agent-controller/bin/local-agent-controller.cjs hide --config experiments/local-agent-controller/examples/controller.yaml --instance example-codex-0
experiments/local-agent-controller/bin/local-agent-controller.cjs stop --config experiments/local-agent-controller/examples/controller.yaml
```

State and logs are written to `~/.browser-use-controller/` unless `BROWSER_USE_CONTROLLER_HOME` is set.

The dashboard serves a local-only web UI with live status polling, per-agent
cost/event/health state, driver/harness/cookie/chrome log tails, output artifact
links, and peek/hide controls for Electron browser providers.

## Config

```yaml
agentSets:
  - name: reddit-monitor
    replicas: 2
    goal:
      file: ./goals/reddit-monitor.md
      reload: on-change
    driver:
      type: codex
      model: gpt-5.2
      cwd: .
      progressTimeoutSeconds: 600
      maxCostUsd: 2.50
    browser:
      provider: electron
      basePort: 19442
      controlBasePort: 20442
      profileRoot: ~/.browser-use-controller/profiles
      visible: false
    restart:
      maxConsecutiveFailures: 3
      backoffSeconds: 30
    health:
      cookieSync:
        profileId: google-chrome:Default
        domains: [reddit.com]
        maxAttempts: 2
        cooldownSeconds: 300
```

`goal` must contain exactly one of `text` or `file`.

For `custom`, `kimi`, and `minimax`, set `driver.command` and optional `driver.args`.
Supported placeholders in args are `{goalText}`, `{goalFile}`, `{instance}`, `{cdpUrl}`, `{buName}`, `{port}`, and `{profileDir}`.

`driver.progressTimeoutSeconds` controls how long an alive driver may go without emitting a parsed event before the controller marks it `stalled`, terminates it, and applies restart backoff. The default is 600 seconds.

`driver.maxCostUsd` is optional. When unset, model-declared `completed` and
`halted` terminal results hold the task until an explicit rerun. When set, the
controller treats the value as an aggregate task budget and automatically starts
fresh runs after model-declared `completed` results, and after soft
model-declared `halted` results, until aggregate task cost reaches the budget.
Hard model halts such as auth, quota, rate-limit, render-blocked, cost-budget,
or any terminal result with `needsHumanAction` still hold for inspection.

Controller-owned blockers such as budget exhaustion, provider credential/quota
issues, and exhausted browser-render repair are surfaced separately as
infrastructure holds (`infra_blocked` plus controller hold fields). They are not
written as model terminal results.

Each driver run must end with `LOCAL_AGENT_CONTROLLER_RESULT: {...}`. The
controller treats the model's terminal result as authoritative: `completed`
means the task is done and can be rerun; `halted` means the task stopped with a
blocker or human-action requirement. A normal model `stop` without this marker is
treated as a crash-like controller failure and uses the normal restart/backoff
protection instead of a productive model halt.

`health.cookieSync` is optional recovery metadata. The controller does not scrape
pages looking for login text, and it does not convert auth-looking conditions into
model terminal results. Cookie sync is used by explicit dashboard/controller
repair actions and by the controller-owned browser-render repair path; model
auth/login/cookie halts and provider auth failures remain holds for inspection.
