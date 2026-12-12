"""コマンドの共通の部品。"""

import argparse
from collections.abc import Callable
from dataclasses import dataclass

from shelf.context import Context
from shelf.output import FORMATS

type Handler = Callable[[Context, argparse.Namespace], None]
type SubParsers = argparse._SubParsersAction[argparse.ArgumentParser]


@dataclass(frozen=True)
class Command:
    name: str
    register: Callable[[SubParsers], None]


def add_format_option(parser: argparse.ArgumentParser) -> None:
    """一覧を出すサブコマンドに付ける"""
    parser.add_argument(
        "-f", "--format", choices=FORMATS, default="table", help="出力の形式（既定: table）"
    )


def positive_int(raw: str) -> int:
    value = int(raw)
    if value < 1:
        raise argparse.ArgumentTypeError("1 以上の整数にしてください")
    return value
