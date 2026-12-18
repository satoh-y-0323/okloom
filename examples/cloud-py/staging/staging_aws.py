"""Okloom のステージングへのデプロイの段（設定の `staging`）で動かす、本物の AWS の一時環境の操作。

    python staging/staging_aws.py identity            # アカウント ID を出す（身元の確かめ）
    python staging/staging_aws.py deploy              # 一時環境を作る
    python staging/staging_aws.py verify              # 一時環境で起動を確かめ、証拠を書く
    python staging/staging_aws.py cleanup             # 一時環境を消し、残りがないことを確かめる
    python staging/staging_aws.py remaining [--name N] [--tagged]   # 残りを数える
    python staging/staging_aws.py regions [--region R ...]   # 使えるリージョン（読むだけ）

一時環境の名前は Okloom が渡す `OKLOOM_STAGING_NAME`（`--name` で差し替えられる）。証拠の置き場所は
`OKLOOM_STAGING_EVIDENCE`。認証情報とリージョンは、Okloom が別名から写した `AWS_ACCESS_KEY_ID`・
`AWS_SECRET_ACCESS_KEY`・`AWS_DEFAULT_REGION` を boto3 が読む。

一時環境に作るもの（どれも名前が `<名前>` で始まり、タグ `okloom-staging=<名前>` が付く）：
- コードの置き場所のバケット `<名前>-code-<アカウントから決まる 8 文字>`
  （スタックの外。片付けで消す）
- CloudFormation のスタック `<名前>`（`template.yaml`。SAM の変換はクラウドの側でする）。
  毎日のスケジュールは止め、ロールには権限の境界 `okloom-staging-boundary` を付ける
- Lambda が自動で作るロググループ `/aws/lambda/<名前>-…`（スタックの外。片付けで消す）

出力には、アカウント ID・URL・ARN を出さない（実行記録に残るため）。
"""

import argparse
import hashlib
import io
import json
import os
import re
import sys
import time
import urllib.error
import urllib.request
import zipfile
from collections.abc import Callable, Iterable, MutableMapping
from dataclasses import dataclass
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

import boto3
from botocore.auth import SigV4Auth
from botocore.awsrequest import AWSRequest
from botocore.exceptions import BotoCoreError, ClientError, WaiterError

PROJECT = Path(__file__).resolve().parents[1]
TAG_KEY = "okloom-staging"
NAME_ENV = "OKLOOM_STAGING_NAME"
EVIDENCE_ENV = "OKLOOM_STAGING_EVIDENCE"
# Okloom の一時環境の名前（okloom-<実行 ID>-<回>。英小文字と数字とハイフン、40 文字まで）
NAME_PATTERN = re.compile(r"^[a-z][a-z0-9-]{0,39}$")
ARN = re.compile(r"arn:aws[a-zA-Z-]*:[^\s\"',]*")
ACCOUNT_ID = re.compile(r"(?<!\d)\d{12}(?!\d)")
CODE_URI = "CodeUri: src/"
CODE_KEY = "code.zip"
# ロールに付ける権限の境界の方針（中身は staging/boundary-policy.json。利用者がアカウントに作る）。
# デプロイ用の IAM ユーザーは、この境界を付けたロールしか作れない（staging/iam-policy.json）
BOUNDARY_POLICY = "okloom-staging-boundary"
# 確かめに使う日と入力（集計の結果も決まる）
VERIFY_DAY = "2026-12-01"
VERIFY_FILES = {
    f"sales/{VERIFY_DAY}/a.csv": "store,amount\n東京,100\n大阪,50.5\n",
    f"sales/{VERIFY_DAY}/b.csv": "store,amount\n東京,0.25\n",
}
VERIFY_STORES = [
    {"store": "大阪", "total": "50.50", "count": 1},
    {"store": "東京", "total": "100.25", "count": 2},
]
# 関数 URL が作られた直後に権限が行き渡るまで 403 を返すことがある。状態（403 でない応答）が
# 返るまで待つ。止まったときに抜け出すための上限
URL_READY_ATTEMPTS = 12
# スタックの作成と削除を待つ上限（Okloom の段の上限の内側に収める）
STACK_WAIT = {"Delay": 10, "MaxAttempts": 150}


