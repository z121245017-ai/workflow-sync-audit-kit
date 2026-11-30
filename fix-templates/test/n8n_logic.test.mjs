import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';

const load = (file) => JSON.parse(readFileSync(new URL('../templates/' + file, import.meta.url), 'utf8'));
const workflow = load('n8n_idempotent_upsert_error_workflow.workflow.json');
const errorWorkflow = load('n8n_capture_error_execution.workflow.json');
const findNode = (label) => workflow.nodes.find(({ name }) => name === label);
const expand = 'Require complete window and split pages';
const normalize = 'Validate and normalize the event';
const inspectWrite = 'Check stored values';
const getPages = 'Read canonical source pages';
const upsert = 'Lookup or upsert by immutable key';
const runCode = (name, values) => JSON.parse(JSON.stringify(runInNewContext(
  '(function () { ' + findNode(name).parameters.jsCode + '\n })()',
  { $input: { all: () => values.map((json) => ({ json })) } },
)));
const sale = { event_id: 'SYN-EVT-1', sale_id: 'SYN-1', event_type: 'sale', amount_minor: '900719925474099312', currency: 'USD' };
const refund = { ...sale, event_type: 'refund', refund_id: 'SYN-REFUND-1', event_id: 'SYN-EVT-2', amount_minor: '10' };

test('n8n runtime preparation preserves minor-unit precision, parent identity and separate refund keys', () => {
  const result = runCode(normalize, [{ body: refund }, sale]);
  assert.deepEqual(result.map(({ json }) => json), [
    { currency: 'USD', amount_minor: '10', event_type: 'refund', entry_id: 'SYN-REFUND-1', sale_id: 'SYN-1', event_id: 'SYN-EVT-2' },
    { currency: 'USD', amount_minor: '900719925474099312', event_type: 'sale', entry_id: 'SYN-1', sale_id: 'SYN-1', event_id: 'SYN-EVT-1' },
  ]);
  assert.throws(() => runCode(normalize, [{ ...sale, amount_minor: 123 }]), /Invalid normalized/);
  assert.throws(() => runCode(normalize, [{ ...sale, refund_id: 'SYN-REFUND-1' }]), /Invalid normalized/);
  assert.throws(() => runCode(normalize, [{ ...refund, refund_id: '' }]), /Invalid normalized/);
  assert.throws(() => runCode(normalize, [{ ...refund, amount_minor: '0' }]), /Invalid normalized/);
  assert.throws(() => runCode(inspectWrite, [{ matches: false }]), /Immutable ID conflict/);
  assert.deepEqual(runCode(inspectWrite, [{ matches: true }]), [{ json: { matches: true } }]);
});

test('n8n only emits backfill rows from a finished cursor window', () => {
  assert.deepEqual(runCode(expand, [
    { items: [refund], next_cursor: 'opaque-1' },
    { items: [sale], next_cursor: null },
  ]), [{ json: refund }, { json: sale }]);
  assert.deepEqual(runCode(expand, [{ items: [], next_cursor: null }]), []);
  assert.throws(() => runCode(expand, [{ items: [refund], next_cursor: 'opaque-1' }]), /did not reach/);
  assert.throws(() => runCode(expand, [{ items: [], next_cursor: 'opaque-1' }, { items: [], next_cursor: 'opaque-1' }]), /repeated cursor/);
  assert.throws(() => runCode(expand, [{ items: [] }]), /page shape/);
});

test('n8n ties immediate response, scheduled recovery and bounded failures to the same destination write', () => {
  const trigger = findNode('Receive sale or refund');
  assert.equal(trigger.parameters.responseMode, 'onReceived');
  assert.equal(trigger.parameters.authentication, 'headerAuth');
  const pagination = findNode(getPages).parameters.options.pagination.pagination;
  assert.equal(pagination.parameters.parameters[0].name, 'cursor');
  assert.ok(pagination.limitPagesFetched && pagination.maxRequests > 0 && pagination.requestInterval >= 1000);
  assert.equal(workflow.connections[trigger.name].main[0][0].node, normalize);
  assert.equal(workflow.connections[expand].main[0][0].node, normalize);
  assert.equal(workflow.connections[normalize].main[0][0].node, upsert);
  const write = findNode(upsert);
  assert.match(write.parameters.query, /ON CONFLICT \(event_type, entry_id\)/);
  assert.match(write.parameters.query, /ledger\.event_id = \$4/);
  assert.doesNotMatch(write.parameters.query, /\{\{/);
  assert.equal(write.onError, 'continueErrorOutput');
  assert.equal(workflow.connections[upsert].main[1][0].node, 'Preserve failed execution for replay');
  assert.ok(workflow.settings.errorWorkflow);
  assert.equal(errorWorkflow.nodes[0].type, 'n8n-nodes-base.errorTrigger');
});
