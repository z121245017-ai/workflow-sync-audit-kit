import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';

const sampleAuditor = new URL('../../workflow-blueprint-auditor/src/auditor.mjs', import.meta.url);
const sampleLayout = existsSync(sampleAuditor);
const auditor = sampleLayout
  ? sampleAuditor
  : new URL('../../../blueprint-auditor/src/auditor.mjs', import.meta.url);
const { auditWorkflow } = await import(auditor.href);
const templateDir = new URL(sampleLayout ? '../n8n-creator-templates/' : '../', import.meta.url);

const templates = [
  ['01_stripe_to_airtable_idempotent_sync.json', 'n8n-nodes-base.stripeTrigger'],
  ['02_shopify_missed_order_backfill_reconciler.json', 'n8n-nodes-base.scheduleTrigger'],
  ['03_n8n_pre_upgrade_v2_v3_self_auditor.json', 'n8n-nodes-base.manualTrigger'],
];
const stickyType = 'n8n-nodes-base.stickyNote';
const defaultName = /^(?:Code|HTTP Request|If|Switch|Wait|Sticky Note|Airtable|Stripe|Schedule Trigger)\s*\d*$/i;
const load = (file) => JSON.parse(readFileSync(new URL(file, templateDir), 'utf8'));
const wordCount = (text) => (text.match(/\b[\p{L}\p{N}]+(?:['-][\p{L}\p{N}]+)*/gu) ?? []).length;

function connectionGraph(workflow, nodes) {
  assert.ok(workflow.connections && typeof workflow.connections === 'object' &&
    !Array.isArray(workflow.connections));
  const adjacency = new Map();
  for (const [name, ports] of Object.entries(workflow.connections)) {
    const node = nodes.get(name);
    assert.ok(node && node.type !== stickyType, 'Connections start at a known execution node');
    assert.deepEqual(Object.keys(ports), ['main']);
    assert.ok(Array.isArray(ports.main), 'Main ports are indexed arrays');
    if (node.onError === 'continueErrorOutput') {
      assert.ok(ports.main.length >= 2 && ports.main.at(-1)?.length,
        'A node with a separate error output connects that output');
    }
    const destinations = [];
    for (const output of ports.main) {
      assert.ok(Array.isArray(output), 'Each main port has a connection array');
      for (const edge of output) {
        assert.equal(edge.type, 'main');
        assert.equal(edge.index, 0);
        const target = nodes.get(edge.node);
        assert.ok(target && target.type !== stickyType, 'Connections end at a known execution node');
        destinations.push(edge.node);
      }
    }
    adjacency.set(name, destinations);
  }
  return adjacency;
}

function reachableFrom(triggers, adjacency) {
  const pending = triggers.map(({ name }) => name);
  const visited = new Set();
  while (pending.length) {
    const name = pending.pop();
    if (visited.has(name)) continue;
    visited.add(name);
    pending.push(...(adjacency.get(name) ?? []));
  }
  return visited;
}

function overlap(a, b) {
  return a.x < b.x + b.width && b.x < a.x + a.width &&
    a.y < b.y + b.height && b.y < a.y + a.height;
}

for (const [file, requiredTrigger] of templates) {
  test(file + ' is a portable inactive export with connected built-in nodes', () => {
    const workflow = load(file);
    assert.ok(typeof workflow.name === 'string' && workflow.name.length > 0);
    assert.equal(workflow.active, false);
    assert.ok(Array.isArray(workflow.nodes) && workflow.nodes.length >= 4);
    assert.deepEqual(Object.keys(workflow.pinData ?? {}), []);
    assert.ok(!workflow.meta?.instanceId && !workflow.shared, 'Instance/account metadata stays out of exported templates');

    const nodes = new Map();
    const ids = new Set();
    const executionPositions = new Set();
    for (const node of workflow.nodes) {
      assert.equal(typeof node.name, 'string');
      assert.ok(node.name.trim() && !nodes.has(node.name) && !defaultName.test(node.name),
        'Node names are unique and describe their action');
      nodes.set(node.name, node);
      assert.equal(typeof node.id, 'string');
      assert.ok(node.id.trim() && !ids.has(node.id), 'Node IDs are nonempty and unique');
      ids.add(node.id);
      assert.match(node.type, /^n8n-nodes-base\.[A-Za-z][A-Za-z0-9]*$/);
      assert.ok(Number.isFinite(node.typeVersion) && node.typeVersion > 0);
      assert.ok(Array.isArray(node.position) && node.position.length === 2 && node.position.every(Number.isFinite));
      if (node.type !== stickyType) {
        const position = node.position.join(',');
        assert.ok(!executionPositions.has(position), 'Execution nodes do not share the same canvas position');
        executionPositions.add(position);
      }
      assert.deepEqual(Object.keys(node.credentials ?? {}), []);
      const inlineCode = node.parameters?.jsCode ?? node.parameters?.pythonCode ?? '';
      assert.ok(!/(?:^|\n)\s*(?:import\s|from\s+\w+\s+import\s)|\b(?:require|import)\s*\(/.test(inlineCode),
        'Code nodes run without imported modules');
    }

    const adjacency = connectionGraph(workflow, nodes);
    const triggers = workflow.nodes.filter(({ type }) => /Trigger$|\.webhook$/.test(type));
    assert.ok(triggers.some(({ type }) => type === requiredTrigger), 'Expected primary trigger');
    const reachable = reachableFrom(triggers, adjacency);
    for (const node of workflow.nodes.filter(({ type }) => type !== stickyType)) {
      assert.ok(reachable.has(node.name), 'All executable nodes are reachable from a trigger');
      if (node.onError === 'continueErrorOutput') assert.ok(adjacency.has(node.name), 'Separate error ports are connected');
    }

    const exported = JSON.stringify(workflow);
    assert.ok(!/\b(?:sk_live_|sk_test_|rk_live_|rk_test_|shpat_|shpca_|shpss_|whsec_)[a-z0-9_-]{12,}|\b(?:app|tbl|rec)[A-Za-z0-9]{14}\b/i.test(exported),
      'Literal payment credentials and Airtable account IDs stay out of templates');
    assert.ok(!/(?:hooks\.slack\.com\/services\/|discord(?:app)?\.com\/api\/webhooks\/|\/webhook(?:-test)?\/[A-Za-z0-9_-]{12,})/i.test(exported),
      'No deployment webhook URL is baked into the export');
    const emails = exported.match(/[A-Z0-9.%_+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi) ?? [];
    assert.ok(emails.every((email) => /@example\.(?:invalid|com|test)$/i.test(email)), 'Only example email addresses are permitted');
  });

  test(file + ' has a readable overview and nonoverlapping documentation notes', () => {
    const { nodes } = load(file);
    const notes = nodes.filter(({ type }) => type === stickyType);
    const execution = nodes.filter(({ type }) => type !== stickyType);
    const overviewNotes = notes.filter(({ parameters }) => (parameters.color ?? 1) === 1);
    assert.equal(overviewNotes.length, 1, 'Exactly one yellow overview note');
    const [overview] = overviewNotes;
    const content = overview.parameters.content;
    const words = wordCount(content);
    assert.ok(words >= 100 && words <= 300, 'The overview has 100 to 300 words');
    assert.match(content, /^### How it works\s*$/m);
    const setup = content.match(/^### Setup\s*$([\s\S]+)/m)?.[1];
    assert.ok(setup, 'The overview includes setup instructions');
    assert.match(setup, /\b(?:test|check|replay|verify)\b/i, 'Setup explains how to verify a run');
    assert.ok(execution.every(({ position }) => overview.position[0] <= position[0] && overview.position[1] <= position[1]),
      'The overview starts above and to the left of the execution nodes');

    if (execution.length >= 4) {
      assert.ok(notes.some(({ parameters }) => parameters.color === 7), 'Section notes cover a larger workflow');
    }
    const rectangles = notes.map(({ parameters, position }) => {
      assert.ok(typeof parameters.content === 'string' && parameters.content.trim());
      const { width, height } = parameters;
      assert.ok(Number.isFinite(width) && width > 0 && Number.isFinite(height) && height > 0,
        'Documentation has a visible canvas size');
      if (parameters.color === 7) assert.ok(wordCount(parameters.content) < 50, 'A section note has fewer than 50 words');
      return { x: position[0], y: position[1], width, height };
    });
    for (let index = 0; index < rectangles.length; index += 1) {
      for (const previous of rectangles.slice(0, index)) {
        assert.ok(!overlap(rectangles[index], previous), 'Documentation notes do not overlap one another');
      }
    }
  });

  test(file + ' keeps manual review while passing the two static audit gates', () => {
    const workflow = load(file);
    const result = auditWorkflow(workflow);
    assert.equal(result.platform, 'n8n');
    assert.equal(result.summary.risk, 0);
    assert.equal(result.upgrade.summary.blockers, 0);
    assert.ok(result.summary.manualReview > 0, 'Static evidence keeps runtime-dependent checks visible');
    assert.ok(result.upgrade.instanceChecks.length > 0, 'Instance-level checks remain outside the upgrade blocker count');
  });
}

const upgradeTemplate = load('03_n8n_pre_upgrade_v2_v3_self_auditor.json');
const upgradeCode = upgradeTemplate.nodes.find(({ name }) => name === 'Build static upgrade report').parameters.jsCode;

function replayUpgrade(pages) {
  const input = pages.map(body => ({json: {statusCode: 200, body}}));
  const output = runInNewContext('(() => {\n' + upgradeCode + '\n})()', {
    $input: { all: () => input },
  }, { timeout: 2000 });
  return JSON.parse(JSON.stringify(output[0].json));
}

test('upgrade template embeds the same rules as the offline auditor', () => {
  const upgrade = readFileSync(new URL('n8n-upgrade.mjs', auditor), 'utf8')
    .replace(/export function /g, 'function ').trimEnd();
  const scanner = readFileSync(auditor, 'utf8').split('\n').slice(1).join('\n')
    .split('\nfunction appendUpgrade(')[0].replace(/\nexport /g, '\n').trim();
  const embedded = upgradeCode.split('// BEGIN BUNDLED AUDITOR\n')[1]?.split('\n// END BUNDLED AUDITOR')[0];
  assert.equal(embedded, upgrade + '\n\n' + scanner);
  assert.ok(upgradeTemplate.nodes.some(({ type }) => type === 'n8n-nodes-base.scheduleTrigger'));
  assert.equal(upgradeTemplate.settings.saveDataSuccessExecution, 'none');
  assert.equal(upgradeTemplate.settings.saveDataErrorExecution, 'none');
  assert.equal(upgradeTemplate.settings.saveManualExecutions, false);
});

const legacy = {
  id: 'workflow-a', name: 'Private workflow label',
  nodes: [{name:'Private node label', id:'legacy-start', type:'n8n-nodes-base.start', parameters:{}}],
  connections: {},
};
const current = {
  id: 'workflow-b', name: 'Second private workflow label',
  nodes: [{
    name:'Script with arbitrary content', id:'custom-script', type:'n8n-nodes-base.code', typeVersion: 2,
    parameters:{jsCode:"throw new Error('Private program body');"},
  }],
  connections: {},
};

test('upgrade report keeps review and blockers from both pages without copying workflow content', () => {
  const result = replayUpgrade([{data:[legacy], nextCursor:'next-page'}, {data:[current], nextCursor:null}]);
  const expected = auditWorkflow([legacy,current]);
  assert.equal(result.status, 'FINDINGS');
  assert.equal(result.summary.workflows, 2);
  assert.equal(result.summary.upgradeBlockers, expected.upgrade.summary.blockers);
  assert.equal(result.summary.syncManualChecks, expected.summary.manualReview);
  assert.deepEqual(result.workflows.map(({workflowId}) => workflowId), ['workflow-a','workflow-b']);
  assert.ok(result.instanceChecks.length > 0);
  assert.match(result.markdown, /## Instance checks/);
  assert.doesNotMatch(JSON.stringify(result), /Private (?:workflow label|node label|program body)/);
});

test('upgrade report stops on partial, duplicate or malformed pages and identifies an empty list', () => {
  assert.throws(() => replayUpgrade([{data:[legacy], nextCursor:'unfinished'}]), /incomplete/i);
  assert.throws(() => replayUpgrade([{data:[legacy], nextCursor:'next'}, {data:[legacy], nextCursor:null}]), /repeated IDs/i);
  assert.throws(() => replayUpgrade([{data:[{id:'invalid'}], nextCursor:null}]), /incomplete workflow/i);
  assert.equal(replayUpgrade([{data:[], nextCursor:null}]).status, 'EMPTY');
});