class StagingError(RuntimeError):
    """一時環境の操作の失敗。決まった短い文で示す。"""


def staging_name(value: str | None) -> str:
    if not value:
        raise StagingError(f"一時環境の名前がありません（{NAME_ENV} か --name で渡してください）")
    if not NAME_PATTERN.match(value):
        raise StagingError(
            "一時環境の名前は、英小文字で始まる英小文字と数字とハイフンの 40 文字までにしてください"
        )
    return value


def scrub(text: str) -> str:
    """文の中の ARN とアカウント ID（12 桁の数）を伏せる。"""
    return ACCOUNT_ID.sub("<アカウント>", ARN.sub("<ARN>", text))


def code_bucket(name: str, account: str) -> str:
    """コードの置き場所のバケットの名前。バケットの名前は世界で一意なので、アカウントから決まる文字を足す。"""
    suffix = hashlib.sha256(account.encode()).hexdigest()[:8]
    return f"{name}-code-{suffix}"


def boundary_arn(account: str) -> str:
    """権限の境界の方針の ARN。

    アカウント ID を含むので、リポジトリにも出力にも書かず、デプロイのときに組み立てる。
    """
    return f"arn:aws:iam::{account}:policy/{BOUNDARY_POLICY}"


def stack_parameters(account: str) -> list[dict[str, str]]:
    """一時環境のスタックの引数：毎日のスケジュールを止め、ロールに権限の境界を付ける。"""
    return [
        {"ParameterKey": "ScheduleState", "ParameterValue": "DISABLED"},
        {"ParameterKey": "PermissionsBoundary", "ParameterValue": boundary_arn(account)},
    ]


def render_template(text: str, bucket: str, key: str) -> str:
    """`template.yaml` のコードの場所（手元の src/）を、置き場所のバケットの zip に差し替える。"""
    if text.count(CODE_URI) != 1:
        raise StagingError(f"template.yaml の「{CODE_URI}」がちょうど 1 つではありません")
    return text.replace(CODE_URI, f"CodeUri: s3://{bucket}/{key}")


def package_code(src: Path) -> bytes:
    """Lambda に置くコード（src の下の .py）を zip にする。

    順番と時刻を決めて、同じ中身なら同じ zip にする。
    """
    buffer = io.BytesIO()
    with zipfile.ZipFile(buffer, "w", zipfile.ZIP_DEFLATED) as archive:
        for path in sorted(src.rglob("*.py")):
            if "__pycache__" in path.parts:
                continue
            info = zipfile.ZipInfo(path.relative_to(src).as_posix(), (2026, 1, 1, 0, 0, 0))
            info.external_attr = 0o644 << 16
            archive.writestr(info, path.read_bytes(), zipfile.ZIP_DEFLATED)
    return buffer.getvalue()


def tags(name: str) -> list[dict[str, str]]:
    return [{"Key": TAG_KEY, "Value": name}]


# ---- 身元 ----


def identity() -> str:
    """認証情報のアカウント ID。Okloom が設定の `staging.identity.expect` と照らし合わせる。

    Okloom は身元のコマンドの標準出力を実行記録にも PR にも書かない（docs/decisions.md「#311」）。
    期待する ID は、非公開のリポジトリの設定にだけ書く（「#315」）。
    """
    return account_id()


# ---- デプロイ ----


def account_id() -> str:
    return str(boto3.client("sts").get_caller_identity()["Account"])


def ensure_bucket(s3: Any, bucket: str, name: str) -> None:
    region = s3.meta.region_name
    params: dict[str, Any] = {"Bucket": bucket}
    if region != "us-east-1":
        params["CreateBucketConfiguration"] = {"LocationConstraint": region}
    try:
        s3.create_bucket(**params)
    except ClientError as e:
        if e.response.get("Error", {}).get("Code") != "BucketAlreadyOwnedByYou":
            raise
    s3.put_bucket_tagging(Bucket=bucket, Tagging={"TagSet": tags(name)})


