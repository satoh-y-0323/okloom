"""日次の集計ジョブ（EventBridge のスケジュールで毎日起動する Lambda）。

前の日（イベントの time の日付の前日。detail.date があればその日）の
`s3://<SALES_BUCKET>/sales/<日付>/*.csv` を読み、店舗ごとの合計と件数を
DynamoDB の `<SUMMARY_TABLE>`（キーは date と store）に書く。

- 同じ日をもう一度集計すると、その日の行をまるごと置き換える（冪等。消えた店舗の行は消す）
- CSV に誤りがあれば、何も書かずに失敗する（途中まで書いた状態を残さない）
"""

from datetime import date, datetime, timedelta
from typing import Any

import boto3

from dailysales import settings
from dailysales.aggregate import parse_sales, summarize


def target_date(event: dict[str, Any]) -> date:
    detail = event.get("detail") or {}
    if isinstance(detail, dict) and detail.get("date"):
        return date.fromisoformat(str(detail["date"]))
    fired = datetime.fromisoformat(str(event["time"]).replace("Z", "+00:00"))
    return fired.date() - timedelta(days=1)


def handler(event: dict[str, Any], context: object = None) -> dict[str, Any]:
    config = settings.load()
    day = target_date(event).isoformat()
    s3 = boto3.client("s3")
    prefix = f"sales/{day}/"
    keys: list[str] = []
    for page in s3.get_paginator("list_objects_v2").paginate(
        Bucket=config.sales_bucket, Prefix=prefix
    ):
        keys.extend(o["Key"] for o in page.get("Contents", []) if o["Key"].endswith(".csv"))
    keys.sort()
    rows = []
    for key in keys:
        body = s3.get_object(Bucket=config.sales_bucket, Key=key)["Body"].read()
        rows.extend(parse_sales(key, body.decode("utf-8")))
    totals = summarize(rows)

    table = boto3.resource("dynamodb").Table(config.summary_table)
    existing = table.query(
        KeyConditionExpression="#d = :d",
        ExpressionAttributeNames={"#d": "date"},
        ExpressionAttributeValues={":d": day},
    )["Items"]
    stores = {t.store for t in totals}
    with table.batch_writer() as batch:
        for item in existing:
            if item["store"] not in stores:
                batch.delete_item(Key={"date": day, "store": item["store"]})
        for t in totals:
            batch.put_item(Item={"date": day, "store": t.store, "total": t.total, "count": t.count})
    return {"date": day, "files": len(keys), "stores": len(totals)}
