"""コマンドの文書：コマンドごとに docs/commands/<名前>.md があり、サブコマンドごとに節がある。"""

import argparse
from pathlib import Path

from shelf.cli import build_parser
from shelf.commands import COMMANDS

DOCS = Path(__file__).resolve().parents[2] / "docs" / "commands"


def _subcommands(name: str) -> list[str]:
    parser = build_parser()
    top = next(a for a in parser._actions if isinstance(a, argparse._SubParsersAction))
    command = top.choices[name]
    subs = [a for a in command._actions if isinstance(a, argparse._SubParsersAction)]
    return list(subs[0].choices) if subs else []


def test_every_command_has_a_page() -> None:
    for command in COMMANDS:
        assert (DOCS / f"{command.name}.md").exists(), command.name


def test_every_subcommand_has_a_section() -> None:
    for command in COMMANDS:
        text = (DOCS / f"{command.name}.md").read_text(encoding="utf-8")
        subs = _subcommands(command.name)
        headings = [f"## shelf {command.name} {sub}" for sub in subs] or [
            f"## shelf {command.name}"
        ]
        for heading in headings:
            assert heading in text.splitlines(), f"{command.name}.md に「{heading}」がない"


def test_no_page_without_command() -> None:
    names = {command.name for command in COMMANDS}
    assert {path.stem for path in DOCS.glob("*.md")} == names