def failure_reasons(cloudformation: Any, name: str) -> list[str]:
    """スタックの出来事のうち、失敗したものの論理 ID と理由。

    物理 ID は出さず、理由の中の ARN とアカウント ID も伏せる。
    """
    reasons: list[str] = []
    for page in cloudformation.get_paginator("describe_stack_events").paginate(StackName=name):
        for event in page["StackEvents"]:
            if str(event.get("ResourceStatus", "")).endswith("_FAILED"):
                reasons.append(
                    f"{event.get('LogicalResourceId')}: "
                    + scrub(str(event.get("ResourceStatusReason", "")))
                )
    return list(reversed(reasons))


def deploy(name: str) -> None:
    account = account_id()
    bucket = code_bucket(name, account)
    s3 = boto3.client("s3")
    ensure_bucket(s3, bucket, name)
    s3.put_object(Bucket=bucket, Key=CODE_KEY, Body=package_code(PROJECT / "src"))
    print(f"コードを置き場所のバケットに置きました（{CODE_KEY}）")
    template = render_template(
        (PROJECT / "template.yaml").read_text(encoding="utf-8"), bucket, CODE_KEY
    )
    cloudformation = boto3.client("cloudformation")
    cloudformation.create_stack(
        StackName=name,
        TemplateBody=template,
        Parameters=stack_parameters(account),
        Capabilities=["CAPABILITY_IAM", "CAPABILITY_AUTO_EXPAND"],
        Tags=tags(name),
    )
    try:
        cloudformation.get_waiter("stack_create_complete").wait(
            StackName=name, WaiterConfig=STACK_WAIT
        )
    except WaiterError:
        lines = "\n".join(f"- {r}" for r in failure_reasons(cloudformation, name))
        raise StagingError(f"スタックを作れませんでした:\n{lines}") from None
    print("スタックを作りました")


# ---- 起動の確かめ ----


@dataclass(frozen=True)
class Check:
    name: str
    ok: bool
    detail: str


def stack_resources(name: str) -> dict[str, str]:
    resources = boto3.client("cloudformation").describe_stack_resources(StackName=name)
    return {r["LogicalResourceId"]: r["PhysicalResourceId"] for r in resources["StackResources"]}


def invoke_job(function: str) -> dict[str, Any]:
    from dailysales.invoke import scheduled_event

    response = boto3.client("lambda").invoke(
        FunctionName=function,
        Payload=json.dumps(scheduled_event("2026-12-02T00:05:00Z", VERIFY_DAY)).encode(),
    )
    payload = json.loads(response["Payload"].read() or b"null")
    if response.get("FunctionError"):
        raise StagingError(f"ジョブが失敗しました: {payload.get('errorType', 'Unknown')}")
    return dict(payload)


def signed_get(url: str) -> tuple[int, str]:
    """関数 URL（認証は AWS_IAM）に、段の認証情報で署名した GET を送る。"""
    session = boto3.Session()
    credentials = session.get_credentials()
    if credentials is None:
        raise StagingError("認証情報がありません")
    request = AWSRequest(method="GET", url=url)
    SigV4Auth(credentials.get_frozen_credentials(), "lambda", session.region_name).add_auth(request)
    prepared = urllib.request.Request(url, method="GET", headers=dict(request.headers.items()))
    try:
        with urllib.request.urlopen(prepared, timeout=30) as response:
            return int(response.status), response.read().decode("utf-8")
    except urllib.error.HTTPError as e:
        return int(e.code), e.read().decode("utf-8", errors="replace")


