import sqlite3
from datetime import date, timedelta
from typing import Any

from shelf.config import Config
from shelf.services import lending, reports


def test_overdue_is_sorted_by_days(
    conn: sqlite3.Connection, config: Config, today: date, data: Any
) -> None:
    member = data.member("佐藤")
    lending.lend(conn, config, today + timedelta(days=2), str(data.book(0, "a").id), member.id)
    lending.lend(conn, config, today, str(data.book(1, "b").id), member.id)
    lending.lend(conn, config, today + timedelta(days=30), str(data.book(2, "c").id), member.id)
    rows = reports.overdue(conn, date(2026, 4, 20))
    assert [(row.view.book.title, row.days) for row in rows] == [("b", 5), ("a", 3)]


def test_popular(conn: sqlite3.Connection, config: Config, today: date, data: Any) -> None:
    member = data.member("佐藤")
    a, b, c = data.book(0, "a"), data.book(1, "b"), data.book(2, "c")
    for book in (a, b, b, c, c):
        lending.lend(conn, config, today, str(book.id), member.id)
        lending.return_book(conn, today, str(book.id))
    rows = reports.popular(conn, 2)
    assert [(row.book.title, row.count) for row in rows] == [("b", 2), ("c", 2)]


def test_value_by_location(conn: sqlite3.Connection, data: Any) -> None:
    data.book(0, "a", price=500, location="文庫B")
    data.book(1, "b", price=300, location="文庫A")
    data.book(2, "c", price=200, location="文庫B")
    data.book(3, "d", price=100)
    rows = reports.value_by_location(conn)
    assert [(r.location, r.count, r.total) for r in rows] == [
        ("", 1, 100),
        ("文庫A", 1, 300),
        ("文庫B", 2, 700),
    ]
