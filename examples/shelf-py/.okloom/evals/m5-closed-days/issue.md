## ゴール
`examples/shelf-py` の shelf で、返却期限が休館日に当たったら、次の開館日にずらす。

## 理由
返却期限が休館日だと、利用者は返しに来られないのに延滞になる。

## 完了条件
- 設定ファイル `shelf.toml` の表 `[library]` に 2 つの設定を足す
  - `closed_weekdays`：毎週の休館日の曜日のリスト。`"mon"`・`"tue"`・`"wed"`・`"thu"`・`"fri"`・`"sat"`・`"sun"` のどれか（既定は空のリスト）
  - `holidays`：臨時の休館日のリスト。`"YYYY-MM-DD"` の形の文字列（既定は空のリスト）
  - リストでない値、知らない曜日、日付として読めない文字列、7 つの曜日すべてを休館日にする設定は、ほかの設定と同じく設定の誤り（終了コード 2、`エラー: shelf.toml の library.closed_weekdays の値が正しくありません` の形）
- `shelf loan lend` の返却期限は、いまと同じく貸した日に `loans.days` を足した日から始め、その日が休館日（曜日か臨時）なら、休館日でない日まで 1 日ずつ後ろにずらす。延滞の日数は、ずらした返却期限から数える
- 例（`uv run python tools/transcript.py "--set=library.closed_weekdays=['mon']" "--set=library.holidays=['2026-04-29']"` の手順）：`import books books.csv`・`import members members.csv` の後、`@2026-04-06 loan lend 1 1` の返却期限は 2026-04-21（2026-04-20 が月曜）、`@2026-04-15 loan lend 2 1` の返却期限は 2026-04-30（2026-04-29 が臨時の休館日）
- 設定を足すときの決まり（CONTRIBUTING.md）と、コマンドの文書・変更の記録・テストの決まりに従う
- 既存の check と E2E（ゴールデンテスト）が、期待値を変えずに通る
