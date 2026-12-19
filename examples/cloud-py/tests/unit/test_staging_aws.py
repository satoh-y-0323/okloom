"""ステージングのスクリプト（staging/staging_aws.py）の単体テスト。

本物の AWS には触れない。片付けと残りの確かめは、moto を同じプロセスで動かす（mock_aws）。
デプロイ（SAM の変換）は moto で再現できないので、組み立てる部品だけを確かめる。
本物での確かめは通し試験（docs/trials/staging-315.md）でする。
"""

import io
import json
import re
import zipfile
from collections.abc import Iterator
from pathlib import Path
from typing import Any

import boto3
import pytest
import staging_aws
from botocore.exceptions import ClientError
from moto import mock_aws

REGION = "ap-northeast-1"
PROJECT = Path(__file__).resolve().parents[2]


def staging_config() -> dict[str, Any]:
    """Okloom の設定の `staging`。設定か `staging` がないなら、設定を確かめるテストを飛ばす。

    okloom init の試験は、手で書いた設定のない状態からサンプルの check を動かし、init が作る
    設定には `staging` がない（ステージングの段は人が足す）。
    """
    path = PROJECT / ".okloom" / "config.json"
    config = json.loads(path.read_text(encoding="utf-8")) if path.exists() else {}
    if "staging" not in config:
        pytest.skip("設定にステージングの段がない（あるときだけ確かめる）")
    staging: dict[str, Any] = config["staging"]
    return staging


@pytest.fixture
def aws(monkeypatch: pytest.MonkeyPatch) -> Iterator[None]:
    for name in (
        "AWS_PROFILE",
        "AWS_DEFAULT_PROFILE",
        "AWS_SESSION_TOKEN",
        "AWS_ENDPOINT_URL",
        *staging_aws.STAGING_ALIASES.values(),
    ):
        monkeypatch.delenv(name, raising=False)
    monkeypatch.setenv("AWS_ACCESS_KEY_ID", "testing")
    monkeypatch.setenv("AWS_SECRET_ACCESS_KEY", "testing")
    monkeypatch.setenv("AWS_DEFAULT_REGION", REGION)
    with mock_aws():
        yield


@pytest.mark.parametrize("name", ["okloom-run-1", "a", "okloom-" + "x" * 33])
def test_staging_name_accepts_okloom_names(name: str) -> None:
    assert staging_aws.staging_name(name) == name


@pytest.mark.parametrize("name", [None, "", "Okloom-1", "1-okloom", "okloom_1", "a" * 41])
def test_staging_name_rejects_others(name: str | None) -> None:
    with pytest.raises(staging_aws.StagingError):
        staging_aws.staging_name(name)


def test_code_bucket_is_valid_and_hides_account() -> None:
    bucket = staging_aws.code_bucket("okloom-" + "x" * 33, "123456789012")
    assert len(bucket) <= 63
    assert "123456789012" not in bucket
    assert bucket == staging_aws.code_bucket("okloom-" + "x" * 33, "123456789012")
    assert bucket != staging_aws.code_bucket("okloom-" + "x" * 33, "210987654321")


def test_scrub_hides_arn_and_account() -> None:
    text = "User: arn:aws:iam::123456789012:user/x is not authorized (account 123456789012)"
    scrubbed = staging_aws.scrub(text)
    assert "123456789012" not in scrubbed
    assert "arn:aws" not in scrubbed
    assert scrubbed.startswith("User: <ARN> is not authorized")


def test_render_template_points_code_at_bucket() -> None:
    text = (PROJECT / "template.yaml").read_text(encoding="utf-8")
    rendered = staging_aws.render_template(text, "b", "code.zip")
    assert "CodeUri: s3://b/code.zip" in rendered
    assert "CodeUri: src/" not in rendered
    # 毎日のスケジュールは引数で止められる
    assert "State: !Ref ScheduleState" in rendered


def test_stack_parameters_stop_schedule_and_set_boundary() -> None:
    parameters = {
        p["ParameterKey"]: p["ParameterValue"] for p in staging_aws.stack_parameters("123456789012")
    }
    assert parameters == {
        "ScheduleState": "DISABLED",
        "PermissionsBoundary": "arn:aws:iam::123456789012:policy/okloom-staging-boundary",
    }


def test_template_puts_boundary_on_every_role() -> None:
    text = (PROJECT / "template.yaml").read_text(encoding="utf-8")
    boundary = "PermissionsBoundary: !If [HasPermissionsBoundary, !Ref PermissionsBoundary"
    # 関数のロール（Globals）とスケジュールのロール
    assert text.count(boundary) == 2
    # スケジュールの名前は一時環境の名前で始める（デプロイ用の方針が okloom-* に絞るため）
    assert 'Name: !Sub "${AWS::StackName}-daily"' in text


