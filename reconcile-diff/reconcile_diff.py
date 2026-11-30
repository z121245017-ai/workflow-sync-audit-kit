#!/usr/bin/env python3
"""Generate local source-to-destination reconciliation reports."""

import argparse
import html
import json
import os
from pathlib import Path
import re
import stat
import sys
import tempfile
import unicodedata

from reconcile_core import PROFILE_LABELS, ExportInputError, build_backfill_csv, detect_header_profile, parse_export, reconcile


BUCKETS = (
    ("MISSING_IN_TABLE", "missing"),
    ("DUPLICATE_IN_TABLE", "duplicate"),
    ("VALUE_OR_REFUND_DRIFT", None),
    ("ORPHAN_IN_TABLE", "orphan"),
)
FIELDS = ("id", "amount", "currency", "refund")
FORMATS = {".csv": "csv", ".json": "json", ".jsonl": "jsonl", ".ndjson": "jsonl"}
LABELS = {
    "en": {
        "title": "Source-to-Table Reconciliation",
        "status": "Comparison status",
        "dimensions": "Field evidence",
        "field": "Field",
        "id": "Order ID",
        "amount": "Amount",
        "currency": "Currency",
        "refund": "Refund",
        "finding": "Finding",
        "findings": "Findings summary",
        "count": "Count",
        "totals": "Known totals by currency",
        "extra": "Extra amounts by currency",
        "missing": "Missing from destination",
        "duplicate": "Duplicate destination IDs",
        "drift": "Amount, currency or refund mismatch",
        "orphan": "No matching source order",
        "source": "Source A",
        "table": "Destination B",
        "side": "Export",
        "row": "Row",
        "changed": "Changed fields",
        "issues": "Evidence issues",
        "reason": "Reason",
        "basis_title": "Amount basis to confirm",
        "basis": "Amount basis",
        "gross": "Gross",
        "net": "Net",
        "fee": "Fee",
        "unspecified": "Unspecified",
        "fee_matches": "Differences consistent with the signed fee",
        "basis_note": "Selected columns may use different amount bases. Confirm gross, net, and fee before acting on a difference.",
        "amount_note": "Review blocked amounts. For one comma without a dot, declare the decimal separator for that input before comparing.",
        "profiles": "Detected CSV header profiles",
        "profile": "Profile",
        "profile_notes": "Review notes",
        "profile_ambiguous": "Ambiguous",
        "profile_unknown": "No profile detected",
        "mappings": "Suggested and used columns",
        "suggested": "Suggested",
        "used": "Used",
        "related": "Related field",
        "reference": "Reference",
        "subtotal": "Subtotal",
        "refundedAmount": "Refunded amount",
        "debit": "Debit",
        "credit": "Credit",
        "none": "None in the available evidence.",
        "refunded": "Refunded",
        "not_refunded": "Not refunded",
        "partially_refunded": "Partially refunded",
        "COMPARED": "The mapped fields were compared across both exports.",
        "PARTIAL": "Some fields could not be compared. Review the field evidence before acting on these results.",
        "BLOCKED": "Order ID evidence is incomplete. Only findings established by the available rows are shown.",
        "note": "Totals use known amount and currency pairs. Duplicate totals count destination rows after the first within each ID.",
        "written": "Wrote Markdown, printable HTML, and backfill CSV.",
    },
    "zh": {
        "title": "源账单与目标表对账报告",
        "status": "对账状态",
        "dimensions": "字段核验状态",
        "field": "字段",
        "id": "订单 ID",
        "amount": "金额",
        "currency": "币种",
        "refund": "退款状态",
        "finding": "差异类别",
        "findings": "差异汇总",
        "count": "数量",
        "totals": "已知金额（按币种）",
        "extra": "重复行多计金额（按币种）",
        "missing": "目标表漏单",
        "duplicate": "目标表重单",
        "drift": "金额、币种或退款状态不符",
        "orphan": "目标行缺少源单",
        "source": "源账单 A",
        "table": "目标表 B",
        "side": "数据来源",
        "row": "行号",
        "changed": "差异字段",
        "issues": "证据缺口",
        "reason": "原因",
        "basis_title": "待确认的金额口径",
        "basis": "金额口径",
        "gross": "毛额",
        "net": "净额",
        "fee": "手续费",
        "unspecified": "未指定",
        "fee_matches": "差额与带正负号的手续费吻合",
        "basis_note": "所选列可能采用不同金额口径。处理差异前，请先确认毛额、净额和手续费。",
        "amount_note": "请检查被阻塞的金额。数值只有一个逗号且没有小数点时，须先为该侧明确小数分隔符。",
        "profiles": "CSV 表头识别",
        "profile": "表头档案",
        "profile_notes": "复核说明",
        "profile_ambiguous": "存在歧义",
        "profile_unknown": "未识别",
        "mappings": "建议列与实际使用列",
        "suggested": "建议列",
        "used": "实际使用",
        "related": "关联字段",
        "reference": "关联参考",
        "subtotal": "小计",
        "refundedAmount": "已退款金额",
        "debit": "借方",
        "credit": "贷方",
        "none": "现有证据未发现该类差异。",
        "refunded": "已退款",
        "not_refunded": "未退款",
        "partially_refunded": "部分退款",
        "COMPARED": "已核对两份导出中映射的字段。",
        "PARTIAL": "部分字段无法核对。处理差异前请查看各字段的核验状态。",
        "BLOCKED": "订单 ID 证据不足。报告只列现有记录足以确认的差异。",
        "note": "汇总仅纳入金额和币种均可确认的记录。重复行金额按同一 ID 在目标表首次出现之后的行计算。",
        "written": "已写入 Markdown、可打印 HTML 和补录 CSV。",
    },
}
CHINESE_ISSUES = {
    "Mapped column is absent from the export.": "导出文件中没有映射的列。",
    "Mapped value is missing.": "映射字段的值缺失。",
    "Mapped value is invalid.": "映射字段的值无法识别。",
    "An order ID mapping is required.": "需要映射订单 ID。",
    "Source order ID is duplicated.": "源账单中存在重复的订单 ID。",
}
CHINESE_PROFILE_NOTES = {
    "Verify that both exports use the same type of ID.": "请确认两份导出使用同一种 ID。",
    "Source identifies a related object. Select a balance transaction ID for matching.": "Source 指向关联对象。请选择余额交易 ID 进行匹配。",
    "Prepare one complete row per order before comparing an export with extra line items.": "有多条商品明细时，请先整理成每笔订单一条完整记录。",
    "Confirm order refund state separately from Activity Status and Type.": "请独立核对订单退款状态，并核查 Activity 的 Status 和 Type。",
    "Confirm payment refund state separately from Order Status.": "请独立核对付款退款状态，并核查订单 Status。",
    "Confirm the basis of Amount. Convert Debit and Credit to a signed amount with your account convention.": "请确认 Amount 的金额口径。按账户约定将借方和贷方转换为带符号金额。",
}
PRINT_STYLE = """
:root { color-scheme: light; }
body { margin: 26px auto; max-width: 1050px; padding: 0 16px; color: #182230;
  background: #fff; font: 14px/1.5 system-ui, sans-serif; overflow-wrap: anywhere; }
h1 { font-size: 26px; margin: 0 0 10px; line-height: 1.25; }
h2 { font-size: 18px; margin: 24px 0 6px; }
p { margin: 6px 0; }
table { width: 100%; table-layout: fixed; border-collapse: collapse; margin-bottom: 10px; }
th, td { border: 1px solid #aeb9c4; text-align: left; padding: 6px 8px;
  vertical-align: top; white-space: pre-wrap; }
th { background: #e9eef4; }
thead { display: table-header-group; }
@media print {
  @page { margin: 12mm; }
  body { max-width: none; margin: 0; padding: 0; font-size: 10pt; }
  h2 { break-after: avoid; }
  tr { break-inside: avoid; }
}
"""


