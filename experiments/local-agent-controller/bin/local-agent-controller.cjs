#!/usr/bin/env node

const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '..');
const tsconfig = path.join(root, 'tsconfig.json');
const outDir = path.join(root, '.build');
const appNodeModules = path.resolve(root, '../../app/node_modules');

if (fs.existsSync(appNodeModules)) {
  process.env.NODE_PATH = process.env.NODE_PATH ? `${appNodeModules}${path.delimiter}${process.env.NODE_PATH}` : appNodeModules;
  require('node:module').Module._initPaths();
}

function resolveBin(name) {
  const local = path.resolve(root, '../../app/node_modules/.bin', name);
  return fs.existsSync(local) ? local : name;
}

const tsc = spawnSync(resolveBin('tsc'), ['--project', tsconfig, '--outDir', outDir], {
  stdio: 'inherit',
});

if (tsc.status !== 0) process.exit(tsc.status ?? 1);

const cliCandidates = [
  path.join(outDir, 'cli.js'),
  path.join(outDir, 'experiments', 'local-agent-controller', 'src', 'cli.js'),
];
const cliPath = cliCandidates
  .filter((candidate) => fs.existsSync(candidate))
  .sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs)[0];

if (!cliPath) {
  console.error(`Could not find compiled CLI in ${outDir}`);
  process.exit(1);
}

require(cliPath);
