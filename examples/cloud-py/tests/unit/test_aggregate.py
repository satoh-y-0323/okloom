from decimal import Decimal

import pytest

from dailysales.aggregate import SalesError, StoreTotal, parse_sales, summarize


def test_parse_and_summarize() -> None:
    rows = parse_sales("a.csv", "store,amount\n東京,100\n大阪,50.5\n東京,0.005\n")
    assert summarize(rows) == [
        StoreTotal(store="大阪", total=Decimal("50.50"), count=1),
        StoreTotal(store="東京", total=Decimal("100.00"), count=2),
    ]


def test_bom_is_ignored() -> None:
    assert parse_sales("a.csv", "\ufeffstore,amount\n札幌,1\n") == [("札幌", Decimal(1))]


@pytest.mark.parametrize(
    ("text", "message"),
    [
        ("store,price\n東京,1\n", "列 amount がありません"),
        ("store,amount\n,1\n", "2 行目: store が空です"),
        ("store,amount\n東京,abc\n", "2 行目: amount 'abc' は数値ではありません"),
        ("store,amount\n東京,NaN\n", "2 行目: amount 'NaN' は数値ではありません"),
    ],
)
def test_errors(text: str, message: str) -> None:
    with pytest.raises(SalesError, match=message):
        parse_sales("a.csv", text)
