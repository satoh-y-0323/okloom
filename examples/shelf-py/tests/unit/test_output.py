import json

from shelf.i18n import Messages
from shelf.output import Column, render

COLUMNS = (Column("id", numeric=True), Column("title"))
ROWS: list[dict[str, str | int | None]] = [
    {"id": 1, "title": "こころ"},
    {"id": 12, "title": "Alice"},
]


def test_table_aligns_wide_characters() -> None:
    assert render(COLUMNS, ROWS, "table", Messages("ja")) == (
        "ID  題名\n--  ------\n 1  こころ\n12  Alice\n"
    )


def test_table_headers_follow_language() -> None:
    assert render(COLUMNS, ROWS, "table", Messages("en")).startswith("ID  Title\n")


def test_empty_table() -> None:
    assert render(COLUMNS, [], "table", Messages("ja")).endswith("（該当なし）\n")


def test_csv_and_json_use_keys() -> None:
    assert render(COLUMNS, ROWS, "csv", Messages("en")) == "id,title\n1,こころ\n12,Alice\n"
    assert json.loads(render(COLUMNS, ROWS, "json", Messages("ja"))) == [
        {"id": 1, "title": "こころ"},
        {"id": 12, "title": "Alice"},
    ]


def test_none_is_empty() -> None:
    rows: list[dict[str, str | int | None]] = [{"id": 1, "title": None}]
    assert render(COLUMNS, rows, "csv", Messages("ja")) == "id,title\n1,\n"
