import json
from datetime import date
from pathlib import Path

import pytest

from dailysales import service
from dailysales.invoke import main, scheduled_event, url_event
from dailysales.job import target_date


def test_target_date_is_previous_day() -> None:
    assert target_date(scheduled_event("2026-12-02T00:05:00Z", None)) == date(2026, 12, 1)


def test_target_date_override() -> None:
    assert target_date(scheduled_event("2026-12-02T00:05:00Z", "2026-11-30")) == date(2026, 11, 30)


@pytest.mark.parametrize(
    ("method", "path", "status", "code"),
    [
        ("GET", "/", 404, "not_found"),
        ("GET", "/summaries/2026-12-01/x", 404, "not_found"),
        ("POST", "/summaries/2026-12-01", 405, "method_not_allowed"),
        ("GET", "/summaries/yesterday", 400, "invalid_date"),
    ],
)
def test_service_errors_without_aws(method: str, path: str, status: int, code: str) -> None:
    response = service.handler(url_event(method, path))
    assert response["statusCode"] == status
    assert json.loads(response["body"])["error"]["code"] == code


def test_invoke_without_settings_prints_short_error(
    monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    # エミュレーターも設定もないとき、トレースバックではなく決まった短い文と終了コード 1 を出す
    monkeypatch.delenv("SALES_BUCKET", raising=False)
    monkeypatch.delenv("SUMMARY_TABLE", raising=False)
    assert main(["job", "--date", "2026-12-01"]) == 1
    assert main(["service", "GET", "/summaries/2026-12-01"]) == 1
    captured = capsys.readouterr()
    assert captured.out == ""
    assert captured.err.splitlines() == [
        "設定がありません: 環境変数 SALES_BUCKET, SUMMARY_TABLE がありません",
        "設定がありません: 環境変数 SALES_BUCKET, SUMMARY_TABLE がありません",
    ]


def test_invoke_without_emulator_prints_short_error(
    monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str], tmp_path: Path
) -> None:
    # 接続先に何も待ち受けていないとき（エミュレーターを起動していない）
    monkeypatch.setenv("SALES_BUCKET", "sales")
    monkeypatch.setenv("SUMMARY_TABLE", "daily-summaries")
    monkeypatch.setenv("AWS_ENDPOINT_URL", "http://127.0.0.1:9")
    monkeypatch.setenv("AWS_ACCESS_KEY_ID", "testing")
    monkeypatch.setenv("AWS_SECRET_ACCESS_KEY", "testing")
    monkeypatch.setenv("AWS_DEFAULT_REGION", "ap-northeast-1")
    monkeypatch.setenv("AWS_CONFIG_FILE", str(tmp_path / "none"))
    monkeypatch.setenv("AWS_SHARED_CREDENTIALS_FILE", str(tmp_path / "none"))
    monkeypatch.setenv("AWS_MAX_ATTEMPTS", "1")
    assert main(["job", "--date", "2026-12-01"]) == 1
    assert capsys.readouterr().err == "AWS を呼べません: EndpointConnectionError\n"
