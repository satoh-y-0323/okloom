import sqlite3
from dataclasses import replace
from datetime import date, timedelta
from typing import Any

import pytest

from shelf.config import Config
from shelf.errors import Conflict, NotFound
from shelf.services import lending


def test_lend_sets_due_date(
    conn: sqlite3.Connection, config: Config, today: date, data: Any
) -> None:
    book = data.book(0, "こころ")
    member = data.member("佐藤")
    view = lending.lend(conn, config, today, str(book.id), member.id)
    assert view.loan.due_on == date(2026, 4, 15)
    assert (view.book, view.member) == (book, member)


def test_loan_days_come_from_config(
    conn: sqlite3.Connection, config: Config, today: date, data: Any
) -> None:
    book = data.book(0, "こころ")
    member = data.member("佐藤")
    view = lending.lend(conn, replace(config, loan_days=7), today, book.isbn, member.id)
    assert view.loan.due_on == date(2026, 4, 8)


def test_cannot_lend_twice(
    conn: sqlite3.Connection, config: Config, today: date, data: Any
) -> None:
    book = data.book(0, "こころ")
    first, second = data.member("佐藤"), data.member("鈴木")
    lending.lend(conn, config, today, str(book.id), first.id)
    with pytest.raises(Conflict) as error:
        lending.lend(conn, config, today, str(book.id), second.id)
    assert error.value.key == "loan.already_lent"


def test_limit_per_member(conn: sqlite3.Connection, config: Config, today: date, data: Any) -> None:
    member = data.member("佐藤")
    limited = replace(config, max_loans_per_member=2)
    for index in range(2):
        lending.lend(conn, limited, today, str(data.book(index, f"本{index}").id), member.id)
    with pytest.raises(Conflict) as error:
        lending.lend(conn, limited, today, str(data.book(2, "本2").id), member.id)
    assert error.value.params == {"name": "佐藤", "limit": 2}


def test_unknown_member(conn: sqlite3.Connection, config: Config, today: date, data: Any) -> None:
    book = data.book(0, "こころ")
    with pytest.raises(NotFound):
        lending.lend(conn, config, today, str(book.id), 99)


def test_return_and_lend_again(
    conn: sqlite3.Connection, config: Config, today: date, data: Any
) -> None:
    book = data.book(0, "こころ")
    first, second = data.member("佐藤"), data.member("鈴木")
    lending.lend(conn, config, today, str(book.id), first.id)
    returned = lending.return_book(conn, today + timedelta(days=3), str(book.id))
    assert returned.loan.returned_on == date(2026, 4, 4)
    assert returned.member == first
    with pytest.raises(Conflict):
        lending.return_book(conn, today, str(book.id))
    lending.lend(conn, config, today, str(book.id), second.id)


def test_overdue_days(conn: sqlite3.Connection, config: Config, today: date, data: Any) -> None:
    member = data.member("佐藤")
    early = lending.lend(conn, config, today, str(data.book(0, "a").id), member.id)
    lending.lend(conn, config, today + timedelta(days=5), str(data.book(1, "b").id), member.id)
    check = date(2026, 4, 18)
    assert lending.overdue_days(early.loan, date(2026, 4, 15)) == 0
    assert lending.overdue_days(early.loan, check) == 3
    assert [v.book.title for v in lending.overdue_loans(conn, check)] == ["a"]
    assert [v.book.title for v in lending.active_loans(conn)] == ["a", "b"]
