import json
from datetime import date

import pytest

from dailysales import service
from dailysales.invoke import scheduled_event, url_event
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
