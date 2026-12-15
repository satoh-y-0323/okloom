"""ジョブとサービスの E2E。エミュレーターの上で手動起動し、結果と処理後の資源の状態を確かめる。"""

import json
from typing import Any

DAY = "2026-12-01"
FIRED = "2026-12-02T00:05:00Z"


def response(invoke: Any, path: str, method: str = "GET") -> tuple[int, Any]:
    r = invoke.ok("service", method, path)
    return r["statusCode"], json.loads(r["body"])


def test_scheduled_run_aggregates_previous_day(cloud: Any, invoke: Any) -> None:
    cloud.put_csv(f"sales/{DAY}/tokyo.csv", "store,amount\n東京,1000\n東京,510.5\n")
    cloud.put_csv(f"sales/{DAY}/osaka.csv", "\ufeffstore,amount\r\n大阪,1750\r\n")
    cloud.put_csv("sales/2026-12-02/tokyo.csv", "store,amount\n東京,9999\n")
    cloud.put_csv(f"sales/{DAY}/readme.txt", "CSV だけを読む")

    assert invoke.ok("job", "--time", FIRED) == {"date": DAY, "files": 2, "stores": 2}
    assert cloud.summaries() == [
        {"date": DAY, "store": "大阪", "total": "1750.00", "count": "1"},
        {"date": DAY, "store": "東京", "total": "1510.50", "count": "2"},
    ]
    # 入力を書き換えない
    assert cloud.objects() == [
        "sales/2026-12-01/osaka.csv",
        "sales/2026-12-01/readme.txt",
        "sales/2026-12-01/tokyo.csv",
        "sales/2026-12-02/tokyo.csv",
    ]


def test_rerun_is_idempotent_and_replaces_the_day(cloud: Any, invoke: Any) -> None:
    cloud.put_csv(f"sales/{DAY}/a.csv", "store,amount\n東京,100\n札幌,40\n")
    invoke.ok("job", "--date", DAY)
    first = cloud.summaries()
    invoke.ok("job", "--date", DAY)
    assert cloud.summaries() == first

    # 店舗が消えた入力で集計し直すと、その日の行をまるごと置き換える
    cloud.s3.delete_object(Bucket="sales", Key=f"sales/{DAY}/a.csv")
    cloud.put_csv(f"sales/{DAY}/b.csv", "store,amount\n東京,30\n")
    invoke.ok("job", "--date", DAY)
    assert cloud.summaries() == [{"date": DAY, "store": "東京", "total": "30.00", "count": "1"}]


def test_bad_row_fails_without_writing(cloud: Any, invoke: Any) -> None:
    cloud.put_csv(f"sales/{DAY}/a.csv", "store,amount\n東京,100\n")
    cloud.put_csv(f"sales/{DAY}/b.csv", "store,amount\n大阪,abc\n")
    result = invoke.run("job", "--date", DAY)
    assert result.returncode == 1
    assert "sales/2026-12-01/b.csv の 2 行目: amount 'abc' は数値ではありません" in result.stderr
    assert result.stdout == ""
    assert cloud.summaries() == []

    # 直した後の再実行で集計できる
    cloud.put_csv(f"sales/{DAY}/b.csv", "store,amount\n大阪,5\n")
    assert invoke.ok("job", "--date", DAY)["stores"] == 2


def test_day_without_files(cloud: Any, invoke: Any) -> None:
    assert invoke.ok("job", "--date", DAY) == {"date": DAY, "files": 0, "stores": 0}
    assert cloud.summaries() == []


def test_service_returns_summary(cloud: Any, invoke: Any) -> None:
    cloud.put_csv(f"sales/{DAY}/a.csv", "store,amount\n東京,1000\n大阪,0.5\n東京,1\n")
    invoke.ok("job", "--date", DAY)
    status, body = response(invoke, f"/summaries/{DAY}")
    assert status == 200
    assert body == {
        "date": DAY,
        "stores": [
            {"store": "大阪", "total": "0.50", "count": 1},
            {"store": "東京", "total": "1001.00", "count": 2},
        ],
    }
    r = invoke.ok("service", "GET", f"/summaries/{DAY}")
    assert r["headers"]["content-type"] == "application/json; charset=utf-8"


def test_service_errors(cloud: Any, invoke: Any) -> None:
    assert response(invoke, "/summaries/2026-11-30") == (
        404,
        {"error": {"code": "not_found", "message": "2026-11-30 の集計はありません"}},
    )
    assert response(invoke, "/summaries/2026-13-01")[0] == 400
    assert response(invoke, f"/summaries/{DAY}", "DELETE")[0] == 405
    # エラーの問い合わせで状態を変えない
    assert cloud.summaries() == []
