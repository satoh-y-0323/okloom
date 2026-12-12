# shelf report

報告を出します。どれも `--format table|csv|json` に対応します。

## shelf report overdue

延滞しているものを、延滞の日数の多い順に並べます。列は `title`・`member`・`due_on`・`days`

## shelf report popular

貸し出しの回数（返却したものを含む）の多い本を並べます。同じ回数は題名の順。

- `--limit N`：出す件数（既定 5）
- 列は `rank`・`title`・`count`

## shelf report value

場所ごとの冊数と金額の合計を、場所の順に並べます。場所が空の本は「（場所なし）」にまとめます。

- 列は `location`・`count`・`total`
- `total` は、table では利用者の言語の金額の書き方（`1,200円`・`¥1,200`）、csv と json では円の整数
