#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const tools = {
  audit: ['node', '../blueprint-auditor/bin/audit.mjs'],
  redact: ['python3', '../export-redactor/redact_export.py'],
  reconcile: ['python3', '../reconcile-diff/reconcile_diff.py'],
  check: ['python3', '../acceptance-replay/workflow_acceptance.py'],
};

const help = `Usage: workflow-sync-audit <command> [options]

  audit       Inspect a Make or n8n workflow export
  redact      Redact recognized fields in an export (Python 3)
  reconcile   Compare source and destination exports (Python 3)
  check       Replay four workflow acceptance cases (Python 3)

Run workflow-sync-audit <command> --help for command options.
Exit status: 0 completed, 1 failure, 2 invalid arguments or blocked checks.
`;

function main([command, ...args]) {
  if (!command || ['--help', '-h', 'help'].includes(command)) {
    process.stdout.write(help);
    return 0;
  }
  if (!Object.hasOwn(tools, command)) {
    process.stderr.write(`Unknown command.\n${help}`);
    return 2;
  }
  const [runtime, script] = tools[command];
  const scriptPath = fileURLToPath(new URL(script, import.meta.url));
  const argv = runtime === 'node' ? [scriptPath, ...args] : ['-B', scriptPath, ...args];
  const child = spawnSync(runtime === 'node' ? process.execPath : runtime, argv, { stdio: 'inherit' });
  if (child.error) {
    process.stderr.write(`Unable to start ${runtime}. Check that the runtime is installed and on PATH.\n`);
    return 2;
  }
  return child.status ?? 1;
}

process.exitCode = main(process.argv.slice(2));
