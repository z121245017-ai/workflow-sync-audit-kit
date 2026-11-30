import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { createContext, Script } from 'node:vm';
import { auditWorkflow } from '../../blueprint-auditor/src/auditor.mjs';

const template = (file) => readFileSync(new URL('../templates/' + file, import.meta.url), 'utf8');
const schemas = {
  Events: ['event_id', 'sale_id', 'event_type', 'amount_minor', 'currency', 'refund_id'],
  Sales: ['sale_id', 'currency', 'gross_amount_minor', 'refund_amount_minor', 'refund_status'],
};

const sale = {
  event_id: 'SYN-EVENT-SALE-01',
  sale_id: 'SYN-SALE-01',
  event_type: 'sale',
  amount_minor: '2800',
  currency: 'USD',
};
const refund = {
  event_id: 'SYN-EVENT-REFUND-01',
  sale_id: sale.sale_id,
  event_type: 'refund',
  amount_minor: '420',
  currency: sale.currency,
  refund_id: 'SYN-REFUND-01',
};
const missingSale = {
  ...sale,
  event_id: 'SYN-EVENT-SALE-02',
  sale_id: 'SYN-SALE-02',
  amount_minor: '900719925474099312',
  currency: 'GBP',
};

function createWriteFault() {
  let target;
  return {
    failOnce(table) { target = table; },
    check(table) {
      if (target === table) {
        target = undefined;
        throw new Error('Synthetic projection write failure');
      }
    },
  };
}

function airtableHarness() {
  const records = { Events: [], Sales: [] };
  const fault = createWriteFault();
  const base = {
    getTable(name) {
      assert.ok(Object.hasOwn(schemas, name), 'Unexpected Airtable table: ' + name);
      const rows = records[name];
      return {
        async selectRecordsAsync({ fields = schemas[name] } = {}) {
          for (const field of fields) assert.ok(schemas[name].includes(field));
          return { records: rows.map((fields, index) => ({
            id: 'recTest-' + index,
            getCellValue(field) {
              assert.ok(schemas[name].includes(field));
              return fields[field] ?? null;
            },
          })) };
        },
        async createRecordAsync(fields) {
          fault.check(name);
          for (const field of Object.keys(fields)) assert.ok(schemas[name].includes(field));
          rows.push(structuredClone(fields));
          return 'recTest-' + (rows.length - 1);
        },
        async updateRecordAsync(id, fields) {
          fault.check(name);
          for (const field of Object.keys(fields)) assert.ok(schemas[name].includes(field));
          const index = rows.findIndex((_, position) => id === 'recTest-' + position);
          assert.notEqual(index, -1, 'Unexpected Airtable record ID');
          Object.assign(rows[index], structuredClone(fields));
        },
      };
    },
  };

  const worker = new Script('(async () => {\n' + template('airtable_script_idempotent_upsert.js') + '\n})()');
  return {
    events: () => structuredClone(records.Events),
    sales: () => structuredClone(records.Sales),
    failOnce: fault.failOnce,
    async send(event) {
      const output = new Map();
      const context = createContext({
        base,
        input: { config: () => ({ event: JSON.stringify(event) }) },
        output,
      });
      await worker.runInContext(context);
      assert.ok(output.has('result'), 'Airtable Automation did not report an operation result');
      return structuredClone(output.get('result'));
    },
  };
}

