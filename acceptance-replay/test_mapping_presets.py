from contextlib import redirect_stdout
from decimal import Decimal
from io import StringIO
from json import dumps
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest

from workflow_acceptance import SampleError, load_options, load_sample, main, normalize, replay_checks


MAPPINGS = Path(__file__).resolve().parent / "mappings"
PRESETS = {
    "wpforms_capsule": ("csv", "SYN-WPF-UPDATE-301", "SYN-WPF-CREATE-302"),
    "shopify_orders_sheets": ("csv", "SYN-SHOP-REFUND-201", "SYN-SHOP-SALE-202"),
    "stripe_quickbooks": ("jsonl", "evt_SYNStripeRefund401", "evt_SYNStripeSale402"),
}


def preset_paths(name):
    suffix = PRESETS[name][0]
    return MAPPINGS / f"{name}.json", MAPPINGS / "fixtures" / f"{name}.{suffix}"


def load_preset(name):
    mapping, fixture = preset_paths(name)
    return load_options(mapping), load_sample(fixture)


class MappingPresetTests(unittest.TestCase):
    def test_all_presets_emit_english_markdown_and_printable_html_with_four_passes(self):
        for name, (_, mutation_id, backfill_id) in PRESETS.items():
            with self.subTest(preset=name), TemporaryDirectory() as folder:
                mapping, fixture = preset_paths(name)
                markdown = Path(folder) / "acceptance.md"
                html = Path(folder) / "acceptance.html"
                exit_code = main([
                    "--input", str(fixture), "--mapping", str(mapping), "--lang", "en",
                    "--out", str(markdown), "--html", str(html),
                ])
                self.assertEqual(exit_code, 0)
                report = markdown.read_text(encoding="utf-8")
                html_report = html.read_text(encoding="utf-8")
                self.assertEqual(report.count("| PASS |"), 4)
                self.assertIn("Event IDs", report)
                self.assertIn("Observed Evidence", report)
                self.assertIn("<style>", html_report)
                for expected_id in (mutation_id, backfill_id):
                    self.assertIn(expected_id, report)
                    self.assertIn(expected_id, html_report)

    def test_wpforms_replays_contact_state_without_money(self):
        options, data = load_preset("wpforms_capsule")
        events = normalize(data, options)
        update, original, second_contact = events
        self.assertEqual(update.kind, "update")
        self.assertEqual(original.kind, "create")
        self.assertEqual(update.sale_id, original.sale_id)
        self.assertNotEqual(second_contact.sale_id, original.sale_id)
        self.assertEqual(update.value, "Contacted")
        self.assertEqual(original.value, "New")
        self.assertTrue(all(event.amount is None and event.currency is None for event in events))
        checks = replay_checks(events)
        self.assertEqual([check.status for check in checks], ["PASS"] * 4)
        self.assertIn(update.event_id, checks[2].ids)

    def test_shopify_requires_captured_event_ids_and_success(self):
        options, data = load_preset("shopify_orders_sheets")
        refund, sale, _ = normalize(data, options)
        self.assertEqual(refund.sale_id, sale.sale_id)
        self.assertEqual(refund.amount, Decimal("4.55"))
        self.assertEqual(sale.amount, Decimal("29.99"))
        self.assertEqual(sale.currency, "USD")
        lone_sale_without_id = {key: value for key, value in data[1].items() if key != "Event ID"}
        with self.assertRaises(SampleError):
            normalize([lone_sale_without_id], options)
        with self.assertRaises(SampleError):
            normalize([dict(data[0], Status="pending")], options)

    def test_stripe_distinguishes_event_charge_and_refund_ids_and_monetary_units(self):
        options, data = load_preset("stripe_quickbooks")
        refund, charge, _ = normalize(data, options)
        self.assertEqual(refund.event_id, "evt_SYNStripeRefund401")
        self.assertEqual(refund.sale_id, "ch_SYNCharge401")
        self.assertEqual(refund.sale_id, charge.sale_id)
        self.assertEqual(refund.amount, Decimal("5.00"))
        self.assertEqual(charge.amount, Decimal("21.99"))
        self.assertEqual(charge.currency, "USD")

    def test_stripe_blocks_an_unconfirmed_refund_or_wrong_currency_scale(self):
        mapping, fixture = preset_paths("stripe_quickbooks")
        data = load_sample(fixture)
        for field, value in (("status", "pending"), ("currency", "jpy")):
            with self.subTest(field=field), TemporaryDirectory() as folder:
                sample = Path(folder) / "unsupported.json"
                event = data[0]
                changed = {**event, "data": {"object": {**event["data"]["object"], field: value}}}
                sample.write_text(dumps([changed, *data[1:]]), encoding="utf-8")
                output = StringIO()
                with redirect_stdout(output):
                    exit_code = main(["--input", str(sample), "--mapping", str(mapping), "--lang", "en"])
                self.assertEqual(exit_code, 2)
                self.assertIn("BLOCKED 4", output.getvalue())


if __name__ == "__main__":
    unittest.main()
