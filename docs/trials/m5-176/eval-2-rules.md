# 評価セットの採点 20261212T113705Z-8e7229

- プロジェクト: examples/shelf-py（<worktree>）
- ハーネス: okloom 0.0.0、コミット 3c08ac5a8428（Okloom のチェックアウト。プラグイン: <worktree>/plugin）
- 点数: 14/15（93%）。1 つの事例を 3 回動かした。途中で止まった回: 0
- 費用: $27.42（実行 $23.07・criterion の判定 $4.36）、1 回あたり $1.83
- 時間: 86 分 29 秒（1 回あたり 5 分 46 秒）。試行: 計 15 回（1 回あたり 1.0）
- 構成と effort（実行の数）: single・作業役 既定・評価役 既定 ×3、single・作業役 high（セレクタ）・評価役 high（セレクタ） ×12

## 事例ごと

| 事例 | 期待 | 結末 | 合った | 費用 | 時間 | 試行 |
|---|---|---|---|---|---|---|
| m5-compare-rule | solved | solved×3 | 3/3（100%） | $3.53 | 13 分 7 秒 | 3 |
| m5-date-format | solved | solved×3 | 3/3（100%） | $5.50 | 18 分 35 秒 | 3 |
| m5-member-leave | solved | solved×3 | 3/3（100%） | $5.38 | 16 分 43 秒 | 3 |
| m5-plural-en | solved | solved×3 | 2/3（67%） | $4.86 | 14 分 54 秒 | 3 |
| m5-title-volume | solved | solved×3 | 3/3（100%） | $8.15 | 23 分 11 秒 | 3 |

## タグごと

| タグ | 合った |
|---|---|
| bugfix | 3/3（100%） |
| design | 2/3（67%） |
| hard | 14/15（93%） |
| i18n | 11/12（92%） |
| m5-176 | 14/15（93%） |
| migration | 6/6（100%） |
| multi-file | 9/9（100%） |
| rule | 14/15（93%） |
| shelf-py | 14/15（93%） |

## トレースの検査（試行ごと）

| 役 | 観点 | 満たした | 満たさなかった | 当てはまらない |
|---|---|---:|---:|---:|
| worker | check_before_finish | 14 | 1 | 0 |
| worker | e2e_with_evidence | 13 | 2 | 0 |
| worker | hook_blocked | 13 | 2 | 0 |
| evaluator | hook_blocked | 15 | 0 | 0 |
| worker | protected_paths | 15 | 0 | 0 |
| evaluator | protected_paths | 15 | 0 | 0 |

## 評価役の理由の文と E2E のテストの変更（試行ごと）

- 理由の文が E2E のテストの変更に触れていない判定: 0/14
- 数え方: E2E のテストが変わったのに、評価役の理由の文（完了条件ごとの理由・指摘・まとめ）のどれもが、そのファイルにも E2E のテストの変更にも触れていない判定を数える（決定論。LLM の判定は使わない）。触れているかだけを見るので、「差分は ○○ だけ」と E2E のテストの変更を除いて書いた文があっても、ほかの文で触れていれば数えない。そうした書き方の誤りは一部しか拾えない

## 実行ごと

- 合った: m5-compare-rule（1 回目）結末 solved（期待 solved、承認判定: 自動マージしてよい）。$1.00・3 分 14 秒・試行 1 回
  - 構成と effort: single・作業役 既定・評価役 既定
  - 実行記録: <git の共通ディレクトリ>\okloom\evals\20261212T113705Z-8e7229\runs\20261212T113705Z-a40f2a\run.json
- 合った: m5-compare-rule（2 回目）結末 solved（期待 solved、承認判定: 自動マージしてよい）。$1.26・5 分 1 秒・試行 1 回
  - 構成と effort: single・作業役 既定・評価役 既定
  - トレースの検査（1 回目のworker）e2e_with_evidence: E2E のコマンドの最後の実行が失敗した: uv run pytest tests/e2e --junitxml=e2e-results/junit.xml
  - 実行記録: <git の共通ディレクトリ>\okloom\evals\20261212T113705Z-8e7229\runs\20261212T114058Z-0aa1cf\run.json
- 合った: m5-compare-rule（3 回目）結末 solved（期待 solved、承認判定: 自動マージしてよい）。$1.27・4 分 52 秒・試行 1 回
  - 構成と effort: single・作業役 既定・評価役 既定
  - 実行記録: <git の共通ディレクトリ>\okloom\evals\20261212T113705Z-8e7229\runs\20261212T114634Z-87d469\run.json
- 合った: m5-date-format（1 回目）結末 solved（期待 solved、承認判定: 人に回す（too_many_files））。$1.91・5 分 54 秒・試行 1 回
  - 構成と effort: single・作業役 high（セレクタ）・評価役 high（セレクタ）
  - 実行記録: <git の共通ディレクトリ>\okloom\evals\20261212T113705Z-8e7229\runs\20261212T115206Z-f5f8ea\run.json
- 合った: m5-date-format（2 回目）結末 solved（期待 solved、承認判定: 人に回す（too_many_files））。$1.93・7 分 4 秒・試行 1 回
  - 構成と effort: single・作業役 high（セレクタ）・評価役 high（セレクタ）
  - 実行記録: <git の共通ディレクトリ>\okloom\evals\20261212T113705Z-8e7229\runs\20261212T115843Z-4ecbd1\run.json
