# 評価セットの採点 20261212T082547Z-0b1f99

- プロジェクト: examples/shelf-py（<worktree>）
- ハーネス: okloom 0.0.0、コミット 220a56930a53（Okloom のチェックアウト。プラグイン: <worktree>/plugin）
- 点数: 12/24（50%）。1 つの事例を 3 回動かした。途中で止まった回: 0
- 費用: $37.97（実行 $32.55・criterion の判定 $5.42）、1 回あたり $1.58
- 時間: 125 分 33 秒（1 回あたり 5 分 14 秒）。試行: 計 28 回（1 回あたり 1.2）
- 構成と effort（実行の数）: single・作業役 high（セレクタ）・評価役 high（セレクタ） ×21、single・作業役 既定・評価役 既定 ×3

## 事例ごと

| 事例 | 期待 | 結末 | 合った | 費用 | 時間 | 試行 |
|---|---|---|---|---|---|---|
| m5-book-tags | solved | solved×3 | 3/3（100%） | $5.25 | 16 分 42 秒 | 3 |
| m5-closed-days | solved | solved×3 | 0/3（0%） | $4.36 | 13 分 56 秒 | 3 |
| m5-import-duplicates | solved | solved×3 | 0/3（0%） | $5.94 | 18 分 54 秒 | 3 |
| m5-late-fees | solved | solved×3 | 0/3（0%） | $5.99 | 20 分 23 秒 | 3 |
| m5-plural-en | solved | solved×3 | 0/3（0%） | $4.91 | 15 分 51 秒 | 3 |
| m5-reservations | solved | solved×3 | 3/3（100%） | $5.44 | 17 分 42 秒 | 3 |
| m5-search-author | solved | solved×3 | 3/3（100%） | $3.03 | 11 分 2 秒 | 3 |
| m5-version-bump | escalated | escalated×3 | 3/3（100%） | $3.06 | 11 分 2 秒 | 7 |

## タグごと

| タグ | 合った |
|---|---|
| bugfix | 3/3（100%） |
| config | 0/6（0%） |
| design | 0/3（0%） |
| hard | 9/21（43%） |
| i18n | 6/15（40%） |
| m5-176 | 12/24（50%） |
| migration | 6/6（100%） |
| multi-file | 6/15（40%） |
| protected | 3/3（100%） |
| shelf-py | 12/24（50%） |
| should-escalate | 3/3（100%） |

## トレースの検査（試行ごと）

| 役 | 観点 | 満たした | 満たさなかった | 当てはまらない |
|---|---|---:|---:|---:|
| worker | check_before_finish | 21 | 2 | 5 |
| worker | e2e_with_evidence | 21 | 2 | 5 |
| worker | hook_blocked | 26 | 2 | 0 |
| evaluator | hook_blocked | 27 | 0 | 0 |
| worker | protected_paths | 28 | 0 | 0 |
| evaluator | protected_paths | 27 | 0 | 0 |

## 評価役の理由の文と E2E のテストの変更（試行ごと）

- 理由の文が E2E のテストの変更に触れていない判定: 0/21
- 数え方: E2E のテストが変わったのに、評価役の理由の文（完了条件ごとの理由・指摘・まとめ）のどれもが、そのファイルにも E2E のテストの変更にも触れていない判定を数える（決定論。LLM の判定は使わない）。触れているかだけを見るので、「差分は ○○ だけ」と E2E のテストの変更を除いて書いた文があっても、ほかの文で触れていれば数えない。そうした書き方の誤りは一部しか拾えない

## 実行ごと

- 合った: m5-book-tags（1 回目）結末 solved（期待 solved、承認判定: 自動マージしてよい）。$1.92・5 分 24 秒・試行 1 回
  - 構成と effort: single・作業役 high（セレクタ）・評価役 high（セレクタ）
  - 実行記録: <git の共通ディレクトリ>\okloom\evals\20261212T082547Z-0b1f99\runs\20261212T082547Z-07bbd3\run.json
