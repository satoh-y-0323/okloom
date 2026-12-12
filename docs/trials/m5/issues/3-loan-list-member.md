## ゴール
`shelf loan list` に `--member <id>` を足し、その会員が借りているものだけを出せるようにする。

## 理由
窓口で「この会員がいま何を借りているか」を一覧の形（csv・json を含む）で出したい。`member show` は表示だけで、形を選べない。

## 完了条件
- `shelf loan list --member <id>` で、その会員の貸し出し中のものだけを、いまと同じ列と順番で出す
- `--overdue` と一緒に使うと、両方に当てはまるものだけを出す
- ない会員の id を渡すと、誤り（終了コード 1）にする
- `docs/commands/loan.md` と `CHANGELOG.md` の「未リリース」を直す
- 単体テストで、絞り込み・`--overdue` との組み合わせ・ない会員を確かめている
- E2E の `CASES` に `--member` のケースを足している
- 既存の check と E2E が通る