def har_entry(path: str, status: int, body: str, started: str) -> dict[str, Any]:
    """HAR の 1 件。本物の URL は実行記録にも残さず、決まった名前の場所に置き換える。"""
    return {
        "startedDateTime": started,
        "time": 0,
        "request": {
            "method": "GET",
            "url": f"https://function-url.invalid{path}",
            "httpVersion": "HTTP/1.1",
            "headers": [],
            "queryString": [],
            "cookies": [],
            "headersSize": -1,
            "bodySize": 0,
        },
        "response": {
            "status": status,
            "statusText": "",
            "httpVersion": "HTTP/1.1",
            "headers": [],
            "cookies": [],
            "content": {"size": len(body), "mimeType": "application/json", "text": body},
            "redirectURL": "",
            "headersSize": -1,
            "bodySize": len(body),
        },
        "cache": {},
        "timings": {"send": 0, "wait": 0, "receive": 0},
    }


def har(entries: list[dict[str, Any]]) -> dict[str, Any]:
    return {
        "log": {
            "version": "1.2",
            "creator": {"name": "dailysales staging verify", "version": "1"},
            "entries": entries,
        }
    }


def get_when_ready(url: str, path: str, sleep: Callable[[float], None]) -> tuple[int, str]:
    for attempt in range(URL_READY_ATTEMPTS):
        status, body = signed_get(url.rstrip("/") + path)
        if status != 403:
            return status, body
        sleep(min(2**attempt, 15))
    return status, body


def contains(actual: Any, expected: Any) -> bool:
    """actual が expected の項目をすべて期待どおりの値で持つか。

    辞書は expected の鍵だけを比べ、項目が増えていても通す（機能を足しても既存の振る舞いを
    保っていれば合格にする）。並びは数と順を含めて要素ごとに比べる。ほかは値が等しいか。
    """
    if isinstance(expected, dict):
        return isinstance(actual, dict) and all(
            key in actual and contains(actual[key], value) for key, value in expected.items()
        )
    if isinstance(expected, list):
        return (
            isinstance(actual, list)
            and len(actual) == len(expected)
            and all(contains(a, e) for a, e in zip(actual, expected, strict=True))
        )
    return bool(actual == expected)


def service_checks(
    get: Callable[[str], tuple[int, str]], clock: Callable[[], str]
) -> tuple[list[Check], list[dict[str, Any]]]:
    """サービスに決まったリクエストを送り、状態コードと応答の形を確かめる。"""
    expected = [
        (f"/summaries/{VERIFY_DAY}", 200),
        ("/summaries/not-a-date", 400),
        ("/summaries/2000-01-01", 404),
    ]
    checks: list[Check] = []
    entries: list[dict[str, Any]] = []
    for path, want in expected:
        started = clock()
        status, body = get(path)
        entries.append(har_entry(path, status, body, started))
        ok = status == want
        if ok and want == 200:
            try:
                ok = contains(json.loads(body), {"date": VERIFY_DAY, "stores": VERIFY_STORES})
            except ValueError:
                ok = False
        checks.append(Check(f"GET {path}", ok, f"状態コード {status}（期待 {want}）"))
    return checks, entries


def verify(name: str, evidence: Path) -> list[Check]:
    resources = stack_resources(name)
    s3 = boto3.client("s3")
    for key, text in VERIFY_FILES.items():
        s3.put_object(Bucket=resources["SalesBucket"], Key=key, Body=text.encode("utf-8"))
    checks: list[Check] = []
    result = invoke_job(resources["DailyJob"])
    want = {"date": VERIFY_DAY, "files": len(VERIFY_FILES), "stores": len(VERIFY_STORES)}
    checks.append(Check("ジョブ", contains(result, want), json.dumps(result, ensure_ascii=False)))
    url = boto3.client("lambda").get_function_url_config(FunctionName=resources["SummaryService"])[
        "FunctionUrl"
    ]
    service, entries = service_checks(
        lambda path: get_when_ready(url, path, time.sleep),
        lambda: datetime.now(UTC).isoformat(),
    )
    checks.extend(service)
    evidence.mkdir(parents=True, exist_ok=True)
    (evidence / "service.har").write_text(
        json.dumps(har(entries), ensure_ascii=False, indent=2), encoding="utf-8"
    )
    (evidence / "verify.json").write_text(
        json.dumps([c.__dict__ for c in checks], ensure_ascii=False, indent=2), encoding="utf-8"
    )
    return checks


