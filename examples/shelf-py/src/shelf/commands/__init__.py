"""サブコマンドの一覧。

コマンドを足すときは、commands/ にモジュールを作って COMMAND を定義し、下の COMMANDS に足す。
コマンドごとに docs/commands/<名前>.md を置き、
サブコマンドごとに「## shelf <名前> <サブコマンド>」の節を書く
（tests/unit/test_docs.py が確かめる）。
"""

from shelf.commands import book, loan, member, report, search, transfer
from shelf.commands.common import Command

COMMANDS: tuple[Command, ...] = (
    book.COMMAND,
    member.COMMAND,
    loan.COMMAND,
    search.COMMAND,
    report.COMMAND,
    transfer.IMPORT,
    transfer.EXPORT,
)
