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

The synthetic Shopify, Stripe, Gumroad, and PayPal fixtures include full browser-result snapshots. The suite compares 18 checked-in browser result and CSV snapshots. The browser repository is optional.
