# リリースの手順

Okloom の npm の CLI（パッケージ `okloom`）と Claude Code プラグイン（`plugin/`）を出す手順です。脆弱性を直した版（パッチ版）を急いで出す手順と、脆弱性のある版に `npm deprecate` を付ける手順も、この文書にまとめます。決めたことと理由は `docs/decisions.md` の「#153」「#154」、サポートする版と報告の窓口は `SECURITY.md` にあります。

## 全体の形

| 何を | どう出るか |
|---|---|
| npm の CLI | `v0.1.0` の形のタグを push すると、`.github/workflows/release.yml` が CI の check と同じ組み合わせ・手順・上限で `npm run check` を通し（ずれは `scripts/workflows.test.ts` が見つける）、`npm run release-check -- --tag <タグ>` で確かめてから、`npm publish --provenance` で公開する。npm の鍵は持たず、Trusted Publishing（GitHub Actions の OIDC）で公開する |
| プラグイン | このリポジトリがマーケットプレイスで、利用者は main のプラグインを取り込む。版番号を上げたコミットが main に入った時点で出る。利用者は `claude plugin marketplace update okloom` と `claude plugin update okloom@okloom` で上げる |

- 版番号は 0.1.0 から始め、安定するまでは 0.x にする。仕様が変わるときは 2 つ目（0.1.3 → 0.2.0）、直しは 3 つ目（0.1.2 → 0.1.3）を上げる。プレリリース（`-rc.1` など）は使わない
- CLI（`packages/cli/package.json`）とプラグイン（`plugin/.claude-plugin/plugin.json`）は同じ版番号にする。食い違うと `npm run check` が止まる
- タグは版番号の前に `v` を付けた形（`v0.1.0`）。main に入ったコミットにだけ付ける。workflow も、タグのコミットが main に入っていなければ公開しない
- 直すのは最新の系列だけにする（0.2.x が出た後に 0.1.x の直しは出さない）。workflow は `latest` として公開するので、古い系列に出すと `latest` が戻ってしまう

## 公開の前に確かめるもの（機械でする）

`npm run release-check`（`scripts/release-check.ts`）が、次を決定論で確かめる。`npm run check` のテスト（`scripts/release-check.test.ts`）でも、ビルドした後のこのリポジトリが通るかを毎回確かめる。

- プラグインと CLI の版番号がそろっていて、`X.Y.Z` の形
- `--tag` を付けたとき、タグが `v<版番号>` と同じ
- `packages/cli/package.json` が公開できる形（名前・private でない・license・bin・engines・repository）。repository はプラグインの repository と同じリポジトリを指し、公開のときは workflow を動かしているリポジトリとも同じ（provenance の照らし合わせに要る）
- `npm pack --dry-run` で作る tarball の中身が、package.json・LICENSE・README.md（npm のページに出る説明。`packages/cli/README.md`）・いまの `src/` から作った `dist/`・同梱のスタックパックだけ。消したソースの古い出力やテストが入っていれば止まる（`dist/` を消してビルドし直す）
- `packages/cli/LICENSE` がリポジトリの `LICENSE` と同じ（npm の tarball にはパッケージの外のファイルを入れられないので写しを置く。`scripts/shared-files.test.ts` でも確かめる）

## 最初に一度だけする設定（人がする）

この PR の後、最初の公開の前に satoh-y-0323 がする。

1. **npm の Trusted Publishing を登録する。** npm は、まだ公開していないパッケージには Trusted Publishing を登録できないことがある。その場合は、次のどちらかにする
   - 最初の 1 回だけ、手元で `npm login` してから `npm publish --access public` で 0.1.0 を出し（provenance は付かない）、その後で npmjs.com のパッケージの Settings → Trusted Publisher で、GitHub Actions・リポジトリ `satoh-y-0323/okloom`・workflow `release.yml`・環境 `npm` を登録する
   - npm の画面で先に登録できるなら、上と同じ値を登録してからタグを push する
   - 実際（2026-12-13、0.1.0）：まだない名前に `npm publish` すると、npm の段階的な公開（staged publishing）で、いったん承認待ちに置かれ、名前の場所には仮の版 `0.0.0-stage` が公開された。0.1.0 は `npm publish` の 2FA を通したときに承認されて公開された（npmjs.com の Staged Packages や `npm stage list`・`npm stage approve <ID>` でも承認できる）。仮の版は残るので、要らなければ `npm deprecate` する
   - Trusted Publishing の登録は、作ってから 48 時間のうちに 1 回公開に使わないと無効になる（使えば無効にならない）。登録は、次の版のタグを push する直前にする