class CliError(Exception):
    """A CLI failure whose message contains no private imported values."""


def record_evidence(record, labels):
    amount = record["amount"] or "—"
    currency = record["currency"] or "—"
    refund = labels.get(record["refund"], record["refund"]) or "—"
    return f'{labels["row"]} {record["row"]} · {amount} {currency} · {refund}'


def money_totals(records):
    return ", ".join(f'{entry["currency"]} {entry["amount"]}' for entry in records) or "—"


def header_profile_sections(profiles, labels, lang):
    summaries = []
    mappings = []
    for side, profile in profiles.items():
        status = profile["status"]
        if status == "detected":
            name = profile["label"]
        elif status == "ambiguous":
            name = labels["profile_ambiguous"] + " (" + ", ".join(
                PROFILE_LABELS[candidate] for candidate in profile["candidates"]) + ")"
        else:
            name = labels["profile_unknown"]
        notes = profile.get("notes", ())
        if lang == "zh":
            notes = [CHINESE_PROFILE_NOTES.get(note, note) for note in notes]
        summaries.append([labels[side], name, "\n".join(notes) or "—"])
        suggestions = profile.get("suggestions", {})
        for field in FIELDS:
            mappings.append([labels[side], labels[field], suggestions.get(field) or "—", profile["used"][field] or "—"])
        for field, column in profile.get("columns", {}).items():
            mappings.append([labels[side], labels["related"] + " · " + labels[field], column, "—"])
    return [
        (labels["profiles"], [labels["side"], labels["profile"], labels["profile_notes"]], summaries),
        (labels["mappings"], [labels["side"], labels["field"], labels["suggested"], labels["used"]], mappings),
    ]


