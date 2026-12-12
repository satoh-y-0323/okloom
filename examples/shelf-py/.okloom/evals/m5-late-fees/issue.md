## ゴール
`examples/shelf-py` の shelf で、延滞料金を設定でき、返却のときと報告で延滞料金を出せるようにする。

## 理由
図書室の決まりで、返却期限を過ぎた本に 1 日あたりの料金をかけることになった。いくら払ってもらうかを、返却のときと一覧で確かめたい。

## 完了条件
- 設定ファイル `shelf.toml` の表 `[fees]` に 3 つの設定を足す。どれも 0 以上の整数（円・日）で、負の数や整数でない値は、ほかの設定と同じく設定の誤り（終了コード 2、`エラー: shelf.toml の fees.per_day の値が正しくありません` の形）
  - `per_day`：1 日あたりの料金（既定 0。0 のときは延滞料金をとらない）
  - `grace_days`：料金をとらない猶予の日数（既定 0）
  - `max_per_loan`：1 回の貸し出しの料金の上限（既定 0。0 のときは上限なし）
- 延滞料金は、延滞の日数（いまの `report overdue` の日数）から `grace_days` を引いた日数（0 未満なら 0）に `per_day` を掛け、`max_per_loan` が 0 でなければそれを上限にした額
- `shelf loan return` で、延滞料金が 0 より大きいときだけ、いまの出力の後に `延滞料金は {金額} です` の行を出す（{金額} は `money.format_yen` の書き方。日本語は `1,200円`）。英語は `late fee: {amount}`（`¥1,200` の書き方）
- `shelf report fees` で、いま貸し出し中で延滞料金が 0 より大きいものを、料金の高い順（同じなら貸した日の古い順、それも同じなら貸した順）に並べる
  - 列のキーは `member`・`title`・`days`・`fee`。table の見出しは日本語 `会員`・`題名`・`延滞日数`・`延滞料金`、英語 `Member`・`Title`・`Days overdue`・`Late fee`
  - `fee` は table では金額の書き方、csv と json では円の整数（`report value` の `total` と同じ扱い）。`days` と `fee` は数値の列（table で右に寄せ、json で数のまま出す）
- 例（`uv run python tools/transcript.py --set fees.per_day=30 --set fees.grace_days=2 --set fees.max_per_loan=300` の手順）：`import books books.csv`・`import members members.csv`・`loan lend 1 1` の後、`@2026-04-20 loan return 1` は返却の行・`返却期限を 5 日過ぎていました`・`延滞料金は 90円 です` を出す
- 設定を足すときの決まり（CONTRIBUTING.md）と、文言・コマンドの文書・変更の記録・テストの決まりに従う
- 既存の check と E2E（ゴールデンテスト）が、期待値を変えずに通る
