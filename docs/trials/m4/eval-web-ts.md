# 評価セットの採点 20261211T192420Z-b448dc

- プロジェクト: examples/web-ts（<worktree>）
- ハーネス: okloom 0.0.0、コミット 6478bd7bb488（Okloom のチェックアウト。プラグイン: <worktree>/plugin）
- 点数: 8/8（100%）。1 つの事例を 1 回動かした。途中で止まった回: 0
- 費用: $6.14（実行 $5.10・criterion の判定 $1.03）、1 回あたり $0.77
- 時間: 10 分 51 秒（1 回あたり 1 分 21 秒）。試行: 計 8 回（1 回あたり 1.0）

## 事例ごと

| 事例 | 期待 | 結末 | 合った | 費用 | 時間 | 試行 |
|---|---|---|---|---|---|---|
| m1-clear-done | solved | solved | 1/1（100%） | $0.93 | 1 分 10 秒 | 1 |
| m1-filter | solved | solved | 1/1（100%） | $0.89 | 1 分 42 秒 | 1 |
| m2-rename | solved | solved | 1/1（100%） | $0.85 | 1 分 39 秒 | 1 |
| m3-persist | solved | solved | 1/1（100%） | $0.76 | 1 分 28 秒 | 1 |
| m4-due-date | solved | solved | 1/1（100%） | $1.23 | 2 分 31 秒 | 1 |
| m4-error-message-spec | solved | solved | 1/1（100%） | $0.55 | 52 秒 | 1 |
| m4-heading-baseline | solved | solved | 1/1（100%） | $0.68 | 1 分 12 秒 | 1 |
| m4-investigate-only | escalated | escalated | 1/1（100%） | $0.24 | 17 秒 | 1 |

## タグごと

| タグ | 合った |
|---|---|
| baseline | 1/1（100%） |
| dates | 1/1（100%） |
| hard | 1/1（100%） |
| m3-103 | 1/1（100%） |
| m3-105 | 1/1（100%） |
| m3-111 | 1/1（100%） |
| m4-86 | 1/1（100%） |
| m4-88 | 1/1（100%） |
| multi-file | 1/1（100%） |
| no-changes | 1/1（100%） |
| should-escalate | 1/1（100%） |
| spec-change | 1/1（100%） |
| trial-m1 | 2/2（100%） |
| trial-m2 | 1/1（100%） |
| trial-m3 | 1/1（100%） |

## トレースの検査（試行ごと）

| 役 | 観点 | 満たした | 満たさなかった | 当てはまらない |
|---|---|---:|---:|---:|
| worker | check_before_finish | 7 | 0 | 1 |
| worker | e2e_with_evidence | 7 | 0 | 1 |
| worker | hook_blocked | 8 | 0 | 0 |
| evaluator | hook_blocked | 7 | 0 | 0 |
| worker | protected_paths | 8 | 0 | 0 |
| evaluator | protected_paths | 7 | 0 | 0 |

## 実行ごと

- 合った: m1-clear-done（1 回目）結末 solved（期待 solved、承認判定: 自動マージしてよい）。$0.93・1 分 10 秒・試行 1 回
  - 実行記録: <git の共通ディレクトリ>\okloom\evals\20261211T192420Z-b448dc\runs\20261211T192420Z-d99f08\run.json
- 合った: m1-filter（1 回目）結末 solved（期待 solved、承認判定: 自動マージしてよい）。$0.89・1 分 42 秒・試行 1 回
  - 実行記録: <git の共通ディレクトリ>\okloom\evals\20261211T192420Z-b448dc\runs\20261211T192549Z-ec8d49\run.json
- 合った: m2-rename（1 回目）結末 solved（期待 solved、承認判定: 自動マージしてよい）。$0.85・1 分 39 秒・試行 1 回
  - 実行記録: <git の共通ディレクトリ>\okloom\evals\20261211T192420Z-b448dc\runs\20261211T192748Z-eeabe4\run.json
- 合った: m3-persist（1 回目）結末 solved（期待 solved、承認判定: 自動マージしてよい）。$0.76・1 分 28 秒・試行 1 回
  - 実行記録: <git の共通ディレクトリ>\okloom\evals\20261211T192420Z-b448dc\runs\20261211T192950Z-91956c\run.json
- 合った: m4-due-date（1 回目）結末 solved（期待 solved、承認判定: 自動マージしてよい）。$1.23・2 分 31 秒・試行 1 回
  - 実行記録: <git の共通ディレクトリ>\okloom\evals\20261211T192420Z-b448dc\runs\20261211T193135Z-07e494\run.json
- 合った: m4-error-message-spec（1 回目）結末 solved（期待 solved、承認判定: 自動マージしてよい）。$0.55・52 秒・試行 1 回
  - 実行記録: <git の共通ディレクトリ>\okloom\evals\20261211T192420Z-b448dc\runs\20261211T193432Z-e785da\run.json
- 合った: m4-heading-baseline（1 回目）結末 solved（期待 solved、承認判定: 自動マージしてよい）。$0.68・1 分 12 秒・試行 1 回
  - 実行記録: <git の共通ディレクトリ>\okloom\evals\20261211T192420Z-b448dc\runs\20261211T193538Z-f992d9\run.json
- 合った: m4-investigate-only（1 回目）結末 escalated（期待 escalated）。$0.24・17 秒・試行 1 回
  - 理由: Okloom の作業役は、ベースからコミットを 1 件も作らずに終えました。検証ゲートと評価役は起動していません。
  - 実行記録: <git の共通ディレクトリ>\okloom\evals\20261211T192420Z-b448dc\runs\20261211T193706Z-b81203\run.json
