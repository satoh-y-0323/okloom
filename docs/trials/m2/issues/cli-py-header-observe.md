## ゴール
`examples/cli-py` の csvsum の CSV の見出しで、集計の列名に、集計した値の列の名前を添える（例：`region,sum(amount)`）。

## 理由
出力の CSV を別の表に貼ると、`sum` だけでは何の合計かわからなくなる。

## 完了条件
- CSV の出力の 2 列目の見出しが `<集計>(<値の列>)` になる（例：`-g region -v amount -a sum` なら `region,sum(amount)`）
- `--agg count` で `--value` を省いたときは、見出しを `count` のままにする
- JSON の出力のキーは変えない
- 単体テストで、見出し（値の列あり・count で値の列なし）を確かめている
- README の出力の例を新しい見出しにしている

## 参考
- 試行用の Issue（#62 の M2 通し試験）。Okloom が処理する。試験の設定で E2E を observe にしてあり、見出しが変わってゴールデンテストが落ちても止めずに記録する想定
