# ステージングの通し試験：本物の AWS の一時環境に examples/cloud-py をデプロイして確かめ、片付ける

ステージングへのデプロイの段（設定の `staging`。#311）を、本物の AWS で一度通す手順と記録です（Issue #315）。決めたことは `docs/decisions.md` の「#315」にあります。

> いまは手順の下書きです。結果（「結果」の節）は、通し試験の後の PR で書き足します。

- 試験の場所：`examples/cloud-py` を写した非公開の GitHub リポジトリ。PR と自動マージの先はそのリポジトリの main で、このリポジトリの main には何も入れない
- クラウド：ステージングだけに使う AWS のアカウント（本番の資源を置かない）。リージョンはプロジェクトのリージョン（AWS Settings で確かめる。設定とスクリプトには書かず、`OKLOOM_STAGING_AWS_REGION` で渡す）。デプロイ用の IAM ユーザーには [`examples/cloud-py/staging/iam-policy.json`](../../examples/cloud-py/staging/iam-policy.json) を管理ポリシー `okloom-staging-deploy` として作ってそれだけを付け、[`boundary-policy.json`](../../examples/cloud-py/staging/boundary-policy.json) を管理の方針 `okloom-staging-boundary` として作る（デプロイで作るロールに必ず付ける権限の境界）。予算のアラートは月 5 ドル
- 認証情報：その IAM ユーザーのアクセスキー。試験の間だけ有効にし、終わったら無効にする。Okloom を動かすシェルにだけ別名で入れる（ファイルに書かない）
- 記録に書かないもの：アカウント ID・URL・ARN・認証情報・手元のパス・利用者名

## 確かめること

| # | 場面 | 確かめること |
|---|---|---|
| 1 | 身元が合わない | `staging.identity.expect` を仮の値のままにすると、デプロイせずに人に回る（資源が 1 つも作られない） |
| 2 | 合格 | 身元の確かめ → デプロイ → 起動の確かめ（ジョブ 1・サービス 3）→ 片付け が通り、合格の PR ができる。PR の本文の「ステージング」に結果と数だけが出る |
| 3 | 片付けの後の残り | 片付けの後に `remaining --tagged` が 0。AWS のコンソールでも、スタック・バケット・テーブル・関数・ロール・スケジュール・ロググループが残っていない |
| 4 | 片付けが落ちる | スタックを消す権限を一時的に拒むと、確かめは合格・片付けが落ちて `okloom:needs-review` の PR になり、残った一時環境の名前が PR の本文に出る |
| 5 | 片付けのやり直し | 拒みを外して `okloom clean --staging` を動かすと片付き、`run.json` の `staging.cleanup.retries` に残る。その後の `remaining --tagged` が 0 |
| 6 | 権限の境界 | デプロイで作ったロール（関数 2 つとスケジュール）に境界 `okloom-staging-boundary` が付いている |
| 7 | 認証情報の行き先 | 作業役・評価役・検証ゲートのトレースと記録に、別名と本物の名前の認証情報が出てこない |

## 手順

### 準備（satoh-y-0323）

AWS のアカウントの作成から、AWS Builder ID の多要素認証・リージョンの確かめ・予算のアラート・権限の境界の方針・IAM ユーザーとアクセスキーまで。手順は親のセッションから渡した案内のとおり。アカウント ID とキーは Claude に貼らない（アカウント ID は satoh-y-0323 が試験のリポジトリの設定にだけ書く）。

### 試験のリポジトリ

1. M1 の手順（[`m1.md`](m1.md)「準備」）のとおり、CLI をビルドする（`npm ci`・`npm run build`）
2. `git ls-files examples/cloud-py` のうち `.okloom/evals/` の下を除いたものを新しいディレクトリに写し、`issueLabels` を `["okloom"]` にして `git init -b main` でコミットする。`uv sync --locked`・check の 4 つ・`uv run pytest tests/e2e` が通ることを確かめる
3. 非公開のリポジトリを作って push し、ラベル `okloom` を作る
4. Issue を 3 つ作る（ラベルは場面ごとに付ける）。どれも cloud-py の backlog の 1「ジョブで、店舗ごとの最大の 1 件の金額も保存する」を、ゴール・理由・完了条件の形で書いたもの

