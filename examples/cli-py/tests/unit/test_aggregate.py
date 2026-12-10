from decimal import Decimal

import pytest

from csvsum.aggregate import DataError, Row, aggregate, read_rows, sort_result
from csvsum.cli import render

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


def test_aggregate_median_odd_count() -> None:
    rows = [Row("a", Decimal("1200")), Row("a", Decimal("400")), Row("a", Decimal("150"))]
    assert aggregate(rows, "median") == [("a", Decimal("400"))]


def test_aggregate_median_even_count_averages_middle_two() -> None:
    rows = [Row("a", Decimal("600")), Row("a", Decimal("240"))]
    assert aggregate(rows, "median") == [("a", Decimal("420"))]


def test_aggregate_median_with_decimals_per_key() -> None:
    rows = [
        Row("b", Decimal("0.5")),
        Row("a", Decimal("900.50")),
        Row("b", Decimal("1.25")),
        Row("a", Decimal("160")),
        Row("a", Decimal("450")),
        Row("b", Decimal("10")),
        Row("b", Decimal("-2")),
    ]
    assert aggregate(rows, "median") == [("a", Decimal("450")), ("b", Decimal("0.875"))]


def test_main_median_csv_and_json(capsys: pytest.CaptureFixture[str]) -> None:
    import json
    from pathlib import Path

    from csvsum.cli import main

    sales = str(Path(__file__).parents[2] / "data" / "sales.csv")
    assert main([sales, "-g", "region", "-v", "amount", "-a", "median"]) == 0
    assert capsys.readouterr().out == "region,median\n大阪,400\n札幌,420\n東京,450\n"
    assert main([sales, "-g", "region", "-v", "amount", "-a", "median", "-f", "json"]) == 0
    assert json.loads(capsys.readouterr().out) == [
        {"region": "大阪", "median": "400"},
        {"region": "札幌", "median": "420"},
        {"region": "東京", "median": "450"},
    ]


def test_main_median_requires_value(capsys: pytest.CaptureFixture[str]) -> None:
    from pathlib import Path

    from csvsum.cli import main

    sales = str(Path(__file__).parents[2] / "data" / "sales.csv")
    assert main([sales, "-g", "region", "-a", "median"]) == 2
    assert capsys.readouterr().err == "csvsum: --agg median には --value が必要です\n"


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


RESULT = [("b", Decimal("5")), ("a", Decimal("1")), ("d", Decimal("5")), ("c", Decimal("10.5"))]


def test_sort_result_by_key() -> None:
    assert [key for key, _ in sort_result(RESULT, "key")] == ["a", "b", "c", "d"]


def test_sort_result_by_value_descending_ties_by_key() -> None:
    assert sort_result(RESULT, "value") == [
        ("c", Decimal("10.5")),
        ("b", Decimal("5")),
        ("d", Decimal("5")),
        ("a", Decimal("1")),
    ]


def test_sort_result_by_value_treats_equal_decimals_as_ties() -> None:
    result = [("z", Decimal("1.50")), ("y", Decimal("1.5"))]
    assert [key for key, _ in sort_result(result, "value")] == ["y", "z"]


def test_main_sort_value_orders_csv_and_json(capsys: pytest.CaptureFixture[str]) -> None:
    from pathlib import Path

    from csvsum.cli import main

    sales = str(Path(__file__).parents[2] / "data" / "sales.csv")
    assert main([sales, "-g", "region", "-v", "amount", "--sort", "value"]) == 0
    assert capsys.readouterr().out == "region,sum\n大阪,1750\n東京,1510.50\n札幌,840\n"
    args = [sales, "-g", "region", "-v", "amount", "--sort", "value", "--format", "json"]
    assert main(args) == 0
    regions = [line for line in capsys.readouterr().out.splitlines() if '"region"' in line]
    assert [line.split('"')[3] for line in regions] == ["大阪", "東京", "札幌"]
