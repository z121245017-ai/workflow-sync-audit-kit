import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { auditWorkflow, AuditInputError, MAX_INPUT_BYTES, renderMarkdown } from '../src/auditor.mjs';

const node = (type, name, parameters = {}, extra = {}) => ({
  name, type: 'n8n-nodes-base.' + type, parameters, ...extra,
});
const workflow = (...nodes) => ({ nodes, connections: {} });
const fixturePath = fileURLToPath(new URL('../fixtures/n8n-legacy-upgrade-bundle.json', import.meta.url));
const fixture = readFileSync(fixturePath, 'utf-8');

const allRules = [
  node('start', 'Legacy starter'),
  node('functionItem', 'Legacy transform'),
  node('cron', 'Legacy schedule'),
  node('code', 'Configuration and calculation', {
    language: 'javaScript', jsCode: 'const mode = $env?.MODE; const value = process ["env"].VALUE; return $evaluateExpression("example");',
  }, { typeVersion: 2 }),
  node('executeCommand', 'Legacy command node'),
  node('localFileTrigger', 'Watch import folder'),
  node('code', 'Legacy Python transform', { language: 'python', pythonCode: 'return items' }, { typeVersion: 2 }),
  node('executeWorkflow', 'Local workflow source', { source: 'localFile', options: { waitForSubWorkflow: false } }, { typeVersion: 1.1 }),
  node('editImage', 'Old image transform', {}, { typeVersion: 1 }),
  node('executeWorkflow', 'Unresolved child', { source: 'database', workflowId: 'other-workflow' }),
  node('if', 'Conditional branch', {}, { alwaysOutputData: true }),
  node('slackTrigger', 'Slack notifications'),
  node('compression', 'Unpack archive', { operation: 'decompress' }),
];

test('n8n detects U1–U8 separately from H1–H5 with documented versions and statuses', () => {
  const { upgrade, ...sync } = auditWorkflow(workflow(...allRules));
  const expected = [
    ['U1', '2.0', 'BLOCKER'], ['U1', '3.0', 'BLOCKER'], ['U1', '3.0', 'BLOCKER'],
    ['U2', '2.0', 'BLOCKER'], ['U3', '2.0', 'BLOCKER'],
    ['U4', '2.0', 'BLOCKER'], ['U4', '2.0', 'BLOCKER'],
    ['U5', '2.0', 'BLOCKER'], ['U6', '3.0', 'BLOCKER'], ['U6', '3.0', 'BLOCKER'],
    ['U7', '2.0', 'MANUAL_REVIEW'], ['U8', '3.0', 'MANUAL_REVIEW'],
    ['U8', '3.0', 'MANUAL_REVIEW'], ['U8', '3.0', 'MANUAL_REVIEW'],
  ];
  assert.deepEqual(upgrade.findings.map(({ rule, version, status }) => [rule, version, status]), expected);
  assert.deepEqual(upgrade.summary, { blockers: 10, manualReview: 4 });
  assert.ok(sync.findings.every((finding) => !/^U[1-8]$/.test(finding.rule)));
  assert.equal(sync.summary.risk, 0);
  assert.deepEqual(upgrade.instanceChecks.map(({ id }) => id), ['backups', 'database', 'container', 'publish']);
  for (const item of [...upgrade.findings, ...upgrade.instanceChecks]) {
    assert.equal(new URL(item.source).origin, 'https://docs.n8n.io');
  }
});

test('JavaScript script lookalikes and stale fields do not produce upgrade blockers', () => {
  const review = auditWorkflow(workflow(
    node('code', 'Text and comments', {
      jsCode: [
        '// process.env.MODE; $env.MODE; $evaluateExpression("example");',
        '/* process.env.MODE; $env.MODE; $evaluateExpression("example"); */',
        'const text = "$env.TEST and process.env.VALUE and $evaluateExpression("; ',
        'const other = /process.env.MODE|[$]env.MODE|[$]evaluateExpression/;',
        'const shape = { $env : 1, process: { env: 2 } };',
        'const viaMember = shape.$evaluateExpression("nothing") || shape . process . env;',
        'const namespaced = anotherλprocess.env;',
      ].join('\n'),
    }),
    node('code', 'Native Python', { language: 'pythonNative', jsCode: 'return $env.VALUE;' }, { typeVersion: 2 }),
    node('code', 'Version one script', { language: 'python', jsCode: 'return [];' }, { typeVersion: 1 }),
    node('set', 'Expression still supported', { value: '={{ $evaluateExpression("example") }}' }),
    node('switch', 'Default branch setting'),
    node('compression', 'Create archive', { operation: 'compress' }),
    node('editImage', 'Current image version', {}, { typeVersion: 2 }),
  ));
  assert.deepEqual(review.upgrade.findings, []);
  const shadowed = auditWorkflow(workflow(
    node('code', 'Local compatibility code', {
      jsCode: 'const process = { env: { LOCAL: 1 } }; function $evaluateExpression() { return 1; } return process.env.LOCAL + $evaluateExpression();',
    }),
    node('start', 'Disabled legacy start', {}, { disabled: true }),
    node('executeWorkflow', 'Version unspecified', { source: 'url', options: { waitForSubWorkflow: false } }),
  ));
  assert.equal(shadowed.upgrade.summary.blockers, 0);
  assert.deepEqual(shadowed.upgrade.findings.map(({ rule }) => rule), ['U2', 'U3', 'U1', 'U6']);
});