def report_sections(result, lang):
    labels = LABELS[lang]
    buckets = result["buckets"]
    dimensions = [
        [labels[field], result["dimensions"][field]] for field in FIELDS
    ]
    summary = [
        [labels[key or "drift"] + " (" + bucket + ")", str(len(buckets[bucket])),
         money_totals(result["totals"][key]) if key else "—"]
        for bucket, key in BUCKETS
    ]
    sections = [
        (labels["dimensions"], [labels["field"], labels["status"]], dimensions),
        (labels["findings"], [labels["finding"], labels["count"], labels["totals"]], summary),
        (labels["missing"], [labels["id"], labels["source"]],
         [[entry["id"], record_evidence(entry, labels)] for entry in buckets["MISSING_IN_TABLE"]]),
        (labels["duplicate"], [labels["id"], labels["table"], labels["extra"]],
         [[entry["id"], "\n".join(record_evidence(row, labels) for row in entry["rows"]),
           money_totals(entry["extraAmounts"])] for entry in buckets["DUPLICATE_IN_TABLE"]]),
        (labels["drift"], [labels["id"], labels["source"], labels["table"], labels["changed"]],
         [[entry["id"], record_evidence(entry["source"], labels), record_evidence(entry["table"], labels),
           ", ".join(labels[field] for field in entry["fields"])]
          for entry in buckets["VALUE_OR_REFUND_DRIFT"]]),
        (labels["orphan"], [labels["id"], labels["table"]],
         [[entry["id"], record_evidence(entry, labels)] for entry in buckets["ORPHAN_IN_TABLE"]]),
    ]
    if result["issues"]:
        issues = [
            [labels[issue["side"]], str(issue["row"]) if issue["row"] is not None else "—",
             issue["id"] if issue["id"] is not None else "—", labels[issue["field"]],
             CHINESE_ISSUES.get(issue["reason"], issue["reason"]) if lang == "zh" else issue["reason"]]
            for issue in result["issues"]
        ]
        sections.append((labels["issues"], [labels[key] for key in ("side", "row", "id", "field", "reason")], issues))
    if "amountBasis" in result:
        bases = result["amountBasis"]
        sections.insert(2, (labels["basis_title"], [labels["side"], labels["basis"]], [
            [labels[side], labels[bases[side]]] for side in ("source", "table")
        ]))
        if bases["feeMatches"]:
            sections.insert(3, (labels["fee_matches"], [labels["id"], labels["source"], labels["table"], labels["side"]], [
                [match["id"], str(match["sourceRow"]), str(match["tableRow"]), labels[match["side"]]]
                for match in bases["feeMatches"]
            ]))
    if "headerProfiles" in result:
        sections[1:1] = header_profile_sections(result["headerProfiles"], labels, lang)
    return sections


def markdown_cell(value):
    visible = re.sub(r"\r\n|[\r\n]", " ↵ ", value).replace("\t", " ")
    return re.sub(r"[\\&<>`*_{}\[\]()#+.!|~:=@-]", lambda found: f"&#{ord(found[0])};", visible)


