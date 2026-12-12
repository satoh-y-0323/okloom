"""shelf report：延滞・よく借りられる本・場所ごとの金額。"""

import argparse

from shelf.commands.common import Command, SubParsers, add_format_option, positive_int
from shelf.context import Context
from shelf.money import format_yen
from shelf.output import Column, render
from shelf.services import reports

OVERDUE_COLUMNS = (
    Column("title"),
    Column("member"),
    Column("due_on"),
    Column("days", numeric=True),
)
POPULAR_COLUMNS = (Column("rank", numeric=True), Column("title"), Column("count", numeric=True))
VALUE_COLUMNS = (Column("location"), Column("count", numeric=True), Column("total"))


def _overdue(ctx: Context, args: argparse.Namespace) -> None:
    rows: list[dict[str, str | int | None]] = [
        {
            "title": row.view.book.title,
            "member": row.view.member.name,
            "due_on": row.view.loan.due_on.isoformat(),
            "days": row.days,
        }
        for row in reports.overdue(ctx.conn, ctx.today)
    ]
    ctx.write(render(OVERDUE_COLUMNS, rows, args.format, ctx.m))


def _popular(ctx: Context, args: argparse.Namespace) -> None:
    rows: list[dict[str, str | int | None]] = [
        {"rank": rank, "title": row.book.title, "count": row.count}
        for rank, row in enumerate(reports.popular(ctx.conn, args.limit), start=1)
    ]
    ctx.write(render(POPULAR_COLUMNS, rows, args.format, ctx.m))


def _value(ctx: Context, args: argparse.Namespace) -> None:
    rows: list[dict[str, str | int | None]] = [
        {
            "location": row.location or ctx.m.t("report.no_location"),
            "count": row.count,
            # 機械で読む形式では円の整数、table では利用者の言語の金額の書き方
            "total": format_yen(row.total, ctx.m.lang) if args.format == "table" else row.total,
        }
        for row in reports.value_by_location(ctx.conn)
    ]
    ctx.write(render(VALUE_COLUMNS, rows, args.format, ctx.m))


def register(subparsers: SubParsers) -> None:
    parser = subparsers.add_parser("report", help="報告を出す")
    sub = parser.add_subparsers(dest="action", required=True)

    overdue = sub.add_parser("overdue", help="延滞しているものを、延滞の日数の多い順に並べる")
    add_format_option(overdue)
    overdue.set_defaults(handler=_overdue)

    popular = sub.add_parser("popular", help="よく借りられる本を並べる")
    popular.add_argument("--limit", type=positive_int, default=5, help="出す件数（既定: 5）")
    add_format_option(popular)
    popular.set_defaults(handler=_popular)

    value = sub.add_parser("value", help="場所ごとの冊数と金額の合計を出す")
    add_format_option(value)
    value.set_defaults(handler=_value)


COMMAND = Command("report", register)
