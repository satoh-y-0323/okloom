"""CSV の取り込みと書き出し。

取り込みは全部かゼロか：1 行でも誤りがあれば、どの行も登録しない（cli.py がロールバックする）。
誤りは、見出しを 1 行目として数えた行の番号を添えて返す。
"""

import csv
import io
import sqlite3
from datetime import date

from shelf import isbn as isbn_codes
from shelf.errors import InvalidInput
from shelf.repo import books
from shelf.services.catalog import add_book
from shelf.services.members import add_member
from shelf.textnorm import sort_key

BOOK_COLUMNS = ("isbn", "title", "author", "price", "location")
MEMBER_COLUMNS = ("name", "email")


def _rows(text: str, required: tuple[str, ...]) -> list[tuple[int, dict[str, str]]]:
    reader = csv.DictReader(io.StringIO(text))
    header = reader.fieldnames or []
    missing = [column for column in required if column not in header]
    if missing:
        raise InvalidInput("import.missing_columns", columns=", ".join(missing))
    # 見出しが 1 行目なので、データは 2 行目から
    return [(index + 2, row) for index, row in enumerate(reader)]


def import_books(conn: sqlite3.Connection, text: str, today: date) -> int:
    """本を取り込み、登録した冊数を返す。ISBN が登録済みの本やファイルの中で重なる本は誤り"""
    count = 0
    for line, row in _rows(text, ("isbn", "title", "author")):
        raw_price = (row.get("price") or "0").strip()
        if not raw_price.isdigit():
            raise InvalidInput("import.invalid_price", line=line, value=raw_price)
        try:
            code = isbn_codes.normalize(row["isbn"])
        except InvalidInput:
            raise InvalidInput("import.invalid_isbn", line=line, value=row["isbn"]) from None
        if books.find_by_isbn(conn, code) is not None:
            raise InvalidInput("import.duplicate", line=line, isbn=code)
        add_book(
            conn,
            isbn=code,
            title=row["title"],
            author=row["author"],
            price=int(raw_price),
            location=row.get("location") or "",
            today=today,
        )
        count += 1
    return count


def import_members(conn: sqlite3.Connection, text: str, today: date) -> int:
    count = 0
    for line, row in _rows(text, ("name",)):
        if (row.get("name") or "").strip() == "":
            raise InvalidInput("import.empty_name", line=line)
        add_member(conn, name=row["name"], email=row.get("email"), today=today)
        count += 1
    return count


def export_books(conn: sqlite3.Connection) -> str:
    """本を、取り込みと同じ列の CSV にする（題名の順。改行は LF）"""
    buffer = io.StringIO()
    writer = csv.writer(buffer, lineterminator="\n")
    writer.writerow(BOOK_COLUMNS)
    for book in sorted(books.list_all(conn), key=lambda b: (sort_key(b.title), b.id)):
        writer.writerow([book.isbn, book.title, book.author, book.price, book.location])
    return buffer.getvalue()
