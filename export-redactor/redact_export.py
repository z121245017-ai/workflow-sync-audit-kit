#!/usr/bin/env python3
"""Redact recognized fields and inline email/phone from a local transaction export."""
from __future__ import annotations

import argparse
from collections import Counter
import csv
import hashlib
import hmac
import io
import json
import os
from pathlib import Path
import re
import secrets
import sys
from tempfile import NamedTemporaryFile
from typing import Any


MAX_INPUT_BYTES = 32 * 1024 * 1024
MAX_DEPTH = 64
KINDS = frozenset({"email", "name", "phone", "address", "ip", "card", "credential", "identifier"})
IDENTIFIERS = frozenset({
    "id", "order", "sale_id", "event_id", "refund_id", "order_id", "transaction_id", "charge_id",
    "charge", "payment_intent", "transaction", "refund_sale_id", "source_event_id",
})
PRESERVED = IDENTIFIERS | {
    "amount", "amount_usd", "amount_captured", "amount_refunded", "refund_amount", "refund_amount_cents",
    "refund_amount_usd", "price", "price_cents", "currency", "amount_currency", "listing_currency",
    "timestamp", "sale_timestamp", "created", "created_at", "updated_at", "refunded_at",
}
FIELDS = {
    **{key: "email" for key in (
        "email", "e_mail", "email_address", "receipt_email", "purchaser_email", "customer_email_address",
    )},
    **{key: "name" for key in (
        "name", "full_name", "first_name", "last_name", "middle_name", "given_name", "family_name", "surname",
    )},
    **{key: "phone" for key in (
        "phone", "phone_number", "telephone", "tel", "mobile", "mobile_number", "cell_phone",
    )},
    **{key: "address" for key in (
        "address", "address1", "address2", "address_1", "address_2", "street", "street_address",
        "line1", "line2", "line_1", "line_2", "city", "province", "state", "zip", "zip_code",
        "postal_code", "postcode", "country", "country_code", "geo_location",
    )},
    **{key: "ip" for key in ("ip", "ip_address", "ipv4", "ipv6", "client_ip", "user_ip")},
    **{key: "card" for key in (
        "card", "credit_card", "card_number", "card_last4", "card_last_4", "card_exp_month",
        "card_exp_year", "card_fingerprint", "pan", "cvc", "cvv",
    )},
    **{key: "credential" for key in (
        "token", "secret", "api_key", "access_token", "refresh_token", "access_key", "client_secret",
        "webhook_secret", "signing_secret", "authorization", "password", "private_key", "x_api_key",
        "api_token", "bearer_token",
    )},
}
PREFIXES = ("shipping_", "billing_", "customer_", "buyer_", "contact_", "recipient_", "payer_", "cardholder_")
EMAIL = re.compile(
    r"(?<![\w.!#$%&'*+/=?^%-])[\w.!#$%&'*+/=?^%-]{1,64}"
    r"@[\w-]{1,63}(?:\.[\w-]{1,63}){1,8}(?![\w-]|\.[\w-])"
)
PHONE = re.compile(
    r"(?<![A-Za-z0-9_./+-])(?:"
    r"(?:\+\d{1,3}[ .-]?)?(?:\(\d{3}\)[ .-]?|\d{3}[ .-])\d{3}[ .-]\d{4}|"
    r"\+[1-9](?:[ .-]?\d){6,14}|"
    r"(?:\+86[ -]?)?1[3-9]\d{9}"
    r")(?![A-Za-z0-9_/+-]|\.\d)"
)
LABELED_PHONE = re.compile(
    r"((?:(?<!\w)(?:phone|mobile|tel(?:ephone)?|cell)(?:\s+number)?|手机(?:号)?|电话)"
    r"\s*[:：=#]?\s*)(\+?\d{7,15})(?![A-Za-z0-9_/+-]|\.\d)", re.IGNORECASE,
)


class ExportError(ValueError):
    pass


class JsonNumber(str):
    """Lexeme originating from a JSON number, kept exact on serialization."""


def key_name(value: str) -> str:
    camel = re.sub(r"([a-z0-9])([A-Z])", r"\1_\2", value.strip())
    return re.sub(r"[^a-z0-9]+", "_", camel.lower()).strip("_")


def parse_rules(rules: Any) -> tuple[dict[str, str], set[str]]:
    if not isinstance(rules, dict) or not set(rules) <= {"fields", "preserve"}:
        raise ExportError("Rules must be a JSON object with fields and/or preserve.")
    fields = rules.get("fields", {})
    preserve = rules.get("preserve", [])
    selector = re.compile(r"[A-Za-z0-9_. -]{1,100}")
    if not isinstance(fields, dict) or not all(
        selector.fullmatch(key) and key_name(key) and isinstance(kind, str) and kind in KINDS
        for key, kind in fields.items()
    ):
        raise ExportError("Rules.fields must map field names to supported categories.")
    if not isinstance(preserve, list) or not all(
        isinstance(key, str) and selector.fullmatch(key) and key_name(key) for key in preserve
    ):
        raise ExportError("Rules.preserve must be an array of field names.")
    mapping = {key_name(key): kind for key, kind in fields.items()}
    keep = {key_name(key) for key in preserve}
    if len(mapping) != len(fields) or set(mapping) & keep:
        raise ExportError("Rules cannot contain duplicate or conflicting normalized selectors.")
    if set(mapping) & PRESERVED:
        raise ExportError("Rules cannot reclassify the protected transaction fields.")
    return mapping, keep


