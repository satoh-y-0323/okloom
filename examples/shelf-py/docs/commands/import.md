# shelf import

CSV（UTF-8。BOM 付きでもよい。1 行目は見出し）を取り込みます。1 行でも誤りがあれば、どの行も登録しません。誤りには行の番号（見出しが 1 行目）を添えます。

## shelf import books

列は `isbn`・`title`・`author`（必須）と `price`・`location`（なくてもよい）。

- 登録済みの ISBN（ISBN-10 と ISBN-13 の違いは同じ本とみなす）の行は誤りです（終了コード 1）

## shelf import members

列は `name`（必須）と `email`。
