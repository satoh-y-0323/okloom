import sqlite3
from datetime import date

from shelf.clock import parse_date
from shelf.models import Member

_COLUMNS = "id, name, email, joined_on"


def _member(row: sqlite3.Row) -> Member:
    return Member(
        id=row["id"],
        name=row["name"],
        email=row["email"],
        joined_on=parse_date(row["joined_on"]),
    )


def insert(conn: sqlite3.Connection, *, name: str, email: str | None, joined_on: date) -> Member:
    cursor = conn.execute(
        "INSERT INTO members (name, email, joined_on) VALUES (?, ?, ?)",
        (name, email, joined_on.isoformat()),
    )
    member_id = cursor.lastrowid
    assert member_id is not None
    found = get(conn, member_id)
    assert found is not None
    return found


def get(conn: sqlite3.Connection, member_id: int) -> Member | None:
    row = conn.execute(f"SELECT {_COLUMNS} FROM members WHERE id = ?", (member_id,)).fetchone()
    return None if row is None else _member(row)


def find_by_email(conn: sqlite3.Connection, email: str) -> Member | None:
    row = conn.execute(f"SELECT {_COLUMNS} FROM members WHERE email = ?", (email,)).fetchone()
    return None if row is None else _member(row)


def list_all(conn: sqlite3.Connection) -> list[Member]:
    return [_member(row) for row in conn.execute(f"SELECT {_COLUMNS} FROM members ORDER BY id")]
