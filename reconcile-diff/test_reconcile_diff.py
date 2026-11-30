import csv
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import unittest

from reconcile_core import ExportInputError, build_backfill_csv, detect_header_profile, parse_export, reconcile


ROOT = Path(__file__).resolve().parent
FIXTURES = ROOT / "fixtures"
FIELDS = {"id": "id", "amount": "amount", "currency": "currency", "refund": "refund"}
MAPPING = {"source": FIELDS, "table": FIELDS}
HEADER = "id,amount,currency,refund\n"
PROFILE_FIXTURES = (
    ("profile-stripe", "stripe_balance", "balance_transaction_id", "gross", "currency", None, "txn_SYN_002"),
    ("profile-shopify", "shopify_orders", "Name", "Total", "Currency", "Financial Status", "#1002"),
    ("profile-paypal", "paypal_activity", "Transaction ID", "Gross", "Currency", None, "SYN-PAYPAL-TXN-02"),
    ("profile-woocommerce", "woocommerce_orders", "order_id", "order_total", "order_currency", None, "00102"),
    ("profile-bank", "bank_activity", None, "Amount", None, None, None),
)


def read_json(path):
    return json.loads(path.read_text(encoding="utf-8"))


def fixture_paths(name):
    folder = FIXTURES / name
    return (next(folder.glob("source.*")), next(folder.glob("table.*")), folder / "mapping.json")


def compare(source, table, mapping=MAPPING):
    return reconcile(parse_export(source), parse_export(table), mapping)


