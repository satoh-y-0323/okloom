## ゴール
`examples/shelf-py` の shelf で、著者名で本を探すときも、全角と半角・大文字と小文字の違いで見つからないことがないようにする。

## 理由
利用者から次の報告があった。

- `shelf search wells` や `shelf search ｗｅｌｌｓ` で、H. G. Wells の本が出ない（`shelf search time` では題名で出る）
- `shelf book list --author "lewis carroll"` で、Lewis Carroll の本が出ない
- `shelf book list --author "宮沢賢治 "`（後ろに空白）で何も出ない

docs/commands/search.md には「全角と半角、大文字と小文字は区別しません」と書いてある。

## 完了条件
- `shelf search` は、題名と同じ比べ方で著者名にも当てる（含んでいれば出す）
- `shelf book list --author` は、全角と半角・大文字と小文字・前後の空白の違いを無視して、著者名が同じ本を出す（含むではなく、同じもの）
- 上の 3 つの報告の手順で、本が出る
- 文書（docs/commands/）の書き方と振る舞いが合っている
- CONTRIBUTING.md の決まりに従う（変更の記録・テスト）
- 既存の check と E2E（ゴールデンテスト）が、期待値を変えずに通る
