import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { AuditInputError, auditWorkflow, MAX_INPUT_BYTES, renderMarkdown } from '../src/auditor.mjs';

const riskRules = ['H1', 'H2', 'H3', 'H4', 'H5'];
const sample = (name) => readFileSync(new URL(`../fixtures/${name}.json`, import.meta.url), 'utf8');
const cliFile = fileURLToPath(new URL('../bin/audit.mjs', import.meta.url));

function runCli(args, input) {
  return spawnSync(process.execPath, [cliFile, ...args], { input, encoding: 'utf8' });
}

function findingsFor(result, rule, status) {
  return result.findings.filter((finding) => finding.rule === rule && finding.status === status);
}

for (const platform of ['make', 'n8n']) {
  test(`${platform} risky export shows all five risk rules with localized evidence`, () => {
    const result = auditWorkflow(sample(`${platform}-risky`));
    assert.equal(result.platform, platform);
    assert.equal(result.status, 'RISK_FOUND');
    assert.ok(result.summary.nodes >= 4);
    for (const rule of riskRules) {
      const findings = findingsFor(result, rule, 'RISK');
      assert.ok(findings.length, `Missing ${rule} risk`);
      for (const finding of findings) {
        assert.ok(String(finding.node.ref).length > 0);
        assert.ok(finding.node.label.length > 0);
        assert.ok(finding.evidence.length > 0);
        assert.ok(finding.recommendation.length > 0);
      }
    }
    const marker = `fixture-only-${platform}-auth-marker`;
    assert.ok(!JSON.stringify(result).includes(marker));
    assert.ok(!renderMarkdown(result).includes(marker));
    assert.equal(result.summary.risk, result.findings.filter(({ status }) => status === 'RISK').length);
    assert.equal(result.summary.manualReview,
      result.findings.filter(({ status }) => status === 'MANUAL_REVIEW').length);
  });

  test(`${platform} hardened export suppresses the five definite risk signals`, () => {
    const result = auditWorkflow(JSON.parse(sample(`${platform}-hardened`)));
    assert.equal(result.platform, platform);
    assert.ok(['MANUAL_REVIEW', 'NO_SIGNALS'].includes(result.status));
    for (const rule of riskRules) {
      assert.deepEqual(findingsFor(result, rule, 'RISK'), [], `Unexpected ${rule} risk`);
    }
  });
}

test('n8n node names alone do not prove that a keyed lookup exists', () => {
  const workflow = JSON.parse(sample('n8n-risky'));
  const node = workflow.nodes[1];
  const misleadingName = 'Find existing row and upsert by order ID';
  workflow.connections['Watch source rows'].main[0][0].node = misleadingName;
  node.name = misleadingName;
  assert.ok(findingsFor(auditWorkflow(workflow), 'H1', 'RISK').length > 0);
});

test('n8n credential references and expression headers are not literal keys', () => {
  const workflow = JSON.parse(sample('n8n-risky'));
  const request = workflow.nodes.find((node) => node.type.endsWith('.httpRequest'));
  request.parameters.headerParameters.parameters[0].value = '={{ $vars.ORDERS_API_KEY }}';
  request.credentials = { httpHeaderAuth: { id: 'fixture-credential', name: 'Orders API' } };
  assert.equal(findingsFor(auditWorkflow(workflow), 'H4', 'RISK').length, 0);
});

test('external subworkflow requires manual review', () => {
  const workflow = {
    nodes: [
      { id: 'start', name: 'Start', type: 'n8n-nodes-base.manualTrigger', parameters: {} },
      { id: 'child', name: 'Run child', type: 'n8n-nodes-base.executeWorkflow',
        parameters: { source: 'database', workflowId: { __rl: true, mode: 'list', value: 'fixture-child' } } },
    ],
    connections: { Start: { main: [[{ node: 'Run child', type: 'main', index: 0 }]] } },
  };
  const result = auditWorkflow(workflow);
  assert.equal(result.platform, 'n8n');
  assert.ok(result.findings.some((finding) => finding.status === 'MANUAL_REVIEW'));
});

test('unknown, mixed, or malformed exports raise AuditInputError', () => {
  for (const input of [
    '{"nodes":[}',
    { hello: 'world' },
    { flow: [{ id: 1, module: 'builtin:Break' }], nodes: [], connections: {} },
  ]) {
    assert.throws(() => auditWorkflow(input), AuditInputError);
  }
});

test('CLI reads JSON from stdin or a file and returns a report for risk findings', () => {
  const standardInput = runCli(['--format', 'json', '-'], sample('make-risky'));
  assert.equal(standardInput.status, 0, standardInput.stderr);
  assert.equal(JSON.parse(standardInput.stdout).status, 'RISK_FOUND');
  assert.equal(standardInput.stderr, '');
  const file = fileURLToPath(new URL('../fixtures/n8n-hardened.json', import.meta.url));
  const fileResult = runCli([file]);
  assert.equal(fileResult.status, 0, fileResult.stderr);
  assert.match(fileResult.stdout, /^# /);
  assert.equal(fileResult.stderr, '');
});

test('CLI input errors do not echo text, bytes, or file names', () => {
  const marker = 'do-not-echo-this-test-marker';
  for (const [args, input] of [
    [['-'], `{"${marker}":[}`],
    [['-'], Buffer.from([0xff, 0xfe])],
    [[`missing-${marker}.json`], ''],
    [['--format', marker, '-'], '{}'],
  ]) {
    const result = runCli(args, input);
    assert.equal(result.status, 2);
    assert.equal(result.stdout, '');
    assert.ok(result.stderr.length > 0);
    assert.ok(!result.stderr.includes(marker));
  }
});

test('CLI rejects oversized exports before parsing', () => {
  const folder = mkdtempSync(join(tmpdir(), 'workflow-audit-'));
  try {
    const file = join(folder, 'oversized.json');
    writeFileSync(file, Buffer.alloc(MAX_INPUT_BYTES + 1, 0x20));
    const result = runCli([file]);
    assert.equal(result.status, 2);
    assert.equal(result.stdout, '');
    assert.match(result.stderr, /no larger than/);
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
});
