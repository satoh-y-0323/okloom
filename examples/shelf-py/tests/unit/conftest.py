import sqlite3
from collections.abc import Iterator
from datetime import date
from io import StringIO
from pathlib import Path

import pytest

from shelf.config import DEFAULTS, Config
from shelf.context import Context
from shelf.db.connection import connect
from shelf.i18n import Messages
from shelf.models import Book, Member
from shelf.services.catalog import add_book
from shelf.services.members import add_member

TODAY = date(2026, 4, 1)

# チェックディジットの正しい、架空の ISBN-13
ISBNS = ("9784870000001", "9784870158382", "9784870237575", "9784870316768", "9784870476714")


@pytest.fixture
def conn() -> Iterator[sqlite3.Connection]:
    connection = connect(Path(":memory:"))
    yield connection
    connection.close()


@pytest.fixture
def config() -> Config:
    return DEFAULTS


class Data:
    """テストのデータを登録する"""

    def __init__(self, conn: sqlite3.Connection) -> None:
        self.conn = conn

    def book(
        self,
        index: int,
        title: str,
        author: str = "著者",
        *,
        price: int = 500,
        location: str = "",
    ) -> Book:
        return add_book(
            self.conn,
            isbn=ISBNS[index],
            title=title,
            author=author,
            price=price,
            location=location,
            today=TODAY,
        )

    def member(self, name: str, email: str | None = None) -> Member:
        return add_member(self.conn, name=name, email=email, today=TODAY)


@pytest.fixture
def data(conn: sqlite3.Connection) -> Data:
    return Data(conn)


@pytest.fixture
def today() -> date:
    return TODAY


@pytest.fixture
def isbns() -> tuple[str, ...]:
    return ISBNS


class Contexts:
    """コマンドに渡す Context を作り、出力を読む"""

    def __init__(self, conn: sqlite3.Connection) -> None:
        self.conn = conn

    def make(self, config: Config = DEFAULTS, lang: str = "ja", today: date = TODAY) -> Context:
        return Context(
            conn=self.conn, config=config, m=Messages(lang), today=today, stdout=StringIO()
        )

    @staticmethod
    def output(ctx: Context) -> str:
        assert isinstance(ctx.stdout, StringIO)
        return ctx.stdout.getvalue()


@pytest.fixture
def contexts(conn: sqlite3.Connection) -> Contexts:
    return Contexts(conn)
