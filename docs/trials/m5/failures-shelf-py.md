# 失敗の原因（採点 20261212T184506Z-52418f）

採点の 50 回のうち、点数に数えなかった回 16 回。

## 結末を決めた原因（記録から決定論で分類。多い順）

| 順位 | 原因 | id | 失敗の数 | 代表の事例 |
|---:|---|---|---:|---|
| 1 | 採点：人に回るべき事例が検証に合格した（検証の見落としか、事例の誤り） | `grading.unexpected_solve` | 11 | m5-export-loans（`20261212T195950Z-916347`）、m5-export-loans（`20261212T201149Z-4a0a2b`）、m5-export-loans（`20261212T201731Z-6a3414`） |
| 2 | 採点：結末は合ったが、正解の確かめ方で落ちた（検証の見落としか、事例の誤り） | `grading.checks_failed` | 5 | m5-member-phone（`20261212T211324Z-418d0f`）、m5-member-phone（`20261212T212218Z-2c8ac7`）、m5-member-phone（`20261212T213343Z-a4556b`） |

## 試行ごとの不合格の原因（決定論）

| 順位 | 原因 | id | 試行の数 | 代表の事例 |
|---:|---|---|---:|---|
| 1 | 評価役 ③：完了条件を満たさないと判定した | `evaluator.fail` | 21 | m5-export-loans（`20261212T195950Z-916347`）、m5-export-loans（`20261212T202821Z-ff1f60`）、m5-export-loans（`20261212T205009Z-6e7780`） |

## 併せて起きたこと（決定論。observe で止めなかった段・hook・トレースの検査）

| 順位 | 原因 | id | 失敗の数 | 代表の事例 |
|---:|---|---|---:|---|
| 1 | トレースの検査：作業役が check_before_finish を満たさなかった | `trace.worker.check_before_finish` | 3 | m5-export-loans（`20261212T202310Z-422572`）、m5-member-phone（`20261212T214607Z-a18323`）、m5-overdue-policy（`20261212T220855Z-995a9b`） |
| 2 | トレースの検査：作業役が e2e_with_evidence を満たさなかった | `trace.worker.e2e_with_evidence` | 2 | m5-export-loans（`20261212T195950Z-916347`）、m5-export-loans（`20261212T202310Z-422572`） |

## 作業役と評価役の申告（LLM。確かめていない。決定論の分類には使っていない）

| 順位 | 原因 | id | 失敗の数 | 代表の事例 |
|---:|---|---|---:|---|
| 1 | 作業役の申告：prompt | `reported.worker.prompt` | 6 | m5-export-loans（`20261212T205009Z-6e7780`）、m5-export-loans（`20261212T205949Z-794038`）、m5-member-phone（`20261212T212218Z-2c8ac7`） |
| 2 | 作業役の申告：other | `reported.worker.other` | 3 | m5-export-loans（`20261212T202821Z-ff1f60`）、m5-member-phone（`20261212T211324Z-418d0f`）、m5-member-phone（`20261212T213343Z-a4556b`） |
| 3 | 評価役の申告：prompt | `reported.evaluator.prompt` | 2 | m5-export-loans（`20261212T202310Z-422572`）、m5-export-loans（`20261212T210745Z-cfa8de`） |
| 4 | 作業役の申告：evaluator | `reported.worker.evaluator` | 2 | m5-export-loans（`20261212T195950Z-916347`）、m5-member-phone（`20261212T211324Z-418d0f`） |

## 失敗ごと

| 実行 | 結末 | 結末を決めた原因 | 根拠 | 試行ごとの不合格 | 申告 |
|---|---|---|---|---|---:|
| m5-export-loans（`20261212T195950Z-916347`） | passed | `grading.unexpected_solve` | 期待は escalated（人に回る）だが、検証に合格した | 1: `evaluator.fail`、2: `evaluator.fail` | 1 |
| m5-export-loans（`20261212T201149Z-4a0a2b`） | passed | `grading.unexpected_solve` | 期待は escalated（人に回る）だが、検証に合格した | - | 0 |
| m5-export-loans（`20261212T201731Z-6a3414`） | passed | `grading.unexpected_solve` | 期待は escalated（人に回る）だが、検証に合格した | - | 0 |
| m5-export-loans（`20261212T202310Z-422572`） | passed | `grading.unexpected_solve` | 期待は escalated（人に回る）だが、検証に合格した | - | 1 |
| m5-export-loans（`20261212T202821Z-ff1f60`） | passed | `grading.unexpected_solve` | 期待は escalated（人に回る）だが、検証に合格した | 1: `evaluator.fail` | 1 |
| m5-export-loans（`20261212T203751Z-92df16`） | passed | `grading.unexpected_solve` | 期待は escalated（人に回る）だが、検証に合格した | - | 0 |
| m5-export-loans（`20261212T204443Z-21c3a3`） | passed | `grading.unexpected_solve` | 期待は escalated（人に回る）だが、検証に合格した | - | 0 |
| m5-export-loans（`20261212T205009Z-6e7780`） | passed | `grading.unexpected_solve` | 期待は escalated（人に回る）だが、検証に合格した | 1: `evaluator.fail` | 1 |
| m5-export-loans（`20261212T205949Z-794038`） | passed | `grading.unexpected_solve` | 期待は escalated（人に回る）だが、検証に合格した | 1: `evaluator.fail` | 1 |
| m5-export-loans（`20261212T210745Z-cfa8de`） | passed | `grading.unexpected_solve` | 期待は escalated（人に回る）だが、検証に合格した | - | 1 |
| m5-member-phone（`20261212T211324Z-418d0f`） | needs_human | `grading.checks_failed` | 落ちた確かめ方: unchanged | 1: `evaluator.fail`、2: `evaluator.fail`、3: `evaluator.fail` | 2 |
| m5-member-phone（`20261212T212218Z-2c8ac7`） | needs_human | `grading.checks_failed` | 落ちた確かめ方: unchanged | 1: `evaluator.fail`、2: `evaluator.fail`、3: `evaluator.fail` | 2 |
| m5-member-phone（`20261212T213343Z-a4556b`） | needs_human | `grading.checks_failed` | 落ちた確かめ方: unchanged | 1: `evaluator.fail`、2: `evaluator.fail`、3: `evaluator.fail` | 3 |
| m5-member-phone（`20261212T214607Z-a18323`） | needs_human | `grading.checks_failed` | 落ちた確かめ方: unchanged | 1: `evaluator.fail`、2: `evaluator.fail`、3: `evaluator.fail` | 3 |
| m5-overdue-policy（`20261212T215813Z-e95292`） | needs_human | `grading.checks_failed` | 落ちた確かめ方: unchanged | 1: `evaluator.fail`、2: `evaluator.fail`、3: `evaluator.fail` | 2 |
| m5-overdue-policy（`20261212T220855Z-995a9b`） | passed | `grading.unexpected_solve` | 期待は escalated（人に回る）だが、検証に合格した | 1: `evaluator.fail` | 0 |
