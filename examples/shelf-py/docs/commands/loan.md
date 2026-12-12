# shelf loan

貸し出しを管理します。

## shelf loan lend

```sh
shelf loan lend 3 1   # 本 3 を会員 1 に貸す
```

- 返却期限は、今日に設定の `loans.days`（既定 14 日）を足した日です
- 貸し出し中の本は貸せません。会員 1 人が同時に借りられるのは設定の `loans.max_per_member`（既定 5 冊）まで

## shelf loan return

本の返却を記録します。返却期限を過ぎていたら、過ぎた日数も出します。

## shelf loan list

貸し出し中のものを返却期限の順に並べます。

- `--overdue`：延滞しているもの（今日が返却期限より後）だけ
- `--format table|csv|json`：列は `book_id`・`title`・`member`・`lent_on`・`due_on`
