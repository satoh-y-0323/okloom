"""shelf member：会員の登録・一覧・表示。"""

import argparse

from shelf.commands.common import Command, SubParsers, add_format_option
from shelf.context import Context
from shelf.output import Column, render
from shelf.repo import books, loans, members
from shelf.services.members import add_member, get_member

LIST_COLUMNS = (Column("id", numeric=True), Column("name"), Column("email"))


def _add(ctx: Context, args: argparse.Namespace) -> None:
    member = add_member(ctx.conn, name=args.name, email=args.email, today=ctx.today)
    ctx.say("member.added", id=member.id, name=member.name)


def _list(ctx: Context, args: argparse.Namespace) -> None:
    rows: list[dict[str, str | int | None]] = [
        {"id": m.id, "name": m.name, "email": m.email} for m in members.list_all(ctx.conn)
    ]
    ctx.write(render(LIST_COLUMNS, rows, args.format, ctx.m))


def _show(ctx: Context, args: argparse.Namespace) -> None:
    member = get_member(ctx.conn, args.id)
    ctx.say("member.show.name", name=member.name)
    ctx.say("member.show.email", email=member.email or "-")
    ctx.say("member.show.joined", date=member.joined_on.isoformat())
    active = loans.active_for_member(ctx.conn, member.id)
    ctx.say("member.show.loans", count=len(active))
    for loan in active:
        book = books.get(ctx.conn, loan.book_id)
        assert book is not None
        ctx.say("member.show.loan", title=book.title, due=loan.due_on.isoformat())


def register(subparsers: SubParsers) -> None:
    parser = subparsers.add_parser("member", help="会員を管理する")
    sub = parser.add_subparsers(dest="action", required=True)

    add = sub.add_parser("add", help="会員を登録する")
    add.add_argument("--name", required=True, help="名前")
    add.add_argument("--email", help="メールアドレス（ほかの会員と重ならないこと）")
    add.set_defaults(handler=_add)

    listing = sub.add_parser("list", help="会員を id の順に並べる")
    add_format_option(listing)
    listing.set_defaults(handler=_list)

    show = sub.add_parser("show", help="会員と、借りている本を表示する")
    show.add_argument("id", type=int, help="会員の id")
    show.set_defaults(handler=_show)


COMMAND = Command("member", register)
