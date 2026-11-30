import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const root = fileURLToPath(new URL('..', import.meta.url));
const fixtureRoot = join(root, 'blueprint-auditor', 'fixtures');
const action = readFileSync(join(root, 'action.yml'), 'utf8');
const runLine = action.match(/^      run: (.+)$/m)?.[1];
const cli = join(root, 'bin', 'cli.mjs');

function testDir(t) {
  const directory = mkdtempSync(join(tmpdir(), 'workflow-audit-test-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  return directory;
}

function fixtures(t, files) {
  const cwd = testDir(t);
  for (const [name, original] of Object.entries(files)) {
    const destination = join(cwd, name);
    mkdirSync(dirname(destination), { recursive: true });
    cpSync(join(fixtureRoot, original), destination);
  }
  return cwd;
}

function scan(t, cwd, path, mode = 'all', policy = 'blocker') {
  const runner = testDir(t);
  const summaryPath = join(runner, 'summary');
  const outputPath = join(runner, 'output');
  writeFileSync(summaryPath, 'Previous summary\n');
  writeFileSync(outputPath, 'previous_output=untouched\n');
  const processResult = spawnSync('bash', ['-euo', 'pipefail', '-c', runLine], {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      PATH: dirname(process.execPath) + delimiter + process.env.PATH,
      GITHUB_WORKSPACE: cwd,
      GITHUB_STEP_SUMMARY: summaryPath,
      GITHUB_OUTPUT: outputPath,
      WORKFLOW_SYNC_ACTION_ROOT: root,
      WORKFLOW_SYNC_INPUT_PATH: path,
      WORKFLOW_SYNC_INPUT_MODE: mode,
      WORKFLOW_SYNC_INPUT_FAIL_ON: policy,
    },
  });
  assert.ifError(processResult.error);
  const summary = readFileSync(summaryPath, 'utf8');
  const outputs = Object.fromEntries(readFileSync(outputPath, 'utf8').trim().split('\n').map(line => line.split('=')));
  assert.match(summary, /^Previous summary\n/);
  assert.equal(outputs.previous_output, 'untouched');
  return { ...processResult, summary, outputs };
}

function runCli(...args) {
  return spawnSync(process.execPath, [cli, ...args], { cwd: root, encoding: 'utf8' });
}

test('action metadata exposes inputs and outputs and passes user input via the environment', () => {
  assert.match(action, /^  using: composite$/m);
  assert.match(action, /^    - id: audit$/m);
  assert.match(action, /^      shell: bash$/m);
  const inputNames = ['path', 'mode', 'fail-on'];
  for (const [index, input] of inputNames.entries()) {
    const envName = ['PATH', 'MODE', 'FAIL_ON'][index];
    assert.ok(action.includes('        WORKFLOW_SYNC_INPUT_' + envName + ': ${{ inputs.' + input + ' }}'));
  }
  for (const name of ['workflow_count', 'sync_risk_count', 'upgrade_blocker_count', 'scan_status']) {
    assert.ok(action.includes('    value: ${{ steps.audit.outputs.' + name + ' }}'));
  }
  assert.equal(runLine, 'node "$WORKFLOW_SYNC_ACTION_ROOT/bin/github-action.mjs"');
  const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
  assert.equal(pkg.bin['workflow-sync-audit'], './bin/cli.mjs');
  assert.ok(readFileSync(cli, 'utf8').startsWith('#!/usr/bin/env node\n'));
});

test('root CLI routes audit and preserves valid and invalid statuses', () => {
  const help = runCli('--help');
  assert.equal(help.status, 0);
  for (const name of ['audit', 'redact', 'reconcile', 'check']) assert.match(help.stdout, new RegExp('\\b' + name + '\\b'));
  assert.equal(runCli('unknown').status, 2);
  assert.equal(runCli('audit', '--help').status, 0);
  const audit = runCli('audit', '--format', 'json', join(fixtureRoot, 'n8n-legacy-upgrade-bundle.json'));
  assert.equal(audit.status, 0, audit.stderr);
  assert.equal(JSON.parse(audit.stdout).kind, 'batch');
  assert.equal(runCli('audit', 'missing.json').status, 2);
});

test('root CLI runs the redaction, reconciliation and four-gate tools', (t) => {
  const target = join(testDir(t), 'redacted.csv');
  for (const name of ['redact', 'reconcile', 'check']) assert.equal(runCli(name, '--help').status, 0);
  const redact = runCli('redact', 'export-redactor/fixtures/transactions.csv', '--out', target);
  assert.equal(redact.status, 0, redact.stderr);
  assert.ok(existsSync(target));
  const reconcile = runCli('reconcile', '--detect', '--source', 'reconcile-diff/fixtures/profile-stripe/source.csv',
    '--table', 'reconcile-diff/fixtures/profile-stripe/table.csv');
  assert.equal(reconcile.status, 0, reconcile.stderr);
  assert.match(reconcile.stdout, /stripe/i);
  assert.equal(runCli('reconcile', '--detect').status, 2);
  const check = runCli('check', '--demo', '--lang', 'en');
  assert.equal(check.status, 0, check.stderr);
  assert.match(check.stdout, /PASS 4 \/ FAIL 0 \/ BLOCKED 0/);
});

test('composite step counts workflows and selected findings across matching files', (t) => {
  const cwd = fixtures(t, {
    'workflows/make-test.json': 'make-risky.json',
    'workflows/n8n/legacy-test.json': 'n8n-legacy-upgrade-bundle.json',
    'other/export.json': 'n8n-risky.json',
  });
  const scanGlob = scan(t, cwd, 'workflows/**/*-test.json', 'all', 'none');
  assert.equal(scanGlob.status, 0);
  assert.equal(scanGlob.outputs.scan_status, 'complete');
  assert.equal(Number(scanGlob.outputs.workflow_count), 3);
  assert.ok(Number(scanGlob.outputs.sync_risk_count) >= 5);
  assert.ok(Number(scanGlob.outputs.upgrade_blocker_count) > 0);
  assert.match(scanGlob.summary, /\| Matched JSON files \| 2 \|/);
  const oneLevel = scan(t, cwd, 'workflows/ma?e-*.json', 'sync', 'risk');
  assert.equal(oneLevel.status, 1);
  assert.equal(oneLevel.outputs.workflow_count, '1');
  assert.equal(oneLevel.outputs.sync_risk_count, '5');
  assert.equal(oneLevel.outputs.upgrade_blocker_count, '0');
  const folder = scan(t, cwd, 'workflows/n8n/', 'upgrade');
  assert.equal(folder.status, 1);
  assert.equal(folder.outputs.sync_risk_count, '0');
  assert.match(folder.summary, /\| Sync risks \| Disabled \|/);
});

test('composite step respects selected policy and distinguishes zero coverage', (t) => {
  const cwd = fixtures(t, { 'make.json': 'make-risky.json', 'n8n.json': 'n8n-legacy-upgrade-bundle.json' });
  const riskOnly = scan(t, cwd, './make.json', 'sync', 'blocker');
  assert.equal(riskOnly.status, 0);
  assert.equal(riskOnly.outputs.sync_risk_count, '5');
  const upgrade = scan(t, cwd, 'n8n.json', 'upgrade', 'risk');
  assert.equal(upgrade.status, 1);
  assert.ok(Number(upgrade.outputs.upgrade_blocker_count) > 0);
  const unscoped = scan(t, cwd, 'make.json', 'upgrade', 'none');
  assert.equal(unscoped.status, 2);
  assert.equal(unscoped.outputs.scan_status, 'invalid');
  assert.match(unscoped.summary, /Upgrade mode requires at least one/);
});

test('composite step leaves no file names, workflow data or attacker-controlled text in reports', (t) => {
  const name = 'check $(touch shell-probe) PRIVATE-NAME.json';
  const cwd = fixtures(t, { [name]: 'n8n-hardened.json' });
  const input = join(cwd, name);
  const content = JSON.parse(readFileSync(input, 'utf8'));
  content.name = 'PRIVATE-WORKFLOW-CONTENT';
  writeFileSync(input, JSON.stringify(content));
  const result = scan(t, cwd, name, 'all', 'none');
  assert.equal(result.status, 0);
  assert.equal(result.outputs.workflow_count, '1');
  assert.doesNotMatch(result.summary + result.stdout + result.stderr + JSON.stringify(result.outputs), /PRIVATE-|shell-probe/);
  assert.ok(!existsSync(join(cwd, 'shell-probe')));
  const invalid = scan(t, cwd, name, 'invalid PRIVATE-MODE', 'none');
  assert.equal(invalid.status, 2);
  assert.doesNotMatch(invalid.summary + invalid.stderr, /PRIVATE-/);
});

test('composite step fails even in report-only mode for malformed, unsupported and missing input', (t) => {
  const cwd = fixtures(t, { 'good.json': 'n8n-hardened.json' });
  writeFileSync(join(cwd, 'malformed.json'), '{\nPRIVATE-RAW\n');
  writeFileSync(join(cwd, 'unrelated.json'), '{"unrelated":"PRIVATE-RAW"}\n');
  const result = scan(t, cwd, '*.json', 'all', 'none');
  assert.equal(result.status, 2);
  assert.equal(result.outputs.workflow_count, '1');
  assert.equal(result.outputs.scan_status, 'invalid');
  assert.match(result.summary, /\| Invalid JSON exports \| 2 \|/);
  assert.doesNotMatch(result.summary + result.stderr, /PRIVATE-RAW/);
  for (const path of ['missing.json', 'missing*.json', '']) {
    const missing = scan(t, cwd, path, 'all', 'none');
    assert.equal(missing.status, 2, path);
    assert.equal(missing.outputs.scan_status, 'invalid');
  }
});

test('composite step rejects parent, absolute and symbolic-link paths', (t) => {
  const outside = fixtures(t, { 'outside.json': 'make-risky.json' });
  const cwd = fixtures(t, { 'keep.json': 'n8n-hardened.json' });
  symlinkSync(join(outside, 'outside.json'), join(cwd, 'link.json'));
  symlinkSync(outside, join(cwd, 'linked'), 'dir');
  for (const path of ['../outside.json', 'sub/../keep.json', join(outside, 'outside.json'), 'C:/outside.json',
    'link.json', 'linked/outside.json', '**/*.json']) {
    const escaped = scan(t, cwd, path, 'all', 'none');
    assert.equal(escaped.status, 2, path);
    assert.equal(escaped.outputs.workflow_count, '0', path);
  }
});

test('composite step bounds workflow file count and file size', (t) => {
  const cwd = testDir(t);
  const json = readFileSync(join(fixtureRoot, 'n8n-hardened.json'));
  const large = join(cwd, 'large.json');
  writeFileSync(large, Buffer.concat([json, Buffer.alloc(2 * 1024 * 1024, 32)]));
  const oversized = scan(t, cwd, 'large.json', 'all', 'none');
  assert.equal(oversized.status, 2);
  assert.match(oversized.summary, /\| Invalid JSON exports \| 1 \|/);
  for (let index = 1; index <= 80; index++) writeFileSync(join(cwd, index + '.json'), json);
  const tooMany = scan(t, cwd, '*.json', 'all', 'none');
  assert.equal(tooMany.status, 2);
  assert.match(tooMany.summary, /File count limit exceeded/);
});

test('composite step marks aggregate budget exhaustion as an incomplete scan', (t) => {
  const cwd = testDir(t);
  const fixture = readFileSync(join(fixtureRoot, 'n8n-hardened.json'));
  const padded = Buffer.concat([fixture, Buffer.alloc(2 * 1024 * 1024 - fixture.length, 32)]);
  for (let index = 1; index <= 7; index++) writeFileSync(join(cwd, index + '.json'), padded);
  const result = scan(t, cwd, '*.json', 'all', 'none');
  assert.equal(result.status, 2);
  assert.equal(result.outputs.scan_status, 'invalid');
  assert.equal(result.outputs.workflow_count, '6');
  assert.match(result.summary, /Input byte limit exceeded/);
});
