"""Local reconciliation matching the browser tool's evidence and amount rules."""

import csv
import io
import json
import re
import unicodedata
from collections.abc import Mapping
from decimal import Decimal, localcontext


MAX_DEPTH = 64
COMPARISONS = ("amount", "currency", "refund")
FIELDS = ("id", *COMPARISONS)
FORMATS = {"auto", "csv", "json", "jsonl"}
WRAPPER_KEYS = {"rows", "records", "data", "orders", "sales", "payments", "transactions", "results", "items"}
REFUND_STATUSES = {
    **dict.fromkeys(("true", "1", "refunded", "fully_refunded"), "refunded"),
    **dict.fromkeys(("partially_refunded", "partial_refund"), "partially_refunded"),
    **dict.fromkeys(
        ("false", "0", "not_refunded", "unrefunded", "paid", "succeeded", "captured", "settled", "completed"),
        "not_refunded",
    ),
}
# ECMAScript whitespace used by trim and refund normalization in the browser core.
WHITESPACE = "\t\n\v\f\r \xa0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000\ufeff"
STATUS_SEPARATORS = re.compile("[" + re.escape(WHITESPACE + "-") + "]+")
DECIMAL_PATTERN = re.compile(r"([+-]?)(?:([0-9]+)(?:\.([0-9]*))?|\.([0-9]+))(?:[eE]([+-]?[0-9]{1,3}))?")
CURRENCY_SYMBOLS = frozenset("$€£¥₹₩")
EXPLICIT_SYMBOL_CURRENCIES = {"€": "EUR", "₹": "INR"}
CURRENCY_CODE_START = re.compile(r"([A-Za-z]{3})[" + re.escape(WHITESPACE) + r"]+")
CURRENCY_CODE_END = re.compile(r"[" + re.escape(WHITESPACE) + r"]+([A-Za-z]{3})$")
AMOUNT_FORMATS = {"auto", "dot_decimal", "comma_decimal"}
DOT_GROUPS = re.compile(r"[0-9]{1,3}(?:,[0-9]{3})+(?:\.[0-9]+)?")
COMMA_GROUPS = re.compile(r"[0-9]{1,3}(?:\.[0-9]{3})+(?:,[0-9]+)?")
COMMA_DECIMAL = re.compile(r"(?:[0-9]+(?:,[0-9]+)?|,[0-9]+)")
INTEGER_EXPONENT = re.compile(r"[0-9]+[eE][+-]?[0-9]{1,3}")
AMOUNT_BASES = {
    "gross": "gross", "grossamount": "gross",
    "net": "net", "netamount": "net",
    "fee": "fee", "fees": "fee", "feeamount": "fee",
}
ESCAPED_LABEL_CHAR = re.compile(r"\\[\\.]")
CURRENCY_PATTERN = re.compile(r"[A-Z][A-Z0-9]{2,7}")
LINE_BREAK = re.compile(r"\r\n|\r|\n")
FORMULA_PREFIXES = frozenset("=+@-＝＋＠－")


class ExportInputError(ValueError):
    """An unreadable export or an unsupported field mapping."""


def _csv_records(text):
    """Parse fields while recording each record's physical starting line."""
    fields = []
    field = []
    line = 1
    start_line = 1
    index = 0
    mode = "field"
    limit = len(text)
    while index < limit:
        char = text[index]
        following = text[index + 1] if index + 1 < limit else ""
        newline = char in "\r\n"
        crlf = char == "\r" and following == "\n"
        if mode == "quoted":
            if char == '"' and following == '"':
                field.append('"')
                index += 1
            elif char == '"':
                mode = "after-quote"
            elif newline:
                field.append("\r\n" if crlf else char)
                line += 1
                index += int(crlf)
            else:
                field.append(char)
        elif char == ",":
            fields.append("".join(field))
            field = []
            mode = "field"
        elif newline:
            if fields or field or mode == "after-quote":
                yield start_line, [*fields, "".join(field)]
            fields = []
            field = []
            mode = "field"
            line += 1
            start_line = line
            index += int(crlf)
        elif mode == "after-quote":
            raise ExportInputError(f"Unexpected character after a quoted CSV field on line {line}.")
        elif char == '"':
            if field:
                raise ExportInputError(f"Unexpected quote in a CSV field on line {line}.")
            mode = "quoted"
        else:
            field.append(char)
        index += 1

    if mode == "quoted":
        raise ExportInputError(f"Unterminated quoted CSV field starting in record on line {start_line}.")
    if fields or field or mode == "after-quote":
        yield start_line, [*fields, "".join(field)]


