## ゴール
`examples/cli-py` の csvsum で、`--agg median` を使ってキーごとの中央値を出せるようにする。

## 理由
売上の額は大口の 1 件で平均が大きく動く。キーごとの代表的な額を見るのに、外れ値に引っぱられない中央値がほしい。

## 完了条件
- `uv run csvsum data/sales.csv -g region -v amount -a median` が、キーの昇順で `region,median` の見出しと各キーの中央値を出す（大阪は 400、札幌は 420、東京は 450）
- 値の個数が偶数のときは、真ん中の 2 つの平均にする
- `--format json` でも同じ値が出る（キーは `median`）
- `--agg median` で `--value` を省いたときは、sum・mean と同じく終了コード 2 とエラーを出す
- 単体テストで、median の集計（奇数個・偶数個・小数を含む）を確かめている
- README の引数の表に median を書いている
- 既存の check と E2E（ゴールデンテスト）が通る

## 参考
- 試行用の Issue（#62 の M2 通し試験）。Okloom が処理し、規則に当たらなければ自動でマージする
