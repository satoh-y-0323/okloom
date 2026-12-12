"""今日の日付。

日付を使う処理は、datetime.date.today() を直接呼ばず、Context.today を使う。
環境変数 SHELF_TODAY（YYYY-MM-DD）で今日を固定できる（E2E とサンプルの再現のため）。
"""

from collections.abc import Mapping
from datetime import date

from shelf.errors import ConfigError

TODAY_ENV = "SHELF_TODAY"


def today(env: Mapping[str, str]) -> date:
    raw = env.get(TODAY_ENV)
    if raw is None or raw == "":
        return date.today()
    try:
        return date.fromisoformat(raw)
    except ValueError:
        raise ConfigError("config.invalid_env", name=TODAY_ENV, value=raw) from None


def parse_date(raw: str) -> date:
    return date.fromisoformat(raw)
