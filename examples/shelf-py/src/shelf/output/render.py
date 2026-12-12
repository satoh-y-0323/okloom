import csv
import io
import json
from collections.abc import Mapping, Sequence
from dataclasses import dataclass

from shelf.i18n import Messages
from shelf.textnorm import display_width

FORMATS = ("table", "csv", "json")

type Value = str | int | None


@dataclass(frozen=True)
class Column:
    key: str
    # 数値の列は table で右に寄せ、json で数のまま出す
    numeric: bool = False


def _text(value: Value) -> str:
    return "" if value is None else str(value)


def _table(columns: Sequence[Column], rows: Sequence[Mapping[str, Value]], m: Messages) -> str:
    headers = [m.t(f"column.{column.key}") for column in columns]
    cells = [[_text(row[column.key]) for column in columns] for row in rows]
    widths = [
        max([display_width(headers[i])] + [display_width(line[i]) for line in cells])
        for i in range(len(columns))
    ]

    def line(values: Sequence[str]) -> str:
        parts = []
        for i, value in enumerate(values):
            pad = " " * (widths[i] - display_width(value))
            parts.append(pad + value if columns[i].numeric else value + pad)
        return "  ".join(parts).rstrip()

    out = [line(headers), "  ".join("-" * width for width in widths)]
    out.extend(line(values) for values in cells)
    if not rows:
        out.append(m.t("list.empty"))
    return "\n".join(out) + "\n"


def _csv(columns: Sequence[Column], rows: Sequence[Mapping[str, Value]]) -> str:
    buffer = io.StringIO()
    writer = csv.writer(buffer, lineterminator="\n")
    writer.writerow([column.key for column in columns])
    writer.writerows([_text(row[column.key]) for column in columns] for row in rows)
    return buffer.getvalue()


def _json(columns: Sequence[Column], rows: Sequence[Mapping[str, Value]]) -> str:
    records = [{column.key: row[column.key] for column in columns} for row in rows]
    return json.dumps(records, ensure_ascii=False, indent=2) + "\n"


def render(
    columns: Sequence[Column], rows: Sequence[Mapping[str, Value]], fmt: str, m: Messages
) -> str:
    if fmt == "csv":
        return _csv(columns, rows)
    if fmt == "json":
        return _json(columns, rows)
    return _table(columns, rows, m)