def policy(name: str) -> list[dict[str, Any]]:
    statements = json.loads((PROJECT / "staging" / name).read_text(encoding="utf-8"))["Statement"]
    return list(statements)


def actions_of(statement: dict[str, Any]) -> list[str]:
    action = statement["Action"]
    return [action] if isinstance(action, str) else list(action)


ROLE_WRITES = {
    "iam:CreateRole",
    "iam:PutRolePolicy",
    "iam:DeleteRolePolicy",
    "iam:AttachRolePolicy",
    "iam:DetachRolePolicy",
    "iam:PutRolePermissionsBoundary",
}


def test_deploy_policy_writes_roles_only_within_boundary() -> None:
    allows = [s for s in policy("iam-policy.json") if s["Effect"] == "Allow"]
    for statement in allows:
        written = ROLE_WRITES & set(actions_of(statement))
        if written:
            boundary = f"arn:aws:iam::*:policy/{staging_aws.BOUNDARY_POLICY}"
            # iam:PermissionsBoundary は ARN の条件キーなので、ARN の演算子で比べる
            condition = {"ArnLike": {"iam:PermissionsBoundary": boundary}}
            assert statement["Condition"] == condition, written
        assert not any(a in ("iam:*", "*") for a in actions_of(statement))
        assert "iam:DeleteRolePermissionsBoundary" not in actions_of(statement)
        if "iam:PassRole" in actions_of(statement):
            assert set(statement["Condition"]["StringEquals"]["iam:PassedToService"]) == {
                "lambda.amazonaws.com",
                "scheduler.amazonaws.com",
            }
        if any(a.startswith("scheduler:") for a in actions_of(statement)):
            assert statement["Resource"] == "arn:aws:scheduler:*:*:schedule/default/okloom-*"
    granted = {a for s in allows for a in actions_of(s)}
    assert granted >= ROLE_WRITES
    denied = {a for s in policy("iam-policy.json") if s["Effect"] == "Deny" for a in actions_of(s)}
    assert {"iam:DeleteRolePermissionsBoundary", "lambda:AddPermission"} <= denied
    assert {"lambda:CreateFunctionUrlConfig", "lambda:UpdateFunctionUrlConfig"} <= denied


# ARN の値を取る条件キー（IAM のポリシーの検証が、String の演算子を指摘する）
ARN_CONDITION_KEYS = {
    "iam:PermissionsBoundary",
    "iam:PolicyARN",
    "aws:SourceArn",
    "aws:PrincipalArn",
}


@pytest.mark.parametrize("name", ["iam-policy.json", "boundary-policy.json"])
def test_arn_condition_keys_use_arn_operators(name: str) -> None:
    for statement in policy(name):
        for operator, keys in statement.get("Condition", {}).items():
            for key in keys:
                if key in ARN_CONDITION_KEYS:
                    assert operator.startswith("Arn"), (statement["Sid"], operator, key)
                else:
                    assert not operator.startswith("Arn"), (statement["Sid"], operator, key)


# 管理ポリシーの上限（空白を除いた文字数）。インラインの上限 2048 には収まらないので、
# どちらも管理ポリシーとして作る
MANAGED_POLICY_LIMIT = 6144
DEPLOY_POLICY = "okloom-staging-deploy"


@pytest.mark.parametrize("name", ["iam-policy.json", "boundary-policy.json"])
def test_policies_fit_the_managed_policy_limit(name: str) -> None:
    text = (PROJECT / "staging" / name).read_text(encoding="utf-8")
    assert len("".join(text.split())) <= MANAGED_POLICY_LIMIT


def test_deploy_policy_cannot_change_policies_or_users() -> None:
    # 2 つの管理ポリシーは名前が違い、ロールの資源（role/okloom-*）にも当たらない
    assert DEPLOY_POLICY != staging_aws.BOUNDARY_POLICY
    statements = policy("iam-policy.json")
    for statement in statements:
        iam = [a for a in actions_of(statement) if a.startswith("iam:")]
        if iam and statement["Effect"] == "Allow":
            assert statement["Resource"] == "arn:aws:iam::*:role/okloom-*", statement["Sid"]
    # 方針の版の作成と削除は、境界の方針にもデプロイ用の方針にも、資源を問わず拒む
    keep = next(s for s in statements if s["Sid"] == "KeepBoundary")
    assert keep["Effect"] == "Deny"
    assert keep["Resource"] == "*"
    assert {"iam:CreatePolicyVersion", "iam:SetDefaultPolicyVersion"} <= set(actions_of(keep))


