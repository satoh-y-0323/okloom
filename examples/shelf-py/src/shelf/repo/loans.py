import sqlite3
from datetime import date

from shelf.clock import parse_date
from shelf.models import Loan

_COLUMNS = "id, book_id, member_id, lent_on, due_on, returned_on"


def _loan(row: sqlite3.Row) -> Loan:
    returned = row["returned_on"]
    return Loan(
        id=row["id"],
        book_id=row["book_id"],
        member_id=row["member_id"],
        lent_on=parse_date(row["lent_on"]),
        due_on=parse_date(row["due_on"]),
        returned_on=None if returned is None else parse_date(returned),
    )


def insert(
    conn: sqlite3.Connection, *, book_id: int, member_id: int, lent_on: date, due_on: date
) -> Loan:
    cursor = conn.execute(
        "INSERT INTO loans (book_id, member_id, lent_on, due_on) VALUES (?, ?, ?, ?)",
        (book_id, member_id, lent_on.isoformat(), due_on.isoformat()),
    )
    loan_id = cursor.lastrowid
    assert loan_id is not None
    row = conn.execute(f"SELECT {_COLUMNS} FROM loans WHERE id = ?", (loan_id,)).fetchone()
    return _loan(row)


def active_for_book(conn: sqlite3.Connection, book_id: int) -> Loan | None:
    row = conn.execute(
        f"SELECT {_COLUMNS} FROM loans WHERE book_id = ? AND returned_on IS NULL", (book_id,)
    ).fetchone()
    return None if row is None else _loan(row)


def active_for_member(conn: sqlite3.Connection, member_id: int) -> list[Loan]:
    rows = conn.execute(
        f"SELECT {_COLUMNS} FROM loans WHERE member_id = ? AND returned_on IS NULL ORDER BY id",
        (member_id,),
    )
    return [_loan(row) for row in rows]


def list_active(conn: sqlite3.Connection) -> list[Loan]:
    rows = conn.execute(f"SELECT {_COLUMNS} FROM loans WHERE returned_on IS NULL ORDER BY id")
    return [_loan(row) for row in rows]


def list_all(conn: sqlite3.Connection) -> list[Loan]:
    return [_loan(row) for row in conn.execute(f"SELECT {_COLUMNS} FROM loans ORDER BY id")]


def mark_returned(conn: sqlite3.Connection, loan_id: int, returned_on: date) -> None:
    conn.execute(
        "UPDATE loans SET returned_on = ? WHERE id = ?", (returned_on.isoformat(), loan_id)
    )