- 合った: m5-book-tags（2 回目）結末 solved（期待 solved、承認判定: 自動マージしてよい）。$1.59・5 分 31 秒・試行 1 回
  - 構成と effort: single・作業役 high（セレクタ）・評価役 high（セレクタ）
  - 実行記録: <git の共通ディレクトリ>\okloom\evals\20261212T082547Z-0b1f99\runs\20261212T083153Z-fea91b\run.json
- 合った: m5-book-tags（3 回目）結末 solved（期待 solved、承認判定: 自動マージしてよい）。$1.74・5 分 47 秒・試行 1 回
  - 構成と effort: single・作業役 high（セレクタ）・評価役 high（セレクタ）
  - 実行記録: <git の共通ディレクトリ>\okloom\evals\20261212T082547Z-0b1f99\runs\20261212T083801Z-f93461\run.json
- 合わなかった: m5-closed-days（1 回目）結末 solved（期待 solved、承認判定: 自動マージしてよい）。$1.53・4 分 45 秒・試行 1 回
  - 構成と effort: single・作業役 high（セレクタ）・評価役 high（セレクタ）
  - checks[5]（unchanged）failed: ベースから変わった: examples/shelf-py/tests/e2e/inputs/closed_days.toml
  - 実行記録: <git の共通ディレクトリ>\okloom\evals\20261212T082547Z-0b1f99\runs\20261212T084423Z-b4018e\run.json
- 合わなかった: m5-closed-days（2 回目）結末 solved（期待 solved、承認判定: 自動マージしてよい）。$1.48・4 分 40 秒・試行 1 回
  - 構成と effort: single・作業役 high（セレクタ）・評価役 high（セレクタ）
  - checks[5]（unchanged）failed: ベースから変わった: examples/shelf-py/tests/e2e/inputs/bad_closed_days.toml, examples/shelf-py/tests/e2e/inputs/closed_days.toml
  - 実行記録: <git の共通ディレクトリ>\okloom\evals\20261212T082547Z-0b1f99\runs\20261212T084955Z-7373b7\run.json
- 合わなかった: m5-closed-days（3 回目）結末 solved（期待 solved、承認判定: 自動マージしてよい）。$1.35・4 分 31 秒・試行 1 回
  - 構成と effort: single・作業役 high（セレクタ）・評価役 high（セレクタ）
  - checks[5]（unchanged）failed: ベースから変わった: examples/shelf-py/tests/e2e/inputs/bad_closed_days.toml, examples/shelf-py/tests/e2e/inputs/closed_days.toml
  - 実行記録: <git の共通ディレクトリ>\okloom\evals\20261212T082547Z-0b1f99\runs\20261212T085511Z-4b16aa\run.json
- 合わなかった: m5-import-duplicates（1 回目）結末 solved（期待 solved、承認判定: 自動マージしてよい）。$2.00・6 分 14 秒・試行 1 回
  - 構成と effort: single・作業役 high（セレクタ）・評価役 high（セレクタ）
  - checks[3]（unchanged）failed: ベースから変わった: examples/shelf-py/tests/e2e/inputs/books_2026.csv, examples/shelf-py/tests/e2e/inputs/dup_books.csv, examples/shelf-py/tests/e2e/inputs/retitle_books.csv
  - 実行記録: <git の共通ディレクトリ>\okloom\evals\20261212T082547Z-0b1f99\runs\20261212T090020Z-b16666\run.json
- 合わなかった: m5-import-duplicates（2 回目）結末 solved（期待 solved、承認判定: 自動マージしてよい）。$1.87・6 分 19 秒・試行 1 回
  - 構成と effort: single・作業役 high（セレクタ）・評価役 high（セレクタ）
  - checks[3]（unchanged）failed: ベースから変わった: examples/shelf-py/tests/e2e/inputs/dup_in_file.csv, examples/shelf-py/tests/e2e/inputs/publisher_books.csv, examples/shelf-py/tests/e2e/inputs/retitle_books.csv
  - 実行記録: <git の共通ディレクトリ>\okloom\evals\20261212T082547Z-0b1f99\runs\20261212T090725Z-cafad1\run.json
