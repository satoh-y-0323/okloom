"""shelf search：題名か著者で本を探す。"""

import argparse

from shelf.commands.book import LIST_COLUMNS, _row
from shelf.commands.common import Command, SubParsers, add_format_option
from shelf.context import Context
from shelf.output import render
from shelf.services import catalog


def _search(ctx: Context, args: argparse.Namespace) -> None:
    books = catalog.search(ctx.conn, args.query)
    ctx.write(render(LIST_COLUMNS, [_row(book) for book in books], args.format, ctx.m))


def register(subparsers: SubParsers) -> None:
    parser = subparsers.add_parser("search", help="題名か著者で本を探す")
    parser.add_argument("query", help="探す言葉（全角と半角、大文字と小文字は区別しない）")
    add_format_option(parser)
    parser.set_defaults(handler=_search)


COMMAND = Command("search", register)