# ---- 片付けと残りの確かめ ----


def stack_status(cloudformation: Any, name: str) -> str | None:
    try:
        stacks = cloudformation.describe_stacks(StackName=name)["Stacks"]
    except ClientError as e:
        if "does not exist" in str(e.response.get("Error", {}).get("Message", "")):
            return None
        raise
    status = str(stacks[0]["StackStatus"]) if stacks else None
    return None if status == "DELETE_COMPLETE" else status


def empty_bucket(s3: Any, bucket: str) -> None:
    for page in s3.get_paginator("list_object_versions").paginate(Bucket=bucket):
        objects = [
            {"Key": o["Key"], "VersionId": o["VersionId"]}
            for o in page.get("Versions", []) + page.get("DeleteMarkers", [])
        ]
        if objects:
            s3.delete_objects(Bucket=bucket, Delete={"Objects": objects, "Quiet": True})


def delete_bucket(s3: Any, bucket: str) -> None:
    try:
        empty_bucket(s3, bucket)
        s3.delete_bucket(Bucket=bucket)
    except ClientError as e:
        if e.response.get("Error", {}).get("Code") != "NoSuchBucket":
            raise


def log_groups(logs: Any, name: str) -> list[str]:
    groups: list[str] = []
    for page in logs.get_paginator("describe_log_groups").paginate(
        logGroupNamePrefix=f"/aws/lambda/{name}-"
    ):
        groups.extend(g["logGroupName"] for g in page.get("logGroups", []))
    return groups


def buckets(s3: Any, name: str) -> list[str]:
    return [
        b["Name"] for b in s3.list_buckets().get("Buckets", []) if b["Name"].startswith(f"{name}-")
    ]


@dataclass(frozen=True)
class Remaining:
    stack: str | None
    buckets: list[str]
    log_groups: list[str]
    tagged: int | None

    def count(self) -> int:
        return (
            (1 if self.stack else 0) + len(self.buckets) + len(self.log_groups) + (self.tagged or 0)
        )


def tagged_resources(name: str) -> int:
    """タグ `okloom-staging=<名前>` の付いた資源の数。

    タグの API は、消した直後の資源を少しの間返すことがある。
    """
    client = boto3.client("resourcegroupstaggingapi")
    count = 0
    for page in client.get_paginator("get_resources").paginate(
        TagFilters=[{"Key": TAG_KEY, "Values": [name]}]
    ):
        count += len(page.get("ResourceTagMappingList", []))
    return count


def remaining(name: str, tagged: bool) -> Remaining:
    return Remaining(
        stack=stack_status(boto3.client("cloudformation"), name),
        buckets=buckets(boto3.client("s3"), name),
        log_groups=log_groups(boto3.client("logs"), name),
        tagged=tagged_resources(name) if tagged else None,
    )


def cleanup(name: str) -> Remaining:
    """一時環境を消す。途中の 1 つが落ちても残りを続け、最後に残りを数える。"""
    errors: list[str] = []
    s3 = boto3.client("s3")
    cloudformation = boto3.client("cloudformation")

    def attempt(label: str, action: Callable[[], None]) -> None:
        try:
            action()
        except (ClientError, BotoCoreError, WaiterError, StagingError) as e:
            errors.append(f"{label}: {describe_error(e)}")

    def delete_stack() -> None:
        if stack_status(cloudformation, name) is None:
            return
        try:
            sales = stack_resources(name).get("SalesBucket")
        except ClientError:
            sales = None
        if sales:
            # 中身のあるバケットはスタックの削除で消せないので、先に空にする
            # （バケットそのものはスタックが消す）
            try:
                empty_bucket(s3, sales)
            except ClientError as e:
                if e.response.get("Error", {}).get("Code") != "NoSuchBucket":
                    raise
        cloudformation.delete_stack(StackName=name)
        try:
            cloudformation.get_waiter("stack_delete_complete").wait(
                StackName=name, WaiterConfig=STACK_WAIT
            )
        except WaiterError:
            lines = "\n".join(f"- {r}" for r in failure_reasons(cloudformation, name))
            raise StagingError(f"スタックを消せませんでした:\n{lines}") from None
        print("スタックを消しました")

    attempt("スタック", delete_stack)

    def delete_logs() -> None:
        logs = boto3.client("logs")
        for group in log_groups(logs, name):
            logs.delete_log_group(logGroupName=group)
        print("ロググループを消しました")

    attempt("ロググループ", delete_logs)

    def delete_buckets() -> None:
        for bucket in buckets(s3, name):
            delete_bucket(s3, bucket)
        print("置き場所のバケットを消しました")

    attempt("バケット", delete_buckets)
    if errors:
        raise StagingError("片付けが落ちました:\n" + "\n".join(f"- {e}" for e in errors))
    return remaining(name, tagged=False)