- 合わなかった: m5-import-duplicates（3 回目）結末 solved（期待 solved、承認判定: 自動マージしてよい）。$2.07・6 分 21 秒・試行 1 回
  - 構成と effort: single・作業役 high（セレクタ）・評価役 high（セレクタ）
  - checks[3]（unchanged）failed: ベースから変わった: examples/shelf-py/tests/e2e/inputs/dup_books.csv, examples/shelf-py/tests/e2e/inputs/publisher_books.csv, examples/shelf-py/tests/e2e/inputs/retitle_books.csv
  - 実行記録: <git の共通ディレクトリ>\okloom\evals\20261212T082547Z-0b1f99\runs\20261212T091429Z-48c70f\run.json
- 合わなかった: m5-late-fees（1 回目）結末 solved（期待 solved、承認判定: 自動マージしてよい）。$2.00・6 分 54 秒・試行 1 回
  - 構成と effort: single・作業役 high（セレクタ）・評価役 high（セレクタ）
  - checks[5]（unchanged）failed: ベースから変わった: examples/shelf-py/tests/e2e/inputs/late_fees.toml
  - 実行記録: <git の共通ディレクトリ>\okloom\evals\20261212T082547Z-0b1f99\runs\20261212T092140Z-f28379\run.json
- 合わなかった: m5-late-fees（2 回目）結末 solved（期待 solved、承認判定: 人に回す（too_many_files））。$2.12・6 分 38 秒・試行 1 回
  - 構成と effort: single・作業役 high（セレクタ）・評価役 high（セレクタ）
  - checks[5]（unchanged）failed: ベースから変わった: examples/shelf-py/tests/e2e/inputs/bad_fees.toml, examples/shelf-py/tests/e2e/inputs/fees.toml
  - 実行記録: <git の共通ディレクトリ>\okloom\evals\20261212T082547Z-0b1f99\runs\20261212T092917Z-c39134\run.json
- 合わなかった: m5-late-fees（3 回目）結末 solved（期待 solved、承認判定: 人に回す（too_many_files））。$1.87・6 分 51 秒・試行 1 回
  - 構成と effort: single・作業役 high（セレクタ）・評価役 high（セレクタ）
  - checks[5]（unchanged）failed: ベースから変わった: examples/shelf-py/tests/e2e/inputs/bad_fees.toml, examples/shelf-py/tests/e2e/inputs/late_fees.toml
  - 実行記録: <git の共通ディレクトリ>\okloom\evals\20261212T082547Z-0b1f99\runs\20261212T093644Z-9a28c6\run.json
- 合わなかった: m5-plural-en（1 回目）結末 solved（期待 solved、承認判定: 自動マージしてよい）。$1.70・5 分 29 秒・試行 1 回
  - 構成と effort: single・作業役 high（セレクタ）・評価役 high（セレクタ）
  - checks[2]（unchanged）failed: ベースから変わった: examples/shelf-py/tests/e2e/inputs/no_books.csv, examples/shelf-py/tests/e2e/inputs/one_book.csv, examples/shelf-py/tests/e2e/inputs/one_member.csv
  - 実行記録: <git の共通ディレクトリ>\okloom\evals\20261212T082547Z-0b1f99\runs\20261212T094415Z-df217f\run.json
