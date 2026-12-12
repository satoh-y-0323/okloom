"""shelf のコマンドライン。

終了コード：0 は成功、1 はデータの誤り（ない・重なる・いまはできない）、2 は引数や設定の誤り。
誤りの文言は標準エラーに、利用者の言語で出す。コマンドが誤りで終わったら、データベースの変更は残さない。
"""

import argparse
import io
import os
import sys
from collections.abc import Mapping, Sequence
from importlib.metadata import version
from pathlib import Path

from shelf.clock import today
from shelf.commands import COMMANDS
from shelf.config import LANGS, load_config
from shelf.context import Context
from shelf.db.connection import connect
from shelf.errors import ShelfError
from shelf.i18n import Messages


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(prog="shelf", description="小さな図書室の蔵書と貸し出しの管理")
    parser.add_argument("--version", action="version", version=f"shelf {version('shelf')}")
    parser.add_argument("--db", type=Path, help="データベースのファイル（既定: shelf.db）")
    parser.add_argument("--lang", choices=LANGS, help="文言の言語（既定: ja）")
    subparsers = parser.add_subparsers(dest="command", required=True)
    for command in COMMANDS:
        command.register(subparsers)
    return parser


def _error_lang(argv: Sequence[str], env: Mapping[str, str]) -> str:
    """設定を読む前に誤りが起きたときの言語。引数と環境変数だけから決める"""
    args = list(argv)
    if "--lang" in args and args.index("--lang") + 1 < len(args):
        candidate = args[args.index("--lang") + 1]
        if candidate in LANGS:
            return candidate
    candidate = env.get("SHELF_LANG", "")
    return candidate if candidate in LANGS else "ja"


def main(argv: Sequence[str] | None = None, env: Mapping[str, str] | None = None) -> int:
    # OS によらず UTF-8 と LF で出す（Windows でもゴールデンファイルと同じ結果にするため）
    for stream in (sys.stdout, sys.stderr):
        if isinstance(stream, io.TextIOWrapper):
            stream.reconfigure(encoding="utf-8", newline="\n")
    argv = sys.argv[1:] if argv is None else argv
    env = os.environ if env is None else env

    args = build_parser().parse_args(argv)
    lang = _error_lang(argv, env)
    try:
        config = load_config(Path.cwd(), env, db=args.db, lang=args.lang)
        lang = config.lang
        ctx = Context(
            conn=connect(config.db),
            config=config,
            m=Messages(config.lang),
            today=today(env),
            stdout=sys.stdout,
        )
    except ShelfError as error:
        _report(Messages(lang), error)
        return error.exit_code

    try:
        args.handler(ctx, args)
        ctx.conn.commit()
    except ShelfError as error:
        ctx.conn.rollback()
        _report(ctx.m, error)
        return error.exit_code
    finally:
        ctx.conn.close()
    return 0


def _report(m: Messages, error: ShelfError) -> None:
    print(m.t("error.prefix", message=m.t(error.key, **error.params)), file=sys.stderr)
