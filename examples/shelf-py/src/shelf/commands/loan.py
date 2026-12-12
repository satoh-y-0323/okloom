"""shelf loan：貸し出し・返却・一覧。"""

import argparse

from shelf.commands.common import Command, SubParsers, add_format_option
from shelf.context import Context
from shelf.output import Column, render
from shelf.services import lending

LIST_COLUMNS = (
    Column("book_id", numeric=True),
    Column("title"),
    Column("member"),
    Column("lent_on"),
    Column("due_on"),
)


def _lend(ctx: Context, args: argparse.Namespace) -> None:
    view = lending.lend(ctx.conn, ctx.config, ctx.today, args.book, args.member)
    ctx.say(
        "loan.lent", title=view.book.title, name=view.member.name, due=view.loan.due_on.isoformat()
    )


def _return(ctx: Context, args: argparse.Namespace) -> None:
    view = lending.return_book(ctx.conn, ctx.today, args.book)
    days = lending.overdue_days(view.loan, ctx.today)
    ctx.say("loan.returned", title=view.book.title, name=view.member.name)
    if days > 0:
        ctx.say("loan.returned_late", days=days)


def _list(ctx: Context, args: argparse.Namespace) -> None:
    views = (
        lending.overdue_loans(ctx.conn, ctx.today)
        if args.overdue
        else lending.active_loans(ctx.conn)
    )
    rows: list[dict[str, str | int | None]] = [
        {
            "book_id": v.book.id,
            "title": v.book.title,
            "member": v.member.name,
            "lent_on": v.loan.lent_on.isoformat(),
            "due_on": v.loan.due_on.isoformat(),
        }
        for v in views
    ]
    ctx.write(render(LIST_COLUMNS, rows, args.format, ctx.m))


def register(subparsers: SubParsers) -> None:
    parser = subparsers.add_parser("loan", help="貸し出しを管理する")
    sub = parser.add_subparsers(dest="action", required=True)

    lend = sub.add_parser("lend", help="本を貸す")
    lend.add_argument("book", help="本の id か ISBN")
    lend.add_argument("member", type=int, help="会員の id")
    lend.set_defaults(handler=_lend)

    give_back = sub.add_parser("return", help="本の返却を記録する")
    give_back.add_argument("book", help="本の id か ISBN")
    give_back.set_defaults(handler=_return)

    listing = sub.add_parser("list", help="貸し出し中のものを返却期限の順に並べる")
    listing.add_argument("--overdue", action="store_true", help="延滞しているものだけ")
    add_format_option(listing)
    listing.set_defaults(handler=_list)


COMMAND = Command("loan", register)
