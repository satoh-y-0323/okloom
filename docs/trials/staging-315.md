# ステージングの通し試験：本物の AWS の一時環境に examples/cloud-py をデプロイして確かめ、片付ける

ステージングへのデプロイの段（設定の `staging`。#311）を、本物の AWS で一度通す手順と記録です（Issue #315）。決めたことは `docs/decisions.md` の「#315」にあります。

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
2. 場面 2・3：satoh-y-0323 が `expect` をアカウント ID（IAM ユーザーの ARN の 12 桁）に直してコミットし、Issue #2 にラベルを付けて `okloom run --no-merge`。合格の PR ができたら、PR の本文と `run.json` の `staging` を読み、`remaining --tagged` が 0 を確かめる（タグの API は消した直後の資源を少しの間返すので、0 でなければ時間をおいて数え直す）。コンソールで資源を見るのは、試験では飛ばした（「結果」）
3. 場面 4：管理者の側で、`okloom-staging-deploy` に `cloudformation:DeleteStack` を拒む文（`"Effect": "Deny"`）を足した新しい版を作って既定にし（デプロイ用のユーザーは方針の版を作れない）、Issue #3 にラベルを付けて `okloom run --no-merge`。`okloom:needs-review` の PR と、PR の本文の残った一時環境の名前を確かめる
4. 場面 6：場面 4 で残った一時環境のロールの権限の境界を、片付けをやり直す前に確かめる。試験では、コンソールの代わりに、デプロイ用の鍵で読むだけの短い Python のスクリプトを手元で動かした（スタックの資源の一覧 `DescribeStackResources` から IAM のロールをたどり、`GetRole` の境界の方針の名前だけを出す。ARN とアカウント ID は出さない。デプロイ用の方針は `okloom-` で始まるスタックとロールの読み取りを許している）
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

2026-12-18〜19 に satoh-y-0323 が動かした（Windows。CLI は #316 のブランチをビルドしたもの）。場面 0〜7 は、すべて期待どおりだった。Issue と PR の番号は、試験のリポジトリのもの。

### 場面ごと

| # | 場面 | 実行 | 結果 |
|---|---|---|---|
| 0 | リージョン | `regions` | プロジェクトのリージョンと us-east-1 は使える。us-west-2 と ap-southeast-2 は、AWS の方針で拒まれた（無料のプランの案内から想定したリージョンと違った）。資源は作っていない |
| 1 | 身元が合わない | 20261218T164416Z-6c3edc（Issue #1） | 段の結末 `identity_failed`・身元 `mismatched`・片付け `not_needed`（身元の確かめ 0.6 秒だけで止まった）。Issue は `okloom:needs-human`。`remaining --tagged` は 0 |
| 2 | 合格 | 20261218T172234Z-3d75f3（Issue #5 の `okloom retry`） | 段の結末 `passed`：身元 0.6 秒・デプロイ 83 秒・起動の確かめ 9 秒（ジョブ 1・サービス 3）・片付け 53 秒、段全体 145.5 秒。PR #6（試験のリポジトリ）は承認判定で自動マージしてよい（8 ファイル・293 行）。PR の本文と `run.json` にアカウント ID・ARN・URL・キーは出ていない |
| 3 | 片付けの後の残り | 場面 2 の後 | `remaining --tagged` が 0（スタックなし・バケット 0・ロググループ 0・タグの付いた資源 0）。コンソールでは確かめていない（satoh-y-0323 が 2026-12-19 に飛ばすと決めた） |
| 4 | 片付けが落ちる | 20261218T235307Z-ca055f（Issue #3） | `okloom-staging-deploy` に `cloudformation:DeleteStack` を拒む文を足した版を既定にして動かした。段の結末 `passed`・片付け `failed`（スタックの削除が AccessDenied）。PR #7 は `okloom:needs-review` で、承認判定の規則は `staging_cleanup_failed` だけ。PR の本文に残った一時環境の名前と落ちたコマンドが出た |
| 6 | 権限の境界 | 場面 4 で残ったスタック | SAM が作ったロール 3 つ（関数 2 つとスケジュール。`AWS::Serverless::Function` の `ScheduleV2` のロールを含む）すべてに `okloom-staging-boundary` が付いていた。コンソールではなく、デプロイ用の鍵で読むだけのスクリプト（スタックの資源の一覧から IAM のロールをたどり、境界の方針の名前だけを出す）で確かめた |
| 5 | 片付けのやり直し | 場面 4 と同じ実行 | 元の版を既定に戻し、`okloom clean` が片付けの残り（実行と一時環境の名前）を示した。`okloom clean --staging` が setup の後に片付け、`run.json` の `staging.cleanup` は `done` になり、`retries` に 1 件（`done`）が残った。最初に落ちたコマンドは履歴として残る。`remaining --tagged` は 0 |
| 7 | 認証情報の行き先 | 実行記録の置き場所のすべて | キー ID とシークレットの値の件数は 0 |

