from shelf.textnorm import display_width, normalize, sort_key


def test_normalize_width_and_case() -> None:
    assert normalize("ＡＢＣ ｄｅｆ") == "abc def"
    assert normalize(" Lewis Carroll ") == "lewis carroll"
    assert normalize("ｶﾞｲﾄﾞ") == "ガイド"


def test_sort_key_is_deterministic() -> None:
    assert sorted(["b", "Ａ", "a"], key=sort_key) == ["a", "Ａ", "b"]


def test_display_width() -> None:
    assert display_width("abc") == 3
    assert display_width("題名") == 4
    assert display_width("ｶﾅ") == 2
