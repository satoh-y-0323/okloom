"""ジョブとサービスを手元で手動起動する（Lambda のイベントを組み立てて handler を呼ぶ）。

    dailysales-invoke job [--date YYYY-MM-DD | --time ISO8601]
    dailysales-invoke service METHOD PATH

結果を JSON で標準出力に出す。失敗したら、決まった短い文を標準エラーに出して終了コード 1。

- ジョブの入力の誤り：「ジョブが失敗しました: <ファイルと行と理由>」
- 設定の環境変数がない：「設定がありません: <理由>」
- AWS（手元ではエミュレーター）に接続できない・認証できない・資源がない：
  「AWS を呼べません: <エラーの種類>」
  （接続先やパスは文に入れない。どの OS・版でも同じ文になるように）
"""

import argparse
import json
import sys
from datetime import UTC, datetime
from typing import Any

from botocore.exceptions import BotoCoreError, ClientError

from dailysales import job, service, settings
from dailysales.aggregate import SalesError


def scheduled_event(time: str, day: str | None) -> dict[str, Any]:
    return {
        "version": "0",
        "source": "aws.events",
        "detail-type": "Scheduled Event",
        "time": time,
        "detail": {"date": day} if day else {},
    }


def url_event(method: str, path: str) -> dict[str, Any]:
    return {
        "version": "2.0",
        "rawPath": path,
        "requestContext": {"http": {"method": method.upper(), "path": path}},
    }


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(prog="dailysales-invoke")
    sub = parser.add_subparsers(dest="target", required=True)
    job_parser = sub.add_parser("job", help="日次の集計ジョブを起動する")
    job_parser.add_argument("--date", help="集計する日（YYYY-MM-DD）。既定は --time の前日")
    job_parser.add_argument(
        "--time", help="スケジュールが起動した時刻（ISO 8601）。既定はいまの時刻（UTC）"
    )
    service_parser = sub.add_parser("service", help="サービスに 1 つのリクエストを送る")
    service_parser.add_argument("method")
    service_parser.add_argument("path")
    args = parser.parse_args(argv)

    try:
        if args.target == "job":
            time = args.time or datetime.now(UTC).strftime("%Y-%m-%dT%H:%M:%SZ")
            result = job.handler(scheduled_event(time, args.date))
        else:
            result = service.handler(url_event(args.method, args.path))
    except SalesError as e:
        print(f"ジョブが失敗しました: {e}", file=sys.stderr)
        return 1
    except settings.SettingsError as e:
        print(f"設定がありません: {e}", file=sys.stderr)
        return 1
    except ClientError as e:
        code = e.response.get("Error", {}).get("Code", "ClientError")
        print(f"AWS を呼べません: {code}", file=sys.stderr)
        return 1
    except BotoCoreError as e:
        print(f"AWS を呼べません: {type(e).__name__}", file=sys.stderr)
        return 1
    print(json.dumps(result, ensure_ascii=False, sort_keys=True))
    return 0


if __name__ == "__main__":
    sys.exit(main())
