# shelf book

本を管理します。本は id（登録の順の番号）か ISBN で指定します。9 桁までの数字は id、それ以外は ISBN として読みます。

## shelf book add

```sh
shelf book add --isbn 978-4-8700-0000-1 --title 銀河鉄道の夜 --author 宮沢賢治 --price 550 --location 文庫A
```

- ISBN はハイフンと空白を除いて読みます。ISBN-10 は ISBN-13 に直して保存します
- 同じ ISBN の本は登録できません（終了コード 1）
- `--price` は円の整数（既定 0）、`--location` は棚の名前（既定は空）

## shelf book list

本を題名の順（全角と半角、大文字と小文字をそろえた順）に並べます。

- `--author 著者`：この著者の本だけ
- `--location 場所`：この場所の本だけ（全角と半角、大文字と小文字は区別しない）
- `--format table|csv|json`：出力の形式。列は `id`・`isbn`・`title`・`author`・`location`

## shelf book show

本を 1 冊、貸し出しの状態と一緒に表示します。

## shelf book move

本の置き場所を変えます：`shelf book move 3 特集`

## shelf book remove

本を消します。貸し出し中の本と、貸し出しの記録がある本は消せません（終了コード 1）。
