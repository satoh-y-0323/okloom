import sqlite3
from datetime import date

from shelf.clock import parse_date
from shelf.models import Book

_COLUMNS = "id, isbn, title, author, price, location, added_on"


def _book(row: sqlite3.Row) -> Book:
    return Book(
        id=row["id"],
        isbn=row["isbn"],
        title=row["title"],
        author=row["author"],
        price=row["price"],
        location=row["location"],
        added_on=parse_date(row["added_on"]),
    )


def insert(
    conn: sqlite3.Connection,
    *,
    isbn: str,
    title: str,
    author: str,
    price: int,
    location: str,
    added_on: date,
) -> Book:
    cursor = conn.execute(
        "INSERT INTO books (isbn, title, author, price, location, added_on)"
        " VALUES (?, ?, ?, ?, ?, ?)",
        (isbn, title, author, price, location, added_on.isoformat()),
    )
    book_id = cursor.lastrowid
    assert book_id is not None
    found = get(conn, book_id)
    assert found is not None
    return found


def get(conn: sqlite3.Connection, book_id: int) -> Book | None:
    row = conn.execute(f"SELECT {_COLUMNS} FROM books WHERE id = ?", (book_id,)).fetchone()
    return None if row is None else _book(row)


def find_by_isbn(conn: sqlite3.Connection, isbn: str) -> Book | None:
    row = conn.execute(f"SELECT {_COLUMNS} FROM books WHERE isbn = ?", (isbn,)).fetchone()
    return None if row is None else _book(row)


def list_all(conn: sqlite3.Connection) -> list[Book]:
    """すべての本を id の順に返す。絞り込みと並べ替えは services/catalog.py で行う"""
    return [_book(row) for row in conn.execute(f"SELECT {_COLUMNS} FROM books ORDER BY id")]


def update(conn: sqlite3.Connection, book: Book) -> None:
    conn.execute(
        "UPDATE books SET title = ?, author = ?, price = ?, location = ? WHERE id = ?",
        (book.title, book.author, book.price, book.location, book.id),
    )


def delete(conn: sqlite3.Connection, book_id: int) -> None:
    conn.execute("DELETE FROM books WHERE id = ?", (book_id,))
