"""ISBN の読み取り。

本は ISBN-13 で保存する。入力はハイフンと空白を許し、ISBN-10 は ISBN-13 に直す。
同じ本かどうかは、normalize した ISBN-13 で比べる。
"""

from shelf.errors import InvalidInput


def _isbn13_check_digit(first12: str) -> str:
    total = sum(int(d) * (1 if i % 2 == 0 else 3) for i, d in enumerate(first12))
    return str((10 - total % 10) % 10)


def _isbn10_is_valid(digits: str) -> bool:
    total = 0
    for i, ch in enumerate(digits):
        value = 10 if ch == "X" and i == 9 else int(ch) if ch.isdigit() else -1
        if value < 0:
            return False
        total += value * (10 - i)
    return total % 11 == 0


def normalize(raw: str) -> str:
    """ISBN-13 の 13 桁の数字にする。正しくなければ InvalidInput"""
    digits = raw.replace("-", "").replace(" ", "").upper()
    if len(digits) == 13 and digits.isdigit():
        if _isbn13_check_digit(digits[:12]) == digits[12]:
            return digits
    elif len(digits) == 10 and _isbn10_is_valid(digits):
        first12 = "978" + digits[:9]
        return first12 + _isbn13_check_digit(first12)
    raise InvalidInput("isbn.invalid", value=raw)