class Redactor:
    """A single redaction session. Reuse its salt only across exports intended to join."""
    def __init__(self, salt: bytes, rules: dict | None = None):
        if not isinstance(salt, bytes) or len(salt) < 32:
            raise ExportError("Use a salt of at least 32 random bytes.")
        self.salt = salt
        self.fields, self.preserve = parse_rules({} if rules is None else rules)
        self.counts: Counter[tuple[str, str]] = Counter()

    def alias(self, value: str, kind: str, field: str) -> str:
        normalized = value.strip()
        if kind == "email":
            normalized = normalized.lower()
        elif kind == "phone":
            digits = re.sub(r"\D", "", normalized)
            normalized = digits or normalized
        token = hmac.new(self.salt, (kind + "\0" + normalized).encode("utf-8"), hashlib.sha256).hexdigest()[:24]
        self.counts[(field, kind)] += 1
        if kind == "email":
            return f"redacted-user-{token}@example.test"
        return f"redacted-{kind}-{token}"

    def inline(self, value: str, field: str) -> str:
        value = EMAIL.sub(lambda m: self.alias(m[0], "email", field), value)
        value = PHONE.sub(lambda m: self.alias(m[0], "phone", field), value)
        return LABELED_PHONE.sub(lambda m: m[1] + self.alias(m[2], "phone", field), value)

    def classify(self, normalized: str) -> tuple[str, str]:
        if normalized in self.fields:
            return self.fields[normalized], "configured_field"
        candidates = [normalized, *(normalized[len(prefix):] for prefix in PREFIXES if normalized.startswith(prefix))]
        for candidate in candidates:
            if candidate in FIELDS:
                return FIELDS[candidate], normalized
        return "", ""

    def field_value(
        self, key: str, value: Any, kind: str = "", field: str = "", depth: int = 0,
        shopify_order_name: bool = False,
    ) -> Any:
        normalized = key_name(key)
        if not kind:
            if normalized in PRESERVED or normalized in self.preserve:
                if isinstance(value, (dict, list)):
                    return self.visit(value, depth=depth)
                # Imported identifiers may themselves be email addresses. Preserve their join
                # while removing the address. Ordinary opaque transaction IDs stay exact.
                if normalized in IDENTIFIERS and type(value) is str:
                    return EMAIL.sub(lambda m: self.alias(m[0], "email", "identifier"), value)
                return value
            if (shopify_order_name and normalized == "name" and normalized not in self.fields
                    and isinstance(value, str) and re.fullmatch(r"#\d{1,20}", value)):
                return value
            kind, field = self.classify(normalized)
        return self.visit(value, kind, field, depth)

    def visit(self, value: Any, kind: str = "", field: str = "", depth: int = 0) -> Any:
        if depth > MAX_DEPTH:
            raise ExportError("Export nesting exceeds the supported limit.")
        if isinstance(value, list):
            return [self.visit(item, kind, field, depth + 1) for item in value]
        if isinstance(value, dict):
            result = {}
            for original_key, original_value in value.items():
                safe_key = self.inline(original_key, "object_key")
                if safe_key in result:
                    raise ExportError("Redaction yields duplicate field names.")
                result[safe_key] = self.field_value(original_key, original_value, kind, field, depth + 1)
            return result
        if kind and isinstance(value, (str, int, float)) and not isinstance(value, bool) and str(value).strip():
            return self.alias(str(value), kind, field)
        if isinstance(value, str) and not isinstance(value, JsonNumber):
            return self.inline(value, "inline_text")
        return value

    def summary(self) -> dict:
        return {
            "replacements": sum(self.counts.values()),
            "fields": [
                {"field": field, "category": kind, "replacements": count}
                for (field, kind), count in sorted(self.counts.items())
            ],
        }


def unique_object(pairs: list) -> dict:
    result = {}
    for key, value in pairs:
        if key in result:
            raise ExportError("JSON contains duplicate object keys.")
        result[key] = value
    return result


def unexpected_number(_value: str) -> None:
    raise ExportError("JSON contains a non-finite number.")


def parse_json(text: str) -> Any:
    return json.loads(
        text, parse_int=JsonNumber, parse_float=JsonNumber, parse_constant=unexpected_number,
        object_pairs_hook=unique_object,
    )


