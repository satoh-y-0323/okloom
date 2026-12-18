# サンプル API（TypeScript）：メモ

Okloom の試行と評価に使う、小さな HTTP の API です。利用者のリポジトリの代わりとして、Okloom はこの API に対して Issue をこなします。そのため Okloom 本体とは独立したプロジェクトとして扱い（自前の `package.json` と lock ファイルを持ち、ルートの workspaces や lint の対象に入れない）、ありふれた構成にしています。

- フレームワーク：Fastify。入力の形は JSON スキーマで確かめる（型の変換と余計な項目の除去はしない）
- データ：環境変数 `DATA_FILE` を渡すと JSON ファイルに保存し、再起動しても残る。渡さなければメモリ上だけ
- 認証：書き換え（POST・DELETE）は `Authorization: Bearer <API_KEY>` が要る。`API_KEY` を渡さなければ書き換えはすべて 401
- 言語：TypeScript。ビルドはせず、Node の型の除去でそのまま動かす

## 必要なもの

- Node.js v22.24.0・v24.24.0・v26.15.1 以上（それぞれの系列で。`engines` に書いてある）

## 起動

```sh
npm ci
API_KEY=dev DATA_FILE=data/notes.json npm start   # http://localhost:3000 （PORT で変えられる）
```

## API

| リクエスト | 応答 |
|---|---|
| `GET /health` | 200 `{"status":"ok"}` |
| `GET /notes` | 200 `{"notes":[{"id":1,"title":"…","body":"…"}]}` |
| `GET /notes/:id` | 200 メモ、なければ 404 |
| `POST /notes`（本文 `{"title":"…","body":"…"}`、認証が要る） | 201 メモと `Location`。`Idempotency-Key` を付けると、同じキーの 2 回目は最初のメモを 200 で返し、内容が違えば 409 |
| `DELETE /notes/:id`（認証が要る） | 204、なければ 404 |

エラーはすべて `{"error":{"code":"…","message":"…"}}` の形で返します。

| code | 状態コード | いつ |
|---|---|---|
| `invalid_request` | 400 | 本文やパスの形が違う・タイトルが空か長すぎる |
| `unauthorized` | 401 | API キーがない・違う |
| `not_found` | 404 | メモやパスがない |
| `idempotency_conflict` | 409 | 同じ `Idempotency-Key` で違う内容 |

## コマンド

| コマンド | 中身 |
|---|---|
| `npm run check` | 型チェック（tsc）→ lint とフォーマット（Biome）→ 単体テスト（node:test。Fastify の `inject` で HTTP を確かめる） |
| `npm run format` | Biome で自動修正する |
| `npm run e2e` | 本物のサーバーを別のプロセスで起動し（空いているポート）、リクエストを送って状態コード・応答の形・エラーの形・認証・冪等性・保存先のファイルの中身・再起動の後を確かめる |
| `npm run perf` | 性能のテスト。メモを 5000 件作って取得・削除し、ヒープの使用量（`heapUsedBytes`）と操作の数を JSON で書く。書き先は環境変数 `OKLOOM_PERF_RESULT` のファイル（なければ標準出力）。Okloom の性能の改善（ラベル `okloom:perf`）が新旧の比較に使う |
| `npm run profile` | プロファイラー。`npm run perf` と同じ処理を `node --cpu-prof` で動かし、`profile-out/` に `.cpuprofile` を書く（git の対象外）。Okloom の `okloom perf propose` が改善案を作るのに使う |

E2E は送ったリクエストと受けた応答を、HTTP の記録の標準形式 HAR（HTTP Archive 1.2）で `e2e-results/notes.har` に書きます（git の対象外）。`Authorization` などの秘密の値は `[REDACTED]` に伏せます。評価役が変更の証拠として見る想定で、ブラウザの開発者ツールなどでも開けます。

## ファイル

| 場所 | 中身 |
|---|---|
| `src/notes.ts` | メモの作成・取得・削除・冪等キー・保存（中身の検証もここ） |
| `src/app.ts` | ルーティング・入力の形のスキーマ・認証・エラーの形 |
| `src/server.ts` | 起動（`PORT`・`HOST`・`API_KEY`・`DATA_FILE`） |
| `src/*.test.ts` | 単体テスト |
| `e2e/*.test.ts` | E2E |
| `e2e/notes.perf.ts` | 性能のテスト（`npm run perf`）。作業役に測り方を変えさせないよう、E2E のテストの置き場所に置く |
| `e2e/server.ts`・`e2e/har.ts` | E2E がサーバーを起動する処理と、HAR に記録する処理 |
| `.okloom/config.json` | Okloom が読む設定（check と E2E と性能のテストのコマンド、性能の目標、証拠の置き場所、保護するパス、取り込む Issue のラベル）。ベースブランチから読まれるので、作業中に書き換えても判定には効かない |

## 機能を足す候補（backlog）

Okloom に Issue として渡す候補です。どれも小さく、E2E で確かめられます。

- 更新：`PATCH /notes/:id` でタイトルと本文を変えられるようにする
- 検索：`GET /notes?q=` でタイトルと本文を絞り込む
- ページ分け：`GET /notes?limit=&cursor=` で一覧を分けて返す
