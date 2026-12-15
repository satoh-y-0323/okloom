"""Lambda の環境変数から読む設定。AWS の接続先と認証情報は boto3 が環境変数から読む。

手元では AWS_ENDPOINT_URL をエミュレーター（moto のサーバー）に向ける。本番の認証情報は使わない。
"""

import os
from dataclasses import dataclass


class SettingsError(RuntimeError):
    """設定の環境変数がない。"""


@dataclass(frozen=True)
class Settings:
    sales_bucket: str
    summary_table: str


def load() -> Settings:
    missing = [n for n in ("SALES_BUCKET", "SUMMARY_TABLE") if not os.environ.get(n)]
    if missing:
        raise SettingsError(f"環境変数 {', '.join(missing)} がありません")
    return Settings(
        sales_bucket=os.environ["SALES_BUCKET"], summary_table=os.environ["SUMMARY_TABLE"]
    )
