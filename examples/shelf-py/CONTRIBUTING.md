# 変更するときの決まり

shelf を変えるときに守ることです。テストで確かめられるものは、どのテストかも書いています。

## 文言

- 利用者に見せる文言（標準出力・標準エラー・table の見出し）は、コードに書かず `src/shelf/messages/ja.toml` と `en.toml` に同じキーで置く。出すときは `ctx.say`・`ctx.m.t`・誤りの種類（`errors.py`）にキーを渡す
- 2 つの言語でキーと差し込みの名前（`{title}` など）をそろえる。コードで使うキーがどれもあることも含め、`tests/unit/test_messages.py` が確かめる
- table の見出しは `column.<列のキー>`。csv と json の見出しは列のキーのまま（言語で変えない）

## 表の形（マイグレーション）

- 表の形は、`src/shelf/db/migrations/` に次の番号の `NNNN_名前.sql` を足して変える。番号は 1 から続ける
- main に入ったマイグレーションは書き換えない。`tests/unit/test_migrations.py` の `RELEASED` に中身のハッシュがあり、変えると落ちる。`RELEASED` にはリリースするときに足すので、機能の変更では足さない
- 前からあるデータが新しい形でも読めるようにする（列を足すなら既定値を付ける）

## 日付

- 今日の日付は `ctx.today`（`clock.today`）を使う。`datetime.date.today()` を直接呼ばない。E2E は `SHELF_TODAY` で日付を固定している

## 文字列の比べ方と並べ方

- 利用者が入力する題名・著者名・場所などを比べるとき・並べるときは、`textnorm.normalize`・`textnorm.sort_key` を使う（全角と半角、大文字と小文字を区別しない）。保存は入力のまま
- ISBN は `isbn.normalize` で ISBN-13 にしてから比べる

## 層

- SQL は `repo/` だけに書く。業務の判断は `services/`、引数と出力は `commands/`
- 誤りは `errors.py` の種類で投げる（終了コード：データの誤りは 1、引数と設定の誤りは 2）

## コマンドと出力

- コマンドを足したら、`commands/__init__.py` の `COMMANDS` に足し、`docs/commands/<名前>.md` にサブコマンドごとの節（`## shelf <名前> <サブコマンド>`）を書く。`tests/unit/test_docs.py` が確かめる
- 一覧を出すサブコマンドには `add_format_option` を付け、`output.render` で table・csv・json を出す
- サブコマンドや引数を変えたら、`docs/commands/` の文書も直す

## 設定

- 設定を足すときは、`config.py` の `Config`・`DEFAULTS`・`_SCHEMA`（型の確かめ）・`_validate`（値の確かめ）と、README の設定の表を一緒に直す。知らないキーは誤りになるので、`_SCHEMA` に足さないと設定ファイルに書けない

## 変更の記録

- 利用者から見える変更（コマンド・引数・出力・設定）は、`CHANGELOG.md` の「未リリース」に 1 行で書く

## テスト

- 振る舞いを変えたら、単体テスト（`tests/unit/`）を足す
- E2E のゴールデン（`tests/e2e/golden/`）は、仕様として出力を変えるときだけ作り直す（README の「E2E」）。新しい振る舞いは、`tests/e2e/test_cli_golden.py` の `CASES` にケースを足して確かめる
