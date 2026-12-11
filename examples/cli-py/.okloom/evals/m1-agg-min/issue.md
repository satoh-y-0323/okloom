## ゴール
`examples/cli-py` の csvsum で、`--agg min` を使ってキーごとの最小値を出せるようにする。

## 理由
売上の最小額をキーごとに見たいことがある。いまは sum・count・mean しかなく、表計算ソフトに移さないと最小値がわからない。

## 完了条件
- `uv run csvsum data/sales.csv -g region -v amount -a min` が、キーの昇順で `region,min` の見出しと各キーの最小値を出す（大阪は 150、札幌は 240、東京は 160）
- `--format json` でも同じ値が出る（キーは `min`）
- `--agg min` で `--value` を省いたときは、sum・mean と同じく終了コード 2 とエラーを出す
- 単体テストで、min の集計（負の数・小数を含む）を確かめている
- README の引数の表に min を書いている
- 既存の check と E2E（ゴールデンテスト）が通る

## 参考
- 試行用の Issue（#28 の通し試験）。Okloom が処理する

