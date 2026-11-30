# Workflow Blueprint Auditor

An offline static review for Make blueprints and n8n workflow JSON. It identifies configuration risks for duplicate writes, missed records, feedback loops, and exposed credentials. Run it with Node 20 or newer. It uses only the Node standard library.

## Run a review

```sh
node bin/audit.mjs fixtures/make-risky.json
node bin/audit.mjs --format json fixtures/n8n-hardened.json
node bin/audit.mjs --format markdown - < workflow.json > review.md
npm test
```

The command reads a UTF-8 JSON file or stdin (up to 2 MiB) and writes to stdout. It never executes a node, resolves expressions, follows URLs, or connects to either platform. Exit code 0 means a report was generated, including reports with risks. Read the report status to determine triage. Exit code 2 indicates invalid arguments, unreadable input, or unsupported exports. Exit code 1 indicates an unexpected processing failure.

The portable engine exposes `auditWorkflow(input)` and `renderMarkdown(result)` from `src/auditor.mjs` for local or browser integrations. Unsupported input raises `AuditInputError`.

## Read the findings

| Rule | Signal |
| --- | --- |
| H1 | A create or append is reachable without evidence of a stable-key replay guard. |
| H2 | A write lacks visible retry or failure handling. Verify failed writes can be surfaced and recovered. |
| H3 | An update trigger can reach a write to the same source resource without a visible loop guard. |
| H4 | An authentication or secret field contains a literal value. Report evidence is redacted. |
| H5 | A recurring collection fetch lacks visible pagination, time bounds, or request pacing. |
| SCOPE | An essential dependency or execution step is outside the export or needs runtime confirmation. |

`RISK_FOUND` means there is at least one risk signal. `MANUAL_REVIEW` means runtime details or other artifacts need review. `NO_SIGNALS` means the supported static checks did not find evidence of these risks in this export. Confirm replay behavior, 429/5xx handling, pagination, and service-side uniqueness in an authorized staging environment before trusting live writes.

Use the platform's own JSON export. A Make API response can include schedule metadata alongside the blueprint. n8n exports use `nodes` and `connections`. Treat original exports as confidential even when they reference stored credentials. Remove client data and credentials before sharing any export or report. [Make scenario API](https://developers.make.com/api-documentation/api-reference/scenarios) · [n8n export and import](https://docs.n8n.io/build/manage-workflows/export-and-import.md)

## Included synthetic exports

- `make-risky.json` watches an Airtable source and creates rows back in the same table. The other router branch has an unpaced collection request and a synthetic inline authorization marker.
- `make-hardened.json` updates a preassigned destination record in a separate table, preserves failures with a Break handler, and shows a lower timestamp bound, cursor input, and Sleep module. Confirm how the source cursor is advanced and how all pages are consumed. [Make incomplete executions](https://developers.make.com/api-documentation/api-reference/incomplete-executions)
- `n8n-risky.json` watches a Google Sheet and appends to the same sheet. Its scheduled HTTP request lacks pagination and uses a synthetic header value.
- `n8n-hardened.json` writes to a separate sheet keyed by Order ID, retries and surfaces failures, and shows HTTP pagination and batching. Verify data cases including concurrent writes and whether pacing covers follow-up page requests. [n8n HTTP Request](https://docs.n8n.io/integrations/builtin/core-nodes/n8n-nodes-base.httprequest/) · [n8n Sheets upsert](https://docs.n8n.io/integrations/builtin/app-nodes/n8n-nodes-base.googlesheets/sheet-operations/)

These fixtures preserve representative export structure and use invented identifiers, URLs under `.invalid`, and synthetic values. They are test inputs for the auditor and have not been imported into a live platform.