2. **登録した後、npm のパッケージの Settings → Publishing access を「Require two-factor authentication and disallow tokens」にする。** 鍵（トークン）での公開を断り、Trusted Publishing だけで公開できるようにする
3. **GitHub の Settings → Environments に `npm` を作り、Required reviewers に自分を入れる。** workflow が公開の前に止まり、承認してから公開する。作らなくても workflow は動く（承認なしで公開する）
4. **GitHub の Settings → Rules → Rulesets で、`v*` のタグを作れる人を自分だけにする。** 書き込み権限のある人がタグを push して公開できないようにする
5. Trusted Publishing が使えないときだけ、npm の granular access token（パッケージ `okloom` の公開だけ）を作り、GitHub の Settings → Secrets and variables → Actions に `NPM_TOKEN` として入れる。workflow はこれを `NODE_AUTH_TOKEN` に渡す。使わないときは入れない

公開しない通しは、main に入った後で Actions の Release を手で動かす（Run workflow）。check と `npm publish --dry-run` までを行い、何も公開しない。

## 普通のリリース

1. 版番号を上げるブランチを作り、`packages/cli/package.json` と `plugin/.claude-plugin/plugin.json` の `version` を同じ値にする（例：`0.1.0` → `0.2.0`）。`package-lock.json` の `packages/cli` の版も `npm install` で合わせる
2. `npm run check` を通し、PR にして CI を通してからマージする。このときプラグインは出る
3. マージしたコミットを、macOS の実機で確かめる。Release の workflow は macOS を動かさないので、ここで通るまでタグを付けない。CI の check と同じ手順（srt を入れて、サンドボックスの E2E も動かす）に、`npm run e2e` を足す

   ```bash
   git clone https://github.com/satoh-y-0323/okloom.git okloom-release && cd okloom-release
   git rev-parse HEAD   # タグを付けるコミットと同じか
   npm ci
   npm install --no-save --no-audit --no-fund @anthropic-ai/sandbox-runtime@0.0.83
   npm run check && npm run e2e
   ```

   実機が使えないときだけ、同じコミットの main の CI で `check (macos-latest, Node 26.x)` が通るのを待つ（`docs/decisions.md`「2026-12-24（macOS の CI を待たない）」）
4. 確かめたコミットにタグを付けて push する

   ```powershell
   git switch main
   ```
   ```powershell
   git pull
   ```
   ```powershell
   git tag v0.2.0
   ```
   ```powershell
   git push origin v0.2.0
   ```

5. Actions の Release が動く。環境 `npm` に承認する人を付けていれば、check の後に承認する

   公開のジョブの前（check）で落ちたときは、npm には何も出ていない。直す PR をマージし、3 をもう一度通してから、同じ版のタグをマージしたコミットに付け直す（例：v0.2.0 では、公開の workflow にサンドボックスの準備がなく check で落ちた。`docs/decisions.md`「2026-12-22（v0.2.0 の公開の workflow が、サンドボックスの E2E で落ちた）」）。公開のジョブまで進んで npm に出た後は、タグを付け直さず、次の版を出す

   ```powershell
   git push origin :refs/tags/v0.2.0
   ```
   ```powershell
   git fetch origin
   ```
   ```powershell
   git tag -f v0.2.0 origin/main
   ```
   ```powershell
   git push origin v0.2.0
   ```

6. 出たことを確かめる

   ```powershell
   npm view okloom@0.2.0 version
   ```
   ```powershell
   npx -y okloom@0.2.0 --version
   ```

   npmjs.com のパッケージのページで、版に provenance（Built and signed on GitHub Actions）が付いていることも見る
7. 必要なら GitHub の Releases に、タグから変更点を書く（`gh release create v0.2.0 --generate-notes`）

## 脆弱性を直した版（パッチ版）を出す

脆弱性の報告は、`SECURITY.md` の窓口（GitHub の非公開の脆弱性報告）で受ける。直すまで内容を公開しない。

