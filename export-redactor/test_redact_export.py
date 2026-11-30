import csv
import io
import json
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

from redact_export import ExportError, redact_text


ROOT = Path(__file__).resolve().parent
FIXTURES = ROOT / "fixtures"
CLI = ROOT / "redact_export.py"
ACCEPTANCE = ROOT.parent / "acceptance-replay"
SALT = bytes(range(32))


class RedactorTests(unittest.TestCase):
    def test_csv_links_sale_and_refund_without_changing_identifiers_or_values(self):
        source = (FIXTURES / "transactions.csv").read_text()
        output, summary = redact_text(source, "csv", SALT)
        original, redacted = [list(csv.DictReader(io.StringIO(text))) for text in (source, output)]
        self.assertEqual(redacted[0]["email"], redacted[1]["email"])
        self.assertNotEqual(redacted[0]["email"], redacted[2]["email"])
        self.assertEqual(redacted[0]["phone"], redacted[1]["phone"])
        self.assertIn(redacted[0]["email"] + ".", redacted[0]["notes"])
        self.assertIn(redacted[0]["phone"] + ".", redacted[1]["notes"])
        for before, after in zip(original, redacted):
            for key in ("sale_id", "event_id", "refund_id", "event_type", "amount", "currency", "timestamp"):
                self.assertEqual(before[key], after[key])
        self.assertEqual(summary["records"], 3)
        self.assertEqual(summary["replacements"], sum(item["replacements"] for item in summary["fields"]))
        for marker in ("sample.buyer@", "Sample.Buyer@", "Fixture Avery", "42 Sample Lane", "555-0101"):
            self.assertNotIn(marker, output + json.dumps(summary))

    def test_jsonl_nested_stripe_fields_are_redacted_and_charge_join_is_preserved(self):
        output, summary = redact_text((FIXTURES / "stripe.jsonl").read_text(), "jsonl", SALT)
        refund, sale, _ = [json.loads(line)["data"]["object"] for line in output.splitlines()]
        self.assertEqual(refund["charge"], sale["id"])
        self.assertEqual(refund["customer_email"], sale["billing_details"]["email"])
        self.assertEqual(sale["amount_captured"], 2800)
        self.assertTrue(sale["billing_details"]["address"]["line1"].startswith("redacted-address-"))
        self.assertTrue(sale["payment_method_details"]["card"]["last4"].startswith("redacted-card-"))
        for marker in ("fixture-session-marker", "fixture-card-marker", "192.0.2.42", "42 Sample Lane"):
            self.assertNotIn(marker, output + json.dumps(summary))

    def test_json_preserves_raw_decimal_and_integer_lexemes(self):
        source = (FIXTURES / "nested.json").read_text()
        output, _ = redact_text(source, "json", SALT)
        row = json.loads(output)["events"][0]
        self.assertEqual(row["sale_id"], 1861928374659182593)
        self.assertIn('"amount":28.00000000000000000001', output)
        self.assertIn(row["customer"]["email"], row["notes"])
        self.assertIn(row["customer"]["phone"], row["notes"])
        self.assertNotIn("7946 0958", output)

    def test_same_salt_links_across_formats_without_linking_separate_sessions(self):
        csv_input = "email\nSAMPLE.BUYER@example.test\n"
        json_input = '{"email":"sample.buyer@example.test"}'
        def alias(data, kind, salt):
            text, _ = redact_text(data, kind, salt)
            return next(csv.DictReader(io.StringIO(text)))["email"] if kind == "csv" else json.loads(text)["email"]

        self.assertEqual(alias(csv_input, "csv", SALT), alias(json_input, "json", SALT))
        self.assertNotEqual(alias(json_input, "json", SALT), alias(json_input, "json", b"\xff" * 32))

    def test_configured_fields_and_preserve_override(self):
        rules = {"fields": {"Buyer contact": "email"}, "preserve": ["Display Name"]}
        data = '{"Buyer contact":"fixture@example.test","Display Name":"Public product name","Name":"Fixture Avery"}'
        text, summary = redact_text(data, "json", SALT, rules)
        result = json.loads(text)
        self.assertTrue(result["Buyer contact"].startswith("redacted-user-"))
        self.assertEqual(result["Display Name"], "Public product name")
        self.assertNotIn("Fixture Avery", text)
        self.assertIn("configured_field", {item["field"] for item in summary["fields"]})
        with self.assertRaises(ExportError):
            redact_text(data, "json", SALT, {"fields": {"sale_id": "name"}})

    def test_customer_in_identifier_redacted_without_breaking_join(self):
        source = '[{"sale_id":"fixture@example.test"},{"refund_sale_id":"fixture@example.test"}]'
        output, _ = redact_text(source, "json", SALT)
        sale, refund = json.loads(output)
        self.assertEqual(sale["sale_id"], refund["refund_sale_id"])
        self.assertNotIn("fixture@example.test", output)

    def test_shopify_name_column_preserves_recognizable_order_number(self):
        data = "Name,Email,Financial Status,Id,Billing Name\n#13800000001,sample@example.test,paid,000001,Fixture Avery\n"
        text, _ = redact_text(data, "csv", SALT)
        row = next(csv.DictReader(io.StringIO(text)))
        self.assertEqual(row["Name"], "#13800000001")
        self.assertEqual(row["Id"], "000001")
        self.assertNotEqual(row["Billing Name"], "Fixture Avery")

    def test_csv_preserves_rfc_quoting_and_record_boundaries(self):
        data = 'sale_id,notes,email\r\n00001,"Line 1, then ""line 2""\r\nPhone: 2025550101",example@example.test\r\n'
        text, _ = redact_text(data, "csv", SALT)
        row = next(csv.DictReader(io.StringIO(text)))
        self.assertEqual(row["sale_id"], "00001")
        self.assertIn('Line 1, then "line 2"\r\nPhone: redacted-phone-', row["notes"])
        self.assertNotIn("2025550101", row["notes"])

    def test_cli_refuses_existing_paths_symlinks_and_malformed_samples(self):
        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder)
            source = path / "input.json"
            original = '{"email":"fixture@example.test"}'
            source.write_text(original)
            link = path / "link.json"
            link.symlink_to(source)
            for target in (source, link):
                result = self.cli(source, target)
                self.assertEqual(result.returncode, 2)
                self.assertEqual(source.read_text(), original)
            malformed = path / "malformed.json"
            malformed.write_text('{"email":"do-not-echo@example.test"')
            target = path / "missing.json"
            result = self.cli(malformed, target)
            self.assertEqual(result.returncode, 2)
            self.assertNotIn("do-not-echo", result.stderr + result.stdout)
            self.assertFalse(target.exists())

    def test_cli_output_from_two_formats_reruns_the_four_acceptance_checks(self):
        with tempfile.TemporaryDirectory() as folder:
            for fixture, mapping in (("transactions.csv", None), ("stripe.jsonl", "stripe_quickbooks.json")):
                with self.subTest(fixture=fixture):
                    output = Path(folder) / fixture
                    result = self.cli(FIXTURES / fixture, output)
                    self.assertEqual(result.returncode, 0, result.stderr)
                    self.assertEqual(json.loads(result.stdout)["records"], 3)
                    args = [sys.executable, "-B", str(ACCEPTANCE / "workflow_acceptance.py"),
                            "--input", str(output), "--lang", "en"]
                    if mapping:
                        args += ["--mapping", str(ACCEPTANCE / "mappings" / mapping)]
                    replay = subprocess.run(args, capture_output=True, text=True, check=False)
                    self.assertEqual(replay.returncode, 0, replay.stdout + replay.stderr)
                    self.assertIn("PASS 4 / FAIL 0 / BLOCKED 0", replay.stdout)

    def test_bad_schema_inputs_do_not_silently_drop_data(self):
        for data, fmt in (("email,email\nx,y", "csv"), ("email,name\nx", "csv"),
                          ('{"email":"x","email":"y"}', "json"), ('{"order":null}\n[]', "jsonl")):
            with self.subTest(fmt=fmt), self.assertRaises(ExportError):
                redact_text(data, fmt, SALT)

    @staticmethod
    def cli(source: Path, target: Path):
        return subprocess.run([sys.executable, "-B", str(CLI), str(source), "--out", str(target)],
                              capture_output=True, text=True, check=False)


if __name__ == "__main__":
    unittest.main()