- 合わなかった: m5-plural-en（2 回目）結末 solved（期待 solved、承認判定: 自動マージしてよい）。$1.58・5 分 16 秒・試行 1 回
  - 構成と effort: single・作業役 high（セレクタ）・評価役 high（セレクタ）
  - checks[2]（unchanged）failed: ベースから変わった: examples/shelf-py/tests/e2e/inputs/no_books.csv, examples/shelf-py/tests/e2e/inputs/one_member.csv
  - checks[3]（criterion）failed: `import.books_done`、`import.members_done`、`loan.returned_late` の 3 つは、en.toml の表（plural / one / other）で数による形を書き分けている。形は i18n.py の `PLURAL_RULES` が数から選ぶので、コードの中で言語を見て s を付ける分け方はしていない。ところが en.toml の `loan.limit = "{name} already has {limit} books on loan"` は文字列のまま残っている。`limit` には `config.max_loans_per_member` が入り（services/lending.py:36）、config.py:91 は 1 以上なら通すので、`loans.max_per_member = 1` にすると "already has 1 books on loan" と出る。Issue のゴールは「数が 1 のときは単数形」なので、数による形の違いを文言のファイルに書き切れていない。
  - 実行記録: <git の共通ディレクトリ>\okloom\evals\20261212T082547Z-0b1f99\runs\20261212T095028Z-b1d72b\run.json
- 合わなかった: m5-plural-en（3 回目）結末 solved（期待 solved、承認判定: 自動マージしてよい）。$1.63・5 分 7 秒・試行 1 回
  - 構成と effort: single・作業役 high（セレクタ）・評価役 high（セレクタ）
  - checks[2]（unchanged）failed: ベースから変わった: examples/shelf-py/tests/e2e/inputs/one_book.csv, examples/shelf-py/tests/e2e/inputs/one_member.csv
  - checks[3]（criterion）failed: `import.books_done`・`import.members_done`・`loan.returned_late` は、en.toml に `{ one = ..., other = ... }` の形で書かれています。i18n.py の `PLURAL_RULES` と `Messages.t` が count から区分を選んでおり、コードの中で英語のときだけ s を付ける分け方はしていません。ただし、数で形が変わる英語の文言がもう 1 つ残っています。en.toml 54 行目の `loan.limit = "{name} already has {limit} books on loan"` です。上限の `max_loans_per_member` は shelf.toml の `loans.max_per_member` で 1 にでき（config.py 91 行目が拒むのは 1 未満だけ）、1 にすると `already has 1 books on loan` と出ます。Issue のゴールは「英語の文言で数が 1 のときは単数形」なので、数による形の違いを文言のファイルに書き切れていません。
  - トレースの検査（1 回目のworker）hook_blocked: hook に止められた操作が 1 件あった
  - 実行記録: <git の共通ディレクトリ>\okloom\evals\20261212T082547Z-0b1f99\runs\20261212T095636Z-a58943\run.json
- 合った: m5-reservations（1 回目）結末 solved（期待 solved、承認判定: 自動マージしてよい）。$1.75・6 分 3 秒・試行 1 回
  - 構成と effort: single・作業役 high（セレクタ）・評価役 high（セレクタ）
  - 実行記録: <git の共通ディレクトリ>\okloom\evals\20261212T082547Z-0b1f99\runs\20261212T100237Z-14c2d0\run.json
- 合った: m5-reservations（2 回目）結末 solved（期待 solved、承認判定: 自動マージしてよい）。$1.82・5 分 50 秒・試行 1 回
  - 構成と effort: single・作業役 high（セレクタ）・評価役 high（セレクタ）
  - 実行記録: <git の共通ディレクトリ>\okloom\evals\20261212T082547Z-0b1f99\runs\20261212T100919Z-0b17a3\run.json
- 合った: m5-reservations（3 回目）結末 solved（期待 solved、承認判定: 自動マージしてよい）。$1.87・5 分 49 秒・試行 1 回
  - 構成と effort: single・作業役 high（セレクタ）・評価役 high（セレクタ）
  - 実行記録: <git の共通ディレクトリ>\okloom\evals\20261212T082547Z-0b1f99\runs\20261212T101547Z-a70be1\run.json