def _parse_csv(text):
    records = _csv_records(text)
    _, columns = next(records, (None, []))
    comparable = {column.strip(WHITESPACE).lower() for column in columns}
    if "" in comparable or len(comparable) != len(columns):
        raise ExportInputError("CSV column names must be nonempty and unique.")
    rows = []
    for row, values in records:
        if len(values) > len(columns):
            raise ExportInputError(f"CSV row {row} has more fields than the header.")
        rows.append({"row": row, "cells": dict(zip(columns, values))})
    return {"rows": rows, "columns": columns}


def _check_json_depth(text):
    depth = 0
    in_string = False
    escaped = False
    for char in text:
        if escaped:
            escaped = False
        elif in_string and char == "\\":
            escaped = True
        elif char == '"':
            in_string = not in_string
        elif not in_string and char in "[{":
            depth += 1
            if depth > MAX_DEPTH:
                raise ExportInputError("JSON nesting exceeds the supported limit.")
        elif not in_string and char in "]}":
            depth -= 1


def _parse_json_value(text):
    _check_json_depth(text)
    duplicate = False

    def object_from_pairs(pairs):
        nonlocal duplicate
        obj = dict(pairs)
        duplicate |= len(obj) != len(pairs)
        return obj

    def invalid_constant(_):
        raise ValueError("Invalid JSON.")

    try:
        obj = json.loads(
            text.removeprefix("\ufeff"),
            parse_int=str,
            parse_float=str,
            parse_constant=invalid_constant,
            object_pairs_hook=object_from_pairs,
        )
    except (ValueError, RecursionError):
        raise SyntaxError("Invalid JSON.") from None
    if duplicate:
        raise ExportInputError("JSON contains duplicate object keys.")
    return obj


def _flatten_json(obj, cells, prefix=None):
    for key, value in obj.items():
        escaped = key.replace("\\", "\\\\").replace(".", "\\.")
        path = escaped if prefix is None else prefix + "." + escaped
        if isinstance(value, dict):
            _flatten_json(value, cells, path)
        else:
            cells[path] = None if isinstance(value, list) else value


def _flatten_records(records):
    rows = []
    columns = {}
    for row, obj in records:
        if not isinstance(obj, dict):
            raise ExportInputError(f"JSON export row {row} must be an object.")
        cells = {}
        _flatten_json(obj, cells)
        columns.update(dict.fromkeys(column for column in cells if column))
        rows.append({"row": row, "cells": cells})
    return {"rows": rows, "columns": list(columns)}


def _parse_json_lines(text):
    records = []
    for row, line in enumerate(LINE_BREAK.split(text), 1):
        if not line.strip(WHITESPACE):
            continue
        try:
            obj = _parse_json_value(line)
        except (ExportInputError, SyntaxError) as error:
            raise ExportInputError(f"JSONL line {row}: {error}") from None
        records.append((row, obj))
    return _flatten_records(records)


def _parse_json_document(obj):
    if isinstance(obj, list):
        return _flatten_records(enumerate(obj, 1))
    if isinstance(obj, dict):
        arrays = [key for key, value in obj.items() if isinstance(value, list)]
        wrapper = next((key for key in arrays if key in WRAPPER_KEYS), None)
        if wrapper is not None:
            if len(arrays) > 1:
                raise ExportInputError("JSON has multiple possible record arrays. Supply just the requested array.")
            return _flatten_records(enumerate(obj[wrapper], 1))
    return _flatten_records([(1, obj)])


def parse_export(text, format="auto"):
    """Return flat columns and numbered records without rounding JSON numbers."""
    if not isinstance(text, str):
        raise ExportInputError("Export content must be text.")
    if not isinstance(format, str) or format not in FORMATS:
        raise ExportInputError("Choose CSV, JSON, JSONL, or Auto.")
    content = text.removeprefix("\ufeff")
    first = content.lstrip(WHITESPACE)[:1]
    if not first:
        return {"rows": [], "columns": [], "format": "csv" if format == "auto" else format}
    if format == "csv" or (format == "auto" and first not in "{["):
        return {**_parse_csv(content), "format": "csv"}
    if format == "jsonl":
        return {**_parse_json_lines(content), "format": "jsonl"}
    try:
        obj = _parse_json_value(content)
    except SyntaxError:
        if format == "auto" and first == "{" and LINE_BREAK.search(content):
            return {**_parse_json_lines(content), "format": "jsonl"}
        raise ExportInputError("Invalid JSON. Check the export and try again.") from None
    return {**_parse_json_document(obj), "format": "json"}


