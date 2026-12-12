"""マイグレーション：当てたファイルは書き換えない。表の形を変えるときは次の番号のファイルを足す。"""

import hashlib
import sqlite3
from importlib.resources import files
from pathlib import Path

from shelf.db.connection import connect
from shelf.db.migrate import MIGRATION_NAME, available, migrate

# main に入ったマイグレーションの中身（LF の UTF-8）の sha256。ここにあるファイルは変えない
RELEASED = {
    "0001_books.sql": "430073e1b4369d30f2747921a9da95305afa04f99192bf866a13bfbf77f492c2",
    "0002_members.sql": "807718b03c81acf59d5a9092e6f32e02036d434adcd4341e7ad129eed1f44eb5",
    "0003_loans.sql": "7b8785175445e027ba6827032e09567e7de62b2529e362495e32279b58e6b5eb",
    "0004_book_location.sql": "85f301e25c32d8430cef3fc24c5a0a0030f1a96360326aa40f25d25e495a2020",
}


def _digest(name: str) -> str:
    text = (files("shelf.db.migrations") / name).read_text(encoding="utf-8")
    return hashlib.sha256(text.replace("\r\n", "\n").encode("utf-8")).hexdigest()


def test_released_migrations_are_unchanged() -> None:
    for name, digest in RELEASED.items():
        assert _digest(name) == digest, f"{name} は main に入っているので書き換えない"


def test_numbers_are_consecutive() -> None:
    numbers = [migration.number for migration in available()]
    assert numbers == list(range(1, len(numbers) + 1))


def test_all_sql_files_follow_the_naming_rule() -> None:
    for entry in files("shelf.db.migrations").iterdir():
        if entry.name.endswith(".sql"):
            assert MIGRATION_NAME.match(entry.name), entry.name


def test_migrate_twice_applies_nothing_new(tmp_path: Path) -> None:
    conn = connect(tmp_path / "shelf.db")
    assert migrate(conn) == []
    conn.close()


def test_every_migration_is_recorded() -> None:
    conn = sqlite3.connect(":memory:")
    names = migrate(conn)
    assert names == [migration.name for migration in available()]
    recorded = [row[0] for row in conn.execute("SELECT name FROM schema_migrations ORDER BY 1")]
    assert recorded == names
