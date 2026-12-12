import sqlite3
from datetime import date
from typing import Any

import pytest

from shelf.config import Config
from shelf.errors import Conflict, InvalidInput, NotFound
from shelf.services import catalog, lending
from shelf.services.catalog import add_book


def test_add_book_normalizes_isbn(conn: sqlite3.Connection, today: date) -> None:
    book = add_book(
        conn,
        isbn="4-8800-1031-6",
        title=" 注文の多い料理店 ",
        author="宮沢賢治",
        price=480,
        location="文庫A",
        today=today,
    )
    assert (book.isbn, book.title) == ("9784880010311", "注文の多い料理店")


def test_duplicate_isbn_is_a_conflict(data: Any) -> None:
    data.book(0, "銀河鉄道の夜")
    with pytest.raises(Conflict):
        data.book(0, "銀河鉄道の夜")


def test_empty_title_and_negative_price(
    conn: sqlite3.Connection, today: date, isbns: tuple[str, ...]
) -> None:
    with pytest.raises(InvalidInput):
        add_book(conn, isbn=isbns[0], title=" ", author="a", price=0, location="", today=today)
    with pytest.raises(InvalidInput):
        add_book(conn, isbn=isbns[0], title="t", author="a", price=-1, location="", today=today)


def test_resolve_by_id_and_isbn(conn: sqlite3.Connection, data: Any) -> None:
    book = data.book(0, "銀河鉄道の夜")
    assert catalog.resolve_book(conn, str(book.id)) == book
    assert catalog.resolve_book(conn, "978-4-8700-0000-1") == book
    with pytest.raises(NotFound):
        catalog.resolve_book(conn, "99")


def test_list_is_sorted_by_title_and_filtered(conn: sqlite3.Connection, data: Any) -> None:
    data.book(0, "こころ", "夏目漱石", location="文庫B")
    data.book(1, "Alice", "Lewis Carroll", location="洋書")
    data.book(2, "坊っちゃん", "夏目漱石", location="文庫B")
    assert [b.title for b in catalog.list_books(conn)] == ["Alice", "こころ", "坊っちゃん"]
    assert [b.title for b in catalog.list_books(conn, author="夏目漱石")] == [
        "こころ",
        "坊っちゃん",
    ]
    assert [b.title for b in catalog.list_books(conn, location="洋書")] == ["Alice"]


def test_search_by_title_ignores_width_and_case(conn: sqlite3.Connection, data: Any) -> None:
    data.book(0, "The Time Machine", "H. G. Wells")
    data.book(1, "こころ", "夏目漱石")
    assert [b.title for b in catalog.search(conn, "ＴＩＭＥ")] == ["The Time Machine"]
    assert [b.title for b in catalog.search(conn, "夏目")] == ["こころ"]
    with pytest.raises(InvalidInput):
        catalog.search(conn, " ")


def test_remove_book(conn: sqlite3.Connection, config: Config, today: date, data: Any) -> None:
    kept = data.book(0, "こころ")
    removed = data.book(1, "羅生門")
    member = data.member("佐藤")
    lending.lend(conn, config, today, str(kept.id), member.id)
    with pytest.raises(Conflict):
        catalog.remove_book(conn, str(kept.id))
    lending.return_book(conn, today, str(kept.id))
    with pytest.raises(Conflict) as error:
        catalog.remove_book(conn, str(kept.id))
    assert error.value.key == "book.has_history"
    assert catalog.remove_book(conn, str(removed.id)) == removed


def test_move_book(conn: sqlite3.Connection, data: Any) -> None:
    book = data.book(0, "こころ", location="文庫B")
    assert catalog.move_book(conn, str(book.id), " 特集 ").location == "特集"
    assert catalog.resolve_book(conn, str(book.id)).location == "特集"
