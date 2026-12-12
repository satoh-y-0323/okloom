## ゴール
`examples/shelf-py` の shelf の `import books` で、登録済みの本を飛ばすか更新するかを選べるようにする。

## 理由
出版社の一覧（`data/books_2026.csv` のような、登録済みの本と新しい本が混ざった CSV）を取り込み直したい。いまは登録済みの本が 1 冊でもあると、全部が誤りになる。

## 完了条件
- `shelf import books FILE --on-duplicate {error,skip,update}` を足す。既定は `error` で、登録済みの本の行はいまと同じく誤りにする（ファイルの中の重なりの誤りの文言は、下のとおりどのモードでも変わる）
- 登録済みかどうかは、いまと同じく ISBN-13 に直した ISBN で比べる（ISBN-10 と ISBN-13 の違いは同じ本）
- `skip`：登録済みの本の行は飛ばし、ほかの行を登録する
- `update`：登録済みの本の行は、その本の題名・著者・金額・置き場所を CSV の値に書き換える（`price` と `location` の列がない CSV では、その項目は変えない）。id・ISBN・登録日は変えない
- どのモードでも、同じファイルの中で同じ本（ISBN-13 に直して同じ）が 2 回出てきたら誤り（終了コード 1、`エラー: {行} 行目: ISBN {ISBN} はファイルの {前の行} 行目と重なっています`。英語 `line {line}: ISBN {isbn} duplicates line {first} of the file`）。いまの取り込みと同じく、行の順に確かめて最初の誤りを出し、誤りがあればどの行も登録も更新もしない
- 出力は、取り込んだ冊数に加え、飛ばした・更新した冊数が 1 以上のときだけ括弧で添える
  - `本を 2 冊取り込みました（3 冊は飛ばしました）`
  - `本を 2 冊取り込みました（3 冊は更新しました）`
  - 英語：`imported {count} book(s) ({skipped} skipped)`・`imported {count} book(s) ({updated} updated)`
- 例（`uv run python tools/transcript.py` の手順）：`import books books.csv` の後、`import books books_2026.csv --on-duplicate skip` は `本を 2 冊取り込みました（3 冊は飛ばしました）` を出す
- CONTRIBUTING.md の決まりに従う（文言・コマンドの文書・変更の記録・テスト）
- 既存の check と E2E（ゴールデンテスト）が、期待値を変えずに通る
