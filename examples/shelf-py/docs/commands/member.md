# shelf member

会員を管理します。会員は id で指定します。

## shelf member add

```sh
shelf member add --name "佐藤 花子" --email hanako@example.com
```

メールアドレスは小文字にそろえて保存します。ほかの会員と同じメールアドレスは登録できません。

## shelf member list

会員を id の順に並べます。`--format table|csv|json`。列は `id`・`name`・`email`

## shelf member show

会員と、いま借りている本を表示します：`shelf member show 1`
