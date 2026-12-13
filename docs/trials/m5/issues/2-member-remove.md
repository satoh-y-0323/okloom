## ゴール
会員を削除するサブコマンド `shelf member remove <id>` を足す。

## 理由
退会した会員を消す手段がなく、一覧に残り続ける。貸し出しの記録を壊さないよう、借りている本がある会員は消さない。

## 完了条件
- `shelf member remove <id>` で会員を削除し、削除した会員の名前を出す
- ない id を渡すと、誤り（終了コード 1）にする
- 貸し出し中の本がある会員は削除せず、誤り（終了コード 1）にして、借りている冊数を出す
- 返却済みの貸し出しの記録がある会員は削除できる。返却済みの記録と `report popular` の回数は変わらない
- 文言は `messages/ja.toml` と `en.toml` に同じキーで置く（CONTRIBUTING.md の「文言」）
- SQL は `repo/` に、判断は `services/` に、引数と出力は `commands/` に書く（CONTRIBUTING.md の「層」）
- `docs/commands/member.md` に `## shelf member remove` の節を足し、README のコマンドの表を直す
- `CHANGELOG.md` の「未リリース」に 1 行で書く
- 単体テストで、削除できる場合・ない id・貸し出し中・返却済みの記録がある場合を確かめている
- E2E の `CASES` に、削除と貸し出し中で断る手順のケースを足している
- 既存の check と E2E が通る
