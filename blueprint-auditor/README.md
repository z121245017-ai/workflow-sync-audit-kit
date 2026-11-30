# Workflow Blueprint Auditor

An offline static review for Make blueprints and n8n workflow JSON. It identifies configuration risks for duplicate writes, missed records, feedback loops, and exposed credentials. It also checks exported n8n workflows for selected upgrade concerns. Run it with a supported Node release. Node 20 is the compatibility baseline. The CLI uses only the Node standard library.

## Run a review

```sh
node bin/audit.mjs fixtures/make-risky.json
node bin/audit.mjs --format json fixtures/n8n-hardened.json
node bin/audit.mjs fixtures/n8n-legacy-upgrade-bundle.json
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

Use the platform's own JSON export. A Make API response can include schedule metadata alongside the blueprint. The n8n input can be one workflow, the array from `n8n export:workflow --all`, or an object containing a `workflows` array. Batches support up to 100 workflows within the overall input limit. Reports identify workflows by their position in the bundle. An empty draft is marked for review in a batch. Invalid entries are rejected with their position. Treat original exports as confidential even when they reference stored credentials. Remove client data and credentials before sharing any export or report. [Make scenario API](https://developers.make.com/api-documentation/api-reference/scenarios) · [n8n export and import](https://docs.n8n.io/build/manage-workflows/export-and-import.md) · [n8n CLI commands](https://docs.n8n.io/hosting/cli-commands/)

## n8n upgrade checks

The `upgrade` object reports `BLOCKER` for active uses of removed features or conflicts with documented defaults. It uses `MANUAL_REVIEW` for behaviors that depend on credentials, runtime or unconfirmed structure. The original top-level status and counts still cover the sync audit. Review both sections. The v3 rules help you plan an eventual v3 migration. Check your branch and support window before scheduling it. [n8n support guidance](https://support.n8n.io/article/how-do-i-prepare-for-n-8-n-3-0)

| Rule | Export evidence |
| --- | --- |
| U1 | Start in v2, and Function, Function Item, Cron or Interval in v3. |
| U2 | Direct access to `process.env` or a property of `$env` in a JavaScript Code node. |
| U3 | Direct JavaScript Code call to `$evaluateExpression()`. It conflicts with v2 secure runner defaults and is removed from Code in v3. Node expression fields are excluded. |
| U4 | Execute Command and Local File Trigger, which are excluded under v2 defaults. |
| U5 | The legacy Pyodide language mode. Native Python requires separate runner verification. |
| U6 | Legacy Execute Sub-workflow Local File or URL sources, and Edit Image versions 1 and 1.1, for v3. |
| U7 | A waiting Execute Sub-workflow call with a resolved child containing an active Wait node, or a child that cannot be resolved from the export. |
| U8 | An If or Switch with Always Output Data, Slack Trigger credential verification, or a Compression step that may decompress archives, for v3. |

The instance checklist covers backups, the database, self-hosted v3 deployment, and publishing. JavaScript checks are lexical and ignore comments, strings and regularly delimited literals. They cannot establish every binding, computed accessor, template interpolation, or execution path. Verify credentials and runner settings with n8n's instance Migration Report, then replay on a staging copy. [n8n v2 changes](https://docs.n8n.io/changelog/v20-breaking-changes/) · [n8n v3 changes](https://docs.n8n.io/changelog/v30-breaking-changes/) · [n8n v3 Migration Report](https://docs.n8n.io/changelog/v30-migration-tool/)

## Included synthetic exports

- `make-risky.json` watches an Airtable source and creates rows back in the same table. The other router branch has an unpaced collection request and a synthetic inline authorization marker.
- `make-hardened.json` updates a preassigned destination record in a separate table, preserves failures with a Break handler, and shows a lower timestamp bound, cursor input, and Sleep module. Confirm how the source cursor is advanced and how all pages are consumed. [Make incomplete executions](https://developers.make.com/api-documentation/api-reference/incomplete-executions)
- `n8n-risky.json` watches a Google Sheet and appends to the same sheet. Its scheduled HTTP request lacks pagination and uses a synthetic header value.
- `n8n-hardened.json` writes to a separate sheet keyed by Order ID, retries and surfaces failures, and shows HTTP pagination and batching. Verify data cases including concurrent writes and whether pacing covers follow-up page requests. [n8n HTTP Request](https://docs.n8n.io/integrations/builtin/core-nodes/n8n-nodes-base.httprequest/) · [n8n Sheets upsert](https://docs.n8n.io/integrations/builtin/app-nodes/n8n-nodes-base.googlesheets/sheet-operations/)
- `n8n-legacy-upgrade-bundle.json` contains two related, synthetic workflows and examples of old node settings. The auditor identifies a child Wait by the exported workflow ID and reports the parent check separately from upgrade blockers.

These fixtures preserve representative export structure and use invented identifiers, URLs under `.invalid`, and synthetic values. They are test inputs for the auditor and have not been imported into a live platform.
