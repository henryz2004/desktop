import { doctor, hideInstance, peekInstance, printStatus, runController, stopController } from './controller';
import { serveDashboard } from './dashboard';

function usage(): never {
  console.error([
    'Usage:',
    '  local-agent-controller run --config <file>',
    '  local-agent-controller status --config <file>',
    '  local-agent-controller stop --config <file>',
    '  local-agent-controller doctor --config <file>',
    '  local-agent-controller dashboard --config <file> [--port <port>]',
    '  local-agent-controller peek --config <file> --instance <name>',
    '  local-agent-controller hide --config <file> --instance <name>',
  ].join('\n'));
  process.exit(1);
}

function parseArgs(argv: string[]): { command: string; configPath: string; instance?: string; port?: string } {
  const command = argv[2];
  if (!command || !['run', 'status', 'stop', 'doctor', 'dashboard', 'peek', 'hide'].includes(command)) usage();
  const configIndex = argv.findIndex((arg) => arg === '--config' || arg === '-c');
  const configPath = configIndex >= 0 ? argv[configIndex + 1] : undefined;
  if (!configPath) usage();
  const instanceIndex = argv.findIndex((arg) => arg === '--instance' || arg === '-i');
  const instance = instanceIndex >= 0 ? argv[instanceIndex + 1] : undefined;
  const portIndex = argv.findIndex((arg) => arg === '--port' || arg === '-p');
  const port = portIndex >= 0 ? argv[portIndex + 1] : undefined;
  if ((command === 'peek' || command === 'hide') && !instance) usage();
  return { command, configPath, instance, port };
}

async function main(): Promise<void> {
  const { command, configPath, instance, port } = parseArgs(process.argv);
  if (command === 'run') {
    let stopping = false;
    const shutdown = (signal: string): void => {
      if (stopping) return;
      stopping = true;
      console.error(`\nlocal-agent-controller: received ${signal}, stopping owned agents...`);
      void stopController(configPath)
        .catch((err) => {
          console.error(err instanceof Error ? err.stack || err.message : String(err));
          process.exitCode = 1;
        })
        .finally(() => process.exit(process.exitCode ?? 0));
    };
    process.once('SIGINT', () => shutdown('SIGINT'));
    process.once('SIGTERM', () => shutdown('SIGTERM'));
    await runController(configPath);
    return;
  }
  if (command === 'status') {
    printStatus(configPath);
    return;
  }
  if (command === 'stop') {
    await stopController(configPath);
    return;
  }
  if (command === 'doctor') {
    doctor(configPath);
    return;
  }
  if (command === 'dashboard') {
    await serveDashboard(configPath, port);
    return;
  }
  if (command === 'peek') {
    await peekInstance(configPath, instance!);
    return;
  }
  if (command === 'hide') {
    await hideInstance(configPath, instance!);
    return;
  }
  usage();
}

void main().catch((err) => {
  console.error(err instanceof Error ? err.stack || err.message : String(err));
  process.exit(1);
});
