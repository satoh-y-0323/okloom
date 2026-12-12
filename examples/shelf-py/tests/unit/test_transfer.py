import sqlite3
from datetime import date

import pytest

from shelf.errors import InvalidInput
from shelf.repo import books, members
from shelf.services import transfer

BOOKS = """isbn,title,author,price,location
978-4-8700-0000-1,銀河鉄道の夜,宮沢賢治,550,文庫A
4-8800-1031-6,"注文の多い料理店",宮沢賢治,480,
"""


def test_import_and_export_books(conn: sqlite3.Connection, today: date) -> None:
    assert transfer.import_books(conn, BOOKS, today) == 2
    assert transfer.export_books(conn) == (
        "isbn,title,author,price,location\n"
        "9784880010311,注文の多い料理店,宮沢賢治,480,\n"
        "9784870000001,銀河鉄道の夜,宮沢賢治,550,文庫A\n"
    )


def test_price_and_location_are_optional(conn: sqlite3.Connection, today: date) -> None:
    transfer.import_books(conn, "isbn,title,author\n9784870000001,t,a\n", today)
    (book,) = books.list_all(conn)
    assert (book.price, book.location) == (0, "")


@pytest.mark.parametrize(
    ("text", "key", "params"),
    [
        ("isbn,title\n", "import.missing_columns", {"columns": "author"}),
        (
            "isbn,title,author,price\n9784870000001,t,a,abc\n",
            "import.invalid_price",
            {"line": 2, "value": "abc"},
        ),
        (
            "isbn,title,author\n9784870000001,t,a\n123,t,a\n",
            "import.invalid_isbn",
            {"line": 3, "value": "123"},
        ),
        (
            "isbn,title,author\n9784880010311,t,a\n4-8800-1031-6,t,a\n",
            "import.duplicate",
            {"line": 3, "isbn": "9784880010311"},
        ),
    ],
)
def test_import_errors(
    conn: sqlite3.Connection, today: date, text: str, key: str, params: dict[str, object]
) -> None:
    with pytest.raises(InvalidInput) as error:
        transfer.import_books(conn, text, today)
    assert (error.value.key, error.value.params) == (key, params)


def test_import_members(conn: sqlite3.Connection, today: date) -> None:
    text = "name,email\n佐藤,Hanako@Example.com\n鈴木,\n"
    assert transfer.import_members(conn, text, today) == 2
    assert [(m.name, m.email) for m in members.list_all(conn)] == [
        ("佐藤", "hanako@example.com"),
        ("鈴木", None),
    ]
    with pytest.raises(InvalidInput) as error:
        transfer.import_members(conn, "name,email\n ,x@example.com\n", today)
    assert error.value.params == {"line": 2}