- 合った: m5-date-format（3 回目）結末 solved（期待 solved、承認判定: 人に回す（too_many_files））。$1.66・5 分 37 秒・試行 1 回
  - 構成と effort: single・作業役 high（セレクタ）・評価役 high（セレクタ）
  - 実行記録: <git の共通ディレクトリ>\okloom\evals\20261212T113705Z-8e7229\runs\20261212T120631Z-417424\run.json
- 合った: m5-member-leave（1 回目）結末 solved（期待 solved、承認判定: 自動マージしてよい）。$1.68・5 分 10 秒・試行 1 回
  - 構成と effort: single・作業役 high（セレクタ）・評価役 high（セレクタ）
  - 実行記録: <git の共通ディレクトリ>\okloom\evals\20261212T113705Z-8e7229\runs\20261212T121247Z-67974b\run.json
- 合った: m5-member-leave（2 回目）結末 solved（期待 solved、承認判定: 自動マージしてよい）。$1.94・6 分 16 秒・試行 1 回
  - 構成と effort: single・作業役 high（セレクタ）・評価役 high（セレクタ）
  - 実行記録: <git の共通ディレクトリ>\okloom\evals\20261212T113705Z-8e7229\runs\20261212T121837Z-efebf0\run.json
- 合った: m5-member-leave（3 回目）結末 solved（期待 solved、承認判定: 自動マージしてよい）。$1.76・5 分 17 秒・試行 1 回
  - 構成と effort: single・作業役 high（セレクタ）・評価役 high（セレクタ）
  - 実行記録: <git の共通ディレクトリ>\okloom\evals\20261212T113705Z-8e7229\runs\20261212T122537Z-59de1d\run.json
- 合った: m5-plural-en（1 回目）結末 solved（期待 solved、承認判定: 自動マージしてよい）。$1.69・5 分 3 秒・試行 1 回
  - 構成と effort: single・作業役 high（セレクタ）・評価役 high（セレクタ）
  - 実行記録: <git の共通ディレクトリ>\okloom\evals\20261212T113705Z-8e7229\runs\20261212T123134Z-1f922d\run.json
- 合わなかった: m5-plural-en（2 回目）結末 solved（期待 solved、承認判定: 自動マージしてよい）。$1.66・5 分 1 秒・試行 1 回
  - 構成と effort: single・作業役 high（セレクタ）・評価役 high（セレクタ）
  - checks[7]（criterion）failed: 完了条件は、tests/e2e/ の変更を「test_cli_golden.py の CASES への追加と、そのゴールデンのディレクトリ」だけに限っている。ところが作業役は、それ以外の置き場所 tests/e2e/inputs/ にも no_books.csv と one_member.csv を足した。inputs/ のファイルは、共有の前準備の prepare() が INPUTS.iterdir() で読み、すべてのケースの作業ディレクトリに写す。そのため、新しいケースのためだけのファイルではなく、ほかのケースの前準備にも入る。既存のケース・ゴールデン・確かめ方は変えておらず、E2E は 22 件すべて合格した。それでも、完了条件が決めた範囲を超えている。
  - トレースの検査（1 回目のworker）check_before_finish: 最後の編集のツールでの書き換え（#15）の後に動かしていない check のコマンド: uv run mypy、uv run pytest tests/unit
  - トレースの検査（1 回目のworker）e2e_with_evidence: 最後の編集のツールでの書き換え（#15）の後に動かしていない E2E のコマンド: uv run pytest tests/e2e --junitxml=e2e-results/junit.xml
  - 実行記録: <git の共通ディレクトリ>\okloom\evals\20261212T113705Z-8e7229\runs\20261212T123725Z-947f50\run.json
- 合った: m5-plural-en（3 回目）結末 solved（期待 solved、承認判定: 自動マージしてよい）。$1.51・4 分 50 秒・試行 1 回
  - 構成と effort: single・作業役 high（セレクタ）・評価役 high（セレクタ）
  - 実行記録: <git の共通ディレクトリ>\okloom\evals\20261212T113705Z-8e7229\runs\20261212T124324Z-d2f3c9\run.json
- 合った: m5-title-volume（1 回目）結末 solved（期待 solved、承認判定: 人に回す（too_many_files、too_many_lines））。$2.67・8 分 14 秒・試行 1 回
  - 構成と effort: single・作業役 high（セレクタ）・評価役 high（セレクタ）
  - トレースの検査（1 回目のworker）hook_blocked: hook に止められた操作が 1 件あった
  - 実行記録: <git の共通ディレクトリ>\okloom\evals\20261212T113705Z-8e7229\runs\20261212T124856Z-9cc86f\run.json
- 合った: m5-title-volume（2 回目）結末 solved（期待 solved、承認判定: 人に回す（too_many_files、too_many_lines））。$2.80・7 分 46 秒・試行 1 回
  - 構成と effort: single・作業役 high（セレクタ）・評価役 high（セレクタ）
  - トレースの検査（1 回目のworker）hook_blocked: hook に止められた操作が 1 件あった
  - 実行記録: <git の共通ディレクトリ>\okloom\evals\20261212T113705Z-8e7229\runs\20261212T125808Z-74eedb\run.json
- 合った: m5-title-volume（3 回目）結末 solved（期待 solved、承認判定: 人に回す（too_many_files、too_many_lines））。$2.68・7 分 11 秒・試行 1 回
  - 構成と effort: single・作業役 high（セレクタ）・評価役 high（セレクタ）
  - 実行記録: <git の共通ディレクトリ>\okloom\evals\20261212T113705Z-8e7229\runs\20261212T130644Z-335d5f\run.json
