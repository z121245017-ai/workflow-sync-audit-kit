# Workflow Sync Audit Kit

Check a Make or n8n workflow export before a release. Redact a sample, compare its source and destination, and replay the four cases that can expose lost sales or wrong totals. The tools use local files and standard libraries.

**Planning an n8n upgrade?** Support for n8n 1.x ends on **December 31, 2026**. Scan individual workflows or batches for documented v2 and v3 changes. Move from 1.x to v2 first and use the instance checklist before a planned v3 upgrade. [n8n upgrade guidance](https://support.n8n.io/article/how-do-i-prepare-for-n-8-n-3-0)

![Workflow Sync Audit Kit browser workbench](https://z121245017-ai.github.io/assets/og-workflow-workbench.png)

## Start with the CLI

Use Node.js 24 LTS. The `redact`, `reconcile`, and `check` commands also require Python 3.9 or later on `PATH`. From a local checkout:

```sh
node bin/cli.mjs --help
node bin/cli.mjs audit blueprint-auditor/fixtures/n8n-legacy-upgrade-bundle.json
node bin/cli.mjs check --demo --lang en
```

The synthetic n8n bundle produces this excerpt.

```text
# Workflow blueprint audit

n8n batch · 2 workflows · 7 nodes

| Workflow | Sync risks | Sync manual checks | Upgrade blockers | Upgrade manual checks |
|---|---:|---:|---:|---:|
| Workflow 1 | 0 | 2 | 3 | 2 |
| Workflow 2 | 0 | 0 | 1 | 0 |

## n8n upgrade checks

4 blockers against documented defaults · 2 manual checks
```

Run `node bin/cli.mjs <command> --help` for options. To use the `workflow-sync-audit` command directly, run `npm link` from the checkout.

| Command | What it gives you |
| --- | --- |
| [`audit`](blueprint-auditor/README.md) | Static sync risks and n8n upgrade findings from a Make blueprint, n8n workflow, or n8n bundle. Use `--format json` for machine output. |
| [`redact`](export-redactor/README.md) | A copy with recognized personal fields replaced. Inspect it before sharing. |
| [`reconcile`](reconcile-diff/README.md) | Missing rows, duplicate IDs, currency or amount drift, and backfill candidates. |
| [`check`](acceptance-replay/README.md) | Evidence from a local replay of a normal write, same-ID replay, refund before its charge, and missed-event backfill. |

The CLI preserves each tool's exit codes. `0` means the command produced a result, `1` indicates a failure, and `2` indicates invalid input or a blocked check. Inspect the audit and reconciliation results for findings, or use the Action to enforce a policy.

### Preview reconciliation columns

`--detect` prints suggestions for Stripe Balance Transactions, Shopify Orders, PayPal Activity, WooCommerce Orders, and common QuickBooks or Xero exports. Use a verified mapping to run reconciliation. Review ambiguous bank amount or debit/credit columns against the original export.

```sh
node bin/cli.mjs reconcile --detect \
  --source reconcile-diff/fixtures/profile-stripe/source.csv \
  --table reconcile-diff/fixtures/profile-stripe/table.csv
```

## GitHub Actions

Use this step after checking out the kit in the same repository. The runner needs Bash and Node.js on `PATH`.

```yaml
- uses: ./
  with:
    path: 'blueprint-auditor/fixtures/n8n-hardened.json'
```

Cross-repository usage with the published `v1` tag:

```yaml
- uses: z121245017-ai/workflow-sync-audit-kit@v1
  with:
    path: 'workflows/**/*.json'
```

Hosted GitHub Actions CI (`Local tool tests`, Node 20/24 + Python 3.11) runs on pushes and pull requests. The composite Action step is also exercised locally with Bash and GitHub-style summary and output files. For a production consumer, pin a reviewed commit SHA. [GitHub secure use guidance](https://docs.github.com/en/actions/reference/security/secure-use)

| Input | Values and behavior |
| --- | --- |
| `path` | Required workspace-relative `.json`, directory, or glob. Globs support `*`, `?`, and `**` as a whole path component. Directories scan recursively. Store related n8n workflows in one export bundle for cross-workflow checks. |
| `mode` | `all` (default), `upgrade` (require an n8n export), or `sync`. The gate uses the selected checks. |
| `fail-on` | `blocker` (default) gates on n8n blockers, `risk` gates on sync risks and n8n blockers, and `none` reports findings without a policy failure. |

The Action writes a job summary and emits `workflow_count`, `sync_risk_count`, `upgrade_blocker_count`, and `scan_status`. Unselected checks produce a zero output. `scan_status=complete` means the selected inputs were scanned. Exit `1` means the policy failed. Exit `2` means the scan was invalid or incomplete, even with `fail-on: none`. For an incomplete scan, any emitted counts cover only valid inputs read so far. Review findings that require manual checks before modifying production.

Scan limits are 4,096 directory entries, 24 levels, 80 files, 2 MiB per export, 12 MiB total, and 500 workflows. Use a narrower `path` for a larger tree. The scan excludes `.git` and `node_modules` and rejects selected symbolic links. The summary includes counts without file names, raw exports, or workflow fields.

## n8n templates

These are local templates for the [n8n Creator program](https://n8n.io/creators). Follow the [setup and submission pack](templates/n8n-creator-templates/CREATOR_SUBMISSION_PACK.md) and test against staging before activation.

- [Stripe charges and refunds → Airtable](templates/n8n-creator-templates/01_stripe_to_airtable_idempotent_sync.json) uses separate stable keys for charge and refund rows and preserves the captured amount on sequential replay.
- [Shopify orders missing from Airtable](templates/n8n-creator-templates/02_shopify_missed_order_backfill_reconciler.json) reports candidates for review from the same closed UTC window without writing to either ledger.
- [Review n8n definitions before an upgrade](templates/n8n-creator-templates/03_n8n_pre_upgrade_v2_v3_self_auditor.json) reads a bounded batch of workflows and reports selected upgrade findings and manual checks.

The [repair template examples](fix-templates/README.md) also include Make, Airtable, and Apps Script patterns.

## Use the browser workbench

Open the [blueprint auditor](https://z121245017-ai.github.io/services/blueprint-auditor.html), [export redactor](https://z121245017-ai.github.io/services/export-redactor.html), [reconciliation diff](https://z121245017-ai.github.io/services/reconcile-diff.html), or [four-gate checker](https://z121245017-ai.github.io/services/workflow-checker.html) to work with files locally in your browser. For an authorized-environment workflow acceptance pilot, see the [$59 scope and examples](https://z121245017-ai.github.io/services/workflow-acceptance.html).

Run `npm run test:all` for Node.js and Python tests. Static checks describe the supplied exports. Replay representative deliveries against an authorized staging system to verify actual behavior.
