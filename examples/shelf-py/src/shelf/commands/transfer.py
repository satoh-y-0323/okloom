"""shelf import・shelf export：CSV の取り込みと書き出し。"""

import argparse
from pathlib import Path

from shelf.commands.common import Command, SubParsers
from shelf.context import Context
from shelf.errors import InvalidInput, NotFound
from shelf.services import transfer


def _read(path: Path) -> str:
    try:
        return path.read_text(encoding="utf-8-sig")
    except FileNotFoundError:
        raise NotFound("file.not_found", path=path.as_posix()) from None
    except UnicodeDecodeError:
        raise InvalidInput("file.not_utf8", path=path.as_posix()) from None


def _import_books(ctx: Context, args: argparse.Namespace) -> None:
    count = transfer.import_books(ctx.conn, _read(args.file), ctx.today)
    ctx.say("import.books_done", count=count)


def _import_members(ctx: Context, args: argparse.Namespace) -> None:
    count = transfer.import_members(ctx.conn, _read(args.file), ctx.today)
    ctx.say("import.members_done", count=count)


def _export_books(ctx: Context, args: argparse.Namespace) -> None:
    text = transfer.export_books(ctx.conn)
    if args.output is None:
        ctx.write(text)
        return
    # 何度書き出しても同じ内容になるよう、毎回まるごと書き直す
    args.output.write_text(text, encoding="utf-8", newline="\n")
    ctx.say("export.done", path=args.output.as_posix())


def register_import(subparsers: SubParsers) -> None:
    parser = subparsers.add_parser("import", help="CSV を取り込む")
    sub = parser.add_subparsers(dest="action", required=True)
    books = sub.add_parser("books", help="本を取り込む（列: isbn,title,author,price,location）")
    books.add_argument("file", type=Path, help="UTF-8 の CSV")
    books.set_defaults(handler=_import_books)
    members = sub.add_parser("members", help="会員を取り込む（列: name,email）")
    members.add_argument("file", type=Path, help="UTF-8 の CSV")
    members.set_defaults(handler=_import_members)


def register_export(subparsers: SubParsers) -> None:
    parser = subparsers.add_parser("export", help="CSV に書き出す")
    sub = parser.add_subparsers(dest="action", required=True)
    books = sub.add_parser("books", help="本を取り込みと同じ列の CSV で書き出す")
    books.add_argument("-o", "--output", type=Path, help="書き出すファイル（既定: 標準出力）")
    books.set_defaults(handler=_export_books)


IMPORT = Command("import", register_import)
EXPORT = Command("export", register_export)
