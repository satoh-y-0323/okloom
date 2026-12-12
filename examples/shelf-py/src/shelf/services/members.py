"""会員の登録と取り出し。"""

import sqlite3
from datetime import date

from shelf.errors import Conflict, InvalidInput, NotFound
from shelf.models import Member
from shelf.repo import members


def add_member(conn: sqlite3.Connection, *, name: str, email: str | None, today: date) -> Member:
    if name.strip() == "":
        raise InvalidInput("member.empty_name")
    address = None if email is None or email.strip() == "" else email.strip().lower()
    if address is not None and members.find_by_email(conn, address) is not None:
        raise Conflict("member.duplicate_email", email=address)
    return members.insert(conn, name=name.strip(), email=address, joined_on=today)


def get_member(conn: sqlite3.Connection, member_id: int) -> Member:
    found = members.get(conn, member_id)
    if found is None:
        raise NotFound("member.not_found", id=member_id)
    return found