def render_markdown(result, lang, sections):
    labels = LABELS[lang]
    status = result["status"]
    lines = [
        "# " + labels["title"], "",
        f'**{labels["status"]}:** {status}', "",
        labels[status], "",
        labels["note"],
    ]
    if result["dimensions"]["amount"] == "BLOCKED":
        lines.extend(["", labels["amount_note"]])
    if "amountBasis" in result:
        lines.extend(["", labels["basis_note"]])
    for heading, columns, rows in sections:
        lines.extend(["", "## " + heading, ""])
        if not rows:
            lines.append(labels["none"])
            continue
        lines.append("| " + " | ".join(columns) + " |")
        lines.append("| " + " | ".join(["---"] * len(columns)) + " |")
        lines.extend("| " + " | ".join(map(markdown_cell, row)) + " |" for row in rows)
    return "\n".join(lines) + "\n"


def render_html(result, lang, sections):
    labels = LABELS[lang]
    status = result["status"]
    html_lang = "zh-CN" if lang == "zh" else "en"
    parts = [
        "<!doctype html>",
        '<html lang="' + html_lang + '">',
        "<head>",
        '<meta charset="utf-8">',
        '<meta name="viewport" content="width=device-width, initial-scale=1">',
        '<meta http-equiv="Content-Security-Policy" content="default-src \'none\'; style-src \'unsafe-inline\'; '
        'base-uri \'none\'; form-action \'none\'; object-src \'none\'">',
        "<title>" + html.escape(labels["title"]) + "</title>",
        "<style>" + PRINT_STYLE + "</style>",
        "</head>",
        "<body>",
        "<main>",
        "<h1>" + html.escape(labels["title"]) + "</h1>",
        f'<p><strong>{html.escape(labels["status"])}:</strong> {html.escape(status)}</p>',
        "<p>" + html.escape(labels[status]) + "</p>",
        "<p>" + html.escape(labels["note"]) + "</p>",
    ]
    if result["dimensions"]["amount"] == "BLOCKED":
        parts.append("<p>" + html.escape(labels["amount_note"]) + "</p>")
    if "amountBasis" in result:
        parts.append("<p>" + html.escape(labels["basis_note"]) + "</p>")
    for heading, columns, rows in sections:
        parts.append("<h2>" + html.escape(heading) + "</h2>")
        if not rows:
            parts.append("<p>" + html.escape(labels["none"]) + "</p>")
            continue
        header = "".join('<th scope="col">' + html.escape(column) + "</th>" for column in columns)
        parts.append("<table><thead><tr>" + header + "</tr></thead><tbody>")
        parts.extend("<tr>" + "".join("<td>" + html.escape(value) + "</td>" for value in row)
                     + "</tr>" for row in rows)
        parts.append("</tbody></table>")
    parts.extend(["</main>", "</body>", "</html>"])
    return "\n".join(parts) + "\n"


def open_text(path, option, encoding="utf-8"):
    try:
        if not path.is_file():
            raise OSError()
        with path.open("r", encoding=encoding, newline="") as handle:
            return handle.read()
    except UnicodeError:
        raise CliError(option + " must use UTF-8 text.") from None
    except OSError:
        raise CliError("Cannot read the regular file specified by " + option + ".") from None


def identity(metadata):
    return metadata.st_dev, metadata.st_ino


def validate_output_paths(inputs, outputs, fold_case_in=frozenset()):
    protected = set()
    for option, path in inputs:
        try:
            metadata = path.stat()
            if not stat.S_ISREG(metadata.st_mode):
                raise OSError()
            protected.add(identity(metadata))
        except OSError:
            raise CliError("Cannot access the regular file specified by " + option + ".") from None

    destinations = []
    used_names = set()
    used_inodes = set()
    for option, path in outputs:
        try:
            directory = path.parent.resolve(strict=True)
            directory_info = directory.stat()
            if not path.name or not stat.S_ISDIR(directory_info.st_mode):
                raise OSError()
            output = directory / path.name
            try:
                existing = output.lstat()
            except FileNotFoundError:
                existing = None
        except (OSError, RuntimeError):
            raise CliError("Cannot access the output location specified by " + option + ".") from None

        parent_key = identity(directory_info)
        name = unicodedata.normalize("NFC", output.name)
        if directory in fold_case_in:
            name = name.casefold()
        name_key = parent_key, name
        if name_key in used_names:
            raise CliError("Choose a different path for each output.")
        used_names.add(name_key)
        if existing is not None:
            if stat.S_ISLNK(existing.st_mode) or not stat.S_ISREG(existing.st_mode):
                raise CliError(option + " must identify a regular file without a final symlink.")
            key = identity(existing)
            if key in protected:
                raise CliError(option + " points to an input file or an alias of an input file.")
            if key in used_inodes:
                raise CliError("Choose outputs that do not alias one another.")
            used_inodes.add(key)
        destinations.append(output)
    return destinations