def _normalize_amount(text, scale):
    match = DECIMAL_PATTERN.fullmatch(text)
    if not match:
        return None
    sign, whole, fraction, fractional_only, exponent_text = match.groups()
    fraction = fraction or fractional_only or ""
    mantissa = (whole or "") + fraction
    exponent = int(exponent_text or "0")
    if len(mantissa) > 256 or abs(exponent) > 128:
        return None
    # Tuple construction applies the scale exactly, before any context can round it.
    return Decimal((int(sign == "-"), tuple(map(int, mantissa)), exponent - len(fraction) - scale))


def _accounting_amount(text, scale, amount_format, currency):
    # Preserve legacy plain decimal/exponent values directly.
    if amount_format != "comma_decimal":
        decimal = _normalize_amount(text, scale)
        if decimal is not None:
            return decimal

    accounting = text.startswith("(") and text.endswith(")")
    if accounting:
        text = text[1:-1].strip(WHITESPACE)
    sign = ""
    if text[:1] in ("+", "-"):
        sign, text = text[0], text[1:].lstrip(WHITESPACE)

    marker = None
    if text[:1] in CURRENCY_SYMBOLS:
        marker, text = text[0], text[1:].lstrip(WHITESPACE)
    else:
        prefix = CURRENCY_CODE_START.match(text)
        if prefix:
            marker, text = prefix[1].upper(), text[prefix.end():]

    if marker is not None and not sign and text[:1] in ("+", "-"):
        sign, text = text[0], text[1:].lstrip(WHITESPACE)
    if marker is None:
        if text[-1:] in CURRENCY_SYMBOLS:
            marker, text = text[-1], text[:-1].rstrip(WHITESPACE)
        else:
            suffix = CURRENCY_CODE_END.search(text)
            if suffix:
                marker, text = suffix[1].upper(), text[:suffix.start()]

    if (accounting and sign) or text[:1] in ("+", "-"):
        return None
    marker_currency = marker if marker is not None and len(marker) == 3 else EXPLICIT_SYMBOL_CURRENCIES.get(marker)
    if marker_currency is not None and currency is not None and marker_currency != currency:
        return None

    if amount_format == "comma_decimal":
        if not (COMMA_GROUPS.fullmatch(text) or COMMA_DECIMAL.fullmatch(text) or INTEGER_EXPONENT.fullmatch(text)):
            return None
        text = text.replace(".", "").replace(",", ".")
    elif "," in text:
        if not DOT_GROUPS.fullmatch(text):
            return None
        if amount_format == "auto" and "." not in text and text.count(",") == 1:
            return None
        text = text.replace(",", "")

    return _normalize_amount(("-" if accounting else sign) + text, scale)


def _amount_text(amount):
    if not amount:
        return "0"
    text = format(amount, "f")
    return text.rstrip("0").rstrip(".") if "." in text else text


def _normalize_cell(value, field, scale, amount_format="auto", currency=None):
    if value is None:
        return None
    text = value.strip(WHITESPACE) if isinstance(value, str) else None
    if field == "id":
        if not text or any(unicodedata.category(char) in {"Cc", "Cf"} for char in value):
            return None
        return value
    if field == "amount":
        amount = _accounting_amount(text, scale, amount_format, currency) if text is not None else None
        return _amount_text(amount) if amount is not None else None
    if field == "currency":
        currency = text.upper() if text is not None else ""
        return currency if CURRENCY_PATTERN.fullmatch(currency) else None
    if isinstance(value, bool):
        text = "true" if value else "false"
    return REFUND_STATUSES.get(STATUS_SEPARATORS.sub("_", text.lower())) if text is not None else None


