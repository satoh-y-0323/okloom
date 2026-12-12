"""利用者に見せる文言。

文言はコードに書かず、messages/ja.toml と messages/en.toml に同じキーで置く。
キーは表の名前とキーを . でつないだもの（[loan] の lent は "loan.lent"）。
値は str.format の形で、{title} のような名前付きの差し込みを使う。
ja と en のキーと差し込みの名前がそろっていることは、tests/unit/test_messages.py が確かめる。
"""

import tomllib
from collections.abc import Mapping
from importlib.resources import files

from shelf.config import LANGS


def flatten(table: Mapping[str, object], prefix: str = "") -> dict[str, str]:
    result: dict[str, str] = {}
    for key, value in table.items():
        name = f"{prefix}{key}"
        if isinstance(value, dict):
            result.update(flatten(value, f"{name}."))
        elif isinstance(value, str):
            result[name] = value
        else:
            raise ValueError(f"文言は文字列にする: {name}")
    return result


def load_catalog(lang: str) -> dict[str, str]:
    if lang not in LANGS:
        raise ValueError(f"知らない言語: {lang}")
    text = (files("shelf.messages") / f"{lang}.toml").read_text(encoding="utf-8")
    return flatten(tomllib.loads(text))


class Messages:
    def __init__(self, lang: str) -> None:
        self.lang = lang
        self._catalog = load_catalog(lang)

    def t(self, key: str, /, **params: object) -> str:
        return self._catalog[key].format(**params)
