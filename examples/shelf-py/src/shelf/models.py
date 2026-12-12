"""保存するデータの形。"""

from dataclasses import dataclass
from datetime import date


@dataclass(frozen=True)
class Book:
    id: int
    isbn: str
    title: str
    author: str
    price: int
    location: str
    added_on: date


@dataclass(frozen=True)
class Member:
    id: int
    name: str
    email: str | None
    joined_on: date


@dataclass(frozen=True)
class Loan:
    id: int
    book_id: int
    member_id: int
    lent_on: date
    due_on: date
    returned_on: date | None
