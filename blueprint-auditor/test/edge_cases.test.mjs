import assert from 'node:assert/strict';
import { test } from 'node:test';
import { AuditInputError, auditWorkflow, renderMarkdown } from '../src/auditor.mjs';

const node = (name, type, parameters = {}, settings = {}) => ({
  name, type: 'n8n-nodes-base.' + type, parameters, ...settings,
});
const connection = (name) => ({ node: name, type: 'main', index: 0 });
const edge = (...names) => ({ main: [names.map(connection)] });
const rule = (result, key) => result.findings.filter((finding) => finding.rule === key);

test('a lookup without a gate and a bypass of a guarded path remain H1 risks', () => {
  const nodes = [
    node('Webhook', 'webhook'),
    node('Find row', 'airtable', { operation: 'search' }),
    node('Gate', 'if', { conditions: { conditions: [{ leftValue: 'lookup result' }] } }),
    node('Create row', 'airtable', { operation: 'create' }),
  ];
  const graph = {
    nodes,
    connections: {
      Webhook: edge('Find row'),
      'Find row': edge('Create row'),
    },
  };
  assert.equal(rule(auditWorkflow(graph), 'H1')[0].status, 'RISK');
  graph.connections['Find row'] = edge('Gate');
  graph.connections.Gate = edge('Create row');
  assert.equal(rule(auditWorkflow(graph), 'H1')[0].status, 'MANUAL_REVIEW');
  graph.connections.Webhook = edge('Find row', 'Create row');
  assert.equal(rule(auditWorkflow(graph), 'H1')[0].status, 'RISK');
});

test('an n8n continue-on-error setting is not recovery, even with an error workflow', () => {
  const nodes = [
    node('Write invoice', 'quickbooks', { operation: 'create' }, { onError: 'continueRegularOutput' }),
  ];
  const settings = { errorWorkflow: 'fixture-error-workflow' };
  const result = auditWorkflow({ nodes, connections: {}, settings });
  assert.equal(rule(result, 'H2')[0].status, 'RISK');
});

test('a dynamic target after an update trigger is H3 manual review', () => {
  const nodes = [
    node('Watch sales rows', 'googleSheetsTrigger', {
      event: 'rowUpdate', documentId: 'fixture-sales-doc', sheetName: 'Sales',
    }),
    node('Update sales row', 'googleSheets', {
      operation: 'update', documentId: 'fixture-sales-doc', sheetName: '={{ $json.sheetName }}',
    }),
  ];
  const connections = { 'Watch sales rows': edge('Update sales row') };
  const result = auditWorkflow({ nodes, connections });
  assert.equal(rule(result, 'H3')[0].status, 'MANUAL_REVIEW');
  nodes[1].parameters.sheetName = 'Archive';
  assert.deepEqual(rule(auditWorkflow({ nodes, connections }), 'H3'), []);
});

test('literal keys and URLs never appear in results, even when copied to another node name', () => {
  const marker = 'fixture copied secret';
  const address = 'https://orders.invalid/v1/orders?api_key=fixture-uri-marker';
  const nodes = [
    node(marker, 'httpRequest', {
      url: address,
      jsonHeaders: JSON.stringify({ 'X-Api-Key': marker }),
    }, { disabled: true }),
    node('Retry ' + marker, 'httpRequest', { url: '/orders', method: 'POST' }),
    node(address, 'httpRequest', { url: '/orders', method: 'POST' }),
  ];
  const result = auditWorkflow({ nodes, connections: {} });
  assert.equal(rule(result, 'H4').length, 1);
  for (const report of [JSON.stringify(result), renderMarkdown(result)]) {
    assert.ok(!report.includes(marker));
    assert.ok(!report.includes('fixture-uri-marker'));
    assert.ok(!report.includes('orders.invalid'));
  }
});

test('environment references remain outside H4 but quoted constants in expressions are flagged', () => {
  const request = node('Read orders', 'httpRequest', {
    headers: [{ name: 'Authorization', value: 'Bearer {{ $env.ORDERS_CREDENTIAL }}' }],
  });
  const workflow = { nodes: [request], connections: {} };
  assert.deepEqual(rule(auditWorkflow(workflow), 'H4'), []);
  request.parameters.headers[0].value = "={{ 'fixture-only-constant' }}";
  request.name = 'Read fixture-only-constant';
  const result = auditWorkflow(workflow);
  assert.equal(rule(result, 'H4').length, 1);
  assert.ok(!JSON.stringify(result).includes('fixture-only-constant'));
});

test('H5 distinguishes a scheduled collection read, single-resource read, and dynamic read', () => {
  const nodes = [
    node('Timer', 'scheduleTrigger'),
    node('Read invoice', 'httpRequest', { url: 'https://orders.invalid/v1/orders/123/address' }),
    node('Read invoices', 'httpRequest', { url: 'https://orders.invalid/v1/customers/123/orders.json' }),
    node('Dynamic URL', 'httpRequest', { url: '={{ $json.sourceUrl }}' }),
  ];
  const connections = { Timer: edge('Read invoice', 'Read invoices', 'Dynamic URL') };
  const findings = rule(auditWorkflow({ nodes, connections }), 'H5');
  assert.deepEqual(findings.map(({ node, status }) => [node.label, status]), [
    ['Read invoices', 'RISK'],
    ['Dynamic URL', 'MANUAL_REVIEW'],
  ]);
});

test('flat Make inventories remain manual and mixed exports are rejected', () => {
  const modules = [{ id: 1, module: 'airtable:ActionCreateRecord' }];
  const result = auditWorkflow({ modules, metadata: {} });
  assert.ok(rule(result, 'SCOPE').some((finding) => finding.status === 'MANUAL_REVIEW'));
  assert.deepEqual(rule(result, 'H1'), []);
  const nodes = [node('Start', 'manualTrigger')];
  assert.throws(() => auditWorkflow({ nodes, connections: {}, modules }), AuditInputError);
});

test('a Make collection read without exported schedule settings requires review', () => {
  const flow = [{
    id: 1,
    module: 'http:ActionSendData',
    mapper: { url: 'https://orders.invalid/orders', method: 'get' },
  }];
  assert.equal(rule(auditWorkflow({ flow }), 'H5')[0].status, 'MANUAL_REVIEW');
  assert.equal(rule(auditWorkflow({ flow, scheduling: { type: 'immediately' } }), 'H5').length, 0);
});
