from contextlib import redirect_stdout
from dataclasses import replace
from decimal import Decimal
from io import StringIO
import json
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest

from workflow_acceptance import (
    DEMO, ReferenceLedger, load_sample, main, normalize, replay_checks,
)


class WorkflowAcceptanceTests(unittest.TestCase):
    def test_replays_synthetic_foreign_currency_samples(self):
        checks = replay_checks(normalize(DEMO, {}))
        self.assertEqual([c.status for c in checks], ["PASS"] * 4)
        self.assertEqual(checks[2].ids, ("REFUND-101", "EVENT-101"))

    def test_reuses_csv_columns_without_converting_away_currency_or_leading_zeros(self):
        with TemporaryDirectory() as folder:
            path = Path(folder) / "export.csv"
            path.write_text(
                "msg,order,operation,cents,iso\n"
                "r1,00001,refunded,-245,GBP\n"
                "s1,00001,purchased,1999,GBP\n"
                "s2,00002,purchased,750,EUR\n",
                encoding="utf-8",
            )
            events = normalize(load_sample(path), {
                "fields": {"event_id": "msg", "sale_id": "order", "kind": "operation",
                           "amount": "cents", "currency": "iso"},
                "event_types": {"purchased": "sale", "refunded": "refund"},
                "amount_scale": 2,
            })
        self.assertEqual(events[0].sale_id, "00001")
        self.assertEqual(events[0].amount, Decimal("2.45"))
        self.assertEqual(events[1].amount, Decimal("19.99"))
        self.assertEqual(events[1].currency, "GBP")
        self.assertEqual([c.status for c in replay_checks(events)], ["PASS"] * 4)

    def test_webhook_form_and_separate_export_only_block_missing_refund_evidence(self):
        with TemporaryDirectory() as folder:
            folder = Path(folder)
            webhook = folder / "sample.webhook"
            webhook.write_text("sale_id=PING-1&price=1999&currency=gbp&email=private%40example.test")
            snapshot = folder / "snapshot.json"
            snapshot.write_text(json.dumps({"data": {"items": [
                {"order": {"id": "PING-1"}, "settlement": "19.99"},
                {"order": {"id": "PING-2"}, "settlement": "32.50"},
            ]}}))
            mapping = folder / "mapping.json"
            mapping.write_text(json.dumps({
                "records_path": "data.items",
                "fields": {"sale_id": "order.id", "amount": "settlement"},
                "default_currency": "USD",
            }))
            report = folder / "report.md"
            code = main(["--input", str(webhook), "--snapshot", str(snapshot),
                         "--snapshot-mapping", str(mapping), "--out", str(report)])
            self.assertEqual(code, 2)
            text = report.read_text()
            self.assertIn("PASS 3 / FAIL 0 / BLOCKED 1", text)
            self.assertIn("PING-2", text)
            self.assertNotIn("private@example.test", text)

    def test_incorrect_target_fails_before_a_second_refund_can_repair_the_first(self):
        class LateRefundBug(ReferenceLedger):
            def __init__(self):
                super().__init__()
                self.applied_after_sale = set()

            def write(self, event):
                if event.kind == "refund" and event.sale_id in self._sales:
                    self.applied_after_sale.add(event.sale_id)
                super().write(event)

            def sales(self):
                return [(key, replace(row, refunded=key in self.applied_after_sale))
                        for key, row in super().sales()]

        checks = replay_checks(normalize(DEMO, {}), target_factory=LateRefundBug)
        self.assertEqual([c.status for c in checks], ["PASS", "PASS", "FAIL", "PASS"])

    def test_disagreeing_source_snapshot_fails_backfill_instead_of_using_only_snapshot(self):
        snapshot = normalize([dict(DEMO[1], amount="16.99"), DEMO[2]], {})
        checks = replay_checks(normalize(DEMO, {}), snapshot)
        self.assertEqual(checks[-1].status, "FAIL")

    def test_partial_refund_amount_takes_precedence_over_gross_sale_amount(self):
        refund = normalize([{
            "sale_id": "PAY-1", "refund_id": "REF-1",
            "refund_amount_cents": "325", "amount_usd": "20.00", "currency": "gbp",
        }], {})[0]
        self.assertEqual(refund.amount, Decimal("3.25"))
        self.assertEqual(refund.currency, "USD")

    def test_missing_schema_blocks_all_checks_without_guessing_field_meanings(self):
        with TemporaryDirectory() as folder:
            path = Path(folder) / "unknown.json"
            path.write_text('{"anythingElse": "not a sale"}')
            output = StringIO()
            with redirect_stdout(output):
                code = main(["--input", str(path)])
        self.assertEqual(code, 2)
        self.assertIn("PASS 0 / FAIL 0 / BLOCKED 4", output.getvalue())

    def test_english_report_distinguishes_sample_replay_from_live_verification(self):
        output = StringIO()
        with redirect_stdout(output):
            code = main(["--demo", "--lang", "en"])
        self.assertEqual(code, 0)
        report = output.getvalue()
        self.assertIn("PASS 4 / FAIL 0 / BLOCKED 0", report)
        self.assertIn("Event IDs | Observed Evidence", report)
        self.assertIn("backfill scenario simulated from the same sample", report)
        self.assertIn("Live writes and connections require verification", report)

    def test_html_report_renders_event_ids_as_text_without_active_content(self):
        event_id = '<script src="https://example.test/script"></script>|\n[SYN]'
        with TemporaryDirectory() as folder:
            directory = Path(folder)
            sample_path = directory / "sample.json"
            sample_path.write_text(json.dumps([DEMO[0], dict(DEMO[1], event_id=event_id), DEMO[2]]))
            report_path = directory / "report.html"
            with redirect_stdout(StringIO()):
                code = main(["--input", str(sample_path), "--lang", "en", "--html", str(report_path)])
            document = report_path.read_text(encoding="utf-8")
        self.assertEqual(code, 0)
        self.assertIn('&lt;script src=&quot;https://example.test/script&quot;&gt;&lt;/script&gt;| [SYN]', document)
        self.assertNotIn('<script', document)
        self.assertNotIn('<a ', document)
        self.assertNotIn('<link ', document)
        self.assertIn('@media print', document)

    def test_out_of_order_contact_check_reads_update_before_replaying_it(self):
        class DropsEarlyUpdate(ReferenceLedger):
            def write(self, event):
                if event.kind != "update" or event.sale_id in self._contacts:
                    super().write(event)

        events = normalize([
            {"event_id": "SYN-UPDATE", "sale_id": "CONTACT-1", "event_type": "update", "value": "Contacted"},
            {"event_id": "SYN-CREATE-1", "sale_id": "CONTACT-1", "event_type": "create", "value": "New"},
            {"event_id": "SYN-CREATE-2", "sale_id": "CONTACT-2", "event_type": "create", "value": "New"},
        ], {})
        checks = replay_checks(events, target_factory=DropsEarlyUpdate, lang="en")
        self.assertEqual([check.status for check in checks], ["PASS", "PASS", "FAIL", "PASS"])
        self.assertEqual(checks[2].title, "Out-of-order update")
        self.assertEqual(checks[2].ids, ("SYN-UPDATE", "SYN-CREATE-1"))


if __name__ == "__main__":
    unittest.main()
