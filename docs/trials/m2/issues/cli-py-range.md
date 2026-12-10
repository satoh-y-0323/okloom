## ゴール
`examples/cli-py` の csvsum で、`--agg range` を使ってキーごとの値の幅（最大値 − 最小値）を出せるようにする。

## 理由
地域ごとに売上の額のばらつきを手早く見たい。最大と最小を別々に出して引き算するのは手間がかかる。

## 完了条件
- `uv run csvsum data/sales.csv -g region -v amount -a range` が、キーの昇順で `region,range` の見出しと各キーの幅を出す（大阪は 1050、札幌は 360、東京は 740.50）
- `--format json` でも同じ値が出る（キーは `range`）
- `--agg range` で `--value` を省いたときは、sum・mean と同じく終了コード 2 とエラーを出す
- 単体テストで、range の集計（値が 1 つ・負の数・小数を含む）を確かめている
- README の引数の表に range を書いている
- 既存の check と E2E（ゴールデンテスト）が通る

## 参考
- 試行用の Issue（#62 の M2 通し試験）。Okloom が処理する。試験の設定で費用の上限を小さくしてあり、上限で止まって人に回る想定
