"""設定の読み込み。

優先順位は、既定値 < 設定ファイル < 環境変数 < コマンドラインの引数。
設定ファイルは、カレントディレクトリの shelf.toml（環境変数 SHELF_CONFIG で場所を変えられる）。
知らないキーや型の違う値は ConfigError にする（打ち間違いに気づけるように）。
設定を足すときは、Config・DEFAULTS・_SCHEMA・README の設定の表を一緒に直す。
"""

import tomllib
from collections.abc import Mapping
from dataclasses import dataclass, replace
from pathlib import Path

from shelf.errors import ConfigError

CONFIG_ENV = "SHELF_CONFIG"
DB_ENV = "SHELF_DB"
LANG_ENV = "SHELF_LANG"
CONFIG_FILE = "shelf.toml"
LANGS = ("ja", "en")


@dataclass(frozen=True)
class Config:
    db: Path
    lang: str
    loan_days: int
    max_loans_per_member: int


DEFAULTS = Config(db=Path("shelf.db"), lang="ja", loan_days=14, max_loans_per_member=5)

# 設定ファイルの形：表の名前 → キー → 型。表の名前が "" のものは一番上に書く
_SCHEMA: dict[str, dict[str, type]] = {
    "": {"db": str, "lang": str},
    "loans": {"days": int, "max_per_member": int},
}


def _check_types(data: Mapping[str, object], source: str) -> None:
    for key, value in data.items():
        if key in _SCHEMA and key != "":
            if not isinstance(value, dict):
                raise ConfigError("config.invalid_value", source=source, key=key)
            for sub_key, sub_value in value.items():
                expected = _SCHEMA[key].get(sub_key)
                name = f"{key}.{sub_key}"
                if expected is None:
                    raise ConfigError("config.unknown_key", source=source, key=name)
                # bool は int の仲間なので、明示して外す
                if not isinstance(sub_value, expected) or isinstance(sub_value, bool):
                    raise ConfigError("config.invalid_value", source=source, key=name)
            continue
        expected = _SCHEMA[""].get(key)
        if expected is None:
            raise ConfigError("config.unknown_key", source=source, key=key)
        if not isinstance(value, expected):
            raise ConfigError("config.invalid_value", source=source, key=key)


def _display(path: Path, cwd: Path) -> str:
    """誤りに出すパス。カレントディレクトリの下なら相対パスにする"""
    try:
        return path.relative_to(cwd).as_posix()
    except ValueError:
        return path.as_posix()


def _from_file(config: Config, path: Path, source: str) -> Config:
    try:
        with path.open("rb") as file:
            data = tomllib.load(file)
    except tomllib.TOMLDecodeError:
        raise ConfigError("config.invalid_file", source=source) from None
    _check_types(data, source)
    loans = data.get("loans", {})
    assert isinstance(loans, dict)
    return Config(
        db=Path(str(data.get("db", config.db))),
        lang=str(data.get("lang", config.lang)),
        loan_days=int(loans.get("days", config.loan_days)),
        max_loans_per_member=int(loans.get("max_per_member", config.max_loans_per_member)),
    )


def _validate(config: Config, source: str) -> Config:
    if config.lang not in LANGS:
        raise ConfigError("config.invalid_value", source=source, key="lang")
    if config.loan_days < 1:
        raise ConfigError("config.invalid_value", source=source, key="loans.days")
    if config.max_loans_per_member < 1:
        raise ConfigError("config.invalid_value", source=source, key="loans.max_per_member")
    return config


def load_config(
    cwd: Path,
    env: Mapping[str, str],
    *,
    db: Path | None = None,
    lang: str | None = None,
) -> Config:
    """設定を読む。db と lang はコマンドラインの引数（指定がなければ None）"""
    config = DEFAULTS
    explicit = env.get(CONFIG_ENV)
    path = Path(explicit) if explicit else cwd / CONFIG_FILE
    if not path.is_absolute():
        path = cwd / path
    source = _display(path, cwd)
    if path.exists():
        config = _validate(_from_file(config, path, source), source)
    elif explicit:
        raise ConfigError("config.missing_file", source=source)

    if env.get(DB_ENV):
        config = replace(config, db=Path(env[DB_ENV]))
    if env.get(LANG_ENV):
        config = _validate(replace(config, lang=env[LANG_ENV]), LANG_ENV)
    if db is not None:
        config = replace(config, db=db)
    if lang is not None:
        config = replace(config, lang=lang)
    if not config.db.is_absolute():
        config = replace(config, db=cwd / config.db)
    return config
