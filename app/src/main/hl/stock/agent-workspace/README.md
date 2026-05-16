# Agent Workspace

This directory is the writable shared workspace for one harness/agent set.

Use it for reusable helper code that should survive across runs in the same
set, especially under `./helpers/`.

Rules:

1. Put reusable JavaScript modules in `./helpers/`.
2. Keep helper code procedural and task-focused.
3. Do not store secrets, tokens, or private account data here.
4. Do not edit stock runtime folders like `../browser-harness-js/`,
   `../agent-skill/`, `../interaction-skills/`, or `../domain-skills/`
   unless the user explicitly asked for a harness change or a confirmed
   harness defect blocks the task.
