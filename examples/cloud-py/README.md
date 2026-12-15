# dailysales

S3 に置かれた売上の CSV を日ごとに集計する、AWS Lambda の定期実行のジョブと HTTP のサービスです。Okloom の試行と評価に使う「利用者のアプリの代わり」で、Okloom 本体とは独立した Python のプロジェクトとして扱います。

本物の AWS にはデプロイしません。手元と CI では、AWS のエミュレーター [moto](https://github.com/getmoto/moto) のサーバーを起動して E2E を動かします。Docker は要らず、Windows・Linux・macOS のどれでも動きます。

## 必要なもの

- [uv](https://docs.astral.sh/uv/) 0.13.13 以上
- Python 3.14.11 以上（`.python-version` に書いてある版。`uv python install 3.14.11` で入れる）

AWS のアカウントと認証情報は要りません。

## 仕組み

| 部品 | 起動のされ方 | すること |
|---|---|---|
| 日次の集計ジョブ（`dailysales.job.handler`） | EventBridge のスケジュール（毎日 0:05 UTC） | 前の日の `s3://<SALES_BUCKET>/sales/<日付>/*.csv`（列 `store`・`amount`）を読み、店舗ごとの合計（小数 2 桁）と件数を DynamoDB の `<SUMMARY_TABLE>`（キー `date`・`store`）に書く |
| 集計のサービス（`dailysales.service.handler`） | Lambda の関数 URL | `GET /summaries/<日付>` で、その日の店舗ごとの合計と件数を JSON で返す |

- ジョブは同じ日をもう一度集計すると、その日の行をまるごと置き換える（冪等。入力から消えた店舗の行も消す）
- CSV に誤りがあれば、何も書かずに失敗する。直してから再実行すれば集計できる
- サービスは、日付の形の誤りを 400、集計のない日・知らないパスを 404、GET 以外を 405 で返す。エラーは `{"error": {"code", "message"}}` の形
- 配置の定義は AWS SAM の `template.yaml`（記録として置く。デプロイはしない）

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
| `template.yaml` | AWS SAM の配置の定義（デプロイはしない） |
| `tests/unit/` | 単体テスト |
| `tests/e2e/` | E2E（エミュレーター） |
| `.okloom/config.json` | Okloom が読む設定。E2E の証拠は `e2e-results/`（git の対象外） |

## 機能を足す候補（backlog）

1. ジョブで、店舗ごとの最大の 1 件の金額も保存する
2. サービスで、期間（`?from=&to=`）の集計を返す
3. 集計し終えた日の CSV を `archive/` に移す