def _read_mapping(mapping):
    if not isinstance(mapping, Mapping):
        mapping = {}
    scale = mapping.get("amount_scale")
    if scale is None:
        scale = 0
    if type(scale) not in (int, float) or not 0 <= scale <= 18 or int(scale) != scale:
        raise ExportInputError("Amount scale must be a whole number from 0 through 18.")
    amount_format = mapping.get("amount_format")
    if amount_format is None:
        amount_format = "auto"
    if not isinstance(amount_format, str) or amount_format not in AMOUNT_FORMATS:
        raise ExportInputError("Choose auto, dot_decimal, or comma_decimal for the amount format.")
    fields = {}
    for field in FIELDS:
        column = mapping.get(field)
        if column == "":
            column = None
        if column is not None and not isinstance(column, str):
            raise ExportInputError("Mapped columns must be nonempty column names or null.")
        fields[field] = column
    return fields, int(scale), amount_format


def _issue(side, row, field, order_id, reason):
    return {"side": side, "row": row, "field": field, "id": order_id, "reason": reason}


def _collect_records(export, fields, scale, amount_format, side, issues):
    columns = set(export["columns"])
    unavailable = set()
    for field, column in fields.items():
        if column is not None and columns and column not in columns:
            unavailable.add(field)
            issues.append(_issue(side, None, field, None, "Mapped column is absent from the export."))
    bad_fields = unavailable.copy()
    groups = {}
    for entry in export["rows"]:
        row = entry["row"]
        record = {"row": row}
        currency = _normalize_cell(entry["cells"].get(fields["currency"]), "currency", scale)
        for field, column in fields.items():
            raw = entry["cells"].get(column)
            value = currency if field == "currency" else _normalize_cell(raw, field, scale, amount_format, currency)
            record[field] = value
            if column is not None and value is None and field not in unavailable:
                bad_fields.add(field)
                missing = raw is None or (isinstance(raw, str) and not raw.strip(WHITESPACE))
                reason = "Mapped value is missing." if missing else "Mapped value is invalid."
                issues.append(_issue(side, row, field, record["id"], reason))
        if record["id"] is not None:
            groups.setdefault(record["id"], []).append(record)
    return groups, bad_fields


def _totals(records):
    totals = {}
    # A 256-digit coefficient, exponent +128, and minimum exponent -402 span
    # fewer than 800 decimal positions. Add room for carry across the batch.
    with localcontext() as context:
        context.prec = 800 + len(str(len(records)))
        context.Emax = 999999
        context.Emin = -999999
        for record in records:
            currency, amount = record["currency"], record["amount"]
            if currency is not None and amount is not None:
                totals[currency] = totals.get(currency, Decimal(0)) + Decimal(amount)
    return [{"currency": currency, "amount": _amount_text(totals[currency])} for currency in sorted(totals)]


def _amount_basis(column, format):
    if column is None:
        return "unspecified"
    label = ESCAPED_LABEL_CHAR.sub("_", column).rsplit(".", 1)[-1] if format in ("json", "jsonl") else column
    name = re.sub(r"[^a-z0-9]", "", label.lower())
    return AMOUNT_BASES.get(name, "unspecified")


def _find_fee_matches(export, config, basis, other_basis, side, drift):
    opposite_basis = {"gross": "net", "net": "gross"}.get(basis)
    if not drift or opposite_basis is None or other_basis not in (opposite_basis, "unspecified"):
        return []
    fields, scale, amount_format = config
    candidates = {}
    for column in export["columns"]:
        candidates.setdefault(_amount_basis(column, export.get("format")), []).append(column)
    roles = ("gross", "fee", "net")
    if any(len(candidates.get(role, ())) != 1 for role in roles):
        return []
    columns = {role: candidates[role][0] for role in roles}
    if columns[basis] != fields["amount"]:
        return []
    rows = {entry["row"]: entry["cells"] for entry in export["rows"]}
    matches = []
    with localcontext() as context:
        context.prec = 800
        for entry in drift:
            source, table = entry["source"], entry["table"]
            if "amount" not in entry["fields"] or not source["currency"] or source["currency"] != table["currency"]:
                continue
            matching = entry[side]
            opposite = table if side == "source" else source
            cells = rows[matching["row"]]
            amounts = {
                role: _normalize_cell(cells.get(column), "amount", scale, amount_format, matching["currency"])
                for role, column in columns.items()
            }
            if any(amount is None for amount in amounts.values()):
                continue
            gross, fee, net = (Decimal(amounts[role]) for role in roles)
            if gross + fee == net and amounts[opposite_basis] == opposite["amount"]:
                matches.append({
                    "id": entry["id"], "sourceRow": source["row"], "tableRow": table["row"], "side": side,
                })
    return matches


