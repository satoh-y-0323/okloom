import json
from decimal import Decimal
from pathlib import Path

import pytest

from csvsum.aggregate import top
from csvsum.cli import main

RESULT = [
    ("a", Decimal("5")),
    ("b", Decimal("10")),
    ("c", Decimal("5")),
    ("d", Decimal("7.5")),
]


def test_top_orders_by_value_descending() -> None:
    assert top(RESULT, 2) == [("b", Decimal("10")), ("d", Decimal("7.5"))]


def test_top_breaks_ties_by_key_ascending() -> None:
    assert top(RESULT, 4) == [
        ("b", Decimal("10")),
        ("d", Decimal("7.5")),
        ("a", Decimal("5")),
        ("c", Decimal("5")),
    ]


def test_top_ties_ignore_input_order() -> None:
    assert top(list(reversed(RESULT)), 4) == top(RESULT, 4)


def test_top_compares_decimal_values_not_text() -> None:
    result = [("x", Decimal("9")), ("y", Decimal("10")), ("z", Decimal("10.0"))]
    assert top(result, 3) == [("y", Decimal("10")), ("z", Decimal("10.0")), ("x", Decimal("9"))]


def test_top_one() -> None:
    assert top(RESULT, 1) == [("b", Decimal("10"))]


@pytest.mark.parametrize("n", [4, 5, 100])
def test_top_larger_than_keys_returns_all(n: int) -> None:
    assert [key for key, _ in top(RESULT, n)] == ["b", "d", "a", "c"]


def test_top_empty() -> None:
    assert top([], 3) == []


@pytest.mark.parametrize("n", [0, -1])
def test_top_rejects_non_positive(n: int) -> None:
    with pytest.raises(ValueError):
        top(RESULT, n)


CSV = "region,amount\n東京,100\n大阪,300\n札幌,100\n福岡,200\n東京,100\n"


@pytest.fixture
def sales(tmp_path: Path) -> Path:
    path = tmp_path / "sales.csv"
    path.write_text(CSV, encoding="utf-8")
    return path


def run(capsys: pytest.CaptureFixture[str], *argv: str) -> tuple[int, str, str]:
    code = main(list(argv))
    out, err = capsys.readouterr()
    return code, out, err


def test_cli_top_sum_csv(sales: Path, capsys: pytest.CaptureFixture[str]) -> None:
    code, out, _ = run(capsys, str(sales), "-g", "region", "-v", "amount", "--top", "2")
    assert code == 0
    assert out == "region,sum\n大阪,300\n東京,200\n"


def test_cli_top_tie_by_key(sales: Path, capsys: pytest.CaptureFixture[str]) -> None:
    code, out, _ = run(capsys, str(sales), "-g", "region", "-a", "count", "--top", "4")
    assert code == 0
    # 東京 が 2 件、残りは 1 件ずつ。同じ値はキーの昇順（Unicode の符号位置順）
    assert out.splitlines()[1:] == ["東京,2", *sorted(["大阪,1", "札幌,1", "福岡,1"])]


def test_cli_top_mean_json(sales: Path, capsys: pytest.CaptureFixture[str]) -> None:
    code, out, _ = run(
        capsys, str(sales), "-g", "region", "-v", "amount", "-a", "mean", "-f", "json", "--top", "1"
    )
    assert code == 0
    assert json.loads(out) == [{"region": "大阪", "mean": "300.00"}]


def test_cli_top_larger_than_keys(sales: Path, capsys: pytest.CaptureFixture[str]) -> None:
    code, out, _ = run(capsys, str(sales), "-g", "region", "-v", "amount", "--top", "99")
    assert code == 0
    assert out == "region,sum\n大阪,300\n東京,200\n福岡,200\n札幌,100\n"


def test_cli_top_output_file(
    sales: Path, tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    dest = tmp_path / "out.csv"
    code, out, _ = run(
        capsys, str(sales), "-g", "region", "-v", "amount", "--top", "1", "-o", str(dest)
    )
    assert code == 0
    assert dest.read_text(encoding="utf-8") == "region,sum\n大阪,300\n"
    assert "1 件のグループ" in out


def test_cli_without_top_keeps_key_order(sales: Path, capsys: pytest.CaptureFixture[str]) -> None:
    code, out, _ = run(capsys, str(sales), "-g", "region", "-v", "amount")
    assert code == 0
    assert out == "region,sum\n大阪,300\n札幌,100\n東京,200\n福岡,200\n"


@pytest.mark.parametrize("value", ["0", "-1", "1.5", "abc", ""])
def test_cli_top_rejects_invalid(
    sales: Path, capsys: pytest.CaptureFixture[str], value: str
) -> None:
    with pytest.raises(SystemExit) as exit_info:
        main([str(sales), "-g", "region", "-v", "amount", "--top", value])
    assert exit_info.value.code == 2
    out, err = capsys.readouterr()
    assert out == ""
    assert "--top" in err
