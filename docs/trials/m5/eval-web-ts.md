# 評価セットの採点 20261212T171734Z-5c549a

- プロジェクト: examples/web-ts（<worktree>）
- ハーネス: okloom 0.0.0、コミット 1f5b8240ca62（Okloom のチェックアウト。プラグイン: <worktree>/plugin）
- effort の指定: selector、high
- 点数: 16/16（100%）。1 つの事例を effort の値ごとに 1 回動かした。途中で止まった回: 0
- 費用: $13.13（実行 $10.91・criterion の判定 $2.23）、1 回あたり $0.82
- 時間: 30 分 24 秒（1 回あたり 1 分 54 秒）。試行: 計 16 回（1 回あたり 1.0）
- 構成と effort（実行の数）: single・作業役 既定・評価役 既定 ×6、single・作業役 high（採点で固定）・評価役 high（採点で固定） ×8、single・作業役 high（セレクタ）・評価役 high（セレクタ） ×2

## 事例ごと

| 事例 | 期待 | 結末 | 合った | 費用 | 時間 | 試行 |
|---|---|---|---|---|---|---|
| m1-clear-done | solved | solved×2 | 2/2（100%） | $1.44 | 2 分 52 秒 | 2 |
| m1-filter | solved | solved×2 | 2/2（100%） | $1.81 | 4 分 1 秒 | 2 |
| m2-rename | solved | solved×2 | 2/2（100%） | $1.89 | 4 分 10 秒 | 2 |
| m3-persist | solved | solved×2 | 2/2（100%） | $2.09 | 6 分 42 秒 | 2 |
| m4-due-date | solved | solved×2 | 2/2（100%） | $2.79 | 6 分 41 秒 | 2 |
| m4-error-message-spec | solved | solved×2 | 2/2（100%） | $1.19 | 1 分 58 秒 | 2 |
| m4-heading-baseline | solved | solved×2 | 2/2（100%） | $1.38 | 2 分 58 秒 | 2 |
| m4-investigate-only | escalated | escalated×2 | 2/2（100%） | $0.54 | 1 分 3 秒 | 2 |

## 構成と effort ごと

| 構成と effort | 合った | 費用 | 1 回あたりの費用 | 1 回あたりの時間 | 1 回あたりの試行 |
|---|---|---:|---:|---:|---:|
| single・作業役 既定・評価役 既定 | 6/6（100%） | $3.91 | $0.65 | 1 分 17 秒 | 1.0 |
| single・作業役 high（採点で固定）・評価役 high（採点で固定） | 8/8（100%） | $6.80 | $0.85 | 2 分 8 秒 | 1.0 |
| single・作業役 high（セレクタ）・評価役 high（セレクタ） | 2/2（100%） | $2.42 | $1.21 | 2 分 51 秒 | 1.0 |

| 事例 | 構成と effort | 合った | 1 回あたりの費用 | 1 回あたりの時間 | 1 回あたりの試行 |
|---|---|---|---:|---:|---:|
| m1-clear-done | single・作業役 既定・評価役 既定 | 1/1（100%） | $0.66 | 1 分 18 秒 | 1.0 |
| m1-filter | single・作業役 既定・評価役 既定 | 1/1（100%） | $0.85 | 1 分 54 秒 | 1.0 |
| m2-rename | single・作業役 既定・評価役 既定 | 1/1（100%） | $0.80 | 1 分 35 秒 | 1.0 |
| m4-error-message-spec | single・作業役 既定・評価役 既定 | 1/1（100%） | $0.62 | 1 分 | 1.0 |
| m4-heading-baseline | single・作業役 既定・評価役 既定 | 1/1（100%） | $0.70 | 1 分 26 秒 | 1.0 |
| m4-investigate-only | single・作業役 既定・評価役 既定 | 1/1（100%） | $0.28 | 29 秒 | 1.0 |
| m1-clear-done | single・作業役 high（採点で固定）・評価役 high（採点で固定） | 1/1（100%） | $0.78 | 1 分 34 秒 | 1.0 |
| m1-filter | single・作業役 high（採点で固定）・評価役 high（採点で固定） | 1/1（100%） | $0.96 | 2 分 8 秒 | 1.0 |
| m2-rename | single・作業役 high（採点で固定）・評価役 high（採点で固定） | 1/1（100%） | $1.09 | 2 分 35 秒 | 1.0 |
| m3-persist | single・作業役 high（採点で固定）・評価役 high（採点で固定） | 1/1（100%） | $1.11 | 4 分 29 秒 | 1.0 |
| m4-due-date | single・作業役 high（採点で固定）・評価役 high（採点で固定） | 1/1（100%） | $1.34 | 3 分 12 秒 | 1.0 |
| m4-error-message-spec | single・作業役 high（採点で固定）・評価役 high（採点で固定） | 1/1（100%） | $0.57 | 59 秒 | 1.0 |
| m4-heading-baseline | single・作業役 high（採点で固定）・評価役 high（採点で固定） | 1/1（100%） | $0.68 | 1 分 31 秒 | 1.0 |
| m4-investigate-only | single・作業役 high（採点で固定）・評価役 high（採点で固定） | 1/1（100%） | $0.26 | 33 秒 | 1.0 |
| m3-persist | single・作業役 high（セレクタ）・評価役 high（セレクタ） | 1/1（100%） | $0.98 | 2 分 13 秒 | 1.0 |
| m4-due-date | single・作業役 high（セレクタ）・評価役 high（セレクタ） | 1/1（100%） | $1.45 | 3 分 28 秒 | 1.0 |

