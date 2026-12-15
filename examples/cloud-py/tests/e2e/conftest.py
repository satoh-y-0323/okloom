"""E2E の準備：AWS のエミュレーター（moto のサーバー）を別のプロセスで起動し、テストごとに空にする。

本番の AWS には触れない。子のプロセスに渡す環境から AWS の認証情報と設定ファイルの場所を取り除き、
接続先（AWS_ENDPOINT_URL）をエミュレーターに向け、偽の認証情報を入れる。
"""

import json
import os
import re
import socket
import subprocess
import sys
import time
import urllib.error
import urllib.request
from collections.abc import Iterator
from pathlib import Path
from typing import Any

import boto3
import pytest

BUCKET = "sales"
TABLE = "daily-summaries"
REGION = "ap-northeast-1"
EVIDENCE = Path(__file__).resolve().parents[2] / "e2e-results" / "state"
# 起動が止まったときに抜け出すための上限（起動の合否は、応答が返るか・プロセスが終わるかで決める）
START_LIMIT_SECONDS = 60


def free_port() -> int:
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return int(s.getsockname()[1])


@pytest.fixture(scope="session")
def emulator(tmp_path_factory: pytest.TempPathFactory) -> Iterator[str]:
    port = free_port()
    log = tmp_path_factory.mktemp("moto") / "server.log"
    with log.open("wb") as out:
        process = subprocess.Popen(
            [sys.executable, "-m", "moto.server", "-H", "127.0.0.1", "-p", str(port)],
            stdout=out,
            stderr=subprocess.STDOUT,
        )
    endpoint = f"http://127.0.0.1:{port}"
    deadline = time.monotonic() + START_LIMIT_SECONDS
    try:
        while True:
            if process.poll() is not None:
                pytest.fail(f"moto のサーバーが終わりました:\n{log.read_text(errors='replace')}")
            try:
                with urllib.request.urlopen(f"{endpoint}/moto-api/data.json", timeout=5):
                    break
            except urllib.error.URLError, ConnectionError:
                if time.monotonic() > deadline:
                    pytest.fail(
                        f"moto のサーバーが応答しません:\n{log.read_text(errors='replace')}"
                    )
                time.sleep(0.1)
        yield endpoint
    finally:
        process.terminate()
        process.wait(timeout=30)


@pytest.fixture
def aws_env(emulator: str, tmp_path: Path) -> dict[str, str]:
    """子のプロセスに渡す環境。AWS の本物の認証情報と設定ファイルを使わせない。"""
    env = {k: v for k, v in os.environ.items() if not k.upper().startswith("AWS_")}
    env.update(
        AWS_ENDPOINT_URL=emulator,
        AWS_ACCESS_KEY_ID="testing",
        AWS_SECRET_ACCESS_KEY="testing",
        AWS_DEFAULT_REGION=REGION,
        AWS_CONFIG_FILE=str(tmp_path / "no-aws-config"),
        AWS_SHARED_CREDENTIALS_FILE=str(tmp_path / "no-aws-credentials"),
        SALES_BUCKET=BUCKET,
        SUMMARY_TABLE=TABLE,
        PYTHONUTF8="1",
    )
    return env


class Cloud:
    """テストからエミュレーターの資源を作り、中身を読む。"""

    def __init__(self, env: dict[str, str]) -> None:
        session = boto3.session.Session(
            aws_access_key_id=env["AWS_ACCESS_KEY_ID"],
            aws_secret_access_key=env["AWS_SECRET_ACCESS_KEY"],
            region_name=REGION,
        )
        self.s3 = session.client("s3", endpoint_url=env["AWS_ENDPOINT_URL"])
        self.dynamodb = session.client("dynamodb", endpoint_url=env["AWS_ENDPOINT_URL"])

    def put_csv(self, key: str, text: str) -> None:
        self.s3.put_object(Bucket=BUCKET, Key=key, Body=text.encode("utf-8"))

    def summaries(self) -> list[dict[str, str]]:
        items = self.dynamodb.scan(TableName=TABLE)["Items"]
        rows = [
            {
                "date": i["date"]["S"],
                "store": i["store"]["S"],
                "total": i["total"]["N"],
                "count": i["count"]["N"],
            }
            for i in items
        ]
        return sorted(rows, key=lambda r: (r["date"], r["store"]))

    def objects(self) -> list[str]:
        return sorted(o["Key"] for o in self.s3.list_objects_v2(Bucket=BUCKET).get("Contents", []))


@pytest.fixture
def cloud(
    emulator: str, aws_env: dict[str, str], request: pytest.FixtureRequest
) -> Iterator[Cloud]:
    urllib.request.urlopen(urllib.request.Request(f"{emulator}/moto-api/reset", method="POST"))
    c = Cloud(aws_env)
    c.s3.create_bucket(Bucket=BUCKET, CreateBucketConfiguration={"LocationConstraint": REGION})
    c.dynamodb.create_table(
        TableName=TABLE,
        KeySchema=[
            {"AttributeName": "date", "KeyType": "HASH"},
            {"AttributeName": "store", "KeyType": "RANGE"},
        ],
        AttributeDefinitions=[
            {"AttributeName": "date", "AttributeType": "S"},
            {"AttributeName": "store", "AttributeType": "S"},
        ],
        BillingMode="PAY_PER_REQUEST",
    )
    yield c
    # 証拠：テストの後のエミュレーターの状態（S3 のキーと DynamoDB の行）
    EVIDENCE.mkdir(parents=True, exist_ok=True)
    name = re.sub(r"[^\w.-]+", "_", request.node.name)
    state = {"test": request.node.nodeid, "s3": c.objects(), "dynamodb": c.summaries()}
    (EVIDENCE / f"{name}.json").write_text(
        json.dumps(state, ensure_ascii=False, indent=2) + "\n", encoding="utf-8"
    )


class Invoker:
    """手動起動のコマンドを別のプロセスで動かす（Lambda のイベントを組み立てて handler を呼ぶ）。"""

    def __init__(self, env: dict[str, str]) -> None:
        self.env = env

    def run(self, *args: str) -> subprocess.CompletedProcess[str]:
        return subprocess.run(
            [sys.executable, "-m", "dailysales.invoke", *args],
            env=self.env,
            capture_output=True,
            text=True,
            encoding="utf-8",
            timeout=120,
            check=False,
        )

    def ok(self, *args: str) -> Any:
        result = self.run(*args)
        assert result.returncode == 0, result.stderr
        return json.loads(result.stdout)


@pytest.fixture
def invoke(aws_env: dict[str, str]) -> Invoker:
    return Invoker(aws_env)
