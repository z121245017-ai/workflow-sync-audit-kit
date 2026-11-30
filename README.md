# Workflow Sync Audit Kit

Inspect a Make or n8n export, redact transaction data, reconcile two ledgers, and replay four acceptance cases. The tools run locally with Node.js or Python and use their standard libraries.

| Free browser tool | What you can check |
| --- | --- |
| [Blueprint auditor](https://z121245017-ai.github.io/services/blueprint-auditor.html) | Inspect an exported workflow for patterns that can cause lost or duplicate writes. |
| [Export redactor](https://z121245017-ai.github.io/services/export-redactor.html) | Replace recognized personal fields before sharing a sample. |
| [Reconciliation diff](https://z121245017-ai.github.io/services/reconcile-diff.html) | Find missing rows, duplicates, value drift, and orphan records. |
| [Four-gate checker](https://z121245017-ai.github.io/services/workflow-checker.html) | Replay a normal write, duplicate event, early refund, and missed-event backfill. |

## Try the synthetic fixtures

Use an actively supported Node.js release for a new install and Python 3.9 or later. The compatibility suite also targets Node 20. From the repository root:

```sh
node blueprint-auditor/bin/audit.mjs blueprint-auditor/fixtures/make-risky.json
python3 -B acceptance-replay/workflow_acceptance.py --demo --lang en
```

The blueprint fixture returned all five risk codes, H1 through H5. The header and evidence scope from that run:

```text
Make · 4 nodes · 5 risk signals · 0 manual checks
Scope: static review of the exported configuration. Runtime behavior requires an authorized replay.
```

To produce all three reconciliation files:

```sh
reports=$(mktemp -d)
python3 -B reconcile-diff/reconcile_diff.py \
  --source reconcile-diff/fixtures/shopify/source.csv \
  --table reconcile-diff/fixtures/shopify/table.csv \
  --mapping reconcile-diff/fixtures/shopify/mapping.json \
  --out-md "$reports/report.md" \
  --out-html "$reports/report.html" \
  --out-missing-csv "$reports/missing-backfill.csv"
```

Actual rows from the synthetic Shopify Markdown report:

```text
| Missing from destination &#40;MISSING&#95;IN&#95;TABLE&#41; | 2 | EUR 8&#46;4, USD 9&#46;99 |
| Duplicate destination IDs &#40;DUPLICATE&#95;IN&#95;TABLE&#41; | 1 | USD 22&#46;3 |
| Amount, currency or refund mismatch &#40;VALUE&#95;OR&#95;REFUND&#95;DRIFT&#41; | 1 | — |
```

The acceptance demo ran in a local reference ledger:

```text
Results · PASS 4 / FAIL 0 / BLOCKED 0
```

For inputs and options, see the [blueprint auditor](blueprint-auditor/README.md), [export redactor](export-redactor/README.md), [reconciliation diff](reconcile-diff/README.md), [acceptance replay](acceptance-replay/README.md), and [repair templates](fix-templates/README.md).

## What the results establish

A blueprint report describes evidence present in the exported configuration. A replay report describes the behavior of the local reference ledger. A reconciliation report compares the files and columns supplied and identifies incomplete evidence. Validate redaction before sharing exports. Bind credentials and repeat the checks in an authorized staging environment before enabling a repair template.

Run `npm test` for Node.js tests or `npm run test:all` for Node.js and Python tests.

For a **$59 authorized-environment workflow acceptance pilot**, see the [scope and examples](https://z121245017-ai.github.io/services/workflow-acceptance.html) or [email NovaCraft Studio](mailto:z121245017@gmail.com).
