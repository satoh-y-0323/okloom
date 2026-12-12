from shelf.money import format_yen


def test_format_yen() -> None:
    assert format_yen(1200, "ja") == "1,200円"
    assert format_yen(1200, "en") == "¥1,200"
    assert format_yen(0, "ja") == "0円"
