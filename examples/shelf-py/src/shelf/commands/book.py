"""shelf book：本の登録・一覧・表示・移動・削除。"""

import argparse

from shelf.commands.common import Command, SubParsers, add_format_option
from shelf.context import Context
from shelf.models import Book
from shelf.output import Column, render
from shelf.repo import loans
from shelf.services import catalog

LIST_COLUMNS = (
    Column("id", numeric=True),
    Column("isbn"),
    Column("title"),
    Column("author"),
    Column("location"),
)


def _row(book: Book) -> dict[str, str | int | None]:
    return {
        "id": book.id,
        "isbn": book.isbn,
        "title": book.title,
        "author": book.author,
        "location": book.location,
    }


def _add(ctx: Context, args: argparse.Namespace) -> None:
    book = catalog.add_book(
        ctx.conn,
        isbn=args.isbn,
        title=args.title,
        author=args.author,
        price=args.price,
        location=args.location,
        today=ctx.today,
    )
    ctx.say("book.added", id=book.id, title=book.title, isbn=book.isbn)


def _list(ctx: Context, args: argparse.Namespace) -> None:
    books = catalog.list_books(ctx.conn, author=args.author, location=args.location)
    ctx.write(render(LIST_COLUMNS, [_row(book) for book in books], args.format, ctx.m))


def _show(ctx: Context, args: argparse.Namespace) -> None:
    book = catalog.resolve_book(ctx.conn, args.book)
    loan = loans.active_for_book(ctx.conn, book.id)
    ctx.say("book.show.title", title=book.title)
    ctx.say("book.show.author", author=book.author)
    ctx.say("book.show.isbn", isbn=book.isbn)
    ctx.say("book.show.location", location=book.location or "-")
    if loan is None:
        ctx.say("book.show.available")
    else:
        ctx.say("book.show.on_loan", due=loan.due_on.isoformat())


def _move(ctx: Context, args: argparse.Namespace) -> None:
    book = catalog.move_book(ctx.conn, args.book, args.location)
    ctx.say("book.moved", title=book.title, location=book.location)


def _remove(ctx: Context, args: argparse.Namespace) -> None:
    book = catalog.remove_book(ctx.conn, args.book)
    ctx.say("book.removed", title=book.title)


def register(subparsers: SubParsers) -> None:
    parser = subparsers.add_parser("book", help="本を管理する")
    sub = parser.add_subparsers(dest="action", required=True)

    add = sub.add_parser("add", help="本を登録する")
    add.add_argument("--isbn", required=True, help="ISBN（ISBN-10 も可）")
    add.add_argument("--title", required=True, help="題名")
    add.add_argument("--author", required=True, help="著者")
    add.add_argument("--price", type=int, default=0, help="金額（円）")
    add.add_argument("--location", default="", help="置き場所（棚の名前）")
    add.set_defaults(handler=_add)

    listing = sub.add_parser("list", help="本を題名の順に並べる")
    listing.add_argument("--author", help="この著者の本だけ")
    listing.add_argument("--location", help="この場所の本だけ")
    add_format_option(listing)
    listing.set_defaults(handler=_list)

    show = sub.add_parser("show", help="本を 1 冊表示する")
    show.add_argument("book", help="本の id か ISBN")
    show.set_defaults(handler=_show)

    move = sub.add_parser("move", help="本の置き場所を変える")
    move.add_argument("book", help="本の id か ISBN")
    move.add_argument("location", help="新しい置き場所")
    move.set_defaults(handler=_move)

    remove = sub.add_parser("remove", help="本を消す（貸し出しの記録がない本だけ）")
    remove.add_argument("book", help="本の id か ISBN")
    remove.set_defaults(handler=_remove)


COMMAND = Command("book", register)