最後に、3 つの一時環境の名前すべてで `remaining --tagged` が 0 だった。

### 費用

- claude：6 回の実行で合わせて $5.19（作業役と評価役。1 回あたり $0.44〜$1.09）
- AWS：（未確定。数日後に請求のページで確かめて書き足す）

### 試験の Issue の書き方で分かったこと

- Issue #2（20261218T165341Z-7fcc4a）：ベースの単体テストが設定の身元の期待する値を仮の値と比べていたので、アカウント ID を入れたベースで check が落ち、作業役はコミットせずに終わった（コミット 0 件で人に回った。作業役は「作業役を起動する前にベースで check が通るかを確かめれば予算を使わずに済む」と報告した）。テストを、期待する値がアカウント ID の形かだけを確かめるものに変えた
- Issue #4（20261218T170110Z-1acb0b）：`max` のない古い行の扱いを Issue が決めていなかったので、評価役が `needs_human` で人に回した（作業役にやり直させない仕組みが本物の claude でも働いた）。完了条件に古い行の扱い（`max` を出さない・集計し直さない・単体テストと E2E で確かめる）を足した Issue #5 を作った
- Issue #5 の 1 回目（20261218T170701Z-f646d3）：設定の期待する値が、鍵のアカウントと違う 12 桁だった。身元の確かめがデプロイの前に止めた。IAM ユーザーの ARN の 12 桁に直して `okloom retry` で通った。ガイドとサンプルの README に、期待する値は IAM ユーザーの画面の ARN の 12 桁を写し、コンソールの右上の番号と取り違えないと書いた（satoh-y-0323 が 2026-12-19 に選んだ）

### 見つかった不具合と直したもの

- デプロイ用の方針がインラインの方針の上限（2048 文字）に収まらなかった → 管理ポリシー `okloom-staging-deploy` にした（#316）
- 起動の確かめが完全一致だと、機能を足して項目が増えるたびに落ちる → 期待する項目だけを比べる（#316）
- ステージングの段のコマンドの出力が、Windows で cp932 の日本語を置き換え文字にしてログに残した（#311 の書き漏れ）→ UTF-8 として読めない行だけ OS の文字コードで読み直す（#316。直した後の段は、鍵を無効にしたので本物の AWS では動かしていない。偽のコマンドの単体テストで確かめた）。同じ書き漏れの `perf.ts`・`perf-propose.ts` は #318
- 作業役の `sed -i ... $f` のループを、PreToolUse hook が展開できない変数として止めた（安全側の設計どおり）。作業役は「止めた理由の表示が無関係な `.okloom/` になっていて分かりにくい」と報告した
- 準備完了（`readiness.json`）とスタックの注意点の警告は、これまでと同じ既知のもの（M3 #95）

### 後片付け

- デプロイ用のアクセスキーを無効にした。拒む文の入ったポリシーの版 2 は、既定ではないので残した
- PR #6 と #7 は、マージせずに閉じた
- 試験のリポジトリと手元の clone は残した
- コミット 0 件で終わった #2 の worktree には、作業役の書きかけの変更が残っていて `okloom clean` は消さなかった（作業の跡を守る設計どおり）。中身を `--dry-run` で確かめてから `okloom clean --force` で消した

### 次の Issue

- 作業役を起動する前に、ベースのコミットで check が通るかを確かめ、落ちたら作業役を起動せずに人に回す（#321。意図してベースが落ちている Issue は、人が明示したときだけ通す）
- `perf.ts`・`perf-propose.ts` の出力の文字コード（#318）
- PreToolUse hook が展開できない書き込み先で止めたとき、当たった保護されたパスではなく「書き込み先を決められない」と示す（#322）
- 試験の記録の PR の前の `npm run check` で、Windows の見張り役が、自分で終わる途中のプロセスを「止めた」に数えた（#319）
- CI の本体の check が 15 分で打ち切られる（#317。試験の間に別に見つかったもの）

