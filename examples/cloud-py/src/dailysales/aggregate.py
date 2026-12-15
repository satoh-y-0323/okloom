"""売上の CSV の読み取りと、店舗ごとの集計（AWS も入出力も扱わない）。"""

import csv
import io
from dataclasses import dataclass
from decimal import Decimal, InvalidOperation

CENTS = Decimal("0.01")
COLUMNS = ("store", "amount")


class SalesError(ValueError):
    """入力の CSV の誤り。どのファイルの何行目かを文に含める。"""


@dataclass(frozen=True)
class StoreTotal:
    store: str
    total: Decimal
    count: int


def parse_sales(name: str, text: str) -> list[tuple[str, Decimal]]:
    """1 つの CSV（見出しに store と amount を含む）を、店舗と金額の組にする。"""
    reader = csv.DictReader(io.StringIO(text.removeprefix("\ufeff")))
    missing = [c for c in COLUMNS if c not in (reader.fieldnames or [])]
    if missing:
        raise SalesError(f"{name}: 列 {', '.join(missing)} がありません")
    rows: list[tuple[str, Decimal]] = []
    for line, row in enumerate(reader, start=2):
        store = (row["store"] or "").strip()
        if store == "":
            raise SalesError(f"{name} の {line} 行目: store が空です")
        try:
            amount = Decimal((row["amount"] or "").strip())
        except InvalidOperation:
            raise SalesError(
                f"{name} の {line} 行目: amount {row['amount']!r} は数値ではありません"
            ) from None
        if not amount.is_finite():
            raise SalesError(
                f"{name} の {line} 行目: amount {row['amount']!r} は数値ではありません"
            )
        rows.append((store, amount))
    return rows


def summarize(rows: list[tuple[str, Decimal]]) -> list[StoreTotal]:
    """店舗ごとに合計と件数を出す。店舗の名前の昇順。合計は小数 2 桁に丸める（偶数丸め）。"""
    totals: dict[str, Decimal] = {}
    counts: dict[str, int] = {}
    for store, amount in rows:
        totals[store] = totals.get(store, Decimal(0)) + amount
        counts[store] = counts.get(store, 0) + 1
    return [
        StoreTotal(store=store, total=totals[store].quantize(CENTS), count=counts[store])
        for store in sorted(totals)
    ]
