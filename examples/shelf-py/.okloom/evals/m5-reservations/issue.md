## ゴール
`examples/shelf-py` の shelf で、貸し出し中の本を予約でき、返ってきた本を予約した会員に順に貸せるようにする。

## 理由
人気の本が返ってくると、先に待っていた人より、たまたま来た人が借りてしまう。待っている順を守りたい。

## 完了条件
- `shelf loan reserve BOOK MEMBER` で、貸し出し中の本を予約する。出力は `『{題名}』を {名前} さんの予約に入れました（{順番} 番目）`（{順番} はその本のいまの予約の待ちの順番。1 から。取り消しや貸し出しで前に詰まる）
  - 貸し出し中でない本は予約できない（終了コード 1、`エラー: 『{題名}』は貸し出しできます。予約は要りません`）
  - その本をいま借りている会員と、すでに予約している会員は予約できない（終了コード 1、`エラー: {名前} さんは『{題名}』をもう借りているか予約しています`）
  - 本と会員の指定、ないときの誤りは `loan lend` と同じ
- 予約のある本は、予約の 1 番目の会員にしか貸せない。貸し出し中でない本をほかの会員に `loan lend` すると誤り（終了コード 1、`エラー: 『{題名}』は {1 番目の名前} さんが予約しています`）。1 番目の会員に貸したら、その会員の予約はなくなる
- 予約のある本を `loan return` したら、いまの出力（延滞の行があればその後）に続けて `{1 番目の名前} さんの予約があります` の行を出す
- `shelf loan cancel BOOK MEMBER` で予約を取り消す。出力は `『{題名}』の {名前} さんの予約を取り消しました`。予約していなければ誤り（終了コード 1、`エラー: {名前} さんは『{題名}』を予約していません`）
- `shelf loan reservations` で、予約を本の id の順、同じ本は待ちの順に並べる。`reserved_on` は `YYYY-MM-DD`、`position` はいまの待ちの順番。列のキーは `book_id`・`title`・`member`・`reserved_on`・`position`（`book_id` と `position` は数値の列）。table の見出しは日本語 `本`・`題名`・`会員`・`予約日`・`順番`、英語 `Book`・`Title`・`Member`・`Reserved`・`Position`。`--format` に対応する
- 英語（`--lang en`）の文言は次のとおり
  - `reserved "{title}" for {name} (position {position})`
  - `"{title}" is available; no reservation needed`
  - `{name} already has or has reserved "{title}"`
  - `"{title}" is reserved for {name}`
  - `{name} has a reservation`
  - `cancelled the reservation of "{title}" for {name}`
  - `{name} has not reserved "{title}"`
- 例（`uv run python tools/transcript.py` の手順）：`import books books.csv`・`import members members.csv`・`loan lend 1 1` の後、`@2026-04-02 loan reserve 1 2` は `『銀河鉄道の夜』を 鈴木 一郎 さんの予約に入れました（1 番目）` を出す
- CONTRIBUTING.md の決まりに従う（文言・マイグレーション・コマンドの文書・変更の記録・テスト）
- 既存の check と E2E（ゴールデンテスト）が、期待値を変えずに通る