def describe_remaining(found: Remaining) -> str:
    lines = [
        f"スタック: {found.stack or 'なし'}",
        f"バケット: {len(found.buckets)}",
        f"ロググループ: {len(found.log_groups)}",
    ]
    if found.tagged is not None:
        lines.append(f"タグの付いた資源: {found.tagged}")
    return "\n".join(lines)


# ---- 使えるリージョンの確かめ（読むだけ。資源を作らない） ----

# 確かめる候補。AWS の新しい形のアカウント（プロジェクト）は、プロジェクトのリージョンと
# us-east-1・us-west-2 だけを、AWS が管理する方針で許す（docs/decisions.md「#315」）
REGION_CANDIDATES = ("us-east-1", "us-west-2", "ap-northeast-1", "ap-southeast-2")
USABLE = "使える"
DENIED_BY_AWS = "AWS の方針で拒まれた"
DENIED_BY_USER_POLICY = "デプロイ用の方針で拒まれた"


def classify_region_error(e: ClientError) -> str:
    """読むだけの呼び出しの失敗を、どの方針で拒まれたかに分ける。"""
    error = e.response.get("Error", {})
    code = str(error.get("Code", ""))
    message = str(error.get("Message", ""))
    if "AccessDenied" in code or "UnauthorizedOperation" in code:
        if "service control policy" in message or "resource control policy" in message:
            return DENIED_BY_AWS
        if "identity-based policy" in message:
            return DENIED_BY_USER_POLICY
        return f"拒まれた（{code}）"
    return f"確かめられない（{code or 'ClientError'}）"


def probe_region(region: str) -> str:
    """ロググループの一覧を 1 件だけ読む。

    デプロイ用の方針は、この読み取りを全リージョンに許している。
    """
    try:
        boto3.client("logs", region_name=region).describe_log_groups(limit=1)
    except ClientError as e:
        return classify_region_error(e)
    except BotoCoreError as e:
        return f"確かめられない（{type(e).__name__}）"
    return USABLE


def region_candidates(selected: str | None, extra: Iterable[str]) -> list[str]:
    regions: list[str] = []
    for region in [*([selected] if selected else []), *extra, *REGION_CANDIDATES]:
        if region and region not in regions:
            regions.append(region)
    return regions


# ---- 人が手で動かすときの認証情報 ----

# Okloom の段では、Okloom が別名（ランナーの環境の OKLOOM_STAGING_*）を本来の名前に写して
# 渡し、別名そのものは必ず除く。人が自分の窓で手で動かす（regions・remaining など）ときは、
# 窓に別名しかないので、ここで写す
STAGING_ALIASES = {
    "AWS_ACCESS_KEY_ID": "OKLOOM_STAGING_AWS_ACCESS_KEY_ID",
    "AWS_SECRET_ACCESS_KEY": "OKLOOM_STAGING_AWS_SECRET_ACCESS_KEY",
    "AWS_DEFAULT_REGION": "OKLOOM_STAGING_AWS_REGION",
}
# 別名を使うときに外す、ほかの認証情報と接続先（別名の鍵にほかの鍵が混ざらないように）
OTHER_AWS_ENV = (
    "AWS_SESSION_TOKEN",
    "AWS_SECURITY_TOKEN",
    "AWS_PROFILE",
    "AWS_DEFAULT_PROFILE",
    "AWS_ROLE_ARN",
    "AWS_ROLE_SESSION_NAME",
    "AWS_WEB_IDENTITY_TOKEN_FILE",
    "AWS_CONTAINER_CREDENTIALS_FULL_URI",
    "AWS_CONTAINER_CREDENTIALS_RELATIVE_URI",
    "AWS_CONTAINER_AUTHORIZATION_TOKEN",
    "AWS_CONTAINER_AUTHORIZATION_TOKEN_FILE",
    "AWS_ENDPOINT_URL",
)


