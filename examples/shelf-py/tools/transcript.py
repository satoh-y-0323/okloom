"""手順を順に動かし、E2E（tests/e2e/）と同じ形の記録を標準出力に出す。

試しや不具合の報告で、同じ手順を誰でも再現できるようにするための道具。
一時ディレクトリに data/ と tests/e2e/inputs/ のファイルを写し、その中で shelf を動かす。

    uv run python tools/transcript.py "import books books.csv" "@2026-04-20 loan list"

- 手順は 1 つの引数に 1 つ。先頭に「@YYYY-MM-DD 」を付けると、その手順の今日の日付になる
  （既定 2026-04-01）
- --set KEY=VALUE で shelf.toml に設定を書く。KEY は「表.キー」か「キー」、VALUE は TOML の値
  （例：--set loans.days=7、--set "lang='en'"）
- --env NAME=VALUE で環境変数を足す（例：--env SHELF_LANG=en）
"""

import argparse
import os
import shlex
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path

PROJECT = Path(__file__).resolve().parents[1]
DEFAULT_TODAY = "2026-04-01"


def shelf_command() -> str:
    found = shutil.which("shelf", path=str(Path(sys.executable).parent))
    if found is None:
        sys.exit("shelf コマンドが見つかりません。uv sync を実行してください")
    return found


def config_text(settings: list[str]) -> str:
    tables: dict[str, list[str]] = {}
    for item in settings:
        key, sep, value = item.partition("=")
        if not sep:
            sys.exit(f"--set は KEY=VALUE の形にしてください: {item}")
        table, dot, name = key.rpartition(".")
        tables.setdefault(table if dot else "", []).append(f"{name} = {value}")
    lines = list(tables.pop("", []))
    for table, entries in tables.items():
        lines += [f"[{table}]", *entries]
    return "".join(f"{line}\n" for line in lines)


def main() -> int:
    parser = argparse.ArgumentParser(description="手順を順に動かし、E2E と同じ形の記録を出す")
    parser.add_argument("steps", nargs="+", help="手順（shelf の引数）")
    parser.add_argument("--set", action="append", default=[], help="shelf.toml に書く設定")
    parser.add_argument("--env", action="append", default=[], help="足す環境変数")
    args = parser.parse_args()

    for stream in (sys.stdout, sys.stderr):
        if hasattr(stream, "reconfigure"):
            stream.reconfigure(encoding="utf-8", newline="\n")
    env = {key: value for key, value in os.environ.items() if not key.startswith("SHELF_")}
    for item in args.env:
        name, _, value = item.partition("=")
        env[name] = value

    with tempfile.TemporaryDirectory() as temp:
        workdir = Path(temp)
        (workdir / "out").mkdir()
        for source in (PROJECT / "data", PROJECT / "tests" / "e2e" / "inputs"):
            for path in sorted(source.iterdir()):
                if path.is_file():
                    shutil.copy(path, workdir)
        if args.set:
            (workdir / "shelf.toml").write_text(config_text(args.set), encoding="utf-8")
        for raw in args.steps:
            today = DEFAULT_TODAY
            if raw.startswith("@"):
                today, _, raw = raw[1:].partition(" ")
            argv = shlex.split(raw)
            completed = subprocess.run(
                [shelf_command(), *argv],
                cwd=workdir,
                env={**env, "SHELF_TODAY": today},
                capture_output=True,
                timeout=60,
                check=False,
            )
            sys.stdout.write(f"$ shelf {' '.join(argv)}  # {today}\n")
            sys.stdout.write(completed.stdout.decode("utf-8"))
            for line in completed.stderr.decode("utf-8").splitlines():
                sys.stdout.write(f"! {line}\n")
            sys.stdout.write(f"[exit {completed.returncode}]\n")
    return 0


if __name__ == "__main__":
    sys.exit(main())
