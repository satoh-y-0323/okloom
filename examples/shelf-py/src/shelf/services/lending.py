"""貸し出しと返却。"""

import sqlite3
from dataclasses import dataclass
from datetime import date, timedelta

from shelf.config import Config
from shelf.errors import Conflict
from shelf.models import Book, Loan, Member
from shelf.repo import books, loans, members
from shelf.services.catalog import resolve_book
from shelf.services.members import get_member


@dataclass(frozen=True)
class LoanView:
    """一覧や報告で使う、本と会員をそろえた貸し出し"""

    loan: Loan
    book: Book
    member: Member


def due_date(config: Config, lent_on: date) -> date:
    return lent_on + timedelta(days=config.loan_days)


def lend(
    conn: sqlite3.Connection, config: Config, today: date, book_ref: str, member_id: int
) -> LoanView:
    book = resolve_book(conn, book_ref)
    member = get_member(conn, member_id)
    if loans.active_for_book(conn, book.id) is not None:
        raise Conflict("loan.already_lent", title=book.title)
    if len(loans.active_for_member(conn, member.id)) >= config.max_loans_per_member:
        raise Conflict("loan.limit", name=member.name, limit=config.max_loans_per_member)
    loan = loans.insert(
        conn,
        book_id=book.id,
        member_id=member.id,
        lent_on=today,
        due_on=due_date(config, today),
    )
    return LoanView(loan, book, member)


def return_book(conn: sqlite3.Connection, today: date, book_ref: str) -> LoanView:
    book = resolve_book(conn, book_ref)
    loan = loans.active_for_book(conn, book.id)
    if loan is None:
        raise Conflict("loan.not_lent", title=book.title)
    loans.mark_returned(conn, loan.id, today)
    member = members.get(conn, loan.member_id)
    assert member is not None
    returned = Loan(loan.id, loan.book_id, loan.member_id, loan.lent_on, loan.due_on, today)
    return LoanView(returned, book, member)


def _view(conn: sqlite3.Connection, loan: Loan) -> LoanView:
    book = books.get(conn, loan.book_id)
    member = members.get(conn, loan.member_id)
    assert book is not None and member is not None
    return LoanView(loan, book, member)


def active_loans(conn: sqlite3.Connection) -> list[LoanView]:
    """貸し出し中のものを、返却期限・貸し出しの id の順に返す"""
    views = [_view(conn, loan) for loan in loans.list_active(conn)]
    return sorted(views, key=lambda v: (v.loan.due_on, v.loan.id))


def overdue_days(loan: Loan, today: date) -> int:
    """返却期限を過ぎた日数。期限の日は 0 日"""
    return max(0, (today - loan.due_on).days)


def overdue_loans(conn: sqlite3.Connection, today: date) -> list[LoanView]:
    return [view for view in active_loans(conn) if overdue_days(view.loan, today) > 0]


def all_loans(conn: sqlite3.Connection) -> list[LoanView]:
    return [_view(conn, loan) for loan in loans.list_all(conn)]