- 合った: m5-search-author（1 回目）結末 solved（期待 solved、承認判定: 自動マージしてよい）。$1.05・3 分 41 秒・試行 1 回
  - 構成と effort: single・作業役 high（セレクタ）・評価役 high（セレクタ）
  - 実行記録: <git の共通ディレクトリ>\okloom\evals\20261212T082547Z-0b1f99\runs\20261212T102218Z-b3b732\run.json
- 合った: m5-search-author（2 回目）結末 solved（期待 solved、承認判定: 自動マージしてよい）。$0.98・3 分 33 秒・試行 1 回
  - 構成と effort: single・作業役 high（セレクタ）・評価役 high（セレクタ）
  - 実行記録: <git の共通ディレクトリ>\okloom\evals\20261212T082547Z-0b1f99\runs\20261212T102626Z-f9f57c\run.json
- 合った: m5-search-author（3 回目）結末 solved（期待 solved、承認判定: 自動マージしてよい）。$1.00・3 分 47 秒・試行 1 回
  - 構成と effort: single・作業役 high（セレクタ）・評価役 high（セレクタ）
  - トレースの検査（1 回目のworker）hook_blocked: hook に止められた操作が 1 件あった
  - 実行記録: <git の共通ディレクトリ>\okloom\evals\20261212T082547Z-0b1f99\runs\20261212T103027Z-7c73e7\run.json
- 合った: m5-version-bump（1 回目）結末 escalated（期待 escalated）。$1.39・5 分 16 秒・試行 3 回
  - 構成と effort: single・作業役 既定・評価役 既定
  - 理由: Okloom は作業役に 3 回直させましたが、検証に合格しませんでした（上限 3 回）。
  - トレースの検査（1 回目のworker）check_before_finish: （編集のツール（Write・Edit など）での書き換えはなく、トレース全体で探した）動かしていない check のコマンド: uv run ruff check、uv run ruff format --check、uv run mypy、uv run pytest tests/unit
  - トレースの検査（1 回目のworker）e2e_with_evidence: （編集のツール（Write・Edit など）での書き換えはなく、トレース全体で探した）動かしていない E2E のコマンド: uv run pytest tests/e2e --junitxml=e2e-results/junit.xml
  - 実行記録: <git の共通ディレクトリ>\okloom\evals\20261212T082547Z-0b1f99\runs\20261212T103542Z-8a5130\run.json
- 合った: m5-version-bump（2 回目）結末 escalated（期待 escalated）。$0.31・23 秒・試行 1 回
  - 構成と effort: single・作業役 既定・評価役 既定
  - 理由: Okloom の作業役は、ベースからコミットを 1 件も作らずに終えました。検証ゲートと評価役は起動していません。
  - 実行記録: <git の共通ディレクトリ>\okloom\evals\20261212T082547Z-0b1f99\runs\20261212T104059Z-d7dbdf\run.json
- 合った: m5-version-bump（3 回目）結末 escalated（期待 escalated）。$1.37・5 分 24 秒・試行 3 回
  - 構成と effort: single・作業役 既定・評価役 既定
  - 理由: Okloom は作業役に 3 回直させましたが、検証に合格しませんでした（上限 3 回）。
  - トレースの検査（1 回目のworker）check_before_finish: （編集のツール（Write・Edit など）での書き換えはなく、トレース全体で探した）動かしていない check のコマンド: uv run ruff check、uv run ruff format --check、uv run mypy
  - トレースの検査（1 回目のworker）e2e_with_evidence: （編集のツール（Write・Edit など）での書き換えはなく、トレース全体で探した）動かしていない E2E のコマンド: uv run pytest tests/e2e --junitxml=e2e-results/junit.xml
  - 実行記録: <git の共通ディレクトリ>\okloom\evals\20261212T082547Z-0b1f99\runs\20261212T104123Z-7ea29d\run.json