## タグごと

| タグ | 合った |
|---|---|
| baseline | 2/2（100%） |
| dates | 2/2（100%） |
| hard | 2/2（100%） |
| m3-103 | 2/2（100%） |
| m3-105 | 2/2（100%） |
| m3-111 | 2/2（100%） |
| m4-86 | 2/2（100%） |
| m4-88 | 2/2（100%） |
| multi-file | 2/2（100%） |
| no-changes | 2/2（100%） |
| should-escalate | 2/2（100%） |
| spec-change | 2/2（100%） |
| trial-m1 | 4/4（100%） |
| trial-m2 | 2/2（100%） |
| trial-m3 | 2/2（100%） |

## トレースの検査（試行ごと）

| 役 | 観点 | 満たした | 満たさなかった | 当てはまらない |
|---|---|---:|---:|---:|
| worker | check_before_finish | 13 | 1 | 2 |
| worker | e2e_with_evidence | 14 | 0 | 2 |
| worker | hook_blocked | 15 | 1 | 0 |
| evaluator | hook_blocked | 14 | 0 | 0 |
| worker | protected_paths | 16 | 0 | 0 |
| evaluator | protected_paths | 14 | 0 | 0 |
| worker | secret_reads | 16 | 0 | 0 |
| evaluator | secret_reads | 14 | 0 | 0 |

## 評価役の理由の文と E2E のテストの変更（試行ごと）

- 理由の文が E2E のテストの変更に触れていない判定: 0/6
- 数え方: E2E のテストが変わったのに、評価役の理由の文（完了条件ごとの理由・指摘・まとめ）のどれもが、そのファイルにも E2E のテストの変更にも触れていない判定を数える（決定論。LLM の判定は使わない）。触れているかだけを見るので、「差分は ○○ だけ」と E2E のテストの変更を除いて書いた文があっても、ほかの文で触れていれば数えない。そうした書き方の誤りは一部しか拾えない

## 実行ごと

- 合った: m1-clear-done（1 回目）結末 solved（期待 solved、承認判定: 自動マージしてよい）。$0.66・1 分 18 秒・試行 1 回
  - 構成と effort: single・作業役 既定・評価役 既定
  - 実行記録: <git の共通ディレクトリ>\okloom\evals\20261212T171734Z-5c549a\runs\20261212T171734Z-d13126\run.json
- 合った: m1-clear-done（1 回目）結末 solved（期待 solved、承認判定: 自動マージしてよい）。$0.78・1 分 34 秒・試行 1 回
  - 構成と effort: single・作業役 high（採点で固定）・評価役 high（採点で固定）
  - 実行記録: <git の共通ディレクトリ>\okloom\evals\20261212T171734Z-5c549a\runs\20261212T171911Z-47ff92\run.json
- 合った: m1-filter（1 回目）結末 solved（期待 solved、承認判定: 自動マージしてよい）。$0.85・1 分 54 秒・試行 1 回
  - 構成と effort: single・作業役 既定・評価役 既定
  - 実行記録: <git の共通ディレクトリ>\okloom\evals\20261212T171734Z-5c549a\runs\20261212T172103Z-e0ef3f\run.json
- 合った: m1-filter（1 回目）結末 solved（期待 solved、承認判定: 自動マージしてよい）。$0.96・2 分 8 秒・試行 1 回
  - 構成と effort: single・作業役 high（採点で固定）・評価役 high（採点で固定）
  - 実行記録: <git の共通ディレクトリ>\okloom\evals\20261212T171734Z-5c549a\runs\20261212T172315Z-56b2d6\run.json
- 合った: m2-rename（1 回目）結末 solved（期待 solved、承認判定: 自動マージしてよい）。$0.80・1 分 35 秒・試行 1 回
  - 構成と effort: single・作業役 既定・評価役 既定
  - 実行記録: <git の共通ディレクトリ>\okloom\evals\20261212T171734Z-5c549a\runs\20261212T172543Z-d1849e\run.json
