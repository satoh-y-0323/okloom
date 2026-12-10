"""E2E（ゴールデンテスト）：インストールされた csvsum コマンドを実際の引数で起動し、
終了コード・標準出力・標準エラー・出力ファイルを、golden/ の期待値と比べる。

期待値を作り直すときは、環境変数 CSVSUM_UPDATE_GOLDEN=1 を付けて実行し、
差分を確かめてからコミットする。
"""

import os
import shutil
import subprocess
import sys
from dataclasses import dataclass, field
from pathlib import Path

import pytest

PROJECT = Path(__file__).resolve().parents[2]
GOLDEN = Path(__file__).resolve().parent / "golden"
INPUTS = Path(__file__).resolve().parent / "inputs"
UPDATE = os.environ.get("CSVSUM_UPDATE_GOLDEN") == "1"


def csvsum_command() -> str:
    # uv sync で .venv に入る起動スクリプト（Windows では csvsum.exe）を使う
    found = shutil.which("csvsum", path=str(Path(sys.executable).parent))
    assert found is not None, "csvsum コマンドが見つかりません。uv sync を実行してください"
    return found


@dataclass(frozen=True)
class Case:
    name: str
    args: list[str]
    exit_code: int
    stdin: str | None = None
    outputs: list[str] = field(default_factory=list)
    # 引数の誤りは argparse の文言（Python の版で変わりうる）を比べず、usage が出ることだけ確かめる
    check_stderr: bool = True


CASES = [
    Case("sum_csv", ["sales.csv", "--group-by", "region", "--value", "amount"], 0),
    Case("count_json", ["sales.csv", "-g", "product", "-a", "count", "-f", "json"], 0),
    Case(
        "mean_to_file",
        ["sales.csv", "-g", "region", "-v", "quantity", "-a", "mean", "-o", "mean.csv"],
        0,
        outputs=["mean.csv"],
    ),
    Case(
        "json_to_file",
        ["sales.csv", "-g", "product", "-v", "amount", "-f", "json", "-o", "out/products.json"],
        0,
        outputs=["out/products.json"],
    ),
    Case("stdin", ["-", "-g", "region", "-v", "quantity"], 0, stdin="sales.csv"),
    Case("bom_input", ["bom.csv", "-g", "region", "-v", "amount"], 0),
    Case("unknown_column", ["sales.csv", "-g", "city", "-v", "amount"], 1),
    Case("non_numeric", ["bad_amount.csv", "-g", "region", "-v", "amount"], 1),
    Case("missing_file", ["nothing.csv", "-g", "region", "-v", "amount"], 1),
    Case("value_required", ["sales.csv", "-g", "region"], 2),
    Case(
        "unknown_agg",
        ["sales.csv", "-g", "region", "-v", "amount", "-a", "max"],
        2,
        check_stderr=False,
    ),
]


@dataclass(frozen=True)
class Run:
    exit_code: int
    stdout: str
    stderr: str


def run(case: Case, workdir: Path) -> Run:
    stdin = (workdir / case.stdin).read_bytes() if case.stdin else None
    completed = subprocess.run(
        [csvsum_command(), *case.args],
        cwd=workdir,
        input=stdin,
        capture_output=True,
        timeout=60,
        check=False,
    )
    return Run(
        completed.returncode,
        completed.stdout.decode("utf-8"),
        completed.stderr.decode("utf-8"),
    )


def prepare(workdir: Path) -> None:
    (workdir / "out").mkdir()
    shutil.copy(PROJECT / "data" / "sales.csv", workdir)
    for path in INPUTS.iterdir():
        shutil.copy(path, workdir)


def compare(golden: Path, actual: str) -> None:
    if UPDATE:
        golden.parent.mkdir(parents=True, exist_ok=True)
        golden.write_text(actual, encoding="utf-8", newline="\n")
    assert golden.exists(), f"{golden} がありません（CSVSUM_UPDATE_GOLDEN=1 で作る）"
    assert actual == golden.read_text(encoding="utf-8")


@pytest.mark.parametrize("case", CASES, ids=[case.name for case in CASES])
def test_golden(case: Case, tmp_path: Path) -> None:
    prepare(tmp_path)
    result = run(case, tmp_path)

    assert result.exit_code == case.exit_code, result.stderr
    compare(GOLDEN / case.name / "stdout.txt", result.stdout)
    if case.check_stderr:
        compare(GOLDEN / case.name / "stderr.txt", result.stderr)
    else:
        assert result.stderr.startswith("usage: csvsum")
    for output in case.outputs:
        actual = (tmp_path / output).read_bytes().decode("utf-8")
        compare(GOLDEN / case.name / Path(output).name, actual)


@pytest.mark.parametrize(
    "case", [c for c in CASES if c.outputs], ids=[c.name for c in CASES if c.outputs]
)
def test_idempotent(case: Case, tmp_path: Path) -> None:
    """同じ入力で 2 回実行しても、出力ファイルと標準出力が同じになる。"""
    prepare(tmp_path)
    # 前回の結果より長い古いファイルが残っていても、まるごと置き換わること
    for output in case.outputs:
        (tmp_path / output).write_text("古い内容\n" * 100, encoding="utf-8")

    first = run(case, tmp_path)
    first_files = {output: (tmp_path / output).read_bytes() for output in case.outputs}
    second = run(case, tmp_path)
    second_files = {output: (tmp_path / output).read_bytes() for output in case.outputs}

    assert first == second
    assert first_files == second_files
    for output, content in first_files.items():
        assert b"\r\n" not in content
        assert content.decode("utf-8") == (GOLDEN / case.name / Path(output).name).read_text(
            encoding="utf-8"
        )


def test_input_is_not_modified(tmp_path: Path) -> None:
    prepare(tmp_path)
    before = (tmp_path / "sales.csv").read_bytes()
    run(CASES[2], tmp_path)
    assert (tmp_path / "sales.csv").read_bytes() == before
