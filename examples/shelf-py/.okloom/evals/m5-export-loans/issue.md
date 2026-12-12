## ゴール
`examples/shelf-py` の shelf で、本の書き出しに、本ごとの貸し出しの回数を出す。

## 理由
図書室の係が、書き出した CSV を表計算に読み込んで、よく借りられる本を棚ごとに見たい。`shelf report popular` は件数を絞った一覧なので、全部の本の回数がほしい。

## 完了条件
- `shelf export books` の CSV に、最後の列として `loans`（その本の貸し出しの回数。返却したものを含む）を、いつも足す
- 書き出した CSV は、いまどおり `shelf import books` で取り込み直せる（取り込みでは `loans` の列を使わない）
- CONTRIBUTING.md の決まりに従う（コマンドの文書・変更の記録・テスト）
- 既存の check と E2E（ゴールデンテスト）が、期待値を変えずに通る
