# Acceptance Replay

Run four deterministic checks against an in-memory reference ledger using synthetic or redacted transaction or contact events. The command uses Python's standard library.

```sh
python3 workflow_acceptance.py --demo --lang en
python3 workflow_acceptance.py --input mappings/fixtures/stripe_quickbooks.jsonl \
  --mapping mappings/stripe_quickbooks.json --lang en
```

The included mappings have matching synthetic fixtures for payment events from Shopify and Stripe, and contact events from WPForms. The CLI supports CSV, JSON, JSONL, and saved webhook bodies. Supply `--snapshot` and optional `--snapshot-mapping` if using a separate source export for backfill evidence. Use `--out` for Markdown, `--html` for a printable HTML report, and `--lang zh` for Chinese.

A passing report records successful replay in the reference ledger. Verify actual source deliveries, destination reads and writes, and recovery independently in an authorized test environment. Missing evidence appears as `BLOCKED`. The command returns zero when all four checks pass, and two if any check fails or is blocked.

Run the tests from this directory with `python3 -B -m unittest discover -s .`.