function appsScriptHarness() {
  const grid = Object.fromEntries(Object.entries(schemas).map(([name, columns]) => [name, [[...columns]]]));
  const capacity = { Events: 2, Sales: 2 };
  const fault = createWriteFault();
  const lock = { held: false, acquired: 0, released: 0, flushed: 0 };
  const LockService = {
    getScriptLock() {
      return {
        waitLock(timeout) {
          assert.ok(timeout > 0);
          assert.equal(lock.held, false);
          lock.held = true;
          lock.acquired += 1;
        },
        releaseLock() {
          assert.equal(lock.held, true);
          lock.held = false;
          lock.released += 1;
        },
      };
    },
  };
  const spreadsheet = {
    getSheetByName(name) {
      assert.ok(Object.hasOwn(schemas, name), 'Unexpected sheet: ' + name);
      const rows = grid[name];
      return {
        getLastRow: () => rows.length,
        getMaxRows: () => capacity[name],
        insertRowsAfter(after, count) {
          assert.ok(lock.held, 'Row expansion ran outside the script lock');
          assert.equal(after, capacity[name]);
          capacity[name] += count;
        },
        getRange(row, col, height, width) {
          assert.ok(lock.held, 'Sheet accessed without the script lock');
          assert.ok(row + height - 1 <= capacity[name]);
          return {
            getValues() {
              return Array.from({ length: height }, (_, r) =>
                Array.from({ length: width }, (_, c) => rows[row + r - 1]?.[col + c - 1] ?? ''));
            },
            setRichTextValues(values) {
              assert.ok(lock.held, 'Sheet write ran outside the script lock');
              fault.check(name);
              assert.equal(values.length, height);
              for (let r = 0; r < height; r++) {
                assert.equal(values[r].length, width);
                const target = rows[row + r - 1] ?? (rows[row + r - 1] = []);
                for (let c = 0; c < width; c++) target[col + c - 1] = values[r][c].getText();
              }
            },
          };
        },
      };
    },
  };
  const SpreadsheetApp = {
    getActiveSpreadsheet: () => spreadsheet,
    newRichTextValue() {
      let text;
      return {
        setText(value) {
          assert.equal(typeof value, 'string');
          text = value;
          return this;
        },
        build: () => ({ getText: () => text }),
      };
    },
    flush() {
      assert.ok(lock.held, 'Flush ran outside the script lock');
      lock.flushed += 1;
    },
  };

  const context = createContext({ LockService, SpreadsheetApp });
  new Script(template('apps_script_idempotent_upsert.gs')).runInContext(context);
  const invoke = new Script('applySheetEvent(currentEvent)');
  function read(name) {
    return grid[name].slice(1).map((row) => Object.fromEntries(schemas[name].map((column, i) => [column, row[i]])));
  }
  return {
    events: () => read('Events'),
    sales: () => read('Sales'),
    failOnce: fault.failOnce,
    lock,
    async send(event) {
      context.currentEvent = structuredClone(event);
      return structuredClone(invoke.runInContext(context));
    },
  };
}

function assertProjection(harness, { id = sale.sale_id, gross = '2800', reimbursed = '0',
  currency = 'USD', status = 'not_refunded' } = {}) {
  const rows = harness.sales().filter((row) => row.sale_id === id);
  assert.equal(rows.length, 1);
  assert.deepEqual({
    gross: rows[0].gross_amount_minor === '' ? null : rows[0].gross_amount_minor,
    reimbursed: rows[0].refund_amount_minor,
    currency: rows[0].currency,
    status: rows[0].refund_status,
  }, { gross, reimbursed, currency, status });
}