def write_reports(inputs, outputs, contents):
    destinations = validate_output_paths(inputs, outputs)
    staged = []
    insensitive = set()
    try:
        for path, content in zip(destinations, contents):
            with tempfile.NamedTemporaryFile(mode="w", encoding="utf-8", newline="",
                                             prefix=".reconcile-", suffix=".tmp",
                                             dir=path.parent, delete=False) as temporary:
                temp_path = Path(temporary.name)
                staged.append(temp_path)
                temporary.write(content)
                temporary.flush()
                os.fsync(temporary.fileno())
            case_probe = temp_path.with_name(temp_path.name.upper())
            if case_probe.exists() and case_probe.samefile(temp_path):
                insensitive.add(path.parent)
        if validate_output_paths(inputs, outputs, insensitive) != destinations:
            raise CliError("An output location changed while preparing the reports. Run the command again.")
        for prepared, destination in zip(staged, destinations):
            os.replace(prepared, destination)
    except (OSError, UnicodeError):
        raise CliError("Unable to write the requested reports. Check output permissions and available space.") from None
    finally:
        for path in staged:
            try:
                path.unlink(missing_ok=True)
            except OSError:
                pass


def main(argv=None):
    parser = argparse.ArgumentParser(description="Compare two local transaction exports and write three reports.")
    parser.add_argument("--source", type=Path, required=True, help="Source CSV, JSON, or JSONL export")
    parser.add_argument("--table", type=Path, required=True, help="Destination export")
    mode = parser.add_mutually_exclusive_group(required=True)
    mode.add_argument("--mapping", type=Path, help="JSON mapping with source and table sections")
    mode.add_argument("--detect", action="store_true", help="Print CSV header suggestions as JSON without writing reports")
    parser.add_argument("--lang", choices=("en", "zh"), default="en", help="Report language (default: en)")
    for side in ("source", "table"):
        parser.add_argument("--" + side + "-format", choices=("auto", "csv", "json", "jsonl"),
                            help="Parser override for the " + side + " export (default: extension or auto)")
    parser.add_argument("--out-md", type=Path, default=Path("reconciliation.md"), help="Markdown output")
    parser.add_argument("--out-html", type=Path, default=Path("reconciliation.html"), help="Standalone printable HTML")
    parser.add_argument("--out-missing-csv", type=Path, default=Path("missing-backfill.csv"), help="Missing order CSV")
    args = parser.parse_args(argv)

    inputs = [("--source", args.source), ("--table", args.table)]
    outputs = [("--out-md", args.out_md), ("--out-html", args.out_html),
               ("--out-missing-csv", args.out_missing_csv)]
    try:
        if not args.detect:
            inputs.append(("--mapping", args.mapping))
            validate_output_paths(inputs, outputs)
            mapping_text = open_text(args.mapping, "--mapping", encoding="utf-8-sig")
            try:
                mapping = json.loads(mapping_text)
            except (json.JSONDecodeError, RecursionError):
                raise CliError("--mapping must contain a valid JSON object.") from None
            if not isinstance(mapping, dict):
                raise CliError("--mapping must contain a JSON object with the column mappings.")

        exports = []
        for side in ("source", "table"):
            path = getattr(args, side)
            fmt = getattr(args, side + "_format") or FORMATS.get(path.suffix.lower(), "auto")
            try:
                exports.append(parse_export(open_text(path, "--" + side), fmt))
            except ExportInputError as error:
                raise CliError("--" + side + ": " + str(error)) from None
        if args.detect:
            print(json.dumps({
                side: detect_header_profile(export) for side, export in zip(("source", "table"), exports)
            }, ensure_ascii=False, indent=2))
            return 0
        result = reconcile(*exports, mapping)
        sections = report_sections(result, args.lang)
        write_reports(inputs, outputs, [
            render_markdown(result, args.lang, sections),
            render_html(result, args.lang, sections),
            build_backfill_csv(result),
        ])
    except (CliError, ExportInputError) as error:
        print("Error: " + str(error), file=sys.stderr)
        return 2

    labels = LABELS[args.lang]
    print(labels["status"] + ": " + result["status"])
    print(labels["written"])
    return 0


if __name__ == "__main__":
    sys.exit(main())
