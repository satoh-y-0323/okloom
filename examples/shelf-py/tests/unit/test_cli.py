"""cli.main：終了コード、誤りの言語、誤りのときに変更を残さないこと。"""

from pathlib import Path

import pytest

from shelf.cli import main

ENV = {"SHELF_TODAY": "2026-04-01"}


def run(
    capsys: pytest.CaptureFixture[str], tmp_path: Path, *args: str, env: dict[str, str] = ENV
) -> tuple[int, str, str]:
    code = main(["--db", str(tmp_path / "shelf.db"), *args], env)
    captured = capsys.readouterr()
    return code, captured.out, captured.err


def test_add_and_list(capsys: pytest.CaptureFixture[str], tmp_path: Path) -> None:
    code, out, _ = run(
        capsys,
        tmp_path,
        "book",
        "add",
        "--isbn",
        "9784870000001",
        "--title",
        "こころ",
        "--author",
        "夏目漱石",
    )
    assert (code, out) == (0, "登録しました: [1] 『こころ』（ISBN 9784870000001）\n")
    code, out, _ = run(capsys, tmp_path, "book", "list", "--format", "csv")
    assert out == "id,isbn,title,author,location\n1,9784870000001,こころ,夏目漱石,\n"


def test_errors_are_localized(capsys: pytest.CaptureFixture[str], tmp_path: Path) -> None:
    assert run(capsys, tmp_path, "book", "show", "5")[1:] == (
        "",
        "エラー: 本 '5' が見つかりません\n",
    )
    code, _, err = run(capsys, tmp_path, "--lang", "en", "book", "show", "5")
    assert (code, err) == (1, "error: book '5' not found\n")


def test_config_error_exit_code(capsys: pytest.CaptureFixture[str], tmp_path: Path) -> None:
    code, _, err = run(capsys, tmp_path, "book", "list", env={"SHELF_TODAY": "4/1"})
    assert code == 2
    assert "SHELF_TODAY" in err


def test_failed_import_leaves_nothing(capsys: pytest.CaptureFixture[str], tmp_path: Path) -> None:
    csv = tmp_path / "books.csv"
    csv.write_text("isbn,title,author\n9784870000001,a,b\nbad,c,d\n", encoding="utf-8")
    code, _, err = run(capsys, tmp_path, "import", "books", str(csv))
    assert (code, err) == (1, "エラー: 3 行目: ISBN 'bad' が正しくありません\n")
    assert (
        run(capsys, tmp_path, "book", "list", "-f", "csv")[1] == "id,isbn,title,author,location\n"
    )
