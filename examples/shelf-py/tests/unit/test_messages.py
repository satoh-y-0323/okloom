"""文言：ja と en のキーと差し込みの名前がそろい、コードで使うキーがどれもある。"""

import re
import string
from pathlib import Path

import pytest

from shelf.i18n import load_catalog

SRC = Path(__file__).resolve().parents[2] / "src" / "shelf"

# コードの中で文言のキーを渡すところ：t("..")・say("..")・誤りの種類("..")
KEY_USE = re.compile(
    r"(?:\bt|\bsay|NotFound|Conflict|InvalidInput|ConfigError|UsageError)\(\s*\"([a-z_]+(?:\.[a-z_]+)+)\""
)
COLUMN_USE = re.compile(r"\bColumn\(\s*\"([a-z_]+)\"")


def _placeholders(text: str) -> set[str]:
    return {name for _, name, _, _ in string.Formatter().parse(text) if name}


def test_same_keys_in_every_language() -> None:
    assert set(load_catalog("ja")) == set(load_catalog("en"))


def test_same_placeholders_in_every_language() -> None:
    ja, en = load_catalog("ja"), load_catalog("en")
    for key in ja:
        assert _placeholders(ja[key]) == _placeholders(en[key]), key


def _used_keys() -> set[str]:
    keys = set()
    for path in SRC.rglob("*.py"):
        text = path.read_text(encoding="utf-8")
        keys.update(KEY_USE.findall(text))
        keys.update(f"column.{name}" for name in COLUMN_USE.findall(text))
    return keys


def test_used_keys_exist() -> None:
    catalog = load_catalog("ja")
    missing = sorted(key for key in _used_keys() if key not in catalog)
    assert missing == []


def test_key_scan_finds_keys() -> None:
    # 走査の正規表現が壊れて何も見つけなくなったら気づけるように
    assert {"loan.lent", "book.not_found", "column.title"} <= _used_keys()


@pytest.mark.parametrize("lang", ["ja", "en"])
def test_unknown_language(lang: str) -> None:
    with pytest.raises(ValueError):
        load_catalog(lang + "x")
