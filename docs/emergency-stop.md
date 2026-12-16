# 緊急停止の手順

Okloom の無人の作業（`okloom run`・`okloom retry`・自動マージ）を、人が 1 つの操作で止め、再開するまで新しい作業を始めないようにする手順です。ランナーを動かしている人と、問題に気づく人が別でも使えます。仕組みと決めた理由は `docs/architecture.md` の 12 章と `docs/decisions.md`「M7 #227」にあります。

## 止める

次のどれか 1 つで止まります。

| 方法 | 止まる範囲 | できる人 |
|---|---|---|
| `okloom stop --reason "<理由>"` | そのリポジトリを処理するすべてのランナー | リポジトリへの書き込み権限（write・admin）のある人 |
| 置き場所（GitHub・GitLab）の画面で、開いている Issue にラベル `okloom:stop` を付ける（新しい Issue を作ってラベルを付けてもよい） | 同上 | 同上 |
| ランナーの機械で `okloom stop --local --reason "<理由>"` | その機械（その clone）のランナーだけ | その機械に入れる人 |

- `okloom stop` は、題名が「Okloom の緊急停止：<理由>」でラベル `okloom:stop` の付いた Issue を作ります。ラベルは、なければ Okloom が作ります
- 置き場所の合図は、ラベルを最後に付けた人に書き込み権限があるときだけ効きます。権限のない人・bot が付けたものは無視し、ランナーが警告を出します（公開のリポジトリで、外の人に止められないようにするため）
- `--local` は git の共通ディレクトリの下の `okloom/STOP` に、止めた人（OS のユーザー名と git の user.name）・時刻・理由を書きます。置き場所を使えないときにも効きます
- いま止まっているかは `okloom stop --status` で確かめられます（止まっていれば終了コード 3。無視した合図も表示します）

## 止めた後に起きること

- **新しい実行**：`okloom run`・`okloom retry` は Issue を取り込まず、理由を出して終了コード 3 で終わります。スケジューラーで回していても、止めている間は何もしません
- **動いている実行**：次の区切りで止まります。区切りは、setup の前・各回の作業役の前・検証ゲートの前・評価役の前・PR の作成の前・自動マージの各巡の前・CI を待つ間（待つたび）・マージの直前です。動いている claude（作業役・評価役）は途中で止めず、終わるのを待ちます（待つのは作業役の時間の上限まで。既定の上限は 60 分）
- **PR を作る前に止まった実行**：
  - worktree と手元のブランチ（作業役のコミット）はそのまま残します。push も PR もしません
  - Issue から `okloom:in-progress` を外し、止めたこと・実行 ID・ブランチをコメントします（取り込む前に戻すので、再開した後の `okloom run` がベースの最新から取り込み直します。隔離の回数には数えません）
  - 実行記録（git の共通ディレクトリの下の `okloom/runs/<実行 ID>/run.json`）の status は `stopped`、`stop` に止まった区切り・見つけた時刻・合図（出どころ・止めた人・時刻・理由・停止の Issue）を残します。合図の出どころ（`source`）は、置き場所の合図なら置き場所の種類（`github`・`gitlab`）、`okloom/STOP` なら `local` です（`docs/decisions.md`「M7 #267」）。監査ログの停止と再開の行も同じ値（`scope`）を残し、`okloom audit show` は「緊急停止（GitLab）」のように名前で出します
- **自動マージの途中で止まった実行**：マージしません。PR は開いたまま `okloom:needs-review` を付け、止めたことをコメントします。再開しても、Okloom はこの PR を自動ではマージしません。人が中身を確かめてマージするか閉じてください。実行記録は status が `pr_created` のまま、`merge.status` が `stopped`、`stop` に止めたことを残します

## すぐ止めたいとき

claude が動き終わるのを待てないときは、ランナーのプロセスを止めます（Ctrl+C、`kill <PID>`、Windows のタスク マネージャーなど）。その場合は、先に上の方法で合図を置いてから止めてください（止めたランナーを誰かが動かし直しても、取り込まないようにするため）。

- 実行記録は status が `running` のまま残ります。Issue には `okloom:in-progress` が付いたままなので、再開の前に外すか、`okloom retry <実行 ID> --force` でやり直します
- worktree の中に起動されたまま残ったプロセスは、`okloom clean` が worktree を片付けるときに止めます

## 再開する

```
okloom resume
```

- ラベル `okloom:stop` の付いた開いている Issue すべてにコメントし、ラベルを外して閉じ、この機械の `okloom/STOP` を消します。置き場所の画面で停止の Issue を閉じるか、ラベルを外しても再開できます
- `okloom resume --local` は、この機械の `okloom/STOP` だけを消します（置き場所の合図は残ります）
- 止まった実行の Issue は、次の `okloom run` が取り込み直します。前の実行の worktree と手元のブランチは `okloom clean`（ブランチは `--branches`）で片付けます
- 止めた原因が Okloom 自身にあるときは、直した版を入れてから再開してください。脆弱性のある版では `okloom resume` も止まります（`okloom stop` は止まりません）

## 対象外

人が手で起動するコマンド（`okloom eval`・`okloom compare`・`okloom security`・`okloom init` など）は、合図を見ません。止めたいときは、そのプロセスを止めてください。
