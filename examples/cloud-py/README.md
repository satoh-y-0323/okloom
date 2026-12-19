# dailysales

S3 に置かれた売上の CSV を日ごとに集計する、AWS Lambda の定期実行のジョブと HTTP のサービスです。Okloom の試行と評価に使う「利用者のアプリの代わり」で、Okloom 本体とは独立した Python のプロジェクトとして扱います。

手元と CI では、AWS のエミュレーター [moto](https://github.com/getmoto/moto) のサーバーを起動して E2E を動かします。Docker は要らず、Windows・Linux・macOS のどれでも動きます。本物の AWS に触れるのは、Okloom のステージングへのデプロイの段（下の「ステージング」）を人が明示して動かすときだけです。

## 必要なもの

- [uv](https://docs.astral.sh/uv/) 0.13.13 以上
- Python 3.14.11 以上（`.python-version` に書いてある版。`uv python install 3.14.11` で入れる）

check と E2E には、AWS のアカウントと認証情報は要りません。

## 仕組み

| 部品 | 起動のされ方 | すること |
|---|---|---|
| 日次の集計ジョブ（`dailysales.job.handler`） | EventBridge のスケジュール（毎日 0:05 UTC） | 前の日の `s3://<SALES_BUCKET>/sales/<日付>/*.csv`（列 `store`・`amount`）を読み、店舗ごとの合計（小数 2 桁）と件数を DynamoDB の `<SUMMARY_TABLE>`（キー `date`・`store`）に書く |
| 集計のサービス（`dailysales.service.handler`） | Lambda の関数 URL | `GET /summaries/<日付>` で、その日の店舗ごとの合計と件数を JSON で返す |

- ジョブは同じ日をもう一度集計すると、その日の行をまるごと置き換える（冪等。入力から消えた店舗の行も消す）
- CSV に誤りがあれば、何も書かずに失敗する。直してから再実行すれば集計できる
- サービスは、日付の形の誤りを 400、集計のない日・知らないパスを 404、GET 以外を 405 で返す。エラーは `{"error": {"code", "message"}}` の形
- 配置の定義は AWS SAM の `template.yaml`。ステージングの一時環境では、引数 `ScheduleState=DISABLED` で毎日のスケジュールを止める（既定は動かす）

## 手動で起動する

`dailysales-invoke` が Lambda のイベントを組み立てて handler を呼びます。接続先は環境変数 `AWS_ENDPOINT_URL` でエミュレーターに向けます。

```sh
uv sync --locked
uv run moto_server -H 127.0.0.1 -p 5000   # 別の端末で
```

```sh
export AWS_ENDPOINT_URL=http://127.0.0.1:5000 AWS_ACCESS_KEY_ID=testing AWS_SECRET_ACCESS_KEY=testing AWS_DEFAULT_REGION=ap-northeast-1
export SALES_BUCKET=sales SUMMARY_TABLE=daily-summaries
uv run dailysales-invoke job --date 2026-12-01      # スケジュールの代わりに手動で起動
uv run dailysales-invoke service GET /summaries/2026-12-01
```

バケットとテーブルは先に作っておきます（作り方は `tests/e2e/conftest.py` の `cloud`）。

## コマンド

どれもこのディレクトリで実行します。

| 目的 | コマンド |
|---|---|
| 依存を入れる | `uv sync --locked` |
| lint | `uv run ruff check` |
| フォーマットの確認 | `uv run ruff format --check`（直すときは `uv run ruff format`） |
| 型チェック | `uv run mypy` |
| 単体テスト | `uv run pytest tests/unit` |
| E2E（エミュレーター） | `uv run pytest tests/e2e` |

check は lint・フォーマットの確認・型チェック・単体テストの 4 つです。

### E2E（エミュレーター）

`tests/e2e/conftest.py` が moto のサーバーを別のプロセスで空いているポートに起動し、応答が返るのを待ってから、テストごとに中身を空にしてバケットとテーブルを作ります。

- 子のプロセスに渡す環境から AWS の認証情報と設定ファイルの場所を取り除き、接続先をエミュレーターに向け、偽の認証情報を入れる。本番の AWS には触れない
- ジョブはスケジュールの代わりに `dailysales-invoke job` で手動起動する。前の日の集計・再実行の冪等性・途中の誤りで何も書かないこと・直した後の再実行・ファイルのない日を確かめる
- サービスは `dailysales-invoke service` でリクエストを送り、状態コード・応答の形・エラーの形と、エラーで状態を変えないことを確かめる
- 処理の後のエミュレーターの状態（S3 のキーと DynamoDB の行）を、テストごとに `e2e-results/state/<テスト名>.json` に証拠として残す

## 構成

| 場所 | 中身 |
|---|---|
| `src/dailysales/aggregate.py` | CSV の読み取りと店舗ごとの集計（AWS も入出力も扱わない） |
| `src/dailysales/job.py` | 日次の集計ジョブの handler |
| `src/dailysales/service.py` | 集計のサービスの handler |
| `src/dailysales/invoke.py` | 手元での手動起動（イベントを組み立てて handler を呼ぶ） |
| `src/dailysales/settings.py` | 環境変数から読む設定 |
| `template.yaml` | AWS SAM の配置の定義（ステージングの一時環境のスタックにだけデプロイする） |
| `staging/staging_aws.py` | Okloom のステージングの段で動かす、一時環境の身元の確かめ・デプロイ・起動の確かめ・片付け・残りの確かめ |
| `staging/iam-policy.json` | ステージングのデプロイ用の IAM ユーザーに付ける方針（管理ポリシー `okloom-staging-deploy` として作る） |
| `staging/boundary-policy.json` | デプロイで作るロールに必ず付ける権限の境界の方針 |
| `tests/unit/` | 単体テスト |
| `tests/e2e/` | E2E（エミュレーター） |
| `.okloom/config.json` | Okloom が読む設定。E2E の証拠は `e2e-results/`（git の対象外） |

## ステージング（本物の AWS の一時環境）

`.okloom/config.json` の `staging` は、Okloom のステージングへのデプロイの段（使い方ガイドの 3.8）の例です。検証と評価役に合格した変更を、実行ごとの一時環境（名前は Okloom が渡す `OKLOOM_STAGING_NAME`）にデプロイして起動を確かめ、成否にかかわらず消します。決めたことは `docs/decisions.md` の「#315」にあります。

| 段 | コマンド | すること |
|---|---|---|
| 身元 | `uv run python staging/staging_aws.py identity` | アカウント ID を出す。Okloom が `staging.identity.expect` と照らし合わせ、合わなければデプロイしない（出力は実行記録にも PR にも書かない） |
| デプロイ | `… deploy` | コードの置き場所のバケット（`<名前>-code-<8 文字>`）を作って zip を置き、`template.yaml` をスタック `<名前>` として作る（SAM の変換は CloudFormation の側でする。毎日のスケジュールは止め、ロールに権限の境界 `okloom-staging-boundary` を付ける） |
| 確かめ | `… verify` | 売上の CSV を 2 つ置いてジョブを起動し、サービスの関数 URL に署名したリクエストを 3 つ送る（200・400・404）。ジョブの戻り値と 200 の応答は、期待する項目が期待どおりの値かだけを確かめ、機能を足して項目が増えても落とさない（店舗の並びと数・金額と件数は確かめる）。結果を `OKLOOM_STAGING_EVIDENCE` に `verify.json` と `service.har` で書く（URL は記録に残さない） |
| 片付け | `… cleanup` | 売上のバケットを空にしてスタックを消し、Lambda のロググループと置き場所のバケットを消す。最後に残りを数え、残っていれば落ちる。2 回動かしても、何もなくても通る |
| リージョンの確かめ | `… regions [--region <リージョン>]` | `OKLOOM_STAGING_AWS_REGION` のリージョンと候補（us-east-1・us-west-2・ap-northeast-1・ap-southeast-2）で、ロググループの一覧を 1 件だけ読み、「使える」「AWS の方針で拒まれた」「デプロイ用の方針で拒まれた」を出す。資源は作らない。渡したリージョンが使えなければ落ちる。段のコマンドではなく、人が通し試験の最初に動かす |
| 残りの確かめ | `… remaining --name <名前> [--tagged]` | スタック・名前で始まるバケット・ロググループ（`--tagged` でタグ `okloom-staging=<名前>` の付いた資源も）を数える。人が後から確かめる用 |

- 認証情報は、ステージングだけのアカウントの、`staging/iam-policy.json` を管理ポリシー `okloom-staging-deploy` として作って付けた IAM ユーザーのアクセスキーにする（インラインポリシーは空白を除いて 2048 文字までで収まらないので、上限 6144 文字の管理ポリシーにする。単体テストが上限に収まることを確かめる）。このユーザーは、権限の境界（`staging/boundary-policy.json` を管理の方針 `okloom-staging-boundary` として作ったもの）を付けたロールしか作れず、境界を外せない。このユーザーは方針の版を作れない（`KeepBoundary` の拒否は資源を問わないので、`okloom-staging-deploy` 自身も書き換えられない。方針を直すのは、アカウントの管理者の側で行う）。ロールが持てる権限は、境界の中（ロググループへの書き込みと、`okloom-` で始まる S3・DynamoDB・Lambda の呼び出し）に限られる。関数 URL は認証あり（`AWS_IAM`）だけにし、Lambda の資源の方針（`AddPermission`）は拒む。ランナーの環境に別名（`OKLOOM_STAGING_AWS_ACCESS_KEY_ID`・`OKLOOM_STAGING_AWS_SECRET_ACCESS_KEY`・`OKLOOM_STAGING_AWS_REGION`）で置き、Okloom が段のコマンドにだけ `AWS_ACCESS_KEY_ID` などの名前で渡す
- `staging.identity.expect` の `000000000000` は仮の値。ステージングのアカウントの ID に書き換えるのは、非公開のリポジトリの設定だけにする（公開のリポジトリにアカウント ID を書かない）。書き換える ID は、IAM のデプロイ用のユーザーの画面に出る ARN の 12 桁（デプロイ用の鍵のアカウント）を写す。コンソールの右上に出る番号は、サインインしている側のアカウントのもので、鍵のアカウントと違うことがあるので取り違えない
- 人が自分の窓で手で動かす（`regions`・`remaining`）ときは、スクリプトが窓の別名を読んで本来の名前に写し、ほかの認証情報（`AWS_SESSION_TOKEN`・`AWS_PROFILE` など）と接続先（`AWS_ENDPOINT_URL`）を外す。窓に本物の `AWS_*` があっても別名が使われる。別名が一部だけなら落ちる。Okloom の段の中では別名は渡らないので、Okloom が写した本来の名前を使う
- リージョンは設定にもスクリプトにも書かず、`OKLOOM_STAGING_AWS_REGION` で渡す。AWS の新しい形のアカウント（プロジェクト）はリージョンが決まっているので、AWS Settings で確かめた値を入れ、`regions` で使えることを確かめる
- 出力にはアカウント ID・URL・ARN を出さない（実行記録に残るため。失敗の理由の中の ARN とアカウント ID も伏せる）
- 費用はステージングのアカウントの予算のアラート（月 5 ドル）で見張る。1 回の一時環境は 1 セント未満の見込み
- `staging/` は保護されたパス（`protectedPaths`）。このスクリプトはステージングの認証情報で動くので、作業役には書き換えさせない。`template.yaml` は機能の追加で変わるので作業役が直せる。境界のないロールや境界を超える権限を書いても、デプロイが拒まれて落ちる
- CI では動かさない。本物での確かめは `docs/trials/staging-315.md` の手順で人が手元で動かす

## 機能を足す候補（backlog）

1. ジョブで、店舗ごとの最大の 1 件の金額も保存する
2. サービスで、期間（`?from=&to=`）の集計を返す
3. 集計し終えた日の CSV を `archive/` に移す
