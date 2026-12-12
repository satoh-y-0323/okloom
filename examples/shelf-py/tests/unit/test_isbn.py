import pytest

from shelf.errors import InvalidInput
from shelf.isbn import normalize


def test_isbn13_with_hyphens() -> None:
    assert normalize("978-4-8700-0000-1") == "9784870000001"


def test_isbn10_is_converted_to_isbn13() -> None:
    # 4-8800-1031-6 → 978 を付けてチェックディジットを計算し直す
    assert normalize("4-8800-1031-6") == "9784880010311"


def test_isbn10_with_x_check_digit() -> None:
    assert normalize("0-8044-2957-X") == "9780804429573"


@pytest.mark.parametrize("raw", ["978-4-8700-0000-2", "4-8800-1031-5", "12345", "abcdefghij", ""])
def test_invalid(raw: str) -> None:
    with pytest.raises(InvalidInput) as error:
        normalize(raw)
    assert error.value.key == "isbn.invalid"
