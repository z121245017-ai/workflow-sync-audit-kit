# Source-to-table reconciliation CLI

Compare a payment platform export with an Airtable, Sheets, QuickBooks, or other destination export. Python 3.9 or later with its standard library is enough. Keep `reconcile_diff.py` and `reconcile_core.py` in the same folder. The script reads local files and writes local reports.

## Example

From this directory, run the supplied Stripe sample:

```sh
python3 -B reconcile_diff.py \
  --source fixtures/stripe/source.jsonl \
  --table fixtures/stripe/table.csv \
  --mapping fixtures/stripe/mapping.json \
  --lang en \
  --out-md reconciliation.md \
  --out-html reconciliation.html \
  --out-missing-csv missing-backfill.csv
```

The three output names above are also the defaults. Use `--lang zh` for Chinese. Open the standalone HTML in a browser and print or save it as PDF. Rerunning the command can refresh the report files. Choose three output paths distinct from each other and the input files, including the mapping.

## Preview CSV column suggestions

```sh
python3 -B reconcile_diff.py \
  --source fixtures/profile-paypal/source.csv \
  --table fixtures/profile-paypal/table.csv \
  --detect
```

This mode prints the source and destination profiles, exact column suggestions, and review notes as JSON. It leaves the files untouched. Review the suggestions and record your selection in a separate `--mapping` JSON file for the comparison. The Markdown and HTML reports show headers detected on each side, the suggested columns, and the columns actually used. Confirm that the keys in both exports refer to the same account, record type, and time window.

| Profile | Mapping and review |
| --- | --- |
| Stripe balance transactions | Select the balance transaction ID and Gross or Amount. Source identifies a related object. The itemized Balance report uses major currency units. Exports vary by Stripe report. [Balance report columns](https://docs.stripe.com/reports/report-types/balance) · [Dashboard export comparison](https://support.stripe.com/questions/compare-dashboard-exports-to-financial-reports) |
| Shopify orders | Select Name, Total, Currency, and Financial Status. A subtotal-only file leaves the amount suggestion empty. Prepare one complete row per order when an export contains separate line items. [Shopify order export](https://help.shopify.com/en/manual/fulfillment/managing-orders/exporting-orders) |
| PayPal Activity Download | Select Transaction ID, Gross, and Currency. Fee, Net, Status, and any parent reference are visible as related columns. Confirm refund state separately from activity status. [PayPal report columns](https://developer.paypal.com/reports/activity-download/) |
| WooCommerce orders | Prefer the native Order ID when the export includes both it and a sequential order number. Confirm payment refunds separately from order status. [WooCommerce order column mapping](https://woocommerce.com/document/import-and-export-of-woocommerce-orders/) |
| QuickBooks / Xero-style bank activity | Verify the account convention and the basis of Amount. With separate Debit and Credit columns, prepare a signed amount before comparing. Select a stable matching ID explicitly when the sheet provides only descriptions or references. [QuickBooks accepted CSV shapes](https://quickbooks.intuit.com/learn-support/en-us/help-article/bank-transactions/format-csv-files-excel-bank-transactions-quickbooks/L4BjLWckq_US_en_US) · [Xero bank CSV fields](https://central.xero.com/0/article/Import-a-CSV-bank-statement) |

Overlapping profiles, conflicting amount columns, and colliding normalized headers require manual mapping. CSV suggestions depend on the columns present. A customized or localized export may need explicit column choices.

## Data and comparison evidence

The input reader accepts CSV, JSON records or a recognized root array such as `sales` or `records`, and JSONL. File extensions select the parser. Use `--source-format` or `--table-format` to override detection. CSV uses its first record as the header. JSON nested leaves use dotted paths, with literal dots and backslashes escaped in a path. For example, `fields.Currency` identifies a nested key.

Map each side separately. Set `amount_scale` to an integer from 0 to 18. Use 2 if an export stores cents and 0 if values already represent the whole currency unit. Use the settlement currency for amounts settled in a different currency than the displayed listing.

```json
{
  "source": {"id":"id","amount":"amount","currency":"currency","refund":"refunded","amount_scale":2},
  "table": {"id":"Reference","amount":"Total","currency":"Currency","refund":"Refunded","amount_scale":0}
}
```

Amounts can use balanced accounting parentheses, one currency symbol or three-letter code, and strict thousands grouping. Examples include `($19.99)`, `USD 1,234.56`, and `-£45.00`. Currency still comes from the mapped column. An explicit code or unambiguous symbol (`€` for EUR or `₹` for INR) that disagrees with that column blocks the amount.

Set optional `amount_format` separately on either CSV input when needed. `auto` (default) accepts plain dot decimals and unambiguous comma grouping, including `1,234.56` and `1,234,567`. It blocks `1,234` and `19,99` until the format is declared. `dot_decimal` treats valid commas as thousands groups and reads `1,234` as 1234. `comma_decimal` uses comma as the decimal separator and dots as thousands groups. It reads `1,234` as 1.234 and `1.234,56` as 1234.56. Malformed groups remain blocked. For JSON and JSONL, keep the default to preserve numeric lexemes.

The report shows missing, duplicate, mismatched, and orphan rows, with original positions and exact totals by currency. Duplicate totals include rows after the first occurrence in that group. `NOT_COMPARED` means a dimension was not mapped on both sides. `BLOCKED` identifies missing or unusable evidence. A duplicated source ID is ambiguous and does not produce a backfill for that ID. A destination row with unusable ID evidence can prevent findings of absence. A successfully produced report can carry any comparison status and exits with code 0. Input or output errors exit with code 2.

Check that selected amount columns use the same basis. The PayPal and QuickBooks-style fixture (`fixtures/paypal`) shows a real amount difference that is consistent with a signed fee. The suggestion requires the exact relationship `Gross + Fee = Net`, matching currencies, and a match to the opposite export. The difference remains visible for review. Field semantics and locale vary by report and export settings. [PayPal Activity Download fields](https://developer.paypal.com/reports/activity-download/) · [Xero statement CSV formats](https://central.xero.com/0/article/Import-a-CSV-bank-statement-US)

The CSV quotes special characters and protects formula-like IDs with an apostrophe. Confirm the destination imported the ID column as text and review all rows before applying a backfill, especially missing amount, currency, or refund values. The CLI does not write to the source or destination systems.

## Local tests

```sh
python3 -B -m unittest discover -s . -v
```

The synthetic Shopify, Stripe, Gumroad, and PayPal presets include full browser-result snapshots. Five additional `profile-*` fixture sets use documented headers with synthetic values. The suite compares 25 checked-in browser snapshots, including findings, evidence fields, currency totals, and generated CSV. It can run independently of the browser source.