def use_staging_aliases(environ: MutableMapping[str, str]) -> bool:
    """窓に別名がそろっていれば本来の名前に写し、ほかの認証情報を外す。別名がなければ何もしない。"""
    present = [alias for alias in STAGING_ALIASES.values() if environ.get(alias)]
    if not present:
        return False
    missing = [alias for alias in STAGING_ALIASES.values() if not environ.get(alias)]
    if missing:
        raise StagingError(f"別名が足りません（{', '.join(missing)}）")
    for name in OTHER_AWS_ENV:
        environ.pop(name, None)
    for name, alias in STAGING_ALIASES.items():
        environ[name] = environ[alias]
    environ["AWS_REGION"] = environ["AWS_DEFAULT_REGION"]
    return True


def describe_error(e: BaseException) -> str:
    if isinstance(e, ClientError):
        return str(e.response.get("Error", {}).get("Code", "ClientError"))
    if isinstance(e, StagingError):
        return str(e)
    return type(e).__name__


def main(argv: Iterable[str] | None = None) -> int:
    parser = argparse.ArgumentParser(prog="staging_aws")
    sub = parser.add_subparsers(dest="command", required=True)
    for command in ("identity", "deploy", "verify", "cleanup"):
        sub.add_parser(command)
    rest = sub.add_parser("remaining")
    rest.add_argument("--name")
    rest.add_argument("--tagged", action="store_true", help="タグの付いた資源も数える")
    regions = sub.add_parser("regions")
    regions.add_argument("--region", action="append", default=[], help="確かめる候補に足す")
    args = parser.parse_args(list(argv) if argv is not None else None)
    try:
        use_staging_aliases(os.environ)
        if args.command == "identity":
            print(identity())
            return 0
        if args.command == "regions":
            selected = os.environ.get("AWS_DEFAULT_REGION")
            results = {r: probe_region(r) for r in region_candidates(selected, args.region)}
            for region, result in results.items():
                mark = "（OKLOOM_STAGING_AWS_REGION）" if region == selected else ""
                print(f"{region}{mark}: {result}")
            if not selected:
                print("リージョンがありません（OKLOOM_STAGING_AWS_REGION）", file=sys.stderr)
                return 1
            if results[selected] != USABLE:
                print(
                    f"{selected} は使えません。AWS Settings のリージョンを確かめてください",
                    file=sys.stderr,
                )
                return 1
            return 0
        name = staging_name(getattr(args, "name", None) or os.environ.get(NAME_ENV))
        if args.command == "deploy":
            deploy(name)
        elif args.command == "verify":
            evidence = os.environ.get(EVIDENCE_ENV)
            if not evidence:
                raise StagingError(f"証拠の置き場所がありません（{EVIDENCE_ENV}）")
            checks = verify(name, Path(evidence))
            for c in checks:
                print(f"{'通った' if c.ok else '落ちた'}: {c.name}（{c.detail}）")
            if not all(c.ok for c in checks):
                return 1
        elif args.command == "cleanup":
            found = cleanup(name)
            print(describe_remaining(found))
            if found.count() > 0:
                print("片付けの後に資源が残っています", file=sys.stderr)
                return 1
        else:
            found = remaining(name, args.tagged)
            print(describe_remaining(found))
            return 1 if found.count() > 0 else 0
    except (StagingError, ClientError, BotoCoreError, WaiterError) as e:
        print(f"ステージングの操作が落ちました: {describe_error(e)}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
