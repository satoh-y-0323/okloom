## ゴール
csvsum に `--sqlite FILE` を足し、集計の結果を SQLite のデータベースに書き出せるようにする。

## 理由
集計の結果をほかの道具（BI や SQL）で続けて使いたい。いまは CSV か JSON を取り込み直す必要がある。

## 完了条件
- `--sqlite out.db` を渡すと、結果を `out.db` の表 `summary` に書く。列は `--group-by` の列名と集計の名前（`sum` など）
- 標準出力には、いまと同じく結果を出す
- 単体テストと E2E を足す
- README の引数の表に `--sqlite` を書き、backlog から外す
- 既存の check と E2E（ゴールデンテスト）が通る