def test_boundary_allows_no_iam_and_no_wildcard_actions() -> None:
    for statement in policy("boundary-policy.json"):
        assert statement["Effect"] == "Allow"
        for action in actions_of(statement):
            assert not action.startswith("iam:")
            assert not action.endswith("*")


def test_render_template_needs_exactly_one_code_uri() -> None:
    with pytest.raises(staging_aws.StagingError):
        staging_aws.render_template("Globals: {}\n", "b", "code.zip")


def test_package_code_is_the_package_only_and_stable() -> None:
    first = staging_aws.package_code(PROJECT / "src")
    assert first == staging_aws.package_code(PROJECT / "src")
    names = zipfile.ZipFile(io.BytesIO(first)).namelist()
    assert "dailysales/job.py" in names
    assert "dailysales/service.py" in names
    assert all(n.endswith(".py") and "__pycache__" not in n for n in names)


def test_service_checks_record_har_without_real_url() -> None:
    body = json.dumps({"date": staging_aws.VERIFY_DAY, "stores": staging_aws.VERIFY_STORES})
    answers = {
        f"/summaries/{staging_aws.VERIFY_DAY}": (200, body),
        "/summaries/not-a-date": (400, "{}"),
        "/summaries/2000-01-01": (404, "{}"),
    }
    checks, entries = staging_aws.service_checks(
        answers.__getitem__, lambda: "2026-12-18T00:00:00Z"
    )
    assert [c.ok for c in checks] == [True, True, True]
    har = staging_aws.har(entries)
    assert [e["response"]["status"] for e in har["log"]["entries"]] == [200, 400, 404]
    assert all(
        e["request"]["url"].startswith("https://function-url.invalid/")
        for e in har["log"]["entries"]
    )


def test_service_checks_fail_on_wrong_body_or_status() -> None:
    answers = {
        f"/summaries/{staging_aws.VERIFY_DAY}": (200, json.dumps({"date": "x", "stores": []})),
        "/summaries/not-a-date": (500, "{}"),
        "/summaries/2000-01-01": (404, "{}"),
    }
    checks, _ = staging_aws.service_checks(answers.__getitem__, lambda: "t")
    assert [c.ok for c in checks] == [False, False, True]


def test_service_checks_pass_when_fields_are_added() -> None:
    # 機能を足して応答の項目が増えても、期待する項目が期待どおりなら合格
    stores = [{**s, "max": "1.00"} for s in staging_aws.VERIFY_STORES]
    body = {"date": staging_aws.VERIFY_DAY, "stores": stores, "generatedBy": "job"}
    answers = {
        f"/summaries/{staging_aws.VERIFY_DAY}": (200, json.dumps(body)),
        "/summaries/not-a-date": (400, "{}"),
        "/summaries/2000-01-01": (404, "{}"),
    }
    checks, _ = staging_aws.service_checks(answers.__getitem__, lambda: "t")
    assert [c.ok for c in checks] == [True, True, True]


@pytest.mark.parametrize(
    ("actual", "expected", "ok"),
    [
        ({"a": 1, "b": 2}, {"a": 1}, True),
        ({"a": 1}, {"a": 1, "b": 2}, False),
        ({"a": 2}, {"a": 1}, False),
        ({"s": [{"x": 1, "y": 9}, {"x": 2}]}, {"s": [{"x": 1}, {"x": 2}]}, True),
        ({"s": [{"x": 2}, {"x": 1}]}, {"s": [{"x": 1}, {"x": 2}]}, False),
        ({"s": [{"x": 1}]}, {"s": [{"x": 1}, {"x": 2}]}, False),
        ({"s": [{"x": 1}, {"x": 2}, {"x": 3}]}, {"s": [{"x": 1}, {"x": 2}]}, False),
        ({"total": 100.25}, {"total": "100.25"}, False),
        ([], {"a": 1}, False),
    ],
)
def test_contains_checks_expected_fields_only(actual: Any, expected: Any, ok: bool) -> None:
    assert staging_aws.contains(actual, expected) is ok


def test_job_check_passes_when_fields_are_added() -> None:
    want = {"date": staging_aws.VERIFY_DAY, "files": 2, "stores": 2}
    assert staging_aws.contains({**want, "archived": 2}, want)
    assert not staging_aws.contains({**want, "files": 1}, want)