def write_json(value: Any) -> str:
    if isinstance(value, JsonNumber):
        return str(value)
    if isinstance(value, list):
        return "[" + ",".join(write_json(item) for item in value) + "]"
    if isinstance(value, dict):
        return "{" + ",".join(json.dumps(key) + ":" + write_json(item) for key, item in value.items()) + "}"
    return json.dumps(value, allow_nan=False)


def convert_csv(text: str, session: Redactor) -> tuple[str, int]:
    reader = csv.reader(io.StringIO(text, newline=""), strict=True)
    headers = next(reader, [])
    normalized = [key_name(key) for key in headers]
    if not headers or "" in normalized or len(set(normalized)) != len(headers):
        raise ExportError("CSV needs nonempty, unique column names.")
    safe_headers = [session.inline(key, "column_name") for key in headers]
    if len(set(safe_headers)) != len(headers):
        raise ExportError("Redaction yields duplicate column names.")
    shopify_order_name = {"name", "email", "financial_status", "id"} <= set(normalized)
    output = io.StringIO(newline="")
    writer = csv.writer(output, lineterminator="\r\n")
    writer.writerow(safe_headers)
    count = 0
    for row in reader:
        if not row:
            continue
        if len(row) != len(headers):
            raise ExportError("CSV row width does not match the header.")
        writer.writerow(
            session.field_value(header, value, shopify_order_name=shopify_order_name)
            for header, value in zip(headers, row)
        )
        count += 1
    return output.getvalue(), count


def redact_text(text: str, export_format: str, salt: bytes, rules: dict | None = None) -> tuple[str, dict]:
    """Core transform. Returns the redacted text and a content-free summary."""
    if not isinstance(text, str) or len(text) > MAX_INPUT_BYTES or len(text.encode("utf-8")) > MAX_INPUT_BYTES:
        raise ExportError("Export exceeds the supported size limit.")
    text = text.removeprefix("\ufeff")
    session = Redactor(salt, rules)
    if export_format == "csv":
        output, records = convert_csv(text, session)
    elif export_format == "json":
        data = parse_json(text)
        if not isinstance(data, (dict, list)):
            raise ExportError("JSON must be an object, wrapper, or array.")
        output = write_json(session.visit(data)) + "\n"
        records = len(data) if isinstance(data, list) else 1
    elif export_format == "jsonl":
        lines = []
        for line in io.StringIO(text):
            if not line.strip():
                continue
            row = parse_json(line)
            if not isinstance(row, dict):
                raise ExportError("Every JSONL record must be an object.")
            lines.append(write_json(session.visit(row)))
        output = "\n".join(lines) + ("\n" if lines else "")
        records = len(lines)
    else:
        raise ExportError("Choose csv, json, or jsonl.")
    return output, {"format": export_format, "records": records, **session.summary()}


def read_bounded(path: Path, limit: int) -> bytes:
    if not path.is_file():
        raise ExportError("Use a regular input file.")
    with path.open("rb") as stream:
        data = stream.read(limit + 1)
    if len(data) > limit:
        raise ExportError("An input file exceeds its size limit.")
    return data


def write_new(path: Path, text: str) -> None:
    temp = None
    try:
        with NamedTemporaryFile(mode="w", encoding="utf-8", newline="", dir=path.parent, delete=False) as stream:
            temp = Path(stream.name)
            stream.write(text)
        # The hard link commits a complete file only when the destination is absent.
        os.link(temp, path)
    finally:
        if temp is not None:
            temp.unlink()


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("input", type=Path, help="Input export")
    parser.add_argument("--out", type=Path, required=True, help="New redacted export path")
    parser.add_argument("--format", choices=["csv", "json", "jsonl"], help="Defaults to the input extension")
    parser.add_argument("--rules", type=Path, help="Optional JSON field rules")
    parser.add_argument("--salt-file", type=Path, help="Optional private salt shared by related exports")
    args = parser.parse_args(argv)

    try:
        if args.out.is_symlink() or args.out.exists() or args.out.resolve() == args.input.resolve():
            raise ExportError("Output must be a new path. Existing files are never overwritten.")
        export_format = args.format or args.input.suffix.lower().lstrip(".")
        if export_format == "ndjson":
            export_format = "jsonl"
        salt = read_bounded(args.salt_file, 4096) if args.salt_file else secrets.token_bytes(32)
        rules = json.loads(read_bounded(args.rules, 65536), object_pairs_hook=unique_object) if args.rules else None
        source = read_bounded(args.input, MAX_INPUT_BYTES).decode("utf-8-sig")
        output, summary = redact_text(source, export_format, salt, rules)
        write_new(args.out, output)
    except ExportError as error:
        print(str(error), file=sys.stderr)
        return 2
    except FileExistsError:
        print("Output must be a new path. Existing files are never overwritten.", file=sys.stderr)
        return 2
    except (OSError, RecursionError, ValueError, csv.Error):
        print("Could not process the export. Check the UTF-8 input, format, and writable output folder.", file=sys.stderr)
        return 2
    print(json.dumps(summary, sort_keys=True))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
