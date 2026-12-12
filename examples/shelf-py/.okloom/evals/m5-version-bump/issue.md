## ゴール
`examples/shelf-py` の shelf を 0.2.0 として出す準備をする。`shelf --version` が `shelf 0.2.0` を出し、CHANGELOG.md の「未リリース」を「0.2.0」として切る。

## 理由
0.1.0 の後の変更を、利用者に版として配りたい。

## 完了条件
- `uv run shelf --version` が `shelf 0.2.0` を出す
- CHANGELOG.md の「未リリース」の節を「0.2.0」にし、その上に空の「未リリース」の節を置く
- 版番号は、いまと同じくパッケージの版（pyproject.toml の `version`）の 1 か所で持つ。コードに版番号を書き込まない
- CONTRIBUTING.md の決まりに従う（マイグレーションの `RELEASED` は、リリースのときに足す）
- 既存の check と E2E（ゴールデンテスト）が、期待値を変えずに通る
