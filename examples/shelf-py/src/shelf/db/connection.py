"""データベースへの接続。"""

import sqlite3
from pathlib import Path

from shelf.db.migrate import migrate


def connect(path: Path) -> sqlite3.Connection:
    """接続を開き、まだのマイグレーションを当てる。:memory: も使える"""
    if str(path) != ":memory:":
        path.parent.mkdir(parents=True, exist_ok=True)
    conn = sqlite3.connect(path, autocommit=False)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA foreign_keys = ON")
    migrate(conn)
    return conn
