"""csvsum のコマンドライン。

終了コード：0 は成功、1 は入力の誤り（ファイルがない、列がない、数値でない）、2 は引数の誤り。
"""

import argparse
import csv
import io
import json
import sys
from collections.abc import Sequence
from decimal import Decimal
from pathlib import Path
from typing import cast

from csvsum.aggregate import AGGS, Agg, DataError, aggregate, read_rows, top

EXIT_OK = 0
EXIT_DATA_ERROR = 1


def positive_int(text: str) -> int:
    """--top の値を読む。1 以上の整数でなければ引数の誤り（終了コード 2）にする。"""
    try:
        number = int(text)
    except ValueError:
        raise argparse.ArgumentTypeError(f"1 以上の整数を指定してください: '{text}'") from None
    if number < 1:
        raise argparse.ArgumentTypeError(f"1 以上の整数を指定してください: '{text}'")
    return number


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="csvsum",
        description=(
            "CSV をキーの列ごとに集計する。結果はキーの昇順に並べる"
            "（--top のときは集計値の大きい順）。"
        ),
    )
    parser.add_argument("input", help="入力の CSV ファイル（UTF-8、1 行目は見出し）。- で標準入力")
    parser.add_argument("-g", "--group-by", required=True, help="まとめる単位にする列")
    parser.add_argument("-v", "--value", help="集計する数値の列（--agg count では省略できる）")
    parser.add_argument("-a", "--agg", choices=AGGS, default="sum", help="集計の方法（既定: sum）")
    parser.add_argument("-f", "--format", choices=("csv", "json"), default="csv", help="出力の形式")
    parser.add_argument(
        "-o", "--output", type=Path, help="結果を書き出すファイル（既定: 標準出力）"
    )
    parser.add_argument(
        "--top",
        type=positive_int,
        metavar="N",
        help="集計値の大きい順に上位 N 件だけを出す（同じ値はキーの昇順）",
    )
    return parser


def format_number(number: Decimal) -> str:
    return format(number, "f")


def render(result: list[tuple[str, Decimal]], group_by: str, agg: Agg, fmt: str) -> str:
    if fmt == "json":
        records = [{group_by: key, agg: format_number(value)} for key, value in result]
        return json.dumps(records, ensure_ascii=False, indent=2) + "\n"
    buffer = io.StringIO()
    writer = csv.writer(buffer, lineterminator="\n")
    writer.writerow([group_by, agg])
    writer.writerows([key, format_number(value)] for key, value in result)
    return buffer.getvalue()


def main(argv: Sequence[str] | None = None) -> int:
    # OS によらず UTF-8 と LF で出す（Windows でもゴールデンファイルと同じ結果にするため）
    for stream in (sys.stdout, sys.stderr):
        if isinstance(stream, io.TextIOWrapper):
            stream.reconfigure(encoding="utf-8", newline="\n")

    args = build_parser().parse_args(argv)
    agg = cast(Agg, args.agg)
    if args.value is None and agg != "count":
        print(f"csvsum: --agg {agg} には --value が必要です", file=sys.stderr)
        return 2

    try:
        if args.input == "-":
            if isinstance(sys.stdin, io.TextIOWrapper):
                sys.stdin.reconfigure(encoding="utf-8-sig", newline="")
            rows = read_rows(sys.stdin, args.group_by, args.value)
        else:
            with open(args.input, encoding="utf-8-sig", newline="") as source:
                rows = read_rows(source, args.group_by, args.value)
    except FileNotFoundError:
        print(f"csvsum: ファイル '{args.input}' が見つかりません", file=sys.stderr)
        return EXIT_DATA_ERROR
    except (DataError, UnicodeDecodeError, csv.Error) as error:
        print(f"csvsum: {error}", file=sys.stderr)
        return EXIT_DATA_ERROR

    result = aggregate(rows, agg)
    if args.top is not None:
        result = top(result, args.top)
    text = render(result, args.group_by, agg, args.format)
    if args.output is None:
        sys.stdout.write(text)
        return EXIT_OK

    # 同じ入力で何度実行しても同じ内容になるよう、毎回まるごと書き直す
    try:
        args.output.write_text(text, encoding="utf-8", newline="\n")
    except OSError as error:
        print(f"csvsum: '{args.output}' に書き出せません: {error.strerror}", file=sys.stderr)
        return EXIT_DATA_ERROR
    print(f"csvsum: {len(result)} 件のグループを {args.output.as_posix()} に書き出しました")
    return EXIT_OK
