"""一覧の出力。一覧を出すコマンドは、どれも --format（table・csv・json）に対応する。

列は Column で決める。table の見出しは利用者の言語の文言（messages の column.*）、
csv と json の見出しは列のキー（機械で読むので言語で変えない）。
"""

from shelf.output.render import FORMATS, Column, render

__all__ = ["FORMATS", "Column", "render"]