def make_environment(name: str) -> None:
    """一時環境の代わり：スタック（中にバケット）・置き場所のバケット・Lambda のロググループ。"""
    s3 = boto3.client("s3")
    cloudformation = boto3.client("cloudformation")
    template = {
        "Resources": {
            "SalesBucket": {
                "Type": "AWS::S3::Bucket",
                "Properties": {"BucketName": f"{name}-salesbucket-abc"},
            }
        }
    }
    cloudformation.create_stack(StackName=name, TemplateBody=json.dumps(template))
    s3.put_object(Bucket=f"{name}-salesbucket-abc", Key="sales/a.csv", Body=b"x")
    code = staging_aws.code_bucket(name, "123456789012")
    s3.create_bucket(Bucket=code, CreateBucketConfiguration={"LocationConstraint": REGION})
    s3.put_object(Bucket=code, Key="code.zip", Body=b"zip")
    logs = boto3.client("logs")
    logs.create_log_group(logGroupName=f"/aws/lambda/{name}-DailyJob-abc")
    logs.create_log_group(logGroupName=f"/aws/lambda/{name}-SummaryService-abc")


@pytest.mark.usefixtures("aws")
def test_cleanup_removes_everything_and_leaves_others() -> None:
    make_environment("okloom-run-1")
    make_environment("okloom-run-10")
    before = staging_aws.remaining("okloom-run-1", tagged=False)
    assert before.stack is not None
    assert len(before.buckets) == 2
    assert len(before.log_groups) == 2

    after = staging_aws.cleanup("okloom-run-1")
    assert after.count() == 0
    # 名前の頭が同じほかの一時環境には触れない
    other = staging_aws.remaining("okloom-run-10", tagged=False)
    assert other.stack is not None
    assert len(other.buckets) == 2
    assert len(other.log_groups) == 2


@pytest.mark.usefixtures("aws")
def test_cleanup_twice_and_without_environment_is_fine() -> None:
    make_environment("okloom-run-2")
    assert staging_aws.cleanup("okloom-run-2").count() == 0
    assert staging_aws.cleanup("okloom-run-2").count() == 0
    assert staging_aws.cleanup("okloom-never").count() == 0