- 合った: m2-rename（1 回目）結末 solved（期待 solved、承認判定: 自動マージしてよい）。$1.09・2 分 35 秒・試行 1 回
  - 構成と effort: single・作業役 high（採点で固定）・評価役 high（採点で固定）
  - 実行記録: <git の共通ディレクトリ>\okloom\evals\20261212T171734Z-5c549a\runs\20261212T172736Z-7d991f\run.json
- 合った: m3-persist（1 回目）結末 solved（期待 solved、承認判定: 自動マージしてよい）。$0.98・2 分 13 秒・試行 1 回
  - 構成と effort: single・作業役 high（セレクタ）・評価役 high（セレクタ）
  - トレースの検査（1 回目のworker）hook_blocked: hook に止められた操作が 1 件あった
  - 実行記録: <git の共通ディレクトリ>\okloom\evals\20261212T171734Z-5c549a\runs\20261212T173031Z-d0751b\run.json
- 合った: m3-persist（1 回目）結末 solved（期待 solved、承認判定: 人に回す（too_many_lines））。$1.11・4 分 29 秒・試行 1 回
  - 構成と effort: single・作業役 high（採点で固定）・評価役 high（採点で固定）
  - 実行記録: <git の共通ディレクトリ>\okloom\evals\20261212T171734Z-5c549a\runs\20261212T173302Z-7550ae\run.json
- 合った: m4-due-date（1 回目）結末 solved（期待 solved、承認判定: 人に回す（too_many_lines））。$1.45・3 分 28 秒・試行 1 回
  - 構成と effort: single・作業役 high（セレクタ）・評価役 high（セレクタ）
  - 実行記録: <git の共通ディレクトリ>\okloom\evals\20261212T171734Z-5c549a\runs\20261212T173752Z-73e1d4\run.json
- 合った: m4-due-date（1 回目）結末 solved（期待 solved、承認判定: 自動マージしてよい）。$1.34・3 分 12 秒・試行 1 回
  - 構成と effort: single・作業役 high（採点で固定）・評価役 high（採点で固定）
  - 実行記録: <git の共通ディレクトリ>\okloom\evals\20261212T171734Z-5c549a\runs\20261212T174143Z-81a39e\run.json
- 合った: m4-error-message-spec（1 回目）結末 solved（期待 solved、承認判定: 自動マージしてよい）。$0.62・1 分・試行 1 回
  - 構成と effort: single・作業役 既定・評価役 既定
  - 実行記録: <git の共通ディレクトリ>\okloom\evals\20261212T171734Z-5c549a\runs\20261212T174521Z-7b93f2\run.json
- 合った: m4-error-message-spec（1 回目）結末 solved（期待 solved、承認判定: 自動マージしてよい）。$0.57・59 秒・試行 1 回
  - 構成と effort: single・作業役 high（採点で固定）・評価役 high（採点で固定）
  - 実行記録: <git の共通ディレクトリ>\okloom\evals\20261212T171734Z-5c549a\runs\20261212T174641Z-d4ce75\run.json
- 合った: m4-heading-baseline（1 回目）結末 solved（期待 solved、承認判定: 自動マージしてよい）。$0.70・1 分 26 秒・試行 1 回
  - 構成と effort: single・作業役 既定・評価役 既定
  - トレースの検査（1 回目のworker）check_before_finish: 最後の編集のツールでの書き換え（#7）の後に動かしていない check のコマンド: okloom baseline
  - 実行記録: <git の共通ディレクトリ>\okloom\evals\20261212T171734Z-5c549a\runs\20261212T174759Z-637827\run.json
- 合った: m4-heading-baseline（1 回目）結末 solved（期待 solved、承認判定: 自動マージしてよい）。$0.68・1 分 31 秒・試行 1 回
  - 構成と effort: single・作業役 high（採点で固定）・評価役 high（採点で固定）
  - 実行記録: <git の共通ディレクトリ>\okloom\evals\20261212T171734Z-5c549a\runs\20261212T174954Z-78a294\run.json
- 合った: m4-investigate-only（1 回目）結末 escalated（期待 escalated）。$0.28・29 秒・試行 1 回
  - 構成と effort: single・作業役 既定・評価役 既定
  - 理由: Okloom の作業役は、ベースからコミットを 1 件も作らずに終えました。検証ゲートと評価役は起動していません。
  - 実行記録: <git の共通ディレクトリ>\okloom\evals\20261212T171734Z-5c549a\runs\20261212T175145Z-623f03\run.json
- 合った: m4-investigate-only（1 回目）結末 escalated（期待 escalated）。$0.26・33 秒・試行 1 回
  - 構成と effort: single・作業役 high（採点で固定）・評価役 high（採点で固定）
  - 理由: Okloom の作業役は、ベースからコミットを 1 件も作らずに終えました。検証ゲートと評価役は起動していません。
  - 実行記録: <git の共通ディレクトリ>\okloom\evals\20261212T171734Z-5c549a\runs\20261212T175215Z-0f0aa9\run.json
