# n8n Creator submission pack

Use the titles and descriptions for review or promotion. The Creator portal may generate its own. Import a fresh copy of the JSON, follow the canvas notes, and replay the setup below using test credentials before submitting. The local checks used synthetic data and an isolated n8n 2.49.8 instance. A 3.x runtime and actual provider credentials still need verification. [Creator Hub](https://n8n.notion.site/n8n-Creator-hub-7bd2cbe0fce0449198ecb23ff4a2f76f?pvs=4)

**Submission order.** Start with the read-only Shopify template after testing on an isolated store and ledger. It has the fewest credential and write-side checks. Follow with the upgrade audit while the migration window is relevant. Submit Stripe once signature handling and parallel delivery have been verified in staging. New creators submit one template at a time. [Creator FAQ](https://support.n8n.io/article/becoming-an-n8n-template-creator-and-getting-help)

## Find Shopify orders missing from Airtable

[Import JSON](02_shopify_missed_order_backfill_reconciler.json)

### Description

Find orders missing from your Airtable ledger before preparing a backfill. The report compares order IDs and timestamps for the same store and closed UTC window. It shows missing orders, ledger-only records, duplicates, and timestamp differences. The workflow requires read access to both systems.

### How it works

An hourly schedule compares a three-hour creation window ending two hours before the current UTC hour. Consecutive runs overlap by two hours. Shopify returns order IDs in ascending ID order. Airtable returns ledger rows from a dedicated store view. The workflow advances both pagination cursors and validates completion before listing candidates. An incomplete response produces a blocked notice and empty candidate lists. Reports appear in n8n Executions. Review candidates before applying any changes to a ledger.

### Setup steps

1. Import the JSON. In **Set reconciliation window**, fill in the store's `myshopify.com` domain, the Airtable API origin `https://api.airtable.com`, and the base, table, and view IDs. Check that the pinned Shopify Admin API version is supported by your store.
2. Create n8n Header Auth credentials for each reader. Give Shopify only the order-read scope needed for the window and attach it to **Read Shopify order pages**, with header `X-Shopify-Access-Token`. Give Airtable records-read access to the ledger base and attach it to **Read Airtable ledger pages**, with header `Authorization` and the bearer value. Keep credential values in n8n's credential editor.
3. Point the Airtable view at the complete ledger for one store. Use **Shopify Order ID** for the full order GID and **Shopify Created At** for a date-time with a timezone. Keep relevant orders visible, including rows with missing timestamps so they can be flagged.

### How to test

- Use an isolated store and test ledger. Put one order in both systems, leave a second out of Airtable, and add a ledger-only row with a valid but unmatched ID. Run the template manually with the fixture timestamps inside its window. Verify one backfill candidate and one ledger-only difference.
- Add a duplicate ledger row with its own record ID. Verify the duplicate appears in the report. Retest with more than one page, then restrict a copy to an incomplete page and verify it blocks. An invalid credential should also yield a blocked notice without suggested backfills.
- This is a rolling checklist, so overlapping reports can list the same item. Outages longer than the overlap require a separate bounded catch-up replay. Both readers cap at 20 pages of up to 100 rows. Split large windows in test or staging before enabling them.

## Sync Stripe charges and refunds to Airtable by stable ID

[Import JSON](01_stripe_to_airtable_idempotent_sync.json)

### Description

Use supported Stripe snapshot events to write fully captured charges and succeeded refund records to an Airtable test ledger. Stable keys let operators replay deliveries sequentially. Separate charge and refund rows preserve the capture total when a refund is seen first.

### How it works

The native Stripe Trigger accepts subscribed charge and legacy refund events. A captured charge goes straight to Airtable. A refund notification leads to a bounded read of current refunds for the associated charge. The normalized rows use a separate key per charge or refund and preserve its relationship and observed event ID. The ledger records currency and integer minor units separately. A failed fetch, unfinished refund, incomplete page sequence, or write error surfaces in n8n Executions for review and replay.

### Setup steps

1. Use a single Stripe test account. Bind its n8n Stripe API credential to the native trigger and the refund reader. Register the trigger and verify that unsigned requests and requests with invalid signatures are rejected before enabling the workflow.
2. Create a dedicated Airtable test table. Use single-line text fields for **Ledger Key**, **Stripe Charge ID**, **Stripe Refund ID**, **Kind**, **Currency**, **Observed Event ID**, and **Stripe Mode**. Use a zero-decimal number for **Minor Units**.
3. Bind the Airtable credential and select the base and table. Verify **Ledger Key** is the match column and clear any existing duplicates in that column. Retain failed executions and verify serialized delivery for your deployment before using the ledger operationally.

### How to test

- Send a test-mode capture, then replay the same event. Expect one charge row with the original minor-unit amount. Repeat using a first delivery that is a refund notification. Expect separate refund and charge rows linked by the same Stripe charge ID.
- Test a partial refund and a paginated refund history. Force an Airtable write failure and confirm the execution fails visibly. Fix the cause and replay from the appropriate step. A pending refund needs a fresh Stripe read after settlement.
- This template covers fully captured charges and subscribed snapshot events. Some asynchronous refund changes need manual replay after settlement. Reconcile disputes, reversed refunds and unsupported payment flows separately. Airtable has no uniqueness constraint on the match field. Verify parallel deliveries in staging before treating it as an operational ledger. [Stripe event coverage](https://docs.stripe.com/api/events/types)

## Review n8n workflow definitions before an upgrade

[Import JSON](03_n8n_pre_upgrade_v2_v3_self_auditor.json)

### Description

Inventory the saved definitions visible to your n8n API credential and review their migration risks before upgrading. Read the result as a checklist with separate workflow-level findings and instance-level checks.

### How it works

A manual or weekly trigger reads up to five pages from the n8n workflow list. The embedded auditor uses the same sync and upgrade rules as the offline kit. It scans JSON without running the workflows or their scripts. Invalid or incomplete pages stop the run. The output contains a summary, per-workflow finding lists, an instance checklist, and Markdown. It includes workflow IDs and node positions for investigation. Workflow names, scripts, parameters and credentials are omitted from the report.

### Setup steps

1. Import it into an isolated n8n instance. In **Read workflow definitions**, set the HTTPS URL for your authorized target instance, ending in `/api/v1/workflows`. Include the installation's path prefix if it uses one.
2. Attach a dedicated n8n Header Auth credential with header `X-N8N-API-KEY`. Select `workflow:list` when scoped keys are available. For older editions that grant broader keys, prefer an offline exported JSON check. [n8n API authentication](https://docs.n8n.io/connect/n8n-api/authentication/)
3. Run the manual trigger and inspect **Build static upgrade report**. Execution saving is disabled by default because intermediate nodes carry the raw definitions. For weekly use, connect an approved private destination or configure authorized retention before publishing.

### How to test

- Compare the result for two known workflows with the offline auditor, including a file with a legacy node and a file that requires manual review. Verify the instance checklist separately. Re-run with at least 21 workflows to confirm the API cursor advances.
- An incomplete page chain, repeated workflow ID, or insufficient permission should fail without producing a partial report. An empty collection is shown as empty. Limits are 100 workflows and the offline auditor's input budget. Use smaller offline batches for a larger inventory and review references between batches separately.
- Confirm published versions and any workflows outside the key's visibility. Use the instance migration report and replay the workflows in staging before an upgrade. n8n 1.x reaches end of support on December 31, 2026. Users already on 2.x can plan the 3.x upgrade on their own schedule. [n8n upgrade FAQ](https://support.n8n.io/article/how-do-i-prepare-for-n-8-n-3-0)