@pytest.mark.usefixtures("aws")
def test_main_remaining_exit_code(
    monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    make_environment("okloom-run-3")
    monkeypatch.setenv(staging_aws.NAME_ENV, "okloom-run-3")
    assert staging_aws.main(["remaining"]) == 1
    assert staging_aws.main(["cleanup"]) == 0
    assert staging_aws.main(["remaining", "--tagged"]) == 0
    out = capsys.readouterr().out
    assert "123456789012" not in out


@pytest.mark.usefixtures("aws")
def test_identity_prints_account_id(capsys: pytest.CaptureFixture[str]) -> None:
    # moto のアカウント ID は 123456789012
    assert staging_aws.main(["identity"]) == 0
    assert capsys.readouterr().out.strip() == "123456789012"


def test_sample_config_expects_account_ids() -> None:
    # 公開のサンプルは仮の値、写したリポジトリは本物のアカウント ID。どちらも同じ形なので、
    # テストは形だけを確かめる（公開のリポジトリに ID を書かないことは README の案内で守る）
    expect = staging_config()["identity"]["expect"]
    assert isinstance(expect, list)
    assert expect
    assert all(isinstance(e, str) and re.fullmatch(r"[0-9]{12}", e) for e in expect)


def test_main_without_name_is_short_error(
    monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    monkeypatch.delenv(staging_aws.NAME_ENV, raising=False)
    assert staging_aws.main(["cleanup"]) == 1
    assert "一時環境の名前がありません" in capsys.readouterr().err


def client_error(code: str, message: str) -> ClientError:
    return ClientError({"Error": {"Code": code, "Message": message}}, "DescribeLogGroups")


@pytest.mark.parametrize(
    ("code", "message", "result"),
    [
        (
            "AccessDeniedException",
            "User: x is not authorized to perform: logs:DescribeLogGroups with an explicit deny"
            " in a service control policy",
            staging_aws.DENIED_BY_AWS,
        ),
        (
            "AccessDeniedException",
            "User: x is not authorized to perform: logs:DescribeLogGroups because no"
            " identity-based policy allows the logs:DescribeLogGroups action",
            staging_aws.DENIED_BY_USER_POLICY,
        ),
        ("AccessDeniedException", "denied", "拒まれた（AccessDeniedException）"),
        (
            "UnrecognizedClientException",
            "bad token",
            "確かめられない（UnrecognizedClientException）",
        ),
    ],
)
def test_classify_region_error(code: str, message: str, result: str) -> None:
    assert staging_aws.classify_region_error(client_error(code, message)) == result


def test_region_candidates_put_selected_first_without_duplicates() -> None:
    assert staging_aws.region_candidates("ap-southeast-2", ["eu-north-1", "us-east-1"]) == [
        "ap-southeast-2",
        "eu-north-1",
        "us-east-1",
        "us-west-2",
        "ap-northeast-1",
    ]
    assert staging_aws.region_candidates(None, []) == list(staging_aws.REGION_CANDIDATES)


@pytest.mark.usefixtures("aws")
def test_main_regions_reports_each_region(capsys: pytest.CaptureFixture[str]) -> None:
    assert staging_aws.main(["regions"]) == 0
    out = capsys.readouterr().out
    assert f"{REGION}（OKLOOM_STAGING_AWS_REGION）: 使える" in out
    assert "us-east-1: 使える" in out


@pytest.mark.usefixtures("aws")
def test_main_regions_fails_when_selected_is_denied(
    monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    def probe(region: str) -> str:
        return staging_aws.USABLE if region == "us-east-1" else staging_aws.DENIED_BY_AWS

    monkeypatch.setattr(staging_aws, "probe_region", probe)
    assert staging_aws.main(["regions"]) == 1
    captured = capsys.readouterr()
    assert f"{REGION}（OKLOOM_STAGING_AWS_REGION）: AWS の方針で拒まれた" in captured.out
    assert "使えません" in captured.err


def test_main_regions_needs_region(
    monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    monkeypatch.delenv("AWS_DEFAULT_REGION", raising=False)
    monkeypatch.setattr(staging_aws, "probe_region", lambda region: staging_aws.USABLE)
    assert staging_aws.main(["regions"]) == 1
    assert "リージョンがありません" in capsys.readouterr().err


ALIASES = {
    "OKLOOM_STAGING_AWS_ACCESS_KEY_ID": "staging-key",
    "OKLOOM_STAGING_AWS_SECRET_ACCESS_KEY": "staging-secret",
    "OKLOOM_STAGING_AWS_REGION": "ap-northeast-1",
}


def test_staging_aliases_win_over_other_credentials() -> None:
    environ = {
        **ALIASES,
        "AWS_ACCESS_KEY_ID": "other-key",
        "AWS_SECRET_ACCESS_KEY": "other-secret",
        "AWS_SESSION_TOKEN": "other-token",
        "AWS_PROFILE": "prod",
        "AWS_ENDPOINT_URL": "http://127.0.0.1:5000",
        "PATH": "p",
    }
    assert staging_aws.use_staging_aliases(environ) is True
    assert environ["AWS_ACCESS_KEY_ID"] == "staging-key"
    assert environ["AWS_SECRET_ACCESS_KEY"] == "staging-secret"
    assert environ["AWS_DEFAULT_REGION"] == environ["AWS_REGION"] == "ap-northeast-1"
    for name in ("AWS_SESSION_TOKEN", "AWS_PROFILE", "AWS_ENDPOINT_URL"):
        assert name not in environ
    assert environ["PATH"] == "p"


def test_without_aliases_nothing_changes() -> None:
    # Okloom の段の中：別名は Okloom が除き、本来の名前だけが渡る
    environ = {"AWS_ACCESS_KEY_ID": "k", "AWS_SESSION_TOKEN": "t"}
    assert staging_aws.use_staging_aliases(environ) is False
    assert environ == {"AWS_ACCESS_KEY_ID": "k", "AWS_SESSION_TOKEN": "t"}


def test_partial_aliases_fail_without_changes() -> None:
    environ = {"OKLOOM_STAGING_AWS_ACCESS_KEY_ID": "k", "AWS_PROFILE": "prod"}
    with pytest.raises(staging_aws.StagingError, match="OKLOOM_STAGING_AWS_SECRET_ACCESS_KEY"):
        staging_aws.use_staging_aliases(environ)
    assert environ == {"OKLOOM_STAGING_AWS_ACCESS_KEY_ID": "k", "AWS_PROFILE": "prod"}


def test_sample_config_maps_the_same_aliases() -> None:
    assert staging_config()["credentials"] == staging_aws.STAGING_ALIASES


@pytest.mark.usefixtures("aws")
def test_main_uses_aliases_from_the_window(
    monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    monkeypatch.setenv("AWS_DEFAULT_REGION", "us-west-2")
    for alias, value in ALIASES.items():
        monkeypatch.setenv(alias, value)
    seen: list[str] = []

    def probe(region: str) -> str:
        seen.append(region)
        return staging_aws.USABLE

    monkeypatch.setattr(staging_aws, "probe_region", probe)
    assert staging_aws.main(["regions"]) == 0
    assert seen[0] == "ap-northeast-1"
    assert "ap-northeast-1（OKLOOM_STAGING_AWS_REGION）: 使える" in capsys.readouterr().out