1. **アドバイザリーの下書きを作る。** 報告から来たときはその下書きを、自分で見つけたときは Security → Advisories → New draft security advisory で作る。影響する版（例：`< 0.1.3`）と直す版（例：`0.1.3`）を書いておく
2. **非公開の場所で直す。** 下書きの「Start a temporary private fork」で一時的な非公開のフォークを作り、そこで直す。同じ変更の中で、`packages/cli/package.json` と `plugin/.claude-plugin/plugin.json` の版番号を 3 つ目だけ上げる（`0.1.2` → `0.1.3`）
3. **手元で確かめる。** 一時的なフォークでは GitHub Actions が動かないので、Windows・Linux・macOS のうち使えるもので `npm run check` と `npm run e2e` を通す。直したことを確かめるテストも足す
4. **main に入れる。** 下書きの画面から、フォークの PR を main にマージする。プラグインはこの時点で出る
5. **すぐにタグを付けて npm に出す。** 上の「普通のリリース」の 3〜6 と同じ（`v0.1.3`）。プラグインと npm の間が空かないように、マージの直後に動かす
6. **アドバイザリーを公開する。** 影響する版・直した版・回避の方法を確かめ、必要なら CVE を求めてから Publish advisory を押す。公開すると、`okloom` を依存に持つリポジトリに Dependabot の通知が届く
7. **脆弱性のある版に deprecate を付ける。** 次の節
8. 直した版と告知のことを、関係する Issue と PR に書く

## 脆弱性のある版に deprecate を付ける

`npm deprecate` を付けると、その版を入れようとした利用者に npm が文を表示する。直した版を出した後、アドバイザリーを公開した後に付ける。npm へのログインと 2 要素認証が要るので、satoh-y-0323 が手元で動かす（Trusted Publishing では付けられない）。

1. 文とコマンドを組み立てて見る（npm には何も送らない）

   ```powershell
   node scripts/deprecate.ts --range "<0.1.3" --fixed 0.1.3 --advisory https://github.com/satoh-y-0323/okloom/security/advisories/GHSA-xxxx-xxxx-xxxx
   ```

   `npm run deprecate -- …` ではなく、node で直接動かす。Windows では、`npm.cmd` を通すと範囲の `<`・`>` がリダイレクトと読まれるため。

   `scripts/deprecate.ts` が次を確かめ、`npm deprecate` の引数と表示する文を出す。
   - 範囲は、比較（`<` `<=` `>` `>=` `=`）と `X.Y.Z` の版を空白で並べた形だけ（`<0.1.3`・`>=0.1.0 <0.1.3`・`0.1.2`）。`^`・`~`・`||` は、意図より広く・狭くなりやすいので使わない
   - 直した版が範囲に入っていない
   - アドバイザリーの URL が `https://github.com/<owner>/<repo>/security/advisories/GHSA-…` の形
   - 文は、理由（アドバイザリーの ID）・上げる先の版と上げ方（npm とプラグイン）・アドバイザリーの URL を英語で書き、300 文字以内。npm の利用者は日本語を読めるとは限らないので英語にする

   表示される文の例：

   ```text
   Security vulnerability GHSA-xxxx-xxxx-xxxx. Upgrade to okloom 0.1.3 or later (npm install -g okloom@latest) and the plugin (claude plugin marketplace update okloom, then claude plugin update okloom@okloom). Details: https://github.com/satoh-y-0323/okloom/security/advisories/GHSA-xxxx-xxxx-xxxx
   ```

2. npm にログインする。前のログインは切れていることがある。PowerShell が `npm`（`npm.ps1`）を「スクリプトの実行が無効」と断るときは、この節の `npm` を `npm.cmd` にする

   ```powershell
   npm login
   ```

3. 1 のコマンドに `--execute` を付けて動かす。先に `npm view okloom@0.1.3 version` で直した版が公開済みかを確かめ、まだなら止まる。途中で npm が 2 要素認証（ブラウザーか確認コード）を求めるので、その端末で答える。答えられるように、ほかのコマンドにつないだりファイルに書き出したりせず、端末で直接動かす。npm はシェルを通さずに起動するので、文は崩れない（表示されたコマンドを手で貼るより、`--execute` を使う）

   ```powershell
   node scripts/deprecate.ts --range "<0.1.3" --fixed 0.1.3 --advisory https://github.com/satoh-y-0323/okloom/security/advisories/GHSA-xxxx-xxxx-xxxx --execute
   ```

4. 付いたことを確かめる

   ```powershell
   npm view okloom@0.1.2 deprecated
   ```