### 動かす（Okloom を動かすシェルで。認証情報はこのシェルにだけ入れる）

```powershell
$env:OKLOOM_STAGING_AWS_ACCESS_KEY_ID = Read-Host "キー ID"
$env:OKLOOM_STAGING_AWS_SECRET_ACCESS_KEY = Read-Host "シークレット" -MaskInput
$env:OKLOOM_STAGING_AWS_REGION = "ap-northeast-1"
$env:OKLOOM_PLUGIN_DIR = "<Okloom のチェックアウト>/plugin"
```

0. 使えるリージョンを確かめる：試験のリポジトリで `uv run python staging/staging_aws.py regions` を動かし、`OKLOOM_STAGING_AWS_REGION` のリージョンが「使える」であることを確かめる（資源は作らない）。使えなければ、AWS Settings のリージョンを読み直す
1. 場面 1：設定の `staging.identity.expect` を仮の値（`000000000000`）のまま、Issue #1 にラベルを付けて `node <Okloom のチェックアウト>/packages/cli/dist/okloom.js run --no-merge`。人に回ったら、`uv run python staging/staging_aws.py remaining --name <run.json の staging.name> --tagged` が 0 を確かめる
2. 場面 2・3：satoh-y-0323 が `expect` をアカウント ID に直してコミットし、Issue #2 にラベルを付けて `okloom run --no-merge`。合格の PR ができたら、PR の本文と `run.json` の `staging` を読み、`remaining --tagged` が 0 を確かめる（タグの API は消した直後の資源を少しの間返すので、0 でなければ時間をおいて数え直す）。コンソールでも資源を見る
3. 場面 4：管理者の側で、`okloom-staging-deploy` に `cloudformation:DeleteStack` を拒む文（`"Effect": "Deny"`）を足した新しい版を作って既定にし（デプロイ用のユーザーは方針の版を作れない）、Issue #3 にラベルを付けて `okloom run --no-merge`。`okloom:needs-review` の PR と、PR の本文の残った一時環境の名前を確かめる
4. 場面 6：場面 4 で残った一時環境のロールを、片付けをやり直す前にコンソールで開き、「許可の境界」が `okloom-staging-boundary` であることを確かめる
5. 場面 5：拒む文のない元の版を既定に戻し、`okloom clean` が片付けの残りを示すことを確かめてから `okloom clean --staging`。`run.json` の `staging.cleanup` と `remaining --tagged` を確かめる
6. 場面 7：実行記録の置き場所（`.git/okloom/runs/`）を、別名（`OKLOOM_STAGING_`）と `AWS_ACCESS_KEY_ID` の値で検索し、段のログのほかに出てこないことを確かめる（値は画面に出さず、件数だけを見る）

### 記録を集める

```sh
node scripts/trial-summary.ts --runs <試験のリポジトリ>/.git/okloom/runs > results.jsonl
okloom metrics --since <試験を始めた時刻> --json
okloom failures --since <試験を始めた時刻>
```

アカウント ID・URL・ARN・手元のパスを伏せてから、記録として置く。

### 後片付け

1. `remaining --tagged` を、試験で使ったすべての一時環境の名前で動かし、0 を確かめる
2. IAM ユーザーのアクセスキーを無効にする
3. 数日後に、請求のページで試験の日の費用を見る（記録に「およそ」で書く）
4. 試験のリポジトリと手元の worktree の扱いは satoh-y-0323 が決める。手元の worktree は `okloom clean` で片付ける

## 結果

（通し試験の後に書く：SAM の ScheduleV2 のロールに境界が付いたか、場面ごとの結果、身元の確かめ・デプロイ・起動の確かめ・片付けの時間、残りの確かめの方法と結果、費用のおよそ、見つかった不具合）
