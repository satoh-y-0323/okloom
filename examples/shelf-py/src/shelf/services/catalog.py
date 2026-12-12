"""蔵書：本の登録・取り出し・一覧・検索・削除。"""

import sqlite3
from datetime import date

from shelf import isbn as isbn_codes
from shelf.errors import Conflict, InvalidInput, NotFound
from shelf.models import Book
from shelf.repo import books, loans
from shelf.textnorm import normalize, sort_key


def add_book(
    conn: sqlite3.Connection,
    *,
    isbn: str,
    title: str,
    author: str,
    price: int,
    location: str,
    today: date,
) -> Book:
    code = isbn_codes.normalize(isbn)
    if title.strip() == "":
        raise InvalidInput("book.empty_title")
    if price < 0:
        raise InvalidInput("book.negative_price", value=price)
    if books.find_by_isbn(conn, code) is not None:
        raise Conflict("book.duplicate", isbn=code)
    return books.insert(
        conn,
        isbn=code,
        title=title.strip(),
        author=author.strip(),
        price=price,
        location=location.strip(),
        added_on=today,
    )


def resolve_book(conn: sqlite3.Connection, ref: str) -> Book:
    """本の指定（id か ISBN）から本を探す。9 桁までの数字は id、それ以外は ISBN として読む"""
    if ref.isdigit() and len(ref) <= 9:
        found = books.get(conn, int(ref))
    else:
        found = books.find_by_isbn(conn, isbn_codes.normalize(ref))
    if found is None:
        raise NotFound("book.not_found", ref=ref)
    return found


def list_books(
    conn: sqlite3.Connection, *, author: str | None = None, location: str | None = None
) -> list[Book]:
    """本を題名の順に返す。著者と場所で絞り込める"""
    result = books.list_all(conn)
    if author is not None:
        result = [book for book in result if book.author == author]
    if location is not None:
        result = [book for book in result if normalize(book.location) == normalize(location)]
    return sorted(result, key=lambda book: (sort_key(book.title), book.id))


def search(conn: sqlite3.Connection, query: str) -> list[Book]:
    """題名か著者に query を含む本を、題名の順に返す"""
    needle = normalize(query)
    if needle == "":
        raise InvalidInput("search.empty_query")
    result = [
        book
        for book in books.list_all(conn)
        if needle in normalize(book.title) or query in book.author
    ]
    return sorted(result, key=lambda book: (sort_key(book.title), book.id))


def remove_book(conn: sqlite3.Connection, ref: str) -> Book:
    book = resolve_book(conn, ref)
    if loans.active_for_book(conn, book.id) is not None:
        raise Conflict("book.on_loan", title=book.title)
    if any(loan.book_id == book.id for loan in loans.list_all(conn)):
        raise Conflict("book.has_history", title=book.title)
    books.delete(conn, book.id)
    return book


def move_book(conn: sqlite3.Connection, ref: str, location: str) -> Book:
    book = resolve_book(conn, ref)
    moved = Book(
        id=book.id,
        isbn=book.isbn,
        title=book.title,
        author=book.author,
        price=book.price,
        location=location.strip(),
        added_on=book.added_on,
    )
    books.update(conn, moved)
    return moved
