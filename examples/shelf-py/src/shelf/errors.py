"""利用者に見せる誤り。

どの誤りもメッセージのキー（messages/*.toml）と差し込む値を持ち、文言は持たない。
文言は cli.py が利用者の言語で組み立てる。終了コードは誤りの種類で決まる。
"""

from typing import ClassVar


class ShelfError(Exception):
    """利用者に見せる誤りのもと。直接は投げず、下の種類を使う。"""

    exit_code: ClassVar[int] = 1

    def __init__(self, key: str, /, **params: object) -> None:
        super().__init__(key)
        self.key = key
        self.params = params


class NotFound(ShelfError):
    """指定した本・会員・貸し出しがない（終了コード 1）"""


class Conflict(ShelfError):
    """いまの状態ではできない操作（貸し出し中の本を消す、など。終了コード 1）"""


class InvalidInput(ShelfError):
    """入力のデータの誤り（ISBN が正しくない、CSV の行が足りない、など。終了コード 1）"""


class ConfigError(ShelfError):
    """設定ファイルや環境変数の誤り（終了コード 2）"""

    exit_code: ClassVar[int] = 2


class UsageError(ShelfError):
    """引数の組み合わせの誤り（argparse が見つけられないもの。終了コード 2）"""

    exit_code: ClassVar[int] = 2
