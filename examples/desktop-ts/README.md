# サンプルのデスクトップアプリ（TypeScript）：メモ帳

Okloom の試行と評価に使う、小さなデスクトップアプリです。利用者のリポジトリの代わりとして、Okloom はこのアプリに対して Issue をこなします。そのため Okloom 本体とは独立したプロジェクトとして扱い（自前の `package.json` と lock ファイルを持ち、ルートの workspaces や lint の対象に入れない）、ありふれた構成にしています。

- フレームワーク：Electron。画面（renderer）は `contextIsolation` と `sandbox` を有効にし、main プロセスとは preload が置く `window.notes` の関数（IPC）だけでやり取りする
- データ：メモは Electron の `userData` の置き場所の `notes.json` に保存し、再起動しても残る。環境変数 `NOTES_USER_DATA` で置き場所を変えられる（E2E はテストごとの一時ディレクトリにする）
- ファイルの入出力：メモを UTF-8 のテキストファイルに書き出し、テキストファイルを読み込んで新しいメモにする（OS のファイルのダイアログを使う）
- メニューとショートカット：「ファイル」メニュー（新しいメモ・保存・削除・書き出し・読み込み）。ショートカットは macOS が Command、ほかが Ctrl（`N` で新しいメモ、`S` で保存）
- 言語：TypeScript。`tsc` で `dist/` にビルドする（バンドラーは使わない）。preload は sandbox の決まりで CommonJS（`src/preload.cts`）

## 必要なもの

- Node.js v22.24.0・v24.24.0・v26.15.1 以上（それぞれの系列で。`engines` に書いてある）
- Linux で画面のない環境（CI・SSH）では、仮想の画面の `xvfb-run`（Ubuntu は `sudo apt-get install xvfb`）

## 起動

```sh
npm ci
npm run e2e:install   # Electron の本体を取ってくる（初回だけ）
npm start             # ビルドしてウィンドウを開く
```

## コマンド

| コマンド | 中身 |
|---|---|
| `npm run check` | 型チェック（tsc）→ lint とフォーマット（Biome）→ 単体テスト（node:test。メモの検証・保存・書き出しと読み込みの中身） |
| `npm run format` | Biome で自動修正する |
| `npm run build` | `src/` を `dist/` にビルドする |
| `npm run e2e:install` | Electron の本体を取ってくる（`npm ci` の後に 1 回） |
| `npm run e2e` | ビルドし、Playwright で本物のアプリを起動して画面を操作する（下の「E2E」） |

## E2E

Playwright の Electron の機能（`_electron.launch`）で、テストごとにアプリを起動し、利用者と同じようにボタン・入力欄・キーボード・メニューを操作して、画面の表示と、保存先のファイル・書き出したファイルの中身を確かめます。テストが落ちてもアプリは必ず閉じ、終了の後にプロセスが残っていないことも確かめます。

- データの置き場所：テストごとの一時ディレクトリ（`NOTES_USER_DATA`）。利用者のメモや設定に触れない
- OS のファイルのダイアログ：テストは main プロセスの `dialog.showSaveDialog`・`showOpenDialog` を差し替え、選んだことにするパスを返す（ダイアログは OS の部品で、画面の操作では動かせないため）。ダイアログに渡したファイル名も確かめる
- OS ごとの違い：ショートカットは `ControlOrMeta`（macOS は Command、ほかは Ctrl）で押す。書き出しのファイル名は、どの OS でも使えない文字（`\ / : * ? " < > |`）を `_` にする。改行は LF のまま書く
- 画面のない Linux：`xvfb-run -a --server-args="-screen 0 1280x1024x24 -noreset" npm run e2e` のように仮想の画面で動かす。`-noreset` がないと、仮想の画面はつながっているアプリがなくなるたびにリセットされ、そのとき起動の途中だった次のアプリが `Missing X server or $DISPLAY` でたまに落ちる（`--server-args` は既定の引数を置き換えるので、画面の大きさも書く）。Ubuntu 24.04 以降は、AppArmor が Electron の sandbox を止めるので、`sudo sysctl -w kernel.apparmor_restrict_unprivileged_userns=0` が要る（CI のジョブもそうしている）。Windows と macOS はそのまま動き、テストの間だけウィンドウが出る

証拠は `e2e-results/`（git の対象外）に書きます。評価役が変更の証拠として見る想定です。

| 場所 | 中身 |
|---|---|
| `e2e-results/screenshots/<タグ>-<番号>-<段>.png` | 操作の区切りごとのスクリーンショット（Okloom の検証ゲートは画像として PR に添える） |
| `e2e-results/traces/<タグ>-<起動の回>.zip` | 操作と画面の記録（Playwright のトレース。`npx playwright show-trace <ファイル>` で開ける） |
| `e2e-results/junit.xml` | テストの結果（JUnit XML） |

## ファイル

| 場所 | 中身 |
|---|---|
| `src/notes.ts` | メモの検証・保存（`notes.json`）・書き出しのファイル名と中身・読み込み |
| `src/main.ts` | main プロセス：ウィンドウ・メニュー・IPC・ファイルのダイアログ |
| `src/preload.cts` | 画面に `window.notes` を置く |
| `src/api.ts` | main と画面の間の形と IPC のチャンネルの名前 |
| `src/renderer.ts`・`static/` | 画面 |
| `src/*.test.ts` | 単体テスト |
| `e2e/*.spec.ts` | E2E |
| `e2e/app.ts` | E2E の道具（起動と終了・データの置き場所・証拠・ダイアログの差し替え） |
| `.okloom/config.json` | Okloom が読む設定（setup・check・E2E のコマンド、証拠の置き場所、保護するパス、取り込む Issue のラベル）。ベースブランチから読まれるので、作業中に書き換えても判定には効かない |

## 機能を足す候補（backlog）

Okloom に Issue として渡す候補です。どれも小さく、E2E で確かめられます。

- 検索：一覧の上の検索欄で、タイトルと本文に含む文字でメモを絞り込む
- 並べ替え：一覧をタイトル順と作った順で切り替える
- すべて書き出す：すべてのメモを選んだフォルダに 1 つずつテキストファイルで書き出す
