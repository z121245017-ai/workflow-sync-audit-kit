# Workflow repair templates

Reference fixes for a transaction feed that drops, duplicates, or mislinks records. The fixtures are synthetic. The Make and n8n graphs are checked by the local blueprint auditor, which still returns manual-review findings. The Airtable and Apps Script code is executed against Node.js stubs. Import, connections, retries, concurrency, cursor semantics, and reconciliation must be checked in an authorized staging environment before activation.

## Input contract

Normalize and authenticate provider events upstream. Use one credentialed, authorized writer and one namespace per shop, or namespace provider IDs before they reach any shared ledger. The sale and refund identities and their amounts are immutable in this reference. Use an explicit adjustment path if the source permits corrections.

```json
{"event_id":"SYN-EVT-1","sale_id":"SYN-SALE-1","event_type":"sale","amount_minor":"1999","currency":"USD"}
{"event_id":"SYN-EVT-2","sale_id":"SYN-SALE-1","event_type":"refund","refund_id":"SYN-REFUND-1","amount_minor":"200","currency":"USD"}
```

Keep IDs and minor-unit amounts as strings through the source adapter. Use ASCII identifiers up to 128 characters composed of letters, digits, dots, underscores, colons or hyphens, starting with a letter or digit. Supply a three-letter uppercase currency and a nonnegative integer amount of up to 38 digits with no leading zero except `0`. Use a positive amount and a stable `refund_id` for refunds. Leave `refund_id` empty on sales. A refund arriving early can be recorded before the parent exists. Its amount never replaces the sale gross.

## Make

Import `templates/make_idempotent_upsert_dlq.blueprint.json` as the webhook writer and `templates/make_scheduled_reconcile.blueprint.json` as its separate scheduled backfill. Make allows a single trigger per scenario. Rebind the placeholder resources, HTTP keychains and webhook. Require webhook authentication after binding. Use the immediate schedule for the writer and an interval schedule for the backfill. Keep sequential processing and incomplete executions enabled. [Make blueprint import](https://help.make.com/blueprints) · [Make error handling](https://help.make.com/overview-of-error-handling)

Create separate tables with text fields. These are the Make blueprint's tables, independent of the Airtable script below.

| Table | Fields |
| --- | --- |
| Sales | `sale_id,event_id,gross_amount_minor,currency` |
| Refunds | `refund_id,sale_id,event_id,refund_amount_minor,currency` |
| Checkpoint | `since_utc,before_utc,cursor` |

Preseed one Checkpoint record with an initial closed UTC RFC 3339 time window and an empty cursor. The authorized source receives `since_utc,before_utc,cursor,limit=1` and returns `{events:[]|[event],next_cursor:string,exhausted:boolean}`. Use a stable cursor within a half-open window `[since_utc,before_utc)`. A nonfinal page needs a distinct nonempty cursor. A final page has an empty cursor. Advance only on a valid empty page or when the writer confirms the exact event with HTTP 200 and `{accepted:true,event_id}`. On invalid data or an unconfirmed write the checkpoint stays put. Inspect incomplete executions and the router outcomes before retrying. Confirm the authorized Airtable API records and query fields match the imported modules.

## n8n

Import the inactive `templates/n8n_capture_error_execution.workflow.json` and set the real ID of that workflow in the main workflow's Error Workflow setting. Import `templates/n8n_idempotent_upsert_error_workflow.workflow.json`. Bind webhook header authentication, source header authentication, and a dedicated staging Postgres credential. The main template expects Postgres node type version 2.8 or later for array query bindings. [n8n webhook](https://docs.n8n.io/integrations/builtin/core-nodes/n8n-nodes-base.webhook/) · [Postgres node](https://docs.n8n.io/integrations/builtin/app-nodes/n8n-nodes-base.postgres/) · [Error workflow](https://docs.n8n.io/flow-logic/error-handling/)

In the staging database, create the ledger and refund-link view with the following definitions. Give the workflow credential only the table permissions its statements require. Read the refund-link view for pending and mismatched refunds before counting linked refunds.

```sql
CREATE TABLE workflow_ledger (
  event_type text NOT NULL CHECK (event_type IN ('sale', 'refund')),
  entry_id text NOT NULL,
  sale_id text NOT NULL,
  event_id text NOT NULL UNIQUE,
  amount_minor numeric(38, 0) NOT NULL CHECK (amount_minor >= 0),
  currency text NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  PRIMARY KEY (event_type, entry_id)
);
CREATE INDEX workflow_ledger_sale_id_idx ON workflow_ledger (sale_id);
CREATE VIEW workflow_refund_links AS
SELECT r.entry_id AS refund_id, r.sale_id, r.amount_minor, r.currency,
  CASE
    WHEN s.entry_id IS NULL THEN 'pending_sale'
    WHEN r.currency <> s.currency THEN 'currency_mismatch'
    ELSE 'linked'
  END AS link_status
FROM workflow_ledger r
LEFT JOIN workflow_ledger s
  ON s.event_type = 'sale' AND s.entry_id = r.sale_id
WHERE r.event_type = 'refund';
```

The webhook returns HTTP 200 as soon as n8n starts the execution. Verify persistence separately and keep failed execution data long enough to replay securely. In the schedule branch, replace the placeholder endpoint. It must accept `since`, `limit` and a cursor, then return `{"items":[...],"next_cursor":"opaque"}` with `next_cursor:null` on the final page. The template scans a rolling 24-hour window and stops with a recoverable error if the page limit is reached without a final page. Choose an appropriate source retention window and plan a full backfill after a longer outage. All pages pass through the same parameterized, unique-key write as the webhook. A changing event ID for the same sale or refund is a conflict in this n8n template. [n8n HTTP pagination](https://docs.n8n.io/integrations/builtin/core-nodes/n8n-nodes-base.httprequest/)

## Airtable Automation and Google Apps Script

Both scripts keep an `Events` journal with columns `event_id,sale_id,event_type,amount_minor,currency,refund_id`, and a derived `Sales` table or sheet with `sale_id,currency,gross_amount_minor,refund_amount_minor,refund_status`. Use text fields in Airtable and literal text cells in Sheets. Retry the original input if journaling succeeded and updating the projection failed. Backfill uses the same function as live delivery.

- **Airtable**. Paste `templates/airtable_script_idempotent_upsert.js` into an Automation's Run a script action. Bind input `event` to the normalized JSON, and configure one serialized writer upstream. Airtable scripting's read/write sequence does not provide a unique constraint or a cross-run lock. [Airtable Automation script action](https://support.airtable.com/docs/run-a-script-action)
- **Apps Script**. Copy `templates/apps_script_idempotent_upsert.gs` into a script bound to a staging spreadsheet. Call `applySheetEvent(event)` from the authenticated importer in this same script project. The script lock coordinates callers of this project. Avoid concurrent external writes to the same sheets. [Apps Script Lock](https://developers.google.com/apps-script/reference/lock/lock)

## Local and staging verification

Run `npm test` from this directory with Node.js. The suite uses the sibling `blueprint-auditor` module. It checks zero H1–H5 findings at `RISK` severity for the declarative graphs, n8n's validation and cursor handling in a local VM, and four replay scenarios for each script adapter.

In staging, repeat the same fixtures against the imported flows. Confirm one sale on initial write and replay, retain a refund that arrives first and then links when its sale appears, and recover a missed sale via the same writer. Force one transient and one final failure, inspect the saved failed event, and prove a successful replay. Read back unique IDs, currencies, gross amounts and refund rows before enabling the live trigger.