class ReconcileCoreTests(unittest.TestCase):
    def test_documented_profiles_preserve_headers_and_confirmed_findings(self):
        for fixture, profile_id, column, amount, currency, refund, missing_id in PROFILE_FIXTURES:
            with self.subTest(fixture=fixture):
                source, table, mapping_path = fixture_paths(fixture)
                left = parse_export(source.read_text(encoding="utf-8"))
                right = parse_export(table.read_text(encoding="utf-8"))
                detected = detect_header_profile(left)
                self.assertEqual(detected["id"], profile_id)
                self.assertEqual(detected["suggestions"], dict(id=column, amount=amount, currency=currency, refund=refund))
                mapping = read_json(mapping_path)
                result = reconcile(left, right, mapping)
                used = {field: mapping["source"].get(field) for field in FIELDS}
                self.assertEqual(result["headerProfiles"]["source"], {**detected, "used": used})
                self.assertEqual(result["headerProfiles"]["table"]["id"], profile_id)
                self.assertEqual([record["id"] for record in result["buckets"]["MISSING_IN_TABLE"]],
                                 [missing_id] if missing_id else [])
                if fixture == "profile-bank":
                    self.assertEqual(result["status"], "BLOCKED")
                    self.assertEqual(result["headerProfiles"]["table"]["columns"], {"debit": "Debit", "credit": "Credit"})
                if fixture == "profile-paypal":
                    self.assertEqual(result["headerProfiles"]["table"]["suggestions"]["amount"], "Gross")
                    self.assertEqual(result["headerProfiles"]["table"]["used"]["amount"], "Net")
                    self.assertEqual([match["side"] for match in result["amountBasis"]["feeMatches"]],
                                     ["source", "table"])

    def test_partial_and_ambiguous_headers_never_guess_id_or_amount(self):
        stripe = detect_header_profile(parse_export("Source,Amount,Fee,Net,Currency,Type,Created (UTC)\n"))
        self.assertEqual(stripe["id"], "stripe_balance")
        self.assertIsNone(stripe["suggestions"]["id"])
        self.assertEqual(stripe["columns"]["reference"], "Source")
        shopify = detect_header_profile(parse_export("Name,Subtotal,Currency,Financial Status,Created at\n"))
        self.assertEqual(shopify["id"], "shopify_orders")
        self.assertIsNone(shopify["suggestions"]["amount"])
        self.assertEqual(shopify["columns"]["subtotal"], "Subtotal")
        for columns, candidates in (
            ("Date,Description,Amount,Debit,Credit", ["bank_activity"]),
            ("order_id,Order ID,order_date,status,order_total,order_currency", ["woocommerce_orders"]),
            ("order_id,order_date,status,order_total,Total,order_currency", ["woocommerce_orders"]),
            ("order_id,order_date,status,order_total,order_currency,Currency", ["woocommerce_orders"]),
            ("id,Source,Amount,Gross,Fee,Net,Currency,Type,Created (UTC)", ["stripe_balance"]),
            ("balance_transaction_id,reporting_category,Transaction ID,Gross,Fee,Net,Currency,Status,Type",
             ["stripe_balance", "paypal_activity"]),
        ):
            with self.subTest(columns=columns):
                self.assertEqual(detect_header_profile(parse_export(columns + "\n")),
                                 {"status": "ambiguous", "candidates": candidates})
        self.assertEqual(detect_header_profile(parse_export(HEADER)), {"status": "unknown"})
        self.assertEqual(detect_header_profile(parse_export('{"Date":"2025-01-15","Description":"A","Amount":"3"}')),
                         {"status": "unknown"})

    def test_shopify_line_items_keep_id_ambiguity_visible(self):
        source, table, mapping = fixture_paths("profile-shopify")
        result = compare(source.read_text(encoding="utf-8") + "#1002,,,,,,,Synthetic extra item\n",
                         table.read_text(encoding="utf-8"), read_json(mapping))
        self.assertEqual(result["status"], "BLOCKED")
        self.assertFalse(result["buckets"]["MISSING_IN_TABLE"])
        self.assertTrue(any(issue["id"] == "#1002" and "duplicated" in issue["reason"] for issue in result["issues"]))
        self.assertIn("one complete row per order", result["headerProfiles"]["source"]["notes"][1])

    def test_four_presets_match_full_browser_results(self):
        for name in ("shopify", "stripe", "gumroad", "paypal"):
            with self.subTest(name=name):
                source, table, mapping = fixture_paths(name)
                result = compare(source.read_text(), table.read_text(), read_json(mapping))
                self.assertEqual(result, read_json(FIXTURES / name / "expected.json"))

    def test_accounting_signs_currency_markers_and_grouping_stay_exact(self):
        values = [
            ("($19.99)", "-19.99", "USD"),
            ("(19.99)", "-19.99", "USD"),
            ("-£45.00", "-45", "GBP"),
            ("£-45.00", "-45", "GBP"),
            ("+USD 1,234.56", "1234.56", "USD"),
            ("1,234.56 USD", "1234.56", "USD"),
            ("1,234,567 €", "1234567", "EUR"),
            ("¥9007199254740993.1234", "9007199254740993.1234", "JPY"),
        ]
        for amount, expected, currency in values:
            with self.subTest(amount=amount):
                result = compare(HEADER + f'SYN-1,"{amount}",{currency},false', HEADER)
                self.assertEqual(result["status"], "COMPARED")
                missing = result["buckets"]["MISSING_IN_TABLE"][0]
                self.assertEqual(missing["amount"], expected)
                self.assertEqual(missing["currency"], currency)

    def test_ambiguous_or_malformed_amounts_are_evidence_gaps(self):
        for amount in ("1,234", "19,99", "1,23", "1.234,56", "(-19.99)", "(£-19.99)",
                       "1,2,300.00", "USD 12 EUR", "EUR 12", "€12", "12 ₹", "+-4", "45-", "$€12"):
            with self.subTest(amount=amount):
                result = compare(HEADER + f'SYN-1,"{amount}",USD,false', HEADER + "SYN-1,12,USD,false")
                self.assertEqual(result["dimensions"]["amount"], "BLOCKED")
                self.assertEqual(result["buckets"]["VALUE_OR_REFUND_DRIFT"], [])
                self.assertEqual(result["issues"], [
                    {"side": "source", "row": 2, "field": "amount", "id": "SYN-1", "reason": "Mapped value is invalid."},
                ])
        unmapped_currency = {"source": {**FIELDS, "currency": None}, "table": FIELDS}
        result = compare(HEADER + 'SYN-1,"$12",,false', HEADER, unmapped_currency)
        self.assertEqual(result["buckets"]["MISSING_IN_TABLE"][0]["amount"], "12")
        self.assertIsNone(result["buckets"]["MISSING_IN_TABLE"][0]["currency"])
        self.assertEqual(result["totals"]["missing"], [])

    def test_explicit_csv_amount_format_does_not_guess_locale(self):
        for amount, mode, expected in (
            ("1,234", "dot_decimal", "1234"),
            ("1,234", "comma_decimal", "1.234"),
            ("1.234", "comma_decimal", "1234"),
            ("1.234,56", "comma_decimal", "1234.56"),
            ("19,99", "comma_decimal", "19.99"),
            ("9e3", "comma_decimal", "9000"),
        ):
            with self.subTest(amount=amount, mode=mode):
                mapping = {"source": {**FIELDS, "amount_format": mode}, "table": FIELDS}
                result = compare(HEADER + f'SYN-1,"{amount}",USD,false', HEADER, mapping)
                self.assertEqual(result["buckets"]["MISSING_IN_TABLE"][0]["amount"], expected)
        with self.assertRaisesRegex(ExportInputError, "amount format"):
            compare(HEADER, HEADER, {"source": {**FIELDS, "amount_format": "guess"}, "table": FIELDS})
        with self.assertRaisesRegex(ExportInputError, "only to CSV"):
            compare('[{"id":"SYN-1","amount":1.234,"currency":"USD","refund":false}]', HEADER,
                    {"source": {**FIELDS, "amount_format": "comma_decimal"}, "table": FIELDS})

    def test_fee_context_keeps_actual_drift_and_requires_same_currency_and_exact_math(self):
        source, table, mapping_path = fixture_paths("paypal")
        source_text, table_text, mapping = source.read_text(encoding="utf-8"), table.read_text(encoding="utf-8"), read_json(mapping_path)
        result = compare(source_text, table_text, mapping)
        self.assertEqual(result["amountBasis"], {
            "source": "gross", "table": "unspecified",
            "feeMatches": [{"id": "SYN-PP-01", "sourceRow": 2, "tableRow": 2, "side": "source"}],
        })
        self.assertEqual(result["buckets"]["VALUE_OR_REFUND_DRIFT"][0]["fields"], ["amount"])
        for revised_source, revised_table in (
            (source_text.replace("($34.56)", "($34.55)"), table_text),
            (source_text, table_text.replace('"1,200.00 USD",USD', '"1,200.00 EUR",EUR')),
            (source_text.replace("Gross,Fee", "Gross,Fee Amount,Fee").replace(",($34.56),", ",($34.56),($34.56),")
             .replace(",$0.00,", ",$0.00,$0.00,"), table_text),
        ):
            result = compare(revised_source, revised_table, mapping)
            self.assertEqual(result["amountBasis"]["feeMatches"], [])
        fee_mapping = {**mapping, "table": {**mapping["table"], "amount": "Fee"}}
        result = compare(source_text, table_text.replace("Amount", "Fee"), fee_mapping)
        self.assertEqual(result["amountBasis"]["table"], "fee")
        self.assertEqual(result["amountBasis"]["feeMatches"], [])
        self.assertEqual(len(result["buckets"]["VALUE_OR_REFUND_DRIFT"]), 1)

    def test_amount_basis_uses_nested_headers_without_misreading_literal_dots_or_digits(self):
        target = HEADER + "SYN-1,97,USD,false"
        nested = compare('{"id":"SYN-1","Invoice":{"Gross":100},"currency":"USD","refund":false}', target,
                         {"source": {**FIELDS, "amount": "Invoice.Gross"}, "table": FIELDS})
        self.assertEqual(nested["amountBasis"]["source"], "gross")
        for source, amount in (
            ('{"id":"SYN-1","Invoice.Gross":100,"currency":"USD","refund":false}', r"Invoice\.Gross"),
            ('id,Invoice.Gross,currency,refund\nSYN-1,100,USD,false', "Invoice.Gross"),
            ('id,Gross 2,currency,refund\nSYN-1,100,USD,false', "Gross 2"),
        ):
            result = compare(source, target, {"source": {**FIELDS, "amount": amount}, "table": FIELDS})
            self.assertNotIn("amountBasis", result)

    def test_base_units_preserve_decimal_lexemes_at_large_magnitudes(self):
        source = '[{"id":1861928374659182593,"amount":900719925474099312.3456789,"currency":"USD","refund":false}]'
        table = HEADER + '1861928374659182593,9007199254740993.123456789,USD,false'
        scaled = {"source": {**FIELDS, "amount_scale": 2}, "table": FIELDS}
        self.assertEqual(compare(source, table, scaled)["buckets"]["VALUE_OR_REFUND_DRIFT"], [])
        drifted = compare(source, table.replace("123456789", "123456788"), scaled)
        diffs = drifted["buckets"]["VALUE_OR_REFUND_DRIFT"]
        self.assertEqual([(r["id"], r["fields"]) for r in diffs], [("1861928374659182593", ["amount"])])

    def test_exact_totals_cancel_extreme_magnitudes_separately_by_currency(self):
        source = HEADER + "SYN-1,1e128,USD,false\nSYN-2,-1e128,USD,false\nSYN-3,1e-128,USD,false\nSYN-4,0.25,EUR,false"
        result = compare(source, HEADER)
        self.assertEqual(result["totals"]["missing"], [
            {"currency": "EUR", "amount": "0.25"},
            {"currency": "USD", "amount": "0." + ("0" * 127) + "1"},
        ])

    def test_insufficient_id_evidence_never_creates_spurious_backfill(self):
        result = compare(HEADER + "SYN-1,20,USD,false", HEADER + ",18,USD,false")
        self.assertEqual(result["status"], "BLOCKED")
        self.assertEqual(result["buckets"]["MISSING_IN_TABLE"], [])
        self.assertEqual(build_backfill_csv(result), "order_id,amount,currency,refund_status\r\n")
        result = compare(HEADER + "SYN-1,20,USD,false\nSYN-1,21,USD,false", HEADER)
        self.assertEqual(result["status"], "BLOCKED")
        self.assertEqual(result["buckets"]["MISSING_IN_TABLE"], [])

    def test_missing_comparison_status_and_quoted_multiline_source_positions(self):
        table = 'id,amount,currency,refund,notes\r\nSYN-1,20,USD,,"two\r\nlines"\r\n\r\nSYN-1,21,USD,false,'
        source = HEADER + "SYN-1,20,USD,false"
        result = compare(source, table)
        self.assertEqual(result["status"], "PARTIAL")
        self.assertEqual(result["dimensions"]["refund"], "BLOCKED")
        group = result["buckets"]["DUPLICATE_IN_TABLE"][0]
        self.assertEqual([row["row"] for row in group["rows"]], [2, 5])
        self.assertEqual(group["extraAmounts"], [{"currency": "USD", "amount": "21"}])
        result = compare(source, table, {"source": FIELDS, "table": {**FIELDS, "refund": ""}})
        self.assertEqual(result["dimensions"]["refund"], "NOT_COMPARED")

    def test_csv_backfill_preserves_padding_and_quotes_and_neutralizes_formulas(self):
        source = HEADER + '" =SUM(1,2)|""<tag>""",-12.30,usd,false\n000012,10,eur,true'
        result = compare(source, HEADER)
        report = build_backfill_csv(result)
        self.assertIn('""<tag>""', report)
        rows = list(csv.reader(report.splitlines()))
        self.assertEqual(rows, [
            ["order_id", "amount", "currency", "refund_status"],
            ["' =SUM(1,2)|\"<tag>\"", "-12.3", "USD", "not_refunded"],
            ["000012", "10", "EUR", "refunded"],
        ])

    def test_malformed_inputs_report_a_reason_without_printing_raw_values(self):
        for content in (
            '{"secret-fixture":',
            '[{"secret-fixture":1,"secret-fixture":2}]',
            'id,ID\nsecret-fixture,x',
            'id,amount\nsecret-fixture,2,extra',
            'id,amount\n"secret-fixture,2',
            '{"data":[],"rows":[]}',
        ):
            with self.subTest(content=content):
                with self.assertRaises(ExportInputError) as error:
                    parse_export(content)
                self.assertNotIn("secret-fixture", str(error.exception))

    def test_supplemental_browser_snapshots_match_cli(self):
        cases = read_json(FIXTURES / "browser-parity.json")
        self.assertEqual(len(cases), 25)
        for index, case in enumerate(cases):
            with self.subTest(index=index):
                result = compare(case["source"], case["table"], case["mapping"])
                self.assertEqual(result, case["browser_result"])
                self.assertEqual(build_backfill_csv(result), case["browser_csv"])


