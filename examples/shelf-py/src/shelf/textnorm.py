"""文字列の比べ方。

利用者が入力する題名・著者名・場所は、全角と半角、大文字と小文字の違いを同じものとして扱う。
比べるときと並べるときは、ここの関数を使う（保存するときは入力のまま残す）。
"""

import unicodedata


def normalize(text: str) -> str:
    """比べるための形。NFKC で全角の英数字を半角にし、大文字と小文字をそろえ、前後の空白を除く"""
    return unicodedata.normalize("NFKC", text).casefold().strip()


def sort_key(text: str) -> tuple[str, str]:
    """並べるときのキー。正規化した形で比べ、同じなら元の文字列で比べる（並び順を決定論にする）"""
    return (normalize(text), text)


def display_width(text: str) -> int:
    """端末に表示したときの幅。全角の文字を 2 と数える"""
    return sum(2 if unicodedata.east_asian_width(ch) in ("F", "W") else 1 for ch in text)