for (const [platform, makeHarness] of [['Airtable Automation', airtableHarness], ['Apps Script', appsScriptHarness]]) {
  test(platform + ' writes one sale with exact amount and currency', async () => {
    const harness = makeHarness();
    assert.equal((await harness.send(sale)).status, 'applied');
    assert.equal(harness.events().length, 1);
    assert.equal(harness.events()[0].event_id, sale.event_id);
    assertProjection(harness);
  });

  test(platform + ' exact replay keeps one journal event and one sale row', async () => {
    const harness = makeHarness();
    await harness.send(sale);
    const original = harness.sales();
    assert.equal((await harness.send(sale)).status, 'replayed');
    assert.equal(harness.events().length, 1);
    assert.deepEqual(harness.sales(), original);
  });

  test(platform + ' joins a refund that arrived first without changing the sale gross', async () => {
    const harness = makeHarness();
    await harness.send(refund);
    assertProjection(harness, { gross: null, reimbursed: '420', status: 'pending_sale' });
    await harness.send(sale);
    assertProjection(harness, { reimbursed: '420', status: 'partially_refunded' });
    assert.deepEqual(harness.events().map((row) => row.event_id), [refund.event_id, sale.event_id]);
    assert.equal((await harness.send(refund)).status, 'replayed');
    assertProjection(harness, { reimbursed: '420', status: 'partially_refunded' });
  });

  test(platform + ' backfills a missing sale and keeps its original large amount', async () => {
    const harness = makeHarness();
    await harness.send(sale);
    const [before] = harness.sales();
    assert.equal(harness.sales().some((row) => row.sale_id === missingSale.sale_id), false);
    await harness.send(missingSale);
    assert.equal(harness.sales().length, 2);
    assert.equal(harness.events().length, 2);
    assert.deepEqual(harness.sales().find((row) => row.sale_id === sale.sale_id), before);
    assertProjection(harness, { id: missingSale.sale_id, gross: missingSale.amount_minor, currency: 'GBP' });
    assert.equal((await harness.send(missingSale)).status, 'replayed');
    assert.equal(harness.sales().length, 2);
    assert.equal(harness.events().length, 2);
  });

  test(platform + ' invalid or conflicting immutable events leave both stores intact', async () => {
    const harness = makeHarness();
    await harness.send(sale);
    const before = { events: harness.events(), sales: harness.sales() };
    for (const [event, expected] of [
      [{ ...sale, amount_minor: '2801' }, /different immutable values/],
      [{ ...missingSale, amount_minor: '10.2' }, /nonnegative integer string/],
      [{ ...refund, currency: 'EUR' }, /same currency/],
    ]) {
      await assert.rejects(harness.send(event), expected);
      assert.deepEqual({ events: harness.events(), sales: harness.sales() }, before);
    }
  });

  test(platform + ' retry rebuilds a failed projection from the journal', async () => {
    const harness = makeHarness();
    harness.failOnce('Sales');
    await assert.rejects(harness.send(sale), /Synthetic projection write failure/);
    assert.equal(harness.events().length, 1);
    assert.equal(harness.sales().length, 0);
    if (harness.lock) {
      assert.equal(harness.lock.held, false);
      assert.equal(harness.lock.released, 1);
      assert.equal(harness.lock.flushed, 1, 'The journal must be flushed before the projection write');
    }
    assert.equal((await harness.send(sale)).status, 'replayed');
    assertProjection(harness);
    assert.equal(harness.events().length, 1);
    if (harness.lock) {
      assert.equal(harness.lock.held, false);
      assert.equal(harness.lock.acquired, 2);
      assert.equal(harness.lock.released, 2);
      assert.equal(harness.lock.flushed, 2);
    }
  });
}

for (const [platform, file] of [
  ['make', 'make_idempotent_upsert_dlq.blueprint.json'],
  ['make', 'make_scheduled_reconcile.blueprint.json'],
  ['n8n', 'n8n_idempotent_upsert_error_workflow.workflow.json'],
]) {
  test(file + ' has no definite H1–H5 static risks', (context) => {
    const result = auditWorkflow(template(file));
    assert.equal(result.platform, platform);
    assert.ok(result.summary.nodes > 0);
    const risks = result.findings.filter(({ status, rule }) => status === 'RISK' && /^H[1-5]$/.test(rule));
    assert.deepEqual(risks, []);
    assert.equal(result.summary.risk, 0);
    assert.equal(result.summary.manualReview, result.findings.filter(({ status }) => status === 'MANUAL_REVIEW').length);
    assert.ok(['MANUAL_REVIEW', 'NO_SIGNALS'].includes(result.status));
    context.diagnostic(result.summary.manualReview + ' manual checks remain for authorized staging.');
  });
}
