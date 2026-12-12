"""コマンドに渡すもの。

日付は today、文言は m、出力は write を使う（print や date.today() を直接使わない）。
"""

import sqlite3
from dataclasses import dataclass
from datetime import date
from typing import TextIO

from shelf.config import Config
from shelf.i18n import Messages


@dataclass(frozen=True)
class Context:
    conn: sqlite3.Connection
    config: Config
    m: Messages
    today: date
    stdout: TextIO

    def write(self, text: str) -> None:
        self.stdout.write(text)

    def say(self, key: str, /, **params: object) -> None:
        """文言を 1 行出す"""
        self.stdout.write(self.m.t(key, **params) + "\n")
