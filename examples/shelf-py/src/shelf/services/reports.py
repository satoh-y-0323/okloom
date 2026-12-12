"""報告：延滞・よく借りられる本・場所ごとの蔵書の金額。"""

import sqlite3
from collections import Counter
from dataclasses import dataclass
from datetime import date

from shelf.models import Book
from shelf.repo import books
from shelf.services.lending import LoanView, all_loans, overdue_days, overdue_loans
from shelf.textnorm import sort_key


@dataclass(frozen=True)
class OverdueRow:
    view: LoanView
    days: int


def overdue(conn: sqlite3.Connection, today: date) -> list[OverdueRow]:
    """延滞しているものを、延滞の日数の多い順に返す"""
    rows = [OverdueRow(view, overdue_days(view.loan, today)) for view in overdue_loans(conn, today)]
    return sorted(rows, key=lambda row: (-row.days, row.view.loan.id))


@dataclass(frozen=True)
class PopularRow:
    book: Book
    count: int


def popular(conn: sqlite3.Connection, limit: int) -> list[PopularRow]:
    """貸し出しの回数の多い順に limit 件。同じ回数は題名の順"""
    counts = Counter(view.book.id for view in all_loans(conn))
    rows = []
    for book in books.list_all(conn):
        if counts[book.id] > 0:
            rows.append(PopularRow(book, counts[book.id]))
    rows.sort(key=lambda row: (-row.count, sort_key(row.book.title), row.book.id))
    return rows[:limit]


@dataclass(frozen=True)
class ValueRow:
    location: str
    count: int
    total: int


def value_by_location(conn: sqlite3.Connection) -> list[ValueRow]:
    """場所ごとの冊数と金額の合計を、場所の順に返す。場所が空の本は "" にまとめる"""
    totals: dict[str, tuple[int, int]] = {}
    for book in books.list_all(conn):
        count, total = totals.get(book.location, (0, 0))
        totals[book.location] = (count + 1, total + book.price)
    return [
        ValueRow(location, count, total)
        for location, (count, total) in sorted(totals.items(), key=lambda item: sort_key(item[0]))
    ]