test('n8n batch accepts arrays and wrapped JSON, resolves the waiting child, and aggregates per workflow', () => {
  const workflows = JSON.parse(fixture);
  const direct = auditWorkflow(fixture);
  assert.deepEqual(auditWorkflow({ workflows }), direct);
  assert.equal(direct.kind, 'batch');
  assert.deepEqual(direct.summary, { workflows: 2, nodes: 7, risk: 0, manualReview: 2 });
  assert.deepEqual(direct.upgrade.summary, { blockers: 4, manualReview: 2 });
  assert.deepEqual(direct.workflows.map(({ label }) => label), ['Workflow 1', 'Workflow 2']);
  assert.match(direct.workflows[0].result.upgrade.findings.find(({ rule }) => rule === 'U7').evidence, /resolves to an exported child/);
  assert.match(auditWorkflow(workflows[0]).upgrade.findings.find(({ rule }) => rule === 'U7').evidence, /cannot be resolved/);
  assert.match(renderMarkdown(direct), /\| Workflow 1 \| 0 \| 2 \| 3 \| 2 \|/);
  assert.equal(renderMarkdown(direct).split('### Instance checklist').length, 2);

  workflows[1].nodes[1].disabled = true;
  assert.ok(!auditWorkflow(workflows).workflows[0].result.upgrade.findings.some(({ rule }) => rule === 'U7'));
  workflows[0].nodes[2].parameters.options.waitForSubWorkflow = false;
  workflows[1].nodes[1].disabled = false;
  assert.ok(!auditWorkflow(workflows).workflows[0].result.upgrade.findings.some(({ rule }) => rule === 'U7'));
});

test('batch limits and malformed inputs fail safely, while an empty draft requires manual review', () => {
  for (const input of [
    [], { workflows: [] }, Array.from({ length: 101 }, () => workflow()),
    [workflow(), { opaque: 'fake key value' }], [{ flow: [] }],
    ' '.repeat(MAX_INPUT_BYTES + 1), workflow(),
  ]) {
    assert.throws(() => auditWorkflow(input), (error) => error instanceof AuditInputError &&
      !error.message.includes('fake key value'));
  }
  const empty = auditWorkflow([workflow()]).workflows[0].result;
  assert.equal(empty.status, 'MANUAL_REVIEW');
  assert.match(empty.findings[0].evidence, /no nodes/);
});

test('batch report suppresses discovered credential values reused as node or workflow labels', () => {
  const marker = 'Sensitive Phrase Example';
  const result = auditWorkflow([
    { ...workflow(node('httpRequest', 'Synthetic reader', { headers: { 'x-api-key': marker } })), name: marker },
    { ...workflow(node('start', marker)), name: marker },
  ]);
  assert.equal(result.summary.risk, 1);
  assert.equal(result.upgrade.summary.blockers, 1);
  assert.ok(!JSON.stringify(result).includes(marker));
  assert.ok(!renderMarkdown(result).includes(marker));
});

test('CLI batch JSON and Markdown use the same bounded evidence model', () => {
  const cli = fileURLToPath(new URL('../bin/audit.mjs', import.meta.url));
  const json = spawnSync(process.execPath, [cli, '--format', 'json', fixturePath], { encoding: 'utf-8' });
  assert.equal(json.status, 0);
  assert.deepEqual(JSON.parse(json.stdout), auditWorkflow(fixture));
  const markdown = spawnSync(process.execPath, [cli, '-'], { encoding: 'utf-8', input: fixture });
  assert.equal(markdown.status, 0);
  assert.equal(markdown.stdout, renderMarkdown(auditWorkflow(fixture)));
});
