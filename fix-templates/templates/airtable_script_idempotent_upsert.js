// Create text fields named in EVENT_FIELDS and SALE_FIELDS on the Events and Sales tables.
// Run this from one serialized writer, including retries and backfill. This script cannot lock Airtable.
// The Events table is the journal. A repeat invocation rebuilds the Sales row after an interrupted write.

const EVENT_FIELDS = ['event_id', 'sale_id', 'event_type', 'amount_minor', 'currency', 'refund_id'];
const SALE_FIELDS = ['sale_id', 'currency', 'gross_amount_minor', 'refund_amount_minor', 'refund_status'];

function validateIdentifier(value, field) {
  if (typeof value !== 'string' || !value.trim() || value.length > 512 || /[\u0000-\u001f\u007f-\u009f]/.test(value)) {
    throw new Error(field + ' must be nonempty text.');
  }
  return value;
}

function normalizeEvent(value) {
  if (typeof value === 'string') {
    try {
      value = JSON.parse(value);
    } catch {
      throw new Error('Event input must be valid JSON.');
    }
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Expected an event object.');
  const event = {
    event_id: validateIdentifier(value.event_id, 'event_id'),
    sale_id: validateIdentifier(value.sale_id, 'sale_id'),
    event_type: value.event_type,
    amount_minor: value.amount_minor,
    currency: value.currency,
    refund_id: value.refund_id ?? '',
  };
  if (!['sale', 'refund'].includes(event.event_type)) throw new Error('event_type must be sale or refund.');
  if (typeof event.amount_minor !== 'string' || !/^(0|[1-9][0-9]{0,127})$/.test(event.amount_minor)) {
    throw new Error('amount_minor must be a nonnegative integer string without leading zeros.');
  }
  if (typeof event.currency !== 'string' || !/^[A-Z]{3}$/.test(event.currency)) {
    throw new Error('currency must be a three-letter uppercase code.');
  }
  if (event.event_type === 'refund') {
    validateIdentifier(event.refund_id, 'refund_id');
    if (event.amount_minor === '0') throw new Error('A refund amount must be positive.');
  } else if (event.refund_id !== '') {
    throw new Error('A sale event must leave refund_id empty.');
  }
  return event;
}

function projectSale(journal, incoming) {
  const history = new Map();
  for (const row of journal) {
    const sameEvent = row.event_id === incoming.event_id;
    const sameRefund = incoming.event_type === 'refund' && row.refund_id === incoming.refund_id;
    if (!sameEvent && !sameRefund && row.sale_id !== incoming.sale_id) continue;
    if (row.sale_id !== incoming.sale_id) throw new Error('An event or refund ID is already linked to another sale.');
    const saved = normalizeEvent(row);
    if (history.has(saved.event_id)) throw new Error('The Events journal contains a duplicate event ID.');
    history.set(saved.event_id, saved);
  }

  const previous = history.get(incoming.event_id);
  if (previous && EVENT_FIELDS.some((field) => previous[field] !== incoming[field])) {
    throw new Error('An existing event ID has different immutable values.');
  }
  if (!previous) history.set(incoming.event_id, incoming);

  const refunds = new Map();
  let gross = null;
  let totalRefunded = 0n;
  for (const event of history.values()) {
    if (event.currency !== incoming.currency) throw new Error('Events for the same sale must use the same currency.');
    const amount = BigInt(event.amount_minor);
    if (event.event_type === 'sale') {
      if (gross !== null && gross !== amount) throw new Error('An existing sale ID has a different gross amount.');
      gross = amount;
      continue;
    }
    if (refunds.has(event.refund_id)) {
      if (refunds.get(event.refund_id) !== amount) throw new Error('An existing refund ID has a different amount.');
      continue;
    }
    refunds.set(event.refund_id, amount);
    totalRefunded += amount;
  }

  if (gross !== null && totalRefunded > gross) throw new Error('Refunds exceed the gross amount for this sale.');
  let refundStatus = 'not_refunded';
  if (gross === null) refundStatus = 'pending_sale';
  else if (totalRefunded > 0n) refundStatus = totalRefunded === gross ? 'refunded' : 'partially_refunded';
  return {
    status: previous ? 'replayed' : 'applied',
    sale: {
      sale_id: incoming.sale_id,
      currency: incoming.currency,
      gross_amount_minor: gross === null ? null : gross.toString(),
      refund_amount_minor: totalRefunded.toString(),
      refund_status: refundStatus,
    },
  };
}

function readFields(record, fields) {
  return Object.fromEntries(fields.map((field) => [field, record.getCellValue(field)]));
}

async function applyAirtableEvent(base, event) {
  const incoming = normalizeEvent(event);
  const eventsTable = base.getTable('Events');
  const salesTable = base.getTable('Sales');
  const events = await eventsTable.selectRecordsAsync({ fields: EVENT_FIELDS });
  const sales = await salesTable.selectRecordsAsync({ fields: SALE_FIELDS });
  const journal = events.records.map((record) => readFields(record, EVENT_FIELDS));
  const matches = sales.records.filter((record) => record.getCellValue('sale_id') === incoming.sale_id);
  if (matches.length > 1) throw new Error('The Sales table contains a duplicate sale ID.');

  const result = projectSale(journal, incoming);
  if (result.status === 'applied') {
    await eventsTable.createRecordAsync({ ...incoming, refund_id: incoming.refund_id || null });
  }
  const existing = matches[0];
  if (!existing) {
    await salesTable.createRecordAsync(result.sale);
  } else if (SALE_FIELDS.some((field) => (existing.getCellValue(field) ?? '') !== (result.sale[field] ?? ''))) {
    await salesTable.updateRecordAsync(existing.id, result.sale);
  }
  return result;
}

async function runAirtableAutomation() {
  const result = await applyAirtableEvent(base, input.config().event);
  output.set('result', result);
}

if (typeof input !== 'undefined') await runAirtableAutomation();
