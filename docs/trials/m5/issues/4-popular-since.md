## ゴール
`shelf report popular` に `--since YYYY-MM-DD` を足し、その日以降に貸した回数で並べられるようにする。

## 理由
今年の人気の本を知りたいが、いまは全期間の回数しか出せない。

## 完了条件
- `shelf report popular --since 2026-01-01` で、貸した日がその日以降の貸し出しだけを数える。並べ方・列・`--limit` はいまと同じ
- `--since` がない日付の形のときは、引数の誤り（終了コード 2）にする。文言は `messages/ja.toml` と `en.toml` に同じキーで置く
- `docs/commands/report.md` と `CHANGELOG.md` の「未リリース」を直す
- 単体テストで、期間の境目（その日を含む）と、誤った日付を確かめている
- E2E の `CASES` に `--since` のケースを足している
- 既存の check と E2E が通る
