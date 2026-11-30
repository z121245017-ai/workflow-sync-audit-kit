# Transaction export redactor

Run this local tool with Python 3.9 or newer. It reads UTF-8 CSV, JSON, JSONL, or NDJSON up to 32 MiB and writes a separate file in the same format. Standard output contains replacement counts by field and category. The tool uses the Python standard library and makes no network requests.

Use these synthetic examples to try it:

    python3 redact_export.py fixtures/transactions.csv --out transactions.redacted.csv
    python3 redact_export.py fixtures/stripe.jsonl --out stripe.redacted.jsonl
    python3 redact_export.py fixtures/nested.json --out nested.redacted.json
    python3 -B -m unittest discover -v

Review the redacted transaction links with the four-check replay:

    python3 ../acceptance-replay/workflow_acceptance.py \
      --input transactions.redacted.csv --lang en

For the Stripe sample, add the corresponding mapping:

    python3 ../acceptance-replay/workflow_acceptance.py \
      --input stripe.redacted.jsonl \
      --mapping ../acceptance-replay/mappings/stripe_quickbooks.json --lang en

## What changes

- Recognized email, name, phone, address, IP address, card and credential fields receive pseudonyms. The tool also looks for email addresses and common phone formats in text and field names.
- Transaction keys, amounts, currency and timestamps remain available for replay. Numeric JSON tokens are preserved without conversion to floating point. If an identifier itself contains an email address, the address is replaced consistently so the join still works.
- One run uses one random salt. Repeated email addresses and phone numbers share pseudonyms within the run. Use the same private file of at least 32 random bytes with **--salt-file** if separate exports need matching pseudonyms. Keep this file private. Two independent runs use different aliases by default.
- Output must be a new path. CSV headers must be unique and complete. JSONL expects one object per nonblank line. Duplicate JSON keys are rejected.

## Custom fields

Pass **--rules rules.json** to add field names or preserve a field that is safe to share. Selectors are normalized for casing, spacing and common separators. Use a field only when it has the same meaning everywhere in the export.

    {
      "fields": {
        "Purchaser Contact": "email",
        "Custom Customer Ref": "identifier"
      },
      "preserve": ["Product Name"]
    }

Supported categories are **email**, **name**, **phone**, **address**, **ip**, **card**, **credential** and **identifier**.

Review the output before sharing, especially custom notes, arbitrary labels and fields outside these rules. The result stays linkable by transaction ID and supports a local replay. It is a pseudonymized test sample.
