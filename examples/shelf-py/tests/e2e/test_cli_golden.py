"""E2E（ゴールデンテスト）：インストールされた shelf コマンドを、一時ディレクトリで実際の引数で
順に起動し、各手順の標準出力・標準エラー・終了コードを並べた記録（transcript.txt）と、
書き出したファイルを、golden/<ケース名>/ の期待値と比べる。

今日の日付は環境変数 SHELF_TODAY で手順ごとに固定する。
期待値を作り直すときは、環境変数 SHELF_UPDATE_GOLDEN=1 を付けて実行し、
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
UPDATE = os.environ.get("SHELF_UPDATE_GOLDEN") == "1"
DEFAULT_TODAY = "2026-04-01"


def shelf_command() -> str:
    # uv sync で .venv に入る起動スクリプト（Windows では shelf.exe）を使う
    found = shutil.which("shelf", path=str(Path(sys.executable).parent))
    assert found is not None, "shelf コマンドが見つかりません。uv sync を実行してください"
    return found


@dataclass(frozen=True)
class Step:
    args: list[str]
    today: str = DEFAULT_TODAY
    env: dict[str, str] = field(default_factory=dict)


def step(*args: str, today: str = DEFAULT_TODAY, **env: str) -> Step:
    return Step(list(args), today, env)


SEED = [step("import", "books", "books.csv"), step("import", "members", "members.csv")]
LENT = [
    *SEED,
    step("loan", "lend", "1", "1"),
    step("loan", "lend", "3", "2", today="2026-04-03"),
    step("loan", "lend", "9", "1", today="2026-04-10"),
    step("loan", "lend", "4-8800-9279-7", "4", today="2026-04-12"),
]


@dataclass(frozen=True)
class Case:
    name: str
    steps: list[Step]
    # shelf.toml として置く inputs/ のファイル
    config: str | None = None
    outputs: list[str] = field(default_factory=list)


CASES = [
    Case("import_seed", SEED),
    Case("book_list", [*SEED, step("book", "list")]),
    Case(
        "book_list_json_location", [*SEED, step("book", "list", "--location", "洋書", "-f", "json")]
    ),
    Case("book_list_author", [*SEED, step("book", "list", "--author", "夏目漱石", "-f", "csv")]),
    Case(
        "book_add_and_show",
        [
            step(
                "book",
                "add",
                "--isbn",
                "4-8801-3403-1",
                "--title",
                "山椒大夫",
                "--author",
                "森鴎外",
                "--price",
                "320",
                "--location",
                "文庫B",
            ),
            step("book", "show", "9784880134031"),
            step("book", "add", "--isbn", "978-4-8801-3403-1", "--title", "x", "--author", "y"),
            step("book", "show", "2"),
        ],
    ),
    Case(
        "book_move_remove",
        [
            *SEED,
            step("book", "move", "12", "文庫A"),
            step("loan", "lend", "1", "1"),
            step("book", "remove", "1"),
            step("book", "remove", "12"),
            step("book", "list", "--location", "文庫ａ", "-f", "csv"),
        ],
    ),
    Case("search", [*SEED, step("search", "銀河"), step("search", "ＴＩＭＥ", "-f", "csv")]),
    Case("member_list_show", [*LENT, step("member", "list"), step("member", "show", "1")]),
    Case("loan_list", [*LENT, step("loan", "list"), step("loan", "list", "-f", "json")]),
    Case(
        "loan_conflicts",
        [
            *LENT,
            step("loan", "lend", "1", "2"),
            step("loan", "return", "2"),
            step("loan", "lend", "2", "9"),
        ],
    ),
    Case(
        "return_late",
        [
            *LENT,
            step("loan", "return", "1", today="2026-04-15"),
            step("loan", "return", "3", today="2026-04-22"),
            step("loan", "list", "--overdue", today="2026-04-22"),
        ],
    ),
    Case(
        "report_overdue",
        [
            *LENT,
            step("report", "overdue", today="2026-04-30"),
            step("report", "overdue", "-f", "csv", today="2026-04-30"),
        ],
    ),
    Case(
        "report_popular",
        [
            *LENT,
            step("loan", "return", "1", today="2026-04-05"),
            step("loan", "lend", "1", "3", today="2026-04-06"),
            step("report", "popular", "--limit", "3"),
        ],
    ),
    Case(
        "report_value",
        [
            *SEED,
            step("report", "value"),
            step("--lang", "en", "report", "value"),
            step("report", "value", "-f", "json"),
        ],
    ),
    Case(
        "english",
        [
            *SEED,
            step("loan", "lend", "1", "1", SHELF_LANG="en"),
            step("book", "show", "1", SHELF_LANG="en"),
            step("book", "show", "99", SHELF_LANG="en"),
        ],
    ),
    Case(
        "import_rollback",
        [
            *SEED,
            step("import", "books", "bad_books.csv"),
            step("import", "books", "more_books.csv"),
            step("import", "books", "missing.csv"),
            step("book", "list", "--location", "文庫B", "-f", "csv"),
        ],
    ),
    Case(
        "config_file",
        [
            *SEED,
            step("loan", "lend", "1", "1"),
            step("loan", "lend", "2", "1"),
            step("loan", "lend", "3", "1"),
        ],
        config="short_loans.toml",
    ),
    Case("config_invalid", [step("book", "list")], config="bad_config.toml"),
    Case(
        "export_to_file",
        [*SEED, step("export", "books", "-o", "out/books.csv")],
        outputs=["out/books.csv"],
    ),
]


def prepare(workdir: Path, case: Case) -> None:
    (workdir / "out").mkdir()
    for name in ("books.csv", "members.csv"):
        shutil.copy(PROJECT / "data" / name, workdir)
    for path in INPUTS.iterdir():
        shutil.copy(path, workdir)
    if case.config is not None:
        shutil.copy(INPUTS / case.config, workdir / "shelf.toml")


def run_step(item: Step, workdir: Path) -> tuple[int, str, str]:
    env = {
        key: value
        for key, value in os.environ.items()
        if not key.startswith("SHELF_") or key == "SHELF_UPDATE_GOLDEN"
    }
    env.update({"SHELF_TODAY": item.today, **item.env})
    completed = subprocess.run(
        [shelf_command(), *item.args],
        cwd=workdir,
        env=env,
        capture_output=True,
        timeout=60,
        check=False,
    )
    return (
        completed.returncode,
        completed.stdout.decode("utf-8"),
        completed.stderr.decode("utf-8"),
    )


def transcript(case: Case, workdir: Path) -> str:
    lines = []
    for item in case.steps:
        code, stdout, stderr = run_step(item, workdir)
        extra = "".join(f" {k}={v}" for k, v in item.env.items())
        lines.append(f"$ shelf {' '.join(item.args)}  # {item.today}{extra}\n")
        lines.append(stdout)
        lines.extend(f"! {line}\n" for line in stderr.splitlines())
        lines.append(f"[exit {code}]\n")
    return "".join(lines)


def compare(golden: Path, actual: str) -> None:
    if UPDATE:
        golden.parent.mkdir(parents=True, exist_ok=True)
        golden.write_text(actual, encoding="utf-8", newline="\n")
    assert golden.exists(), f"{golden} がありません（SHELF_UPDATE_GOLDEN=1 で作る）"
    assert actual == golden.read_text(encoding="utf-8")


@pytest.mark.parametrize("case", CASES, ids=[case.name for case in CASES])
def test_golden(case: Case, tmp_path: Path) -> None:
    prepare(tmp_path, case)
    compare(GOLDEN / case.name / "transcript.txt", transcript(case, tmp_path))
    for output in case.outputs:
        actual = (tmp_path / output).read_bytes().decode("utf-8")
        compare(GOLDEN / case.name / Path(output).name, actual)


def test_export_is_idempotent(tmp_path: Path) -> None:
    """同じデータで 2 回書き出しても同じ内容になり、古いファイルはまるごと置き換わる。"""
    case = next(c for c in CASES if c.name == "export_to_file")
    prepare(tmp_path, case)
    (tmp_path / "out" / "books.csv").write_text("古い内容\n" * 100, encoding="utf-8")
    transcript(case, tmp_path)
    first = (tmp_path / "out" / "books.csv").read_bytes()
    run_step(case.steps[-1], tmp_path)
    assert (tmp_path / "out" / "books.csv").read_bytes() == first
    assert b"\r\n" not in first


def test_inputs_are_not_modified(tmp_path: Path) -> None:
    case = next(c for c in CASES if c.name == "import_rollback")
    prepare(tmp_path, case)
    before = {p.name: p.read_bytes() for p in tmp_path.iterdir() if p.is_file()}
    transcript(case, tmp_path)
    for name, content in before.items():
        assert (tmp_path / name).read_bytes() == content, name