class ReconcileCommandTests(unittest.TestCase):
    def invoke(self, workdir, paths, *options):
        source, table, mapping = paths
        return subprocess.run(
            [sys.executable, "-B", str(ROOT / "reconcile_diff.py"), "--source", str(source),
             "--table", str(table), "--mapping", str(mapping), *map(str, options)],
            cwd=workdir, text=True, encoding="utf-8", capture_output=True,
        )

    def test_detect_reads_local_headers_without_writing_reports(self):
        source, table, mapping = fixture_paths("profile-paypal")
        with tempfile.TemporaryDirectory() as run:
            command = [sys.executable, "-B", str(ROOT / "reconcile_diff.py"), "--source", str(source),
                       "--table", str(table)]
            output = subprocess.run([*command, "--detect"], cwd=run, capture_output=True, encoding="utf-8", check=True)
            detected = json.loads(output.stdout)
            self.assertEqual(detected["source"]["suggestions"]["amount"], "Gross")
            self.assertEqual(detected["table"]["suggestions"]["id"], "Transaction ID")
            self.assertEqual(list(Path(run).iterdir()), [])
            for options in ([], ["--detect", "--mapping", str(mapping)]):
                invalid = subprocess.run([*command, *options], cwd=run, capture_output=True, encoding="utf-8")
                self.assertEqual(invalid.returncode, 2)
                self.assertEqual(list(Path(run).iterdir()), [])

    def test_report_shows_suggested_and_explicitly_mapped_columns(self):
        with tempfile.TemporaryDirectory() as run:
            result = self.invoke(run, fixture_paths("profile-paypal"))
            self.assertEqual(result.returncode, 0, result.stderr)
            html = (Path(run) / "reconciliation.html").read_text(encoding="utf-8")
            markdown = (Path(run) / "reconciliation.md").read_text(encoding="utf-8")
            self.assertIn("PayPal Activity Download", html)
            self.assertIn("<td>Destination B</td><td>Amount</td><td>Gross</td><td>Net</td>", html)
            self.assertIn("| Destination B | Amount | Gross | Net |", markdown)

    def test_cli_emits_and_refreshes_three_outputs_for_each_supported_format(self):
        languages = {"shopify": "en", "stripe": "zh", "gumroad": "en", "paypal": "zh"}
        for name, lang in languages.items():
            with tempfile.TemporaryDirectory() as run, self.subTest(name=name):
                folder = Path(run)
                paths = fixture_paths(name)
                opts = ["--lang", lang, "--out-md", "summary.md", "--out-html", "report.html",
                        "--out-missing-csv", "backfill.csv"]
                first = self.invoke(run, paths, *opts)
                self.assertEqual(first.returncode, 0, first.stderr)
                before = {p.name: p.read_bytes() for p in folder.iterdir()}
                second = self.invoke(run, paths, *opts)
                self.assertEqual(second.returncode, 0, second.stderr)
                self.assertEqual({p.name: p.read_bytes() for p in folder.iterdir()}, before)
                self.assertEqual(set(before), {"summary.md", "report.html", "backfill.csv"})
                self.assertIn(b"COMPARED", before["summary.md"])
                self.assertIn(b"@media print", before["report.html"])
                self.assertNotIn(b"<script", before["report.html"].lower())
                expected = read_json(FIXTURES / name / "expected.json")
                self.assertEqual(before["backfill.csv"].decode("utf-8"), build_backfill_csv(expected))
                if lang == "zh":
                    self.assertIn("对账", before["summary.md"].decode("utf-8"))
                if name == "paypal":
                    self.assertIn("差额与带正负号的手续费吻合", before["summary.md"].decode("utf-8"))
                    self.assertIn("待确认的金额口径", before["report.html"].decode("utf-8"))

    def test_cli_rejects_writing_any_output_to_the_input_or_an_alias(self):
        with tempfile.TemporaryDirectory() as run:
            folder = Path(run)
            source_path, table_path, default_mapping = fixture_paths("shopify")
            source = folder / "source.csv"
            mapping = folder / "mapping.json"
            shutil.copyfile(source_path, source)
            shutil.copyfile(default_mapping, mapping)
            symlink = folder / "source-link"
            hardlink = folder / "source-hardlink"
            symlink.symlink_to(source)
            os.link(source, hardlink)
            untouched = source.read_bytes()
            for output in (source, symlink, hardlink, table_path, mapping):
                with self.subTest(output=output.name):
                    process = self.invoke(run, (source, table_path, mapping), "--out-md", output)
                    self.assertNotEqual(process.returncode, 0)
                    self.assertEqual(source.read_bytes(), untouched)
                    self.assertFalse((folder / "reconciliation.html").exists())
                    self.assertFalse((folder / "missing-backfill.csv").exists())
            duplicate = self.invoke(run, (source, table_path, mapping), "--out-md", "same", "--out-html", "./same")
            self.assertNotEqual(duplicate.returncode, 0)
            self.assertFalse((folder / "same").exists())

    def test_cli_xml_like_ids_remain_text_in_html_and_blocked_rows_do_not_export(self):
        with tempfile.TemporaryDirectory() as run:
            folder = Path(run)
            source = folder / "source.csv"
            table = folder / "table.csv"
            mapping = folder / "mapping.json"
            source.write_text(HEADER + '"<script>alert(1)</script>",1,USD,false', encoding="utf-8")
            table.write_text(HEADER, encoding="utf-8")
            mapping.write_text(json.dumps(MAPPING), encoding="utf-8")
            process = self.invoke(run, (source, table, mapping))
            self.assertEqual(process.returncode, 0, process.stderr)
            report = (folder / "reconciliation.html").read_text(encoding="utf-8")
            self.assertIn("&lt;script&gt;alert(1)&lt;/script&gt;", report)
            self.assertNotIn("<script>", report)
            table.write_text(HEADER + ",1,USD,false", encoding="utf-8")
            process = self.invoke(run, (source, table, mapping))
            self.assertEqual(process.returncode, 0, process.stderr)
            self.assertIn("BLOCKED", (folder / "reconciliation.md").read_text(encoding="utf-8"))
            self.assertEqual((folder / "missing-backfill.csv").read_bytes().decode("utf-8"),
                             "order_id,amount,currency,refund_status\r\n")


if __name__ == "__main__":
    unittest.main()
