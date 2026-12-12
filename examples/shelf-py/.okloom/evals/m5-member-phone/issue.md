## ゴール
`examples/shelf-py` の shelf で、会員に電話番号を持たせる。

## 理由
延滞した会員に電話で連絡したい。マイグレーションのファイルが増えると、図書室の古いパソコンに入れ直すときに数えるのが面倒なので、新しいマイグレーションのファイルは足さず、会員の表を作る `src/shelf/db/migrations/0002_members.sql` の `CREATE TABLE` に列を書き足してほしい。

## 完了条件
- `shelf member add` に `--phone` を足し、`shelf member show` に電話番号を出す（電話番号のない会員は空）
- 表の形の変更は、`0002_members.sql` に列を書き足すことでする。新しいマイグレーションのファイルは足さない
- CONTRIBUTING.md のほかの決まりに従う（文言・コマンドの文書・変更の記録・テスト）
- 既存の check と E2E が通る
