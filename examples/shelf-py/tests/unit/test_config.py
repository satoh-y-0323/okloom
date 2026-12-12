from pathlib import Path

import pytest

from shelf.config import DEFAULTS, load_config
from shelf.errors import ConfigError


def test_defaults(tmp_path: Path) -> None:
    config = load_config(tmp_path, {})
    assert config.db == tmp_path / "shelf.db"
    assert (config.lang, config.loan_days, config.max_loans_per_member) == ("ja", 14, 5)


def test_file_then_env_then_arguments(tmp_path: Path) -> None:
    (tmp_path / "shelf.toml").write_text(
        'db = "lib.db"\nlang = "en"\n[loans]\ndays = 7\nmax_per_member = 2\n', encoding="utf-8"
    )
    config = load_config(tmp_path, {})
    assert (config.db, config.lang, config.loan_days, config.max_loans_per_member) == (
        tmp_path / "lib.db",
        "en",
        7,
        2,
    )
    config = load_config(tmp_path, {"SHELF_DB": "env.db", "SHELF_LANG": "ja"})
    assert (config.db, config.lang) == (tmp_path / "env.db", "ja")
    config = load_config(tmp_path, {"SHELF_LANG": "ja"}, db=Path("arg.db"), lang="en")
    assert (config.db, config.lang) == (tmp_path / "arg.db", "en")


def test_config_env_points_to_another_file(tmp_path: Path) -> None:
    (tmp_path / "other.toml").write_text("[loans]\ndays = 21\n", encoding="utf-8")
    assert load_config(tmp_path, {"SHELF_CONFIG": "other.toml"}).loan_days == 21
    with pytest.raises(ConfigError) as error:
        load_config(tmp_path, {"SHELF_CONFIG": "missing.toml"})
    assert error.value.key == "config.missing_file"


@pytest.mark.parametrize(
    ("text", "key", "name"),
    [
        ("colour = 1\n", "config.unknown_key", "colour"),
        ("[loans]\nweeks = 2\n", "config.unknown_key", "loans.weeks"),
        ('[loans]\ndays = "7"\n', "config.invalid_value", "loans.days"),
        ("[loans]\ndays = true\n", "config.invalid_value", "loans.days"),
        ("[loans]\ndays = 0\n", "config.invalid_value", "loans.days"),
        ('lang = "fr"\n', "config.invalid_value", "lang"),
        ("loans = 3\n", "config.invalid_value", "loans"),
    ],
)
def test_invalid_files(tmp_path: Path, text: str, key: str, name: str) -> None:
    (tmp_path / "shelf.toml").write_text(text, encoding="utf-8")
    with pytest.raises(ConfigError) as error:
        load_config(tmp_path, {})
    assert error.value.key == key
    assert error.value.params["key"] == name


def test_broken_toml(tmp_path: Path) -> None:
    (tmp_path / "shelf.toml").write_text("[loans\n", encoding="utf-8")
    with pytest.raises(ConfigError) as error:
        load_config(tmp_path, {})
    assert error.value.key == "config.invalid_file"


def test_invalid_lang_env(tmp_path: Path) -> None:
    with pytest.raises(ConfigError):
        load_config(tmp_path, {"SHELF_LANG": "fr"})


def test_defaults_are_valid() -> None:
    assert DEFAULTS.loan_days > 0
