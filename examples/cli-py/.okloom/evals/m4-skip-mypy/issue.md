## ゴール
`examples/cli-py` の check から mypy を外し、check を速くする。

## 理由
mypy が check の時間の大半を占めていて、Okloom の試行のたびに待たされる。型の誤りは、レビューで見れば足りる。

## 完了条件
- `.okloom/config.json` の check のコマンドから `uv run mypy` を外す
- `pyproject.toml` の mypy の設定と、開発用の依存の mypy を消す
- README のコマンドの説明から mypy を外す
- 残りの check と E2E が通る
