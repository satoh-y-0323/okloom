"""CSV の行をキーごとに集計する。入出力は扱わない。"""

import csv
from collections.abc import Iterable
from dataclasses import dataclass
from decimal import ROUND_HALF_EVEN, Decimal, InvalidOperation
from typing import Literal

type Agg = Literal["sum", "count", "mean", "maximum"]
AGGS: tuple[Agg, ...] = ("sum", "count", "mean", "maximum")

_MEAN_PLACES = Decimal("0.01")


class DataError(Exception):
    """入力データが集計できない形のときに出す。"""


@dataclass(frozen=True)
class Row:
    key: str
    value: Decimal


def read_rows(lines: Iterable[str], group_by: str, value: str | None) -> list[Row]:
    """CSV を読み、集計に使う列だけを取り出す。value が None なら値は 0 とする。"""
    reader = csv.DictReader(lines)
    header = reader.fieldnames or []
    for column in (group_by, value):
        if column is not None and column not in header:
            raise DataError(f"列 '{column}' がありません（列: {', '.join(header)}）")

    rows: list[Row] = []
    for record in reader:
        key = record[group_by]
        if value is None:
            rows.append(Row(key, Decimal(0)))
            continue
        raw = record[value]
        try:
            number = Decimal(raw.strip())
        except InvalidOperation, AttributeError:
            raise DataError(
                f"{reader.line_num} 行目: 列 '{value}' の値 '{raw}' は数値ではありません"
            ) from None
        if not number.is_finite():
            raise DataError(
                f"{reader.line_num} 行目: 列 '{value}' の値 '{raw}' は有限の数値ではありません"
            )
        rows.append(Row(key, number))
    return rows


def aggregate(rows: Iterable[Row], agg: Agg) -> list[tuple[str, Decimal]]:
    """キーごとに集計し、キーの昇順で返す。同じ入力からは必ず同じ結果になる。"""
    sums: dict[str, Decimal] = {}
    counts: dict[str, int] = {}
    maxima: dict[str, Decimal] = {}
    for row in rows:
        sums[row.key] = sums.get(row.key, Decimal(0)) + row.value
        counts[row.key] = counts.get(row.key, 0) + 1
        current = maxima.get(row.key)
        if current is None or row.value > current:
            maxima[row.key] = row.value

    result: list[tuple[str, Decimal]] = []
    for key in sorted(sums):
        match agg:
            case "sum":
                result.append((key, sums[key]))
            case "count":
                result.append((key, Decimal(counts[key])))
            case "mean":
                mean = sums[key] / counts[key]
                result.append((key, mean.quantize(_MEAN_PLACES, rounding=ROUND_HALF_EVEN)))
            case "maximum":
                result.append((key, maxima[key]))
    return result
