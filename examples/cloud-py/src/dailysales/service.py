"""集計を返す HTTP のサービス（Lambda の関数 URL。イベントは payload 2.0 の形）。

- `GET /summaries/<日付>`：その日の店舗ごとの合計と件数。200
- 日付の形が違えば 400、その日の集計がなければ 404、GET 以外は 405、ほかのパスは 404
- エラーは `{"error": {"code": ..., "message": ...}}` の形で返す
"""

import json
import re
from datetime import date
from decimal import Decimal
from typing import Any

import boto3

from dailysales import settings

SUMMARY_PATH = re.compile(r"^/summaries/([^/]+)$")


def respond(status: int, body: dict[str, Any]) -> dict[str, Any]:
    return {
        "statusCode": status,
        "headers": {"content-type": "application/json; charset=utf-8"},
        "body": json.dumps(body, ensure_ascii=False),
    }


def error(status: int, code: str, message: str) -> dict[str, Any]:
    return respond(status, {"error": {"code": code, "message": message}})


def handler(event: dict[str, Any], context: object = None) -> dict[str, Any]:
    path = str(event.get("rawPath", "/"))
    method = str(event.get("requestContext", {}).get("http", {}).get("method", "GET")).upper()
    match = SUMMARY_PATH.match(path)
    if match is None:
        return error(404, "not_found", f"{path} はありません")
    if method != "GET":
        return error(405, "method_not_allowed", f"{method} は使えません")
    try:
        day = date.fromisoformat(match.group(1)).isoformat()
    except ValueError:
        return error(400, "invalid_date", "日付は YYYY-MM-DD の形で指定してください")

    config = settings.load()
    table = boto3.resource("dynamodb").Table(config.summary_table)
    items = table.query(
        KeyConditionExpression="#d = :d",
        ExpressionAttributeNames={"#d": "date"},
        ExpressionAttributeValues={":d": day},
    )["Items"]
    if not items:
        return error(404, "not_found", f"{day} の集計はありません")
    stores = [
        {"store": i["store"], "total": f"{Decimal(i['total']):.2f}", "count": int(i["count"])}
        for i in sorted(items, key=lambda i: str(i["store"]))
    ]
    return respond(200, {"date": day, "stores": stores})
