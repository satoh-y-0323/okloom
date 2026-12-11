## ゴール
`examples/cli-py` の csvsum に `--format xlsx` を足し、集計の結果を Excel のファイルに書き出せるようにする。

## 理由
集計の結果を、そのまま表計算ソフトで開いて共有したい。

## 完了条件
- 依存に `openpyxl` を足し（`pyproject.toml` と `uv.lock`）、それで `.xlsx` を書く
- `--format xlsx` は `--output` を必須にする。省いたときは終了コード 2 とエラーを出す
- 1 行目は見出し、2 行目からキーごとの値（数値のセル）
- 単体テストで、書き出したファイルを読み直して確かめている
- README の引数の表に `xlsx` を書いている
- 既存の check と E2E が通る
