"""ジョブとサービスを手元で手動起動する（Lambda のイベントを組み立てて handler を呼ぶ）。

    dailysales-invoke job [--date YYYY-MM-DD | --time ISO8601]
    dailysales-invoke service METHOD PATH

結果を JSON で標準出力に出す。ジョブが失敗したら、理由を標準エラーに出して終了コード 1。
"""

import argparse
import json
import sys
from datetime import UTC, datetime
from typing import Any

from dailysales import job, service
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

    if args.target == "job":
        time = args.time or datetime.now(UTC).strftime("%Y-%m-%dT%H:%M:%SZ")
        try:
            result = job.handler(scheduled_event(time, args.date))
        except SalesError as e:
            print(f"ジョブが失敗しました: {e}", file=sys.stderr)
            return 1
    else:
        result = service.handler(url_event(args.method, args.path))
    print(json.dumps(result, ensure_ascii=False, sort_keys=True))
    return 0


if __name__ == "__main__":
    sys.exit(main())