def reconcile(source, table, mapping):
    """Compare both exports and report confirmed findings plus evidence gaps."""
    mapping = mapping if isinstance(mapping, Mapping) else {}
    source_config = _read_mapping(mapping.get("source"))
    table_config = _read_mapping(mapping.get("table"))
    if any(config[2] != "auto" and export.get("format") != "csv"
           for config, export in ((source_config, source), (table_config, table))):
        raise ExportInputError("Explicit amount separator formats apply only to CSV exports.")
    source_fields = source_config[0]
    table_fields = table_config[0]
    issues = []
    from_groups, from_bad = _collect_records(source, *source_config, "source", issues)
    to_groups, to_bad = _collect_records(table, *table_config, "table", issues)
    dimensions = {}
    for field in FIELDS:
        if source_fields[field] is None or table_fields[field] is None:
            dimensions[field] = "NOT_COMPARED"
        elif field in from_bad or field in to_bad:
            dimensions[field] = "BLOCKED"
        else:
            dimensions[field] = "COMPARED"

    can_match = source_fields["id"] is not None and table_fields["id"] is not None
    if not can_match:
        dimensions["id"] = "BLOCKED"
        for side, fields in (("source", source_fields), ("table", table_fields)):
            if fields["id"] is None:
                issues.append(_issue(side, None, "id", None, "An order ID mapping is required."))

    missing = []
    duplicate = []
    drift = []
    orphan = []
    extra_rows = []
    if can_match:
        for order_id, rows in from_groups.items():
            if len(rows) > 1:
                dimensions["id"] = "BLOCKED"
                for record in rows:
                    issues.append(_issue("source", record["row"], "id", order_id, "Source order ID is duplicated."))
            elif order_id not in to_groups and "id" not in to_bad:
                missing.append(rows[0])

        for order_id, rows in to_groups.items():
            if len(rows) > 1:
                extras = rows[1:]
                duplicate.append({"id": order_id, "rows": rows, "extraAmounts": _totals(extras)})
                extra_rows.extend(extras)
            source_rows = from_groups.get(order_id, [])
            if not source_rows and "id" not in from_bad:
                orphan.extend(rows)
            if len(source_rows) != 1:
                continue
            source_record = source_rows[0]
            for table_record in rows:
                differences = [
                    field for field in COMPARISONS
                    if source_record[field] is not None and table_record[field] is not None
                    and source_record[field] != table_record[field]
                ]
                if differences:
                    drift.append({"id": order_id, "source": source_record, "table": table_record, "fields": differences})

    status = "COMPARED"
    if dimensions["id"] == "BLOCKED":
        status = "BLOCKED"
    elif any(dimensions[field] != "COMPARED" for field in COMPARISONS):
        status = "PARTIAL"
    result = {
        "status": status,
        "dimensions": dimensions,
        "buckets": {
            "MISSING_IN_TABLE": missing,
            "DUPLICATE_IN_TABLE": duplicate,
            "VALUE_OR_REFUND_DRIFT": drift,
            "ORPHAN_IN_TABLE": orphan,
        },
        "issues": issues,
        "totals": {"missing": _totals(missing), "duplicate": _totals(extra_rows), "orphan": _totals(orphan)},
    }
    bases = {
        "source": _amount_basis(source_fields["amount"], source.get("format")),
        "table": _amount_basis(table_fields["amount"], table.get("format")),
    }
    if source_fields["amount"] and table_fields["amount"] and bases["source"] != bases["table"]:
        result["amountBasis"] = {
            **bases,
            "feeMatches": (
                _find_fee_matches(source, source_config, bases["source"], bases["table"], "source", drift)
                + _find_fee_matches(table, table_config, bases["table"], bases["source"], "table", drift)
            ),
        }
    return result


def build_backfill_csv(result):
    """Export confirmed missing rows with literal-text protection for order IDs."""
    output = io.StringIO(newline="")
    writer = csv.writer(output, lineterminator="\r\n")
    writer.writerow(("order_id", "amount", "currency", "refund_status"))
    for record in result["buckets"]["MISSING_IN_TABLE"]:
        order_id = record["id"]
        if order_id.lstrip(WHITESPACE)[:1] in FORMULA_PREFIXES:
            order_id = "'" + order_id
        writer.writerow((order_id, record["amount"], record["currency"], record["refund"]))
    return output.getvalue()
