"""マイグレーション。

db/migrations/ の NNNN_名前.sql を番号の順に 1 回ずつ当て、当てた番号を schema_migrations に残す。
すでに当てたファイル（main にあるファイル）は書き換えない。
表の形を変えるときは、次の番号のファイルを足す。
"""

import re
import sqlite3
from dataclasses import dataclass
from importlib.resources import files

MIGRATION_NAME = re.compile(r"^(\d{4})_[a-z0-9_]+\.sql$")


@dataclass(frozen=True)
class Migration:
    number: int
    name: str
    sql: str


def available() -> list[Migration]:
    migrations = []
    for entry in files("shelf.db.migrations").iterdir():
        match = MIGRATION_NAME.match(entry.name)
        if match is None:
            continue
        sql = entry.read_text(encoding="utf-8")
        migrations.append(Migration(int(match.group(1)), entry.name, sql))
    return sorted(migrations, key=lambda m: m.number)


def applied(conn: sqlite3.Connection) -> set[int]:
    conn.execute(
        "CREATE TABLE IF NOT EXISTS schema_migrations (number INTEGER PRIMARY KEY, name TEXT)"
    )
    return {row[0] for row in conn.execute("SELECT number FROM schema_migrations")}


def migrate(conn: sqlite3.Connection) -> list[str]:
    """まだのマイグレーションを当て、当てたファイルの名前を返す"""
    done = applied(conn)
    names = []
    for migration in available():
        if migration.number in done:
            continue
        for statement in migration.sql.split(";"):
            if statement.strip():
                conn.execute(statement)
        conn.execute(
            "INSERT INTO schema_migrations (number, name) VALUES (?, ?)",
            (migration.number, migration.name),
        )
        names.append(migration.name)
    conn.commit()
    return names
