from decimal import Decimal
from pathlib import Path

import pytest

from csvsum.aggregate import DataError, Row, aggregate, read_rows
from csvsum.cli import main, render

SALES_CSV = Path(__file__).resolve().parents[2] / "data" / "sales.csv"

CSV = ["region,amount\n", "東京,100\n", "大阪,50.5\n", "東京,0.25\n"]


def test_read_rows_takes_key_and_value() -> None:
    assert read_rows(CSV, "region", "amount") == [
        Row("東京", Decimal("100")),
        Row("大阪", Decimal("50.5")),
        Row("東京", Decimal("0.25")),
    ]


def test_read_rows_without_value_column() -> None:
    rows = read_rows(CSV, "region", None)
    assert [row.key for row in rows] == ["東京", "大阪", "東京"]


def test_read_rows_rejects_unknown_column() -> None:
    with pytest.raises(DataError, match="列 'city' がありません"):
        read_rows(CSV, "city", "amount")


@pytest.mark.parametrize("raw", ["abc", "", "NaN", "Infinity"])
def test_read_rows_rejects_non_numeric_value(raw: str) -> None:
    with pytest.raises(DataError, match="2 行目"):
        read_rows(["region,amount\n", f"東京,{raw}\n"], "region", "amount")


def test_read_rows_rejects_short_row() -> None:
    with pytest.raises(DataError, match="数値ではありません"):
        read_rows(["region,amount\n", "東京\n"], "region", "amount")


ROWS = [Row("b", Decimal("1.5")), Row("a", Decimal("2")), Row("b", Decimal("2"))]


def test_aggregate_sum_sorted_by_key() -> None:
    assert aggregate(ROWS, "sum") == [("a", Decimal("2")), ("b", Decimal("3.5"))]


def test_aggregate_count() -> None:
    assert aggregate(ROWS, "count") == [("a", Decimal(1)), ("b", Decimal(2))]


def test_aggregate_mean_rounds_half_even() -> None:
    rows = [Row("a", Decimal("0.125")), Row("a", Decimal("0.125"))]
    assert aggregate(rows, "mean") == [("a", Decimal("0.12"))]


def test_aggregate_min_with_negative_and_decimal() -> None:
    rows = [
        Row("a", Decimal("2")),
        Row("a", Decimal("-1.5")),
        Row("a", Decimal("0.25")),
        Row("b", Decimal("0.30")),
        Row("b", Decimal("0.3")),
        Row("b", Decimal("10")),
    ]
    assert aggregate(rows, "min") == [("a", Decimal("-1.5")), ("b", Decimal("0.30"))]


def test_aggregate_min_sales_by_region() -> None:
    with open(SALES_CSV, encoding="utf-8-sig", newline="") as source:
        rows = read_rows(source, "region", "amount")
    assert aggregate(rows, "min") == [
        ("大阪", Decimal("150")),
        ("札幌", Decimal("240")),
        ("東京", Decimal("160")),
    ]


def test_render_min_json_uses_min_key() -> None:
    text = render([("大阪", Decimal("150"))], "region", "min", "json")
    assert text == '[\n  {\n    "region": "大阪",\n    "min": "150"\n  }\n]\n'


def test_main_min_requires_value(capsys: pytest.CaptureFixture[str]) -> None:
    assert main([str(SALES_CSV), "-g", "region", "-a", "min"]) == 2
    assert "--agg min には --value が必要です" in capsys.readouterr().err


def test_aggregate_is_independent_of_row_order() -> None:
    assert aggregate(ROWS, "sum") == aggregate(list(reversed(ROWS)), "sum")


def test_aggregate_empty() -> None:
    assert aggregate([], "sum") == []


def test_render_csv_without_exponent() -> None:
    result = [("a", Decimal("1E+3")), ("b,c", Decimal("0.50"))]
    assert render(result, "key", "sum", "csv") == 'key,sum\na,1000\n"b,c",0.50\n'


def test_render_json_keeps_decimal_digits() -> None:
    text = render([("東京", Decimal("0.50"))], "region", "sum", "json")
    assert text == '[\n  {\n    "region": "東京",\n    "sum": "0.50"\n  }\n]\n'
