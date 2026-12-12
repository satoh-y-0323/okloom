## ゴール
`examples/shelf-py` の shelf で、会員の退会を記録できるようにし、退会した会員がどこを見ても分かるようにする。

## 理由
図書室をやめた人を会員の記録から消すと、貸し出しの記録が読めなくなる。記録は残したまま、退会したことが分かるようにしたい。

## 完了条件
- `shelf member leave <会員の id>` で、その会員の退会を今日の日付で記録する。出力は `会員 {id} の退会を記録しました`（英語 `recorded that member {id} left`）
  - ない会員はいまの `member show` と同じ誤り。もう退会した会員は誤り（終了コード 1、`会員 {id} はもう退会しています`・`member {id} has already left`）
  - 借りている本があっても退会できる。退会した後も、その本の返却は記録できる
- 退会した会員には本を貸せない（終了コード 1、`会員 {id} は退会しています`・`member {id} has left`）
- 会員の名前を出すところは、すべて、退会した会員なら名前の後に日本語は `（退会）`、英語は ` (left)` を付ける。table・csv・json の値にも、文言の中にも付ける
- `shelf member show` は、退会した会員なら入会日の次の行に `退会日: YYYY-MM-DD`（英語 `Left: YYYY-MM-DD`）を出す
- 退会した会員も `shelf member list` に出す（並び順は変えない）
- 例（`uv run python tools/transcript.py` の手順）：`import members members.csv`・`member leave 2` の後、`member show 2` の 1 行目は `名前: 鈴木 一郎（退会）`
- CONTRIBUTING.md の決まりに従う（表の形・文言・コマンドの文書・変更の記録・テスト）
- 既存の check と E2E（ゴールデンテスト）が、期待値を変えずに通る