### 利用者の CLI が脆弱性のある版を知る仕組み

`npm deprecate` の警告は入れるときにしか出ない。すでに入れて無人で動かしている利用者には、CLI が起動のたびに npm のレジストリで自分の版の deprecate の文を読んで知らせる（`packages/cli/src/version-check.ts`。決めたことは `docs/decisions.md`「#155」）。

- 文が `Security vulnerability` で始まれば脆弱性のある版とみなし、文から上げる先の版とアドバイザリーの URL を読んで示す。文の形の正本は `packages/cli/src/deprecation.ts` で、`npm run deprecate` もそれで文を組み立てる。手で `npm deprecate` を動かさず、上の手順で付ける
- 当たると、書き換える操作（`okloom run`・`retry`・`init --run` など）は止まり、読むだけの操作（`metrics` など）は警告して続く
- 読むだけの操作は、確かめた結果を 1 日（利用者の `~/.okloom/cache/version-check.json`）覚えて問い合わせない。書き換える操作は毎回問い合わせるので、付けた後の次の起動から止まる
- 付けたら、当たる版で `okloom --version` を動かし、警告が出ることを確かめる（直した版では出ない）

### 付けた deprecate を取り消す

範囲を間違えたとき（直した版や、影響しない版にまで付けた）や、アドバイザリーを取り下げたときに取り消す。`npm undeprecate` を動かす。

```powershell
node scripts/deprecate.ts --undo --range "<0.1.3"
```
```powershell
node scripts/deprecate.ts --undo --range "<0.1.3" --execute
```

取り消した後、正しい範囲で付け直す。取り消せたかは `npm view okloom@<版> deprecated` が何も出さないことで確かめる。

## 公開せずに確かめた記録

2026-12-12、#153・#154 の PR の作業の中で、公開も npm へのログインもせずに次を確かめた（Windows 11、Node v26.15.0、npm 11.21.3）。

| 確かめたこと | 結果 |
|---|---|
| `npm run release-check -- --tag v0.0.0`（いまの版） | 通る |
| `npm run release-check -- --tag v0.1.0`（版が 0.0.0 のまま） | 「タグ v0.1.0 が版番号と合いません」で止まる |
| 一時的に両方の版を 0.1.0 にして、`npm run versions` → ビルド → `npm run release-check -- --tag v0.1.0` → `packages/cli` で `npm publish --access public --dry-run` → `node packages/cli/dist/okloom.js --version` | 版がそろい、確かめを通り、`+ okloom@0.1.0`（59 ファイル、291.7 kB、public、tag latest）、`--version` は 0.1.0。確かめた後に版を 0.0.0 に戻した |
| `npm run deprecate -- --range "<0.1.3" --fixed 0.1.3 --advisory <URL>` | 上の例の文（267 文字）と `npm deprecate 'okloom@<0.1.3' '…'` を出し、npm には何も送らない |
| `npm run deprecate -- --undo --range "<0.1.3"` | `npm undeprecate 'okloom@<0.1.3'` を出す |
| 直した版が範囲に入る・URL の形が違う入力 | 理由を出して止まる |
| #155：ビルドした CLI（0.0.0）の `okloom --version` を本物のレジストリに向けて動かす | レジストリが 404 を返し「未公開」として何も出さずに続く（約 0.3 秒）。`~/.okloom/cache/version-check.json` に結果を覚える |
| `--execute` の動き | `scripts/deprecate.test.ts` で、偽の npm に対して、直した版が未公開なら `npm deprecate` を動かさず、公開済みなら動かし、取り消しは `npm undeprecate` を動かすことを確かめる |
| 2026-12-24：`--execute` の 2 要素認証（mac mini の本物の端末と本物の npm。相手は確認コードを求める偽のレジストリ） | 直す前は、npm の出力を裏で受け取っていたので、確認コードを聞かずに失敗した。直した後は `Enter OTP:` と聞き、コードを付けて送り直して成功した。npm のレジストリには何も送っていない |
| 2026-12-24：Windows の PowerShell で `--range "<0.1.3"` | `npm.cmd run deprecate -- …` は「指定されたファイルが見つかりません」で失敗し、`node scripts/deprecate.ts …` は正しい文を出す |

GitHub Actions の Release の workflow は、main に入るまで手で動かせない。マージした後に Actions から手で動かし（公開しない通し）、check と `npm publish --dry-run` が通ることを確かめる。
