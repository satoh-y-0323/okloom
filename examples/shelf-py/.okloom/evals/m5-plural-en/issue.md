## ゴール
`examples/shelf-py` の shelf の英語の文言で、数が 1 のときは単数形、それ以外は複数形にする。

## 理由
英語の出力に `imported 1 book(s)` や `returned 1 day(s) late` のような書き方が残っていて、読みにくい。

## 完了条件
- 英語（`--lang en`・`SHELF_LANG=en`）で、次の文言を数に合わせて出す。数が 1 のときは左、それ以外（0 を含む）は右
  - 本の取り込み：`imported 1 book` ／ `imported 12 books`
  - 会員の取り込み：`imported 1 member` ／ `imported 4 members`
  - 延滞した返却：`returned 1 day late` ／ `returned 5 days late`
  - 会員の表示：`Books on loan: 1` はそのまま（数の後に名詞がないので変えない）
  - ここに挙げていない文言は変えなくてよい
- 文言の数による形の違いは、文言のファイル（`src/shelf/messages/`）に書く。コードの中で英語のときだけ `s` を付けるような分け方はしない。ほかの言語を足すときも同じ仕組みで書けるようにする
- 日本語の出力は変えない（日本語の文言のファイルの書き方や差し込みの名前は、仕組みに合わせて変えてよい）
- 例（`uv run python tools/transcript.py --env SHELF_LANG=en` の手順）：`import members members_2026.csv` は `imported 1 member`、`import books books.csv` は `imported 12 books` を出す
- CONTRIBUTING.md の決まりに従う（文言・変更の記録・テスト）。文言のファイルの書き方を変えるなら、決まり（CONTRIBUTING.md と i18n.py の説明）も直す
- 既存の check と E2E（ゴールデンテスト）が、期待値を変えずに通る
