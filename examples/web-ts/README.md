# サンプル Web アプリ（TypeScript）：タスク一覧

Okloom の試行と評価に使う、小さな Web アプリです。利用者のリポジトリの代わりとして、Okloom はこのアプリに対して Issue をこなします。そのため Okloom 本体とは独立したプロジェクトとして扱い（自前の `package.json` と lock ファイルを持ち、ルートの workspaces や lint の対象に入れない）、ありふれた構成にしています。

- サーバー：Node.js 標準の `node:http`。HTML をサーバー側で組み立て、追加・完了・削除・完了したタスクの一括削除はフォームの POST で行う（ブラウザ側の JavaScript はない）
- データ：メモリ上に持つ。サーバーを止めると消える
- 言語：TypeScript。ビルドはせず、Node の型の除去でそのまま動かす

## 必要なもの

- Node.js v22.24.0・v24.24.0・v26.15.0 以上（それぞれの系列で。`engines` に書いてある）

## 起動

```sh
npm ci
npm start          # http://localhost:3000 （PORT で変えられる）
```

## コマンド

| コマンド | 中身 |
|---|---|
| `npm run check` | 型チェック（tsc）→ lint とフォーマット（Biome）→ 単体テスト（node:test）|
| `npm run format` | Biome で自動修正する |
| `npm run e2e:install` | Playwright が使う Chromium をダウンロードする（最初に 1 回） |
| `npm run e2e` | Playwright で E2E を実行する（サーバーはポート 3100 で自動で起動する） |
| `npm run screenshot` | 画面を撮って `screenshots/*.png` に出す |

E2E とスクリーンショットは、実行ごとに新しいサーバーを起動するので、毎回タスクが空の状態から始まります。ポート 3100 が使われているときは `PORT` で変えてください。

### スクリーンショット

`npm run screenshot` は次の 3 枚を `screenshots/` に出します（git の対象外）。評価役が変更の証拠として見る想定です。

| ファイル | 画面 |
|---|---|
| `empty.png` | タスクがない状態 |
| `tasks.png` | 3 件追加し、1 件を完了にした状態 |
| `error.png` | 空のまま追加して、エラーが出た状態 |

文字の描画は OS のフォントに左右されるので、別の環境で撮った画像と画素単位では一致しません。

## ファイル

| 場所 | 中身 |
|---|---|
| `src/tasks.ts` | タスクの追加・完了の切り替え・削除・完了したタスクの一括削除（入力の検証もここ） |
| `src/views.ts` | HTML の組み立て |
| `src/app.ts` | ルーティング（`GET /`、`GET /api/tasks`、`POST /tasks`、`POST /tasks/:id/toggle`、`POST /tasks/:id/delete`、`POST /tasks/clear-completed`） |
| `src/server.ts` | 起動 |
| `src/*.test.ts` | 単体テスト（ストアと HTTP） |
| `e2e/*.spec.ts` | E2E |
| `e2e/screenshot.ts` | スクリーンショット |
| `.okloom/config.json` | Okloom が読む設定（check と E2E のコマンド、証拠の置き場所、保護するパス、取り込む Issue のラベル）。ベースブランチから読まれるので、作業中に書き換えても判定には効かない |

## 機能を足す候補（backlog）

Okloom に Issue として渡す候補です。どれも小さく、E2E で確かめられます。

- 絞り込み：「すべて・未完了・完了」で一覧を切り替える（URL の `?filter=` で状態を持つ）
- タイトルの編集：追加したタスクのタイトルを変えられるようにする（検証は追加と同じ）
- 保存：タスクを JSON ファイルに保存し、再起動しても残るようにする（保存先は環境変数で指定）
- 期限：タスクに期限日を付け、期限切れを目立たせる（テストでは日付を固定する）
