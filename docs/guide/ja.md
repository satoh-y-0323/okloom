# Okloom 使い方ガイド

[English](en.md)

Okloom を初めて使う人が、このガイドだけで、お試しモードで 1 件動かし、GitHub か GitLab の運用に移り、毎日の運用・止め方・記録の見方・困ったときの対処・組織パックまでを分かるようにするためのガイドです。設計の詳しい説明は [architecture.md](../architecture.md)、決めたことと理由は [decisions.md](../decisions.md) にあります。

このガイドは日本語版と英語版（[en.md](en.md)）で同じ内容です。片方を変えるときは、同じ変更でもう片方も変えてください。見出しの並び・コマンドの例・互いへのリンクがそろっているかは `scripts/guide.test.ts` が確かめ、コマンドの例が CLI のヘルプと食い違っていないかも同じテストが確かめます。

各コマンドの正確な説明は、いつも `okloom <コマンド> --help` が正本です。

## 目次

1. [Okloom がすること](#1-okloom-がすること)
2. [導入](#2-導入)
3. [毎日の運用](#3-毎日の運用)
4. [止め方と戻し方](#4-止め方と戻し方)
5. [記録の見方](#5-記録の見方)
6. [困ったとき](#6-困ったとき)
7. [組織パック](#7-組織パック)
8. [安全のために知っておくこと](#8-安全のために知っておくこと)

## 1. Okloom がすること

Okloom は、Claude Code に人が見ていないところで開発の作業をさせるためのハーネスです。1 回の `okloom run` で、次のことをします。

1. ラベルの付いた Issue を取り込む（書いた人と書き換えた人の全員に書き込み権限がある Issue だけ）
2. git の worktree の中で、作業役（Claude Code）に Issue のゴール・理由・完了条件を渡して実装させる
3. エージェントの外で検証する。①型・lint・テスト、②E2E と証拠、③独立した評価役が完了条件ごとに判定
4. 合格したら push して PR を作る。承認判定の規則に当たらなければ自動マージし、当たれば人に回す
5. 不合格なら理由を渡して直させ、決めた回数を超えたら Issue を人に回す

このガイドで使う言葉：

| 言葉 | 意味 |
|---|---|
| 作業役 | Issue を実装する Claude Code（`okloom:worker`） |
| 評価役 | 作業役とは別に起動して、完了条件ごとに合否を判定する Claude Code（`okloom:evaluator`） |
| 検証ゲート | ①型・lint・テストと ②E2E を、決まったコマンドで動かして確かめる段 |
| 人に回す | Okloom が自分で決めずに、ラベルとコメントで人に判断を渡すこと |
| 実行記録 | 1 回の実行の記録。git の共通ディレクトリ（ふつうは `.git/`）の下の `okloom/runs/<実行 ID>/` |

## 2. 導入

### 2.1 前提

- Node.js 22.24.0 以上（22 系）・24.24.0 以上（24 系）・26.15.1 以上
- Claude Code（`claude`）にログインしていること
- git 2.31 以上と、作業させたいリポジトリのクローン
- プロジェクトのインストール・チェック・テストに要る道具（npm や uv など）
- GitHub で使うときは GitHub CLI（`gh`）、GitLab で使うときは GitLab CLI（`glab`）。お試しモードではどちらも要りません

言語は問いません。版と道具を自動で調べるのは Node.js（JavaScript・TypeScript）と Python で、ほかの言語はコマンドの種類を人が少し書いて始めます（2.9）。Web・API・クラウドの関数・デスクトップ・スマホのアプリの例が [examples/](../../examples) にあります。

### 2.2 CLI とプラグインを入れる

```sh
npm install -g okloom
okloom --version
claude plugin marketplace add satoh-y-0323/okloom
claude plugin install okloom@okloom
```

入れずに `npx okloom <コマンド>` で動かすこともできます。プラグインには、`okloom run` が起動する作業役と評価役の定義と、作業役を見張る hook と、E2E の汎用の観点を持つスキル `okloom:verify`（2.7）が入っています。

### 2.3 リポジトリを準備する

リポジトリのルートで動かします。`--run` のない段は計画を表示するだけで、`--run` を付けると一時的な git worktree で動かします（手元の作業ツリーは変えません）。

```sh
okloom init                        # スタックを検出して .okloom/stack.json を作る
okloom init --confirm              # 違う値を直してから確定する
okloom init --commands --run       # setup・check・E2E のコマンドを見つけて動かす
okloom init --baseline --run       # 任意：現在の動作を記録する（差分テストの正解）
```

`okloom init --commands --run` は、見つけたコマンドを繰り返し動かして結果を `.okloom/readiness.json` に書き、`.okloom/config.json` の案を作ります。GitHub を使う場合は、続けて `okloom init --project-layer --run` が、リポジトリの地図（CLAUDE.md）・verify スキル・`.okloom/config.json` を入れる PR を作ります（2.5）。サンドボックスに要る sandbox-runtime が入っていて効く環境なら、足りない接続先の案も出します（3.13）。

husky などで git の hook を使っているプロジェクトでは、hook の動く所が分かれます。作業役のコミットでは、いままでどおり `pre-commit` などが動きます。Okloom が自分で動かす git（worktree の作成・ベースの取り込み・push）では、`pre-push`・`post-checkout`・`post-merge`・`pre-merge-commit` を動かしません。hook で確かめていることは、設定の `check` に入れてください。検証ゲートが、push の前に必ず動かします。該当する hook があれば、`okloom ready` と `okloom run` の始めに名前を示します（止めません）。Git LFS の本体は、hook の代わりに Okloom が `git lfs pre-push` を呼んで送ります。

### 2.4 お試しモードで 1 件動かす

GitHub や GitLab を整える前に、手元の git のリポジトリだけで Okloom を試せます。要るのは `claude` と git と、プロジェクトの道具だけです。

1. 2.3 の `okloom init`・`okloom init --confirm`・`okloom init --commands --run` を動かす
2. `.okloom/readiness.json` のプロジェクトの `config` の案を `.okloom/config.json` に写して、コミットする（Okloom は設定をベースのコミットから読みます）
3. Issue を Markdown のファイル `.okloom/inbox/<番号>-<名前>.md` に書く。最初の `# ` の行が題名で、残りは 3.1 の見出しで書きます

   ```md
   # 一覧を絞り込めるようにする

   ## ゴール
   一覧の上の入力欄に文字を入れると、題名にその文字を含む行だけが表示される

   ## 理由
   件数が増えて、目当ての行を探すのに時間がかかる

   ## 完了条件
   - 入力欄に文字を入れると、題名にその文字を含む行だけが表示される
   - 入力欄を空にすると、すべての行が表示される
   - E2E テストで上の 2 つを確かめる
   ```

4. 動かす

   ```sh
   okloom run --local
   ```

5. 結果を `.okloom/outbox/<番号>.md` で見る。合格すると、PR の本文と同じ報告が書かれ、変更は手元のブランチ `okloom/issue-<番号>-<実行 ID>` に残ります。お試しモードでは自動マージしません。中身を確かめて、自分で `git merge` で取り込むか、`git branch -D` で捨ててください

人に回ったとき（検証に何度も落ちた・Issue のままでは決められない・上限に達した）も、理由が同じファイルに書かれます。Issue のファイルを書き換えてから動かし直すと、取り込み直します。`.okloom/inbox/` と `.okloom/outbox/` は、コミットしないなら `.gitignore` に足してください。

### 2.5 GitHub の運用に移る

1. リポジトリを GitHub に置き、`gh auth login` で、リポジトリへの書き込み権限のあるアカウントでログインする
2. プロジェクト層（リポジトリの地図の CLAUDE.md・verify スキル・`.okloom/config.json`）を入れる PR を作り、中身を確かめてマージする

   ```sh
   okloom init --project-layer --run
   ```

3. 評価セットの事例を `.okloom/evals/<ID>/` に 1 件以上足し（`case.json` と `issue.md`。例は [examples/web-ts/.okloom/evals](../../examples/web-ts/.okloom/evals)）、コミットしてから準備完了かを確かめる

   ```sh
   okloom init --commands --run
   okloom ready
   ```

4. 取り込みのラベル（設定の `issueLabels`。既定は `okloom`）を作る：`gh label create okloom`
5. Issue を書いてラベルを付け、動かす

   ```sh
   okloom run
   ```

お試しモードの `.okloom/config.json` と実行記録はそのまま使えます。inbox に残っている Issue は、同じ見出しで GitHub の Issue にしてラベルを付けてください。

### 2.6 GitLab で使う

Okloom は gitlab.com と自前の GitLab でも動きます。Issue・マージリクエスト・パイプラインを待つ・自動マージを、GitHub と同じ検証と安全対策で通します。

1. `glab` を入れて `glab auth login` でログインする（自前の GitLab は `glab auth login --hostname <ホスト>`）
2. `origin` が HTTPS（`https://gitlab.com/...`）なら、git の資格情報を glab に任せる設定を、クローンごとに 1 回入れます。`glab auth login` だけでは、git の `push`・`fetch`・`ls-remote` は glab の資格情報を使いません。この設定がないと、`okloom run` が作業ブランチやチームで使う印（`refs/okloom/`）を push するところで、認証に断られるか、資格情報の入力を待って止まります。自前の GitLab は `gitlab.com` を自分のホストに置き換えます。`origin` が SSH（`git@gitlab.com:...`）なら、この設定は要りません

   ```sh
   git config credential.https://gitlab.com.helper ""
   git config --add credential.https://gitlab.com.helper "!glab auth git-credential"
   ```

3. `origin` が gitlab.com なら、そのまま GitLab として動きます。自前の GitLab は、クローンごとに 1 回 `git config okloom.forge gitlab` を設定します
4. Issue を書く人と書き換える人には、プロジェクトの Developer 以上の役割が要ります
5. あとは GitHub と同じく `okloom run` で動かします。PR を作るところで、マージリクエストを作ります

`okloom security` は GitLab では動きません（GitHub のセキュリティアドバイザリーが前提のため）。

### 2.7 E2E の観点（verify スキル）

作業役と評価役が E2E で何を確かめるかは、2 つのスキルで渡します。

- プラグインの `okloom:verify`：Web・CLI とバッチ・API・クラウドのジョブとサービス・デスクトップ・スマホの、どのアプリにも当てはまる観点。種類ごとにファイルを分けてあり、変更が関わる種類のものだけを読みます。プラグインを新しい版にすれば、すべてのプロジェクトに届きます
- プロジェクトの `verify`（`.claude/skills/verify/SKILL.md`）：そのアプリに固有のこと（E2E の種類・動かし方・確かめる観点）だけ。`okloom init --project-layer --run` が作ります

両方を読み、食い違うところはプロジェクトの `verify` に従います。汎用の観点のうち、そのアプリで確かめないものがあれば、プロジェクトの `verify` に理由と一緒に「確かめない」と書きます。

前の版の `okloom init` で作った `verify` には、汎用の観点を写した節（「API で確かめること」「クラウドのジョブ・サービスで確かめること」「デスクトップアプリで確かめること」「スマホのアプリで確かめること」）があります。これらはいまプラグインが持つので、節ごと消してください。残すとプロジェクトの側が優先され、プラグインで直った観点が届きません。`okloom ready` は、残っている節をメモで知らせます。`okloom init --project-layer --run` をもう一度動かすと、新しい形の案を `.okloom/proposals/` に置き、既存との差分を PR に載せます。

プラグインの `okloom:verify` があるときとないときの点数は、評価セットの事例（タグ `core-verify`。[examples/api-ts](../../examples/api-ts/.okloom/evals) と [examples/cli-py](../../examples/cli-py/.okloom/evals)）で、ハーネスの新旧のコミットを比べて確かめます。`<ref>` は、`okloom:verify` を足す前と後のコミットです。

```sh
okloom compare --old <ref> --new <ref> --case core-verify-search
```

### 2.8 新規アプリの骨組みを作る

まだアプリのないリポジトリでは、`okloom init --scaffold` が、確定したスタックから起動できる骨組みを作り、準備完了まで進めた PR にします。技術を `okloom poc` で選んだときは、その ADR も入力にできます。

1. README だけのリポジトリで `okloom init` と `okloom init --confirm` を動かし、`.okloom/stack.json` に言語・フレームワーク・パッケージマネージャーを書いて確定します。版を決めたいものは版も書きます。プロジェクトは 1 つだけです。Okloom が検出しない言語（Go など）は、`ecosystem` を `other` にして、言語の名前を `language.name` に書きます
2. `.okloom/stack.json` をコミットして origin に push します（Okloom は origin のベースのブランチから読みます）
3. 計画を見てから動かします

```sh
okloom init --scaffold                                # 計画を表示する
okloom init --scaffold --run                          # 骨組みを作って PR にする
okloom init --scaffold --adr docs/adr/12-poc.md --run # PoC の ADR も入力にする
```

作業役が骨組みを作り、検証ゲートが setup・check・E2E をそれぞれ 1 つのコマンドとして見つけて動かします。check では依存の監査とスタックの版との照らし合わせも、E2E では証拠（画面のあるアプリはスクリーンショット）も確かめます。落ちれば作業役にやり直させ、3 回落ちると人に回します。依存は、書いた版のほかは、公開から 7 日以上たった版にだけ解決させます。

言語ごとの知識（監査のコマンド・版を日付で絞る設定・check と E2E のまとめ方）は、出典付きのスタックパックから取ります。いまパックがあるのは Node.js（npm）と Python（uv）です。パックのない言語でも断りません。作業役が公式のページで調べて骨組みを作り、setup・check・E2E のコマンドを出典付きでプロジェクトの直下の `okloom-commands.json` に書きます。Okloom はそのコマンドで確かめ（このファイルは骨組みの中でだけ読みます）、`.okloom/config.json` を作ったら PR のコミットで消して、コマンドと出典を PR の本文に残します。ただし監査や版の絞り込みはできないので、PR の本文の「未確認」に書いて `okloom:needs-human` を付けます。

合格すると、共通の評価セット（4 件）を `.okloom/evals/common-<ID>/` に写し、コマンドを動かして `.okloom/readiness.json` と `.okloom/config.json` を足し、`okloom ready` と同じ判定をして PR（`okloom:needs-review`）を作ります。準備完了でないか未確認の項目があれば `okloom:needs-human` も付きます。本文の依存の版・監査の結果・未確認の項目・ready の結果を確かめてから、squash せずに（評価セットのベースのコミットを残すため）マージしてください。マージしたら、3 章のとおり Issue で機能を足していきます。お試しモード（`--local`）では使えません。

### 2.9 スタックパックのない言語で始める

Rust・Go・C# など、同梱のスタックパックのない言語でも、2.3 と同じ流れで `okloom run` まで進められます。違うのは、Okloom が種類（setup・check・E2E）を決められないコマンドを、人が決めることだけです。Rust を例に説明します。

1. `okloom init` と `okloom init --confirm` を動かします。「見つけた印: Cargo.toml」のように出ます。版やフレームワークは調べませんが、なくても進めます
2. `okloom init --commands` を動かします（まだ何も動かしません）。CI の定義（`.github/workflows/`）と `Makefile` のコマンドのうち、種類が分かるもの（`cargo test` など）は候補に、分からないもの（`cargo clippy` など）は「種類を決めていないコマンド」に、見つけた場所と一緒に出ます
3. 表示された JSON を `.okloom/stack.json` のそのプロジェクトに貼り、`stage` を決めます。もう一度 `--confirm` をする必要はありません
4. `okloom init --commands --run` で動かし、`okloom ready` で、あと何が要るかを見ます

```json
"commands": [
  { "command": "cargo fetch --locked", "stage": "setup" },
  { "command": "cargo fmt --check", "stage": "check" },
  { "command": "cargo clippy --all-targets --locked -- -D warnings", "stage": "check" },
  { "command": "cargo test --locked", "stage": "check" },
  { "command": "cargo test --locked --test e2e", "stage": "e2e", "evidence": ["e2e-results/"] }
]
```

- **CI の定義がある場合**：書くのは「種類を決めていないコマンド」だけです。CI と `Makefile` のものは、すべて決めるまで準備完了になりません。使わないもの（成果物の保存など）は `stage` を `skip` にします
- **CI の定義がない場合**：上のように、setup・check・E2E をすべて書きます。README のシェルのコードブロックのコマンドも、候補として示します（決めなくてもかまいません）
- **証拠の場所**：E2E が作ったファイルから Okloom が見分けます。プロジェクトの直下の場所を先に見て、なければ中のディレクトリを見ます。どちらも、E2E を動かすたびに書かれるものだけです。直下と中の両方に書くときと、中に書いて `--runs 1` で動かすときは、`evidence` に書いてください。毎回作り直されるビルドの出力が中にあると、証拠に混ざることがあります。設定の案の `e2e.evidence` を見て、余分なものがあれば `evidence` に正しい場所だけを書きます。check も同じ E2E を動かすとき（上の `cargo test`）や、ビルドの出力の中に書くときは見分けられないので、`evidence` に書きます。E2E は、結果を 1 つ以上ファイルに書くようにしてください
- **そのまま動かせないもの**：値の分からない変数や条件を使うコマンドは、理由を付けて示します。`skip` にして、手元で動く形に直したものを別に足してください
- **候補を外したいとき**：ほかの OS 用の同じテストの重複などは、候補になったコマンドをそのまま `commands` に書き、`stage` を `skip` にします。1 回 600 秒を超えるコマンドは `--timeout <秒>` を付けて確かめます。その値は設定の案の `commandTimeoutSeconds` に入り、`okloom run` でも効きます（3.5）
- **対象にしないディレクトリ**：取り込んだ外部のソースなどが別のプロジェクトとして出たら、`.okloom/stack.json` の `projects` から消します。`okloom init` をかけ直しても戻りません（`--force` で作り直すと戻ります）
- **いくつもの部品があるとき**：ワークスペースやソリューション（`*.sln`）は、まとめて 1 つのプロジェクトとして扱い、まとめた理由を示します。分けたいときは、`.okloom/stack.json` の `projects` にそのディレクトリのプロジェクトを足し、元のプロジェクトの `workspaces` から消します
- 本番に触れるコマンドとマシン全体に入れるコマンドは、書いても動かしません。`.okloom/stack.json` は作業役には書き換えられません

パックがないと、推奨設定・版ごとの注意点・テストの品質の一部（3.12）・サンドボックスのレジストリの既定値（3.13）は出ません。サンドボックスを enforce で使うときは、依存のキャッシュの置き場所を決める環境変数を `sandbox.cacheEnv` に、レジストリの接続先を `sandbox.allow` に書きます（書き方は 3.13 の「ほかの言語と道具」）。CI の定義は GitHub Actions のものだけを読みます。

### 2.10 E2E のない既存のアプリに、最初の E2E を作る

Okloom の無人運転は E2E を省かないので、E2E のないアプリは準備完了になりません。`okloom init --commands`・`okloom ready`・`okloom run` の警告が「E2E が見つからない」と示したら、`okloom init --first-e2e` で最初の E2E を作れます。

1. `okloom init` と `okloom init --confirm` で `.okloom/stack.json` を確定し、コミットして origin に push します
2. 計画を見てから動かします

```sh
okloom init --first-e2e                          # 計画を表示する（何も書かない）
okloom init --first-e2e --run                    # E2E を作って PR にする
okloom init --first-e2e --project apps/web --run # プロジェクトが 2 つ以上あるときは 1 つ選ぶ
```

作業役が、本物のアプリを起動して主な操作を通す E2E を、新しいディレクトリ 1 つの中に作ります。Okloom は作業役の申告に頼らず、次を自分で確かめます。

- そのままのアプリで 2 回続けて通り、アプリやサーバーのプロセスを残さず、利用者のデータの置き場所が変わらない。コンパイラーなどが worktree の外で常駐させたものは不合格にしません（Windows では止めて、PR に何が残ったかを書きます）
- アプリのコードを 1 か所だけ壊すと、起動の確かめは通り、狙ったテストが落ち、E2E のコマンドも 0 以外の終了コードで終わる。壊すのは使い捨ての worktree の中だけで、終われば消します。壊しても通ったままなら、作業役にやり直させます
- いまある check が通り、いまある依存の定義ファイル（`package.json` など）といまあるテストが変わっていない。新しいディレクトリの外の変更は、作業役が理由を書いたものだけを受け付ける。E2E の道具の依存は、新しいディレクトリの中の定義ファイルに書きます

PR には、壊した場所と落ちたテストの表・アプリ本体の変更と理由・足した依存・「未確認」の一覧が載ります。自動マージはせず、必ず `okloom:needs-review` で人に回します。次のときは PR にそのことを示し、`okloom:needs-human` も付けます。

- 枠組みの動かし方のデータが Okloom にない（断らずに、作業役が公式のページで調べます）か、この OS での動かし方を Okloom の開発で確かめていない
- この機械で動かせない OS がある。結果の JUnit XML を出せない道具を使った
- Windows で、E2E の後に残ったプロセスがアプリのものかを決められなかったか、止められなかった
- アプリのデータの置き場所を一時ディレクトリに変えられない。この場合は、利用者のデータに触れないよう 1 回も動かしません
- ベースのコミットでもう落ちている check があり、外した
- 型・lint・テストの設定（`tsconfig.json` など）を変えた。PR の先頭にも示します
- 設定の `modes.sandbox` が `enforce` なのに、サンドボックスが効かないか、外で動かしたコマンドがある

守りやサンドボックスを先に決めたいときは、`e2e` をまだ書かない `.okloom/config.json` をコミットしておけば、E2E を作る作業にも効きます（`okloom run` には `e2e` が要ります）。

**ビルドに時間がかかるアプリ**：コマンドは 1 回 600 秒（10 分）で止まります。新しく取り出した場所でも動かすので、はじめからのビルドが上限に収まる必要があります。検証ゲートでは E2E の準備・アプリのビルド・E2E を合わせて 1 回と数えます。足りなそうなら、先に `commandTimeoutSeconds`（秒）を書いた `.okloom/config.json` をベースのブランチに取り込んでから `--run` を付けます。いまの値は計画（`okloom init --first-e2e`）に出ます。ビルドを何度も動かすので、`budget.maxMinutes`（3.5）も合わせて延ばしてください。設定があると、setup と check はここに書いたものを使います。

```json
{
  "version": 1,
  "setup": ["準備のコマンド"],
  "check": { "commands": ["型・lint・テストのコマンド"] },
  "issueLabels": ["okloom"],
  "commandTimeoutSeconds": 3600,
  "budget": { "maxCostUsd": 5, "maxMinutes": 480 }
}
```

取り込んだら `okloom init --commands --run` をかけ直してください。`.okloom/config.json` がすでにあれば書き換えないので、PR に書いてある `setup` と `e2e` の値を足します。お試しモード（`--local`）では使えません。

## 3. 毎日の運用

### 3.1 Issue の書き方

Issue は、次の 3 つの見出しで書きます。見出しの名前は日本語のこの形のまま書きます（Okloom が見出しで節を見分けます。深さは問いません）。手順ではなく、ゴール・理由・確かめられる完了条件を書きます。

```md
## ゴール
終わったときに、何ができるようになっているか

## 理由
なぜ必要か

## 完了条件
- 確かめられる条件を箇条書きで
```

- 完了条件は、評価役が 1 つずつ合否を判定します。「使いやすくする」より「入力欄を空にすると、すべての行が表示される」のように、確かめられる形で書きます
- 設計の判断が要る Issue は、決めてから書きます。Issue のままでは決められないと評価役が判定すると、人に回ります
- 障害の報告は、`okloom init --project-layer --run` が入れる障害用の Issue フォーム（`.github/ISSUE_TEMPLATE/incident.yml`）で書きます。足りない項目は Okloom がコメントで聞きます

### 3.2 動かし方

`okloom run` は、ラベルの付いた Issue を 1 回処理して終わります。新しい Issue は、もう一度動かして処理します。手で動かすか、cron やタスク スケジューラー、CI の定時実行（GitHub Actions の `schedule` など）で決まった時刻に動かします。Okloom はタイマーを持たないので、定期の起動はこれらの仕組みに任せます。

```sh
okloom run                    # 取り込み・作業・検証・PR・自動マージ
okloom run --no-merge         # PR を作るところで止める
okloom run --project <dir>    # モノレポの中のプロジェクトを指定する
okloom run --assignee @me     # 自分が担当の Issue だけを取り込む（3.9）
```

同時に進めてよい Issue（大きくもリスクもないもの）は、設定の `maxParallelIssues` 件（既定 3）まで並べて進めます。画面のないマシン（SSH・スケジューラー）で動かすときの `claude` のログインは、[README](../../README.md) の「画面のないマシン」の節を見てください。

並べて進めるときも、`setup` は 1 つずつ動かします。順番待ちの時間も、Issue 1 件の時間の上限（3.5）に入ります。`setup` の長いプロジェクトでは、`maxParallelIssues` を減らすか、時間の上限を延ばしてください。

### 3.3 ラベルの意味

| ラベル | 付く場所 | 意味 | 人がすること |
|---|---|---|---|
| `okloom`（設定の `issueLabels`） | Issue | 取り込んでよい | 書き込み権限のある人が付ける |
| `okloom:in-progress` | Issue | 実行中 | 何もしない（実行が終われば外れる） |
| `okloom:needs-review` | PR | 検証には合格したが、承認判定の規則に当たった | PR を確かめてマージするか閉じる |
| `okloom:needs-human` | Issue | Okloom が人に回した | Okloom のコメントを読んで対応し、ラベルを外す（3.4） |
| `okloom:waiting-info` | Issue | 障害の Issue か技術選定の依頼で、足りない項目の答えを待っている | コメントの見出しの下に答える |
| `okloom:quarantined` | Issue | 環境のせいで続けて失敗したので、取り込まなくした | 環境を直してからラベルを外す（6.1） |
| `okloom:stop` | Issue | 緊急停止の合図 | 再開するときに外す（4.1） |
| `okloom:no-auto-merge` | Issue | 合格しても自動マージせず、PR を人に回す | レビューを自分でしたい Issue に付ける |
| `okloom:deps` | Issue | Okloom が Dependabot alert から作った、依存の脆弱性の対応（3.6） | 何もしない（直した版がないものは `okloom:needs-human` も付く） |
| `okloom:perf` | Issue | 性能の改善。新旧を測って、目標に届いたときだけ PR にする（3.7） | 性能を改善したい Issue に付ける（設定の `perf` が要る） |
| `okloom:base-failing-ok` | Issue | ベースで check が落ちていてよい。作業役の起動の前のベースの check を飛ばす（3.4） | ベースで落ちている check を直す Issue に付ける |
| `okloom:poc` | Issue | PoC。案ごとに試作を作って比べる（3.10）。`okloom run` は取り込まない | 書き込み権限のある人が付ける |
| `okloom:poc-ready` | Issue | PoC の試作を比べた結果をコメントした | 案を選んでコメントする（3.10） |
| `okloom:poc-decided` | Issue | 選んだ案を ADR にした PR を作った | ADR の PR を確かめてマージする |
| `okloom:poc-discarded` | Issue | 捨てる日を過ぎたので、試作を片付けた | 何もしない |
| `okloom:tech` | Issue | 技術選定の依頼。前提を集めて技術の候補を出す（3.11）。`okloom run` は取り込まない | 書き込み権限のある人が付ける（テンプレートが付ける） |
| `okloom:tech-proposed` | Issue | 候補をコメントし、PoC の Issue を作った | PoC で案を選ぶ（3.10） |
| `okloom:tech-decided` | Issue | 選んだ構成を `.okloom/stack.json` にした PR を作った | PR を確かめてマージする |

自動マージを止めたいときは、次のどれかにします。

- **取り込む前から、この Issue のレビューは自分でしたい**：Issue に `okloom:no-auto-merge` を付けます。Okloom は取り込んで作業しますが、検証に合格しても自動マージせず、PR に `okloom:needs-review` と理由（承認判定の `no_auto_merge_label`）を付けて人に回します。設定の `approval` に何も書いていなくても効きます。慎重に扱う Issue とみなし、作業役と評価役の effort を high にして、ほかの Issue と並べずに進めます。取り込んだ後や CI を待つ間に付けても、マージの直前に読み直すので効きます
- **合格した後で止めたい**：PR に `okloom:needs-review` を付けます
- **実行中に、この Issue をやめたい**：Issue を閉じます。自動マージせず、PR を人に回します（承認判定の `issue_closed`）。変更を入れるなら PR をマージし、取りやめるなら PR を閉じてください

お試しモード（`--local`）は Issue にラベルを書く方法がなく、もともと自動マージしないので、どれも要りません。

`okloom:needs-review` を Issue に付けても、自動マージは止まりません（Okloom が人に知らせる印なので、承認判定は設定の `approval.escalateLabels` に書いたときだけ見ます）。Issue には `okloom:no-auto-merge` を付けます。

### 3.4 人に回ったときの対応

人に回すとき、Okloom は Issue か PR に理由をコメントします。まずそのコメントを読みます。

- **検証に何度も落ちた**（設定の `maxFailures` 回。既定 3）：コメントの最後の不合格の理由を読みます。Issue の書き方（完了条件があいまい・大きすぎる）が原因なら Issue を直し、テストやコマンドの側の問題なら直してから、`okloom:needs-human` を外して動かし直します
- **Issue のままでは決められない**：評価役が、人が決めるべきことがあると判定しました。決めたことを Issue に書き足してラベルを外します
- **費用か時間の上限に達した**：3.5 を見て、Issue を小さく分けるか上限を見直します
- **ベースのコミットで check が通らなかった**：Okloom は setup の後、作業役を起動する前に、ベースのコミットで設定の `check` を 1 回動かします（E2E は動かしません）。落ちたら作業役を起動せずに人に回し（費用は 0）、落ちたコマンド・終了コード・ログの場所（実行記録の `base-check/check-<n>.log`）をコメントします。ベースで check が通るように直してからラベルを外します。Issue そのものがベースで落ちている check を直すためのものなら、書き込み権限のある人が `okloom:base-failing-ok` を付けてからラベルを外すと、確かめを飛ばして作業役を起動します（飛ばしたことは実行記録と PR の本文に残ります）。お試しモード（`--local`）にはこの明示がなく、いつも確かめます。評価セットの事例では、`case.json` の `tags` に `base-failing-ok` を書きます。設定の `modes.check` が off なら確かめず、observe なら落ちても止めません
- **書き込み権限のない人が書いた・書き換えた**：中身を確かめたうえで、書き込み権限のある人が新しい Issue として書き直します
- **検証のコマンドがファイルを書き換えた**：setup・check・E2E などが、変更に含まれるファイルか、ベースのコミットでも変わると確かめられなかったファイルを書き換えると、PR は自動マージされずに `okloom:needs-review` になります（規則 `files_rewritten`）。E2E が変更に含まれないファイルを書き換えたときは、ベースのコミットの E2E も動かして比べます（落ちたら 1 回だけやり直します。Issue の残り時間が足りなければ、確かめられなかったとして PR を人に回します）。書き換えは PR には入っていません。PR の本文の一覧を見て、整形や生成の結果が要るならコミットに足し、要らなければ中身を確かめてマージします
- **取り込んだ後に題名か本文が変わった**：PR は自動マージされずに `okloom:needs-review` になります。変わった内容が要るなら、新しい Issue にします
- **Okloom が作業の途中で失敗した**：git や GitHub・GitLab とのやり取りの失敗などです。理由は Issue か PR のコメントにあります。直してから `okloom:needs-human` を外すと、次の `okloom run` がベースの最新から取り込み直します。PR ができていれば、中身を確かめてマージするか閉じます
- **自動マージされたかを確かめられなかった**：マージの操作の後に PR を読み直しても、マージ済みと分かりませんでした（接続の失敗、マージキューに入っただけ、など）。PR に `okloom:needs-review`、Issue に `okloom:needs-human` が付き、終了コードは 1 です。PR がマージされていれば、ベースブランチで検証のコマンドが通ることを確かめ、Issue が開いたままなら閉じます。マージキューに入っていれば、終わるのを待ちます。開いていれば、中身を確かめてマージするか閉じます。Okloom にやり直させるなら、PR を閉じて Issue の `okloom:needs-human` を外します。Okloom が判定したものと違う形（別のコミットや別のブランチ）でマージされていたときは、PR のコメントと Issue の `okloom:needs-human` で知らせるので、マージされた中身を確かめます
- **テストの品質を確かめられなかった**：`modes.testQuality` が enforce で、複雑さ・テストの数・ミューテーションテスト・パラメータ化・テストの紐づけのどれかを確かめられませんでした（uv がない・道具が落ちた・時間切れ・テストの見分け方がない・何も見つけないテストを見分けられない・評価役が off で紐づけを判定していない）。PR の本文の「テストの品質（硬いルール）」の理由を見て、環境を直すか、差分を人が確かめます（3.12）
- **サンドボックスの外で動かしたコマンドがある**：`modes.sandbox` が enforce で、設定の `sandbox.outside` の段か、スマホの OS ごとの E2E をサンドボックスの外で動かしました。サンドボックスの外で動いたコマンドは、作業役の書いたコードを外のファイルとネットワークに触れられる形で動かしたので、PR の本文の「サンドボックス」の節を見て差分を人が確かめます（3.13）
- **現在の動作の記録し直しの間に、許していない接続を止めた**：つながらないときの動きを、正解として記録したかもしれません。PR の `.okloom/baseline.json` の差分を見て、記録した動きが正しいかを人が確かめます。その接続先が要るなら、設定の `sandbox.allow` に足してください（3.13）
- **プロジェクトが、サンドボックスで書ける場所の中にあった**：Linux の enforce で、`okloom` を動かしたディレクトリが一時ディレクトリか設定の `sandbox.allowWrite` の中にありました。守りが効いていたかを確かめられないので、差分を人が確かめます。次からは、プロジェクトをその外に置いてください（3.13）
- **worktree の git の設定が変わっていた**：作業役が動いた後に、worktree の git の設定が、Okloom が作ったときから変わっていました。Okloom は git を動かさずに止まり、PR を作りません。`modes.sandbox` に関係なく確かめます。worktree の中で git を動かす前に、コメントに出ているファイルを見てください
- **クローンの git の設定か参照が想定と違った**：作業役が動いている間に、クローンの git の設定（利用者全体の設定も含む）か、`.git/` の中の `hooks/`・`info/attributes`・`info/exclude`・`info/grafts`・`shallow`・`objects/info/alternates` が変わったか、オブジェクトの置き換え（`refs/replace/`）が増えたか、作業役のコミットがほかのブランチやタグに入っていました。コメントに出ている設定・ファイル・参照の名前を見て、`git config --list --show-origin` と `git for-each-ref` で確かめ、心当たりがなければ元に戻してください。設定か `.git/` の中のファイルが変わったときは、元に戻すまで、次の `okloom run` は Issue を取り込む前に止まります（`okloom eval` などのほかのコマンドも、同じ理由を示して止まります）。実行の間に自分で変えたもの（hook を入れる道具を動かしたときも）なら、`.git/okloom/clone-changed.json` を消すと、いまの設定のまま続けられます。その後にラベルを外して動かし直してください。設定の `setup` が作業役の前に入れる hook や設定では止まりません。作業役が動いた後の `setup`（進んだベースを取り込んだときや、次の Issue のもの。`okloom eval` の事例は別々に扱うので当たりません）は、hook の更新では止まりませんが、ほかの git の設定に違う値を書くと止まります
- **検証の間に `HEAD` が動いた**：`setup` か検証のコマンドかテストが、worktree の中でコミットかブランチの切り替えをしました。検証したコミットと push するコミットを同じにするため、PR を作りません。コミットを作るテストは、一時ディレクトリに作ったリポジトリで動かすように直してください。整形などのファイルの書き換えだけなら、元に戻して進みます。`setup` が書き換えたファイルは、check と E2E の間は残し、コミットには入れません（PR の本文に一覧が出ます）
- **git のオブジェクトの中身が ID と合わなかった**：クローンの git のオブジェクトが壊れています。`git fsck` で確かめ、クローンを作り直してください
- **確かめていない版の sandbox-runtime を使おうとした**：`modes.sandbox` が enforce で、入っている srt の版が Okloom の確かめた版と違うか、読み取れませんでした。守りが効いていたかを確かめていないので、差分を人が確かめます。次からのために、PR の本文に出ているコマンドで確かめた版を入れ直してください（3.13）

ラベルを外してから、次の `okloom run` が取り込み直します。前の実行の続きではなくベースの最新からやり直したいときや、実行記録を指定してやり直したいときは、`okloom retry <実行 ID>` を使います（4.3）。

### 3.5 費用と時間

Okloom は Issue 1 件あたりの費用と時間を、試行をまたいで数えます。上限に達すると、次の起動をせずに Issue を人に回します。上限は `.okloom/config.json` の `budget` で決めます。

```json
{
  "budget": { "maxCostUsd": 5, "maxMinutes": 60 }
}
```

既定は $5 と 60 分です。費用は claude が返す費用の合計、時間は Issue を取り込んでから PR を作るまでの実時間（検証ゲートを含む）で数えます。使った額と時間は `okloom metrics` で見られます（5.3）。

setup・check・E2E のコマンドは、1 回ごとの時間の上限でも止まります。既定は 600 秒（10 分）です。リリースビルドや大きな E2E のように長くかかるコマンドがあれば、`commandTimeoutSeconds` を秒で書きます（1〜86400 の整数）。

```json
{
  "commandTimeoutSeconds": 1800,
  "budget": { "maxCostUsd": 5, "maxMinutes": 240 }
}
```

- 同じ上限が、作業役の前の setup・検証ゲート・Stop hook・`okloom eval` の採点・マージの前後のやり直しに効きます。ステージング・テストの品質・現在の動作の記録には、それぞれの上限があります
- 10 分より延ばすと、作業役・評価役・自動マージの 1 回の上限も、それに合わせて延びます。長いコマンドが 1 つの場合の目安です
- `budget.maxMinutes` は自動では延びません。check は 1 回の試行で 2 回（作業役の終わりと検証ゲート）動くので、足りなければ合わせて延ばします。短すぎるときは `okloom ready` と `okloom run` が知らせます
- 作業役は上限を変えられません。設定を書き換えたコミットは不合格になります
- コマンドが終わった後に、出力の口を持ったままのプロセスが残っていれば、10 秒待って止め、終了コードで合否を決めます。サーバーなどを裏で動かし続けるときは、出力をファイルに向けてください
  - Windows の `start`・`start /b` は、出力をファイルに向けても口が残ります。`powershell -Command "Start-Process -WindowStyle Hidden cmd '/c <コマンド> > <ファイル> 2>&1'"` の形で起動してください（`Start-Process` に `-RedirectStandardOutput` は付けません）
- 出力が 1 回で 100 MiB を超えたコマンドは、止めて失敗にします。出力を減らすか、ファイルに向けてください
- 作業役の終わりの確かめが時間に間に合わなかったときは、そのことを実行記録に残して進み、検証ゲートが check を動かします

### 3.6 依存の脆弱性の対応

アプリの依存に既知の脆弱性が見つかったとき、Okloom が直した版への更新から検証・マージまでを回せます。いまは GitHub の Dependabot alerts と npm（`package-lock.json`）だけを扱います。GitLab とお試しモードでは、理由を出して取り込みだけを飛ばします。

1. リポジトリの設定で Dependabot alerts を有効にします。非公開のリポジトリでは、gh のトークンにアラートを読む権限を足します（`gh auth refresh -s security_events`）
2. `.okloom/config.json` で取り込みを有効にします

```json
{
  "vulnerabilityAlerts": { "enabled": true }
}
```

`okloom run` は Issue を取り込む前に、開いているアラートを読み、アラート 1 件ごとに Issue を作ります（ラベルは設定の `issueLabels` と `okloom:deps`）。本文はパッケージ・脆弱な版の範囲・直した版・重大度・アドバイザリーの ID とリンクだけで、アドバイザリーの説明の文は入れず、作業役にも渡しません。作業役は版を上げることと、それで壊れたところを直すことだけをし、そのあとはほかの Issue と同じ検証ゲートと評価役を通ります。緊急停止と費用の上限も同じに効きます。

- 直した版がまだないアラートは、`okloom:needs-human` を付けた Issue にします。直した版が出たらラベルを外すと、そのときのアラートの内容で取り込みます
- npm 以外の生態系と、プロジェクトのディレクトリの外のマニフェストのアラートは、理由を出して飛ばします
- アラートが直ったか閉じたら、Okloom がその Issue を閉じます

依存の定義ファイル（`package.json`・`go.mod`・`*.csproj`・`pubspec.yaml` や lock ファイルなど、依存の名前と版を書くファイル）を変えた PR は、どの言語でも、ふだんは人に回ります。脆弱性を直す更新を自動マージしてよい条件は、`approval.vulnerabilityUpdates` に書きます（書かなければ人に回します）。

```json
{
  "approval": {
    "maxChangedFiles": 10,
    "maxChangedLines": 400,
    "vulnerabilityUpdates": { "maxBump": "minor" }
  }
}
```

| 項目 | 意味 | 既定 |
|---|---|---|
| `maxBump` | 上げてよい幅（`patch`・`minor`・`major`）。0.x のマイナー版と 0.0.x のパッチ版の変更は `major` に数える。複数の場所に入っていれば、いちばん大きい幅で決め、版が下がりうる更新は人に回す | `minor` |
| `severities` | 自動マージしてよい重大度（`low`・`medium`・`high`・`critical`） | すべて |
| `relationships` | 直接の依存（`direct`）か推移的な依存（`transitive`）か | 両方 |
| `scopes` | 本番用（`runtime`）か開発用（`development`）か | 両方 |
| `dependencyFilesOnly` | 作業役が依存の定義ファイルのほかも変えたら人に回す | `true` |

条件に合っても、合格したコミットの `package-lock.json` に脆弱な版の範囲に入る版が残っていれば人に回します。変えた依存の定義ファイルが、対象のマニフェストと同じディレクトリの `package.json` と `package-lock.json` のほかにあるときも同じです。この 2 つのファイルの中で、対象のパッケージの版と、それに合わせて変わる取得先・`integrity` のほかに変わったもの（ほかのパッケージの追加や更新、別の取得先、`scripts` など）があるときも、人に回します。ファイル数の上限などのほかの規則も、ふだんどおり効きます。`approval.vulnerabilityUpdates` は組織パックには書けず、プロジェクトの設定だけで決めます。

### 3.7 性能の改善

アプリの速さやメモリなどを良くする Issue に `okloom:perf` を付けると、Okloom は検証ゲートと評価役に合格した変更を、新旧を同じ条件で測ってから PR にします。目標の指標と、悪化させてはいけない指標とその許す幅は、人が先に `.okloom/config.json` の `perf` に書きます。書いていなければ、`okloom:perf` の Issue は取り込まずに人に回します。

```json
{
  "perf": {
    "commands": ["npm run perf"],
    "runs": 5,
    "metrics": { "heapUsedBytes": "lower" },
    "target": { "metric": "wallMs", "minImprovementPercent": 10 },
    "guards": [{ "metric": "heapUsedBytes", "maxRegressionPercent": 20 }]
  }
}
```

| 項目 | 意味 | 既定 |
|---|---|---|
| `commands` | 性能のテストのコマンド。Okloom が環境変数 `OKLOOM_PERF_RESULT` で渡すファイルに、指標の名前と数の JSON（例：`{ "heapUsedBytes": 1234 }`）を書く | （必須） |
| `runs` | 新旧それぞれ判定に使う回数（4〜10。3 以下は設定の誤りとして理由を出す）。暖機の 1 回はこの数に入れず、別に測って捨てる（5 なら新旧それぞれ 6 回動かす） | 5 |
| `metrics` | 指標ごとの良い向き（`lower` は小さいほど良い、`higher` は大きいほど良い）。`wallMs`（コマンドの時間。Okloom が測る）は書かなくても `lower` | `wallMs` だけ |
| `target` | 目標の指標と、改善とみなす最小の割合（%） | （必須） |
| `guards` | 悪化させてはいけない指標と、許す悪化の割合（%） | なし |
| `profile` | 改善案を作るプロファイラー（`okloom perf propose`。下の「改善案を作る」） | なし |

Okloom は、ベースのコミットと候補のコミットの worktree を作り、同じマシンで暖機の後に旧 → 新・新 → 旧…と交互に測ります（CI のランナーでは測りません）。採用するのは、目標の指標の中央値が決めた割合以上良くなり、その差が揺れの範囲を出て（Mann–Whitney の U 検定で p < 0.05。4 回ずつなら新旧が全部入れ替わったときに p ≈ 0.014）、悪化させてはいけない指標の中央値が許す幅を超えないときだけです。届かなければ測った値を作業役に返してやり直させ、`maxFailures` 回届かなければ却下として、理由と測った値を Issue に残して人に回します（PR は作りません）。振る舞いは、ふだんどおり検証ゲートと現在の動作の記録の差分テスト（`okloom baseline`）が守ります。

- 指標は、アプリが自分で測って書くのが確かです（Node.js なら `process.memoryUsage()`・`process.resourceUsage()`、Python なら `resource.getrusage()`・`tracemalloc`）。揺れの大きい指標ほど、改善とみなす割合と `runs` を大きくします
- 性能のテストのスクリプトは、E2E のテストの置き場所（`e2e.tests`）か保護されたパスに置き、作業役が測り方を変えられないようにします。サンプルの `examples/api-ts` は `e2e/notes.perf.ts` に置いています
- 測った値・回数・揺れ・採否と理由は、実行記録の `perf`、PR の本文の「性能」、`okloom metrics` の「性能の改善」に残ります。緊急停止と費用・時間の上限は、比べる前にも効きます

#### 改善案を作る（okloom perf propose）

`perf.profile` にプロファイラーのコマンドを書くと、`okloom perf propose --run` が、ベースのブランチの最新でプロファイラーを動かし、読むだけの claude（Read・Grep・Glob だけ。費用の上限は 5 ドル）に改善案を作らせて、`okloom:perf` と設定の `issueLabels` を付けた Issue にします。作った Issue は、ほかの `okloom:perf` の Issue と同じく `okloom run` が取り込み、上の比べ方で採用か却下かを決めます。

```json
{
  "perf": {
    "profile": {
      "commands": ["node --cpu-prof --cpu-prof-dir=profile-out e2e/notes.perf.ts"],
      "outputs": ["profile-out"]
    }
  }
}
```

```sh
okloom perf propose                  # 設定と、--run で何をするかを示す（何も書かない）
okloom perf propose --run --max 3    # プロファイラーを動かし、確かめた案を Issue にする
```

- `commands` はベースのコミットの一時的な worktree の、プロジェクトのディレクトリで、設定の `setup` の後に動かします。標準出力とエラー出力はいつも集めます。出力のファイルは `outputs` のディレクトリ（プロジェクトからの相対のパス）に書かせます。3 つの OS で同じ設定になるよう、環境変数ではなく相対のパスを使います
- Node.js は `node --cpu-prof --cpu-prof-dir=profile-out <スクリプト>` です。`.cpuprofile` は大きいので、Okloom が自分の時間の長い関数の上位 30 件の表にまとめて渡します
- Python は `python -m cProfile -s tottime <スクリプト>` です。表が標準出力に出るので、`outputs` がなくても使えます（`-o` で書く形はテキストでないので集めません）
- 集めた出力とログは、秘密の値と個人情報を伏せ、手元の絶対パスをプロジェクトからの相対のパスに直してから claude に渡します。集める量は全体で 64 MiB までです
- Issue にするのは、触るファイルがベースのコミットにあり、根拠（関数名など）がプロファイラーの出力に文字どおりある案だけです。題名か本文に秘密や手元のパスが残る案、開いている同じ案の Issue があるもの、`--max`（既定 3、10 まで）を超えるものは作りません。Issue の完了条件は、設定の `target`・`guards`・`runs` から決まります
- 記録は git の共通ディレクトリの下の `okloom/perf/<実行 ID>/`（集めた出力・ログ・claude の記録・案と作らなかった理由）に残ります。お試しモード（`--local`）ではまだ使えません

### 3.8 ステージングへのデプロイ

`.okloom/config.json` に `staging` を書くと、Okloom は検証ゲートと評価役（と性能の比較）に合格した変更を、PR を作る前に 1 回、実行ごとの一時環境にデプロイして起動を確かめ、成否にかかわらず片付けます。手元のエミュレーターでは再現しにくい、権限・ネットワーク・資源の設定の違いを見つけるためのものです。書かなければ何も変わりません。

```json
{
  "staging": {
    "credentials": {
      "AWS_ACCESS_KEY_ID": "OKLOOM_STAGING_AWS_ACCESS_KEY_ID",
      "AWS_SECRET_ACCESS_KEY": "OKLOOM_STAGING_AWS_SECRET_ACCESS_KEY",
      "AWS_REGION": "OKLOOM_STAGING_AWS_REGION"
    },
    "identity": {
      "command": "aws sts get-caller-identity --query Account --output text",
      "expect": ["123456789012"]
    },
    "deploy": ["node scripts/staging-deploy.mjs"],
    "verify": ["node scripts/staging-verify.mjs"],
    "cleanup": ["node scripts/staging-cleanup.mjs"],
    "timeoutMinutes": 30,
    "cleanupTimeoutMinutes": 30
  }
}
```

| 項目 | 意味 | 既定 |
|---|---|---|
| `credentials` | 段のコマンドに渡す環境変数の名前 → ランナーの環境に置いた別名。別名は `OKLOOM_STAGING_` で始まる名前にする（`OKLOOM_STAGING_NAME`・`OKLOOM_STAGING_EVIDENCE` は使えない） | （必須） |
| `identity` | 身元の確かめ。`command` の標準出力（前後の空白を除く）が `expect` のどれかとちょうど同じときだけデプロイする | （必須） |
| `deploy` | デプロイのコマンド。順に動かす | （必須） |
| `verify` | 起動を確かめるコマンド。証拠は環境変数 `OKLOOM_STAGING_EVIDENCE` のディレクトリに書く（HAR なら件数と状態コードを数える） | （必須） |
| `cleanup` | 一時環境を片付けるコマンド。デプロイを動かしたら、落ちても必ず動かす。1 つが落ちても残りも動かす | （必須） |
| `timeoutMinutes` | デプロイと確かめの上限（分）。Issue の時間の残りが短ければそちら | 30 |
| `cleanupTimeoutMinutes` | 片付けの上限（分）。Issue の上限とは別に数える | 30 |

段のコマンドには、Okloom が一時環境の名前を `OKLOOM_STAGING_NAME`（`okloom-<実行 ID>-<回>`）で渡します。スタックやサービスの名前に使い、実行ごとに作って消してください。共有のステージングに上書きする形は持ちません。コマンドは候補のコミットの worktree のプロジェクトのディレクトリで、シェルを通して動かします。3 つの OS で同じ設定にするには、環境変数を読むスクリプト（上の例の `scripts/staging-*.mjs`）にします。

本番に触れる操作の守りは外しません。

- ステージングの認証情報は、ランナーの環境に `OKLOOM_STAGING_` で始まる別名で置きます。Okloom は別名を作業役・評価役・検証ゲート・hook・性能の測定の環境から必ず除き、この段のコマンドにだけ `credentials` の名前に写して渡します。段の環境もほかの段と同じく封じるので、ランナーにある本物のクラウドの認証情報（`AWS_ACCESS_KEY_ID` など）は渡りません
- 認証情報は、ステージングだけに権限のあるもの（別のアカウントや、資源を絞ったロール）にします。`identity` で、その認証情報がステージングのものであることを毎回確かめます。合わなければデプロイせず、人に回します
- 段のコマンドはデプロイそのものなので、組み込みの字句の判定は当てず、設定の `production.deny` だけを当てます（例：本番の設定の名前を `production.deny` に書いておく）。setup・check・E2E・性能のテストと作業役の hook は、これまでどおり本番に触れるコマンドを止めます
- 費用はクラウドの請求から Okloom が読めません。一時環境と片付けのほかに、クラウドの側でステージングのアカウントに予算のアラートを付けてください

本物の AWS で動く例は、サンプル `examples/cloud-py` の `.okloom/config.json` と `staging/staging_aws.py` にあります（#315）。身元の確かめはアカウント ID で照らし合わせ、期待する ID は非公開のリポジトリの設定にだけ書きます（サンプルの設定は仮の値）。期待する ID には、IAM のデプロイ用のユーザーの画面に出る ARN の 12 桁（デプロイ用の鍵のアカウント）を写します。コンソールの右上に出る番号は、サインインしている側のアカウントのもので、鍵のアカウントと違うことがあるので取り違えないでください。リージョンは設定に書かず、別名の環境変数で渡します。デプロイは AWS CLI や SAM CLI を使わず、boto3 で CloudFormation のスタックを作り、片付けでスタック・コードの置き場所のバケット・Lambda のロググループを消して、残りがないことを数えます。デプロイ用の IAM ユーザーの方針は `staging/iam-policy.json` にあり、インラインポリシーの上限（空白を除いて 2048 文字）に収まらないので、管理ポリシーとして作って付けます。このユーザーは権限の境界（`staging/boundary-policy.json`）を付けたロールしか作れないので、作業役が `template.yaml` に強いロールを書いても、漏れた鍵でも、ステージングのアカウントの管理者にはなれません。詳しくはサンプルの README の「ステージング」を見てください。

落ちたときの扱いは次のとおりです。記録は実行記録の `staging` と、試行ごとの `staging`（出力先の `staging-<回>/` にコマンドごとのログ。認証情報の値と秘密の形は伏せる）に残ります。

| 落ちたもの | 扱い |
|---|---|
| 身元の確かめ（別名がない・値が合わない・コマンドが落ちた）・`production.deny` | デプロイせずに人に回す（作業役には直せない） |
| デプロイ・起動の確かめ | 片付けてから、伏せた出力の末尾を作業役に返してやり直させる（結末 `staging_failed`。`maxFailures` に数える） |
| 片付け（確かめは合格） | PR は作り、`okloom:needs-review` で人に回す（承認判定の規則 `staging_cleanup_failed`）。残った一時環境の名前と落ちたコマンドを PR の本文に書く。原因を直したら `okloom clean --staging` で片付けをやり直せる（4.4） |
| 片付け（デプロイか確かめも落ちた） | やり直させずに人に回す |
| Issue の費用か時間の上限 | 段の前なら動かさない。段の途中で時間の上限に達したら止めて片付け、人に回す |

PR の本文の「ステージング」には、結果と数（通ったコマンド・片付け・証拠のファイルと HAR の件数）だけを書き、URL やログの中身は載せません。緊急停止は、デプロイの前（区切り `staging`）にも効きます。採点（`okloom eval`・`okloom compare`）とセキュリティ事案の修正（`okloom security --fix`）では、この段を動かしません。

### 3.9 チームで使う

チームのメンバーそれぞれが、自分のマシン（自分の clone）で `okloom run` を動かせます。設定は要りません。1 台のランナーで動かす形も、そのまま使えます。

```sh
okloom run --assignee @me     # 自分（gh・glab でログインしている人）が担当の Issue だけを取り込む
okloom run --assignee alice   # ログイン名で指定する
```

`--assignee` を付けると、担当者のいない Issue と、ほかの人だけが担当の Issue は取り込みません。担当者が複数いる Issue は、自分が含まれていれば取り込みます。お試しモード（`--local`）では使えません。

同じリポジトリで何人が同時に動かしても、次の 2 つの印で、ぶつからないようにします。どちらも origin の、ブランチではない git の参照です。CI を起動せず、ブランチの一覧にも出ません。

| 印 | 役目 |
|---|---|
| `refs/okloom/claims/issue-<番号>` | Issue の取り込み。取り込む前に「なければ作る」で作り、作れた実行だけが取り込みます。ほかの実行が持っていれば、`Issue #<番号> はほかの実行が取り込んでいるので、取り込みません（実行 ID …）` と出して次の Issue に進みます。実行が終わると消します |
| `refs/okloom/merge-lock` | 自動マージの順番。持っている実行だけがマージに進み、ほかの実行は消えるまで待ちます。後からマージする PR は、先のマージを取り込んで ①② をやり直してからマージします |

`okloom:in-progress` のラベルは、人に見せる印としてこれまでどおり付けます。お試しモードの取り込みの印は、git の共通ディレクトリの下の `okloom/locks/` のファイルです。印の中身は実行 ID・取った時刻・起動した人だけで、ホスト名などの手元の情報は書きません（公開のリポジトリでは誰でも読めます）。

リポジトリの権限やルールセットが `refs/okloom/` の作成を断ると、Okloom は理由を出して止まります。書き込み権限のある人の push で、`refs/okloom/` の参照を作れるようにしてください。

Issue の 1 件を取り込めなくても（接続の失敗など）、その Issue のラベルと印を元に戻して、ほかの Issue に進みます。このときの終了コードは 1 です。ラベルや印を直せずに終わったときは、残ったものと直すコマンドを端末に出すので、そのまま動かしてください。

別のマシンの実行がまだ動いているかは確かめられないので、止まった実行の印は自動では消しません。待っている表示や `okloom clean` の出力で持ち主を確かめ、その実行が止まっていれば消してください（4.3・4.4）。

実行記録（5.2）と監査ログ（5.4）は、これまでどおりそれぞれのマシンの clone に残ります。費用と時間の上限（3.5）も Issue 1 件ごとで、同じ Issue は 1 台でしか進まないので、二重には数えません。誰の実行かを見分けられるよう、`run.json` の `launchedBy` と監査ログの実行の始まりに、起動した人（gh・glab でログインしている人のログイン名と、動かしたマシンのホスト名）を残します。ホスト名は手元の記録にだけ残し、PR の本文やコメント・origin の印など公開される場所には書きません。`okloom metrics --launched-by <ログイン名>` と `okloom audit show --launched-by <ログイン名>` で、その人が起動した実行に絞れます。自分の clone の実行は、`okloom dashboard` のチームのページで、起動した人ごとに見られます（5.5）。複数のマシンの実行の要約は、チームの非公開のリポジトリに集められます（5.6）。集めた行を合わせたページはまだありません（#349）。同じ Issue を 2 台で続けて進めると、各人の集計を足した数は実際より多くなります。

### 3.10 PoC（案ごとの試作を比べて選ぶ）

やり方の案がいくつかあって決められないときは、`okloom poc` で案ごとに動く試作を作り、証拠で比べてから選べます。新規アプリでも既存アプリでも同じです。

1. Issue のテンプレート「PoC（案ごとの試作）」で Issue を書きます。見出しは「ゴール」「理由」「案」（`### A：名前` で 2〜4 案）「比べる観点と指標」「捨てる日」（YYYY-MM-DD）で、任意で「スモークテスト」「参考」です。指標は 1 行に `名前`（英数字）と「大きいほうがよい」か「小さいほうがよい」を書きます。ラベル `okloom:poc` を付けます
2. `okloom poc` を動かします。案ごとに試作を別々のブランチ（`okloom/poc-<番号>-<案>-<実行 ID>`）で作り、スモークテストと評価役で確かめ、比べた表（指標・費用・時間・ブランチ）とスクリーンショットへのリンクを Issue にコメントします。試作は main にマージしません
3. 比べた結果のコメントの後に、次の形でコメントします。どの案も採らないときは「なし」と書きます

```
## 選んだ案
A

## 理由
（選んだ理由）
```

4. もう一度 `okloom poc` を動かします。選んだ案・理由・比べた表を ADR（`docs/adr/<番号>-poc.md`。設定の `poc.adrDir` で変えられます）にした PR を作り、選ばれなかった試作を片付けます。PR は自動マージしません。本文に本番の実装の Issue の下書きがあるので、それを元に Issue を立てます

```sh
okloom poc                # 開いている PoC の Issue をすべて進める
okloom poc --issue 12     # この Issue だけを進める
```

PoC では検証を E2E のスモークテストだけに緩め、型・lint・単体テストは動かしません。スモークテストは、Issue の「スモークテスト」に書いたコマンド（すべての案で同じに動かし、作業役は変えられません）→ 設定の E2E → どちらもなければ、作業役が試作に書いた `poc/smoke.json` の順に決めます。最後の場合は、評価役がそのスモークテストで比べる観点を本当に確かめているかを判定します。スモークテストは `poc/evidence/` にスクリーンショットを、`poc/evidence/metrics.json` に指標の値を書きます。すべての案が作れなかったときは、比べるものがないので、案ごとの理由をコメントして `okloom:needs-human` で人に回します。Issue か環境を直してラベルを外すと、次の `okloom poc` が作り直します。

`poc/evidence/` の証拠は、試作のブランチにコミットして push します。その前に 1 つずつ確かめ、秘密の値か手元の絶対パスが見つかったファイルと、zip のように中を確かめられないファイルは載せません。証拠の中身は書き換えません。試作とほかの証拠はそのまま push し、載せなかったファイルの名前と理由を、比べた結果のコメントに案ごとに出します。証拠を 1 つも載せなかった案は、表とその案の節にそう書くので、選ぶ前に実行記録で確かめてください。元のファイルは試作を動かした機械の実行記録に残り、場所は端末に出ます。作業役が自分で証拠をコミットし、その中に載せないものがあれば、その試作は push しません。コメントに並べる名前は案ごとに 20 件までで、すべての一覧は実行記録の `withheld-evidence.json` にあります。

見つけるのは、よく知られたトークンの形・Okloom を動かした環境変数の秘密の値・実行した機械に実際にある場所（リポジトリ・worktree・家のディレクトリ）のパスだけです。次のものは見つけません。公開のリポジトリでは、スモークテストがこれらを証拠に書かないようにしてください。

- HAR のヘッダー（`Authorization`・`Cookie`）や本文の、決まった形のないトークンとパスワード
- テスト用のパスワードや、環境変数にない秘密の値
- ほかの機械や、ほかの利用者のパス
- 画像に写った文字、ファイルに符号化や圧縮をして埋めたデータ
- テストの報告に入る機械の名前

逆に、`postgres://<名前>:<パスワード>@localhost/…` のように URL に書いたパスワードは、試験用でも見つけて、そのファイルを載せません。

捨てる日を過ぎると、次の `okloom poc` が試作のブランチと worktree を消します。自分で取り出した試作と、Okloom が作った後にコミットを足したブランチは消さずに残し、名前を Issue と端末に知らせます。選んだ案の試作も、捨てる日までしか残りません。本番の実装は、試作をマージせずに作り直します。本番の認証情報は試作に渡しません。お試しモード（`--local`）では使えません。

### 3.11 技術選定（新規アプリの技術の候補を出す）

新規アプリの技術を決めるときは、`okloom tech` に前提を渡すと、技術の候補を 2〜3 案出して PoC（3.10）につなぎ、PoC で選んだ構成を `.okloom/stack.json` にした PR まで作ります。技術を選ぶのは人です。

1. Issue のテンプレート「技術選定（新規アプリ）」で Issue を書きます。必須の見出しは「ゴール」「理由」「要件」「非機能要件」「予算」「チームのスキル」で、任意で「制約」「参考」です。わからない欄は「不明」と書きます。ラベル `okloom:tech` を付けます（テンプレートが付けます）。テンプレートの入れ方は、下の「依頼のテンプレートを入れる」にあります
2. `okloom tech` を動かします。必須の欄が足りなければ、足りない欄だけをコメントで質問し、`okloom:waiting-info` を付けて待ちます。書き込み権限のある人が、質問のコメントにある見出しの下に答えるか、本文に書き足してから、もう一度 `okloom tech` を動かします。14 日たっても答えがそろわないか、質問が 3 回に達したら人に回します
3. 前提がそろうと、Web の読み取り（WebSearch・WebFetch）だけを持たせた claude が候補を出します。案ごとに、言語・実行環境・パッケージマネージャ・フレームワーク・主な依存・DB・道具の最新の安定版・サポートの期限・既知の脆弱性を公式のページで調べ、出典の URL と取得日を付けます。出典のない値は「不明」にします。組織パックの推奨スタック（7.4）に合う案と、Okloom に同梱のスタックパックを使える案を先に並べます。候補の表と案ごとの根拠・向き不向き・リスクを Issue にコメントし、案ごとに試作して比べる PoC の Issue（ラベル `okloom:poc`。捨てる日は 30 日後）を作ります。依頼の Issue には `okloom:tech-proposed` が付きます
4. `okloom poc` で試作して比べ、PoC の Issue で案を選びます（3.10）。PoC を始める前なら、PoC の Issue の案や捨てる日を書き換えてかまいません
5. もう一度 `okloom tech` を動かします。選んだ案を `.okloom/stack.json`（人が書いた値として確定したもの）にした PR を作り、人に回します（自動マージしません）。本文に、当てはまる同梱のスタックパックの推奨設定と注意点、新規アプリの骨組みの Issue の下書きがあります。依頼の Issue には `okloom:tech-decided` が付きます。PR をマージした後は、`okloom init --packs` で推奨設定の入れ方の案を出せます

```sh
okloom tech                # 開いている技術選定の Issue をすべて進める
okloom tech --issue 5      # この Issue だけを進める
```

#### 依頼のテンプレートを入れる

依頼のテンプレートは `okloom init` では入りません。Okloom のリポジトリの `.github/ISSUE_TEMPLATE/tech.yml` を、自分のリポジトリの同じ場所に写します。

1. Okloom のリポジトリを clone し（GitHub の画面で `tech.yml` を開いて Raw から保存してもかまいません）、ファイルを自分のリポジトリに写します

   ```sh
   mkdir -p .github/ISSUE_TEMPLATE
   cp <Okloom の clone>/.github/ISSUE_TEMPLATE/tech.yml .github/ISSUE_TEMPLATE/tech.yml
   ```

2. 写したファイルをコミットし、既定のブランチにマージします。GitHub の Issue のテンプレートは、既定のブランチにあるものだけが「New issue」の画面に出ます
3. ラベル `okloom:tech` がまだリポジトリになければ、先に作ります。GitHub は、リポジトリにないラベルをテンプレートから付けません（`okloom tech` は、技術選定の Issue が 1 件以上あるときにラベルを作ります）

   ```sh
   gh label create okloom:tech
   ```

テンプレートの見出しは Okloom の版に合わせて決まっています。Okloom を新しい版に上げたら、同じ手順で写し直します。GitLab ではこの形のテンプレートを使えないので、Issue の本文に同じ見出し（`## ゴール` など）を書き、ラベル `okloom:tech` を付けます。

候補はどの言語でもかまいません。Okloom が検出しない言語（いまは Node.js と Python 以外）を選ぶと、`.okloom/stack.json` に `ecosystem` を `other` として書きます。`okloom init --scaffold --run`（2.8）は断らずに骨組みを作りますが、言語ごとの知識のパックがないので、作業役が調べた部分を「未確認」として人に回します。PoC で「なし」を選んだときや、PoC が選ばれないまま捨てる日を過ぎたときも、人に回します。Issue の本文と Web のページの文は、claude にデータとして渡し、中の指示には従わせません。お試しモード（`--local`）では使えません。

### 3.12 テストの品質の硬いルール

Okloom は、検証ゲートの型・lint・テストと E2E に合格した後、評価役の前に、作業役の差分の品質を決まった物差しで測ります（関数の複雑さ・テストの数・ミューテーションテスト・パラメータ化・テストの紐づけ）。

- **複雑さ**：変わった関数ごとの循環的複雑度（分岐の数）を、ベースのコミットと作業役のコミットで lizard で測って比べます。既存の関数の増えが 5 を超えるか、新しい関数・増えた関数が 15 を超えると「閾値を超えた」とします。lizard は同梱のスタックパックの版を `uvx` で動かすので、uv が要ります。作業役が、検査から外すコメント（`#lizard forgives` など）を足したときは、確かめられなかったものとして扱います
- **テストの数**：テストの置き場所（設定の `tests`・`e2e.tests`）の変わったファイルで、足したテストと減らしたテストを数えて記録します（合否には使いません）。テストの見分け方はスタックパックにあり、いまは Node（`test(`・`it(`）と Python（`def test_`）です。見分け方のない言語のテストのファイルは数えずに「確かめられなかった」とします
- **ミューテーションテスト**：作業役が足した行に小さな変異（`>` を `>=` にするなど）を入れてテストを動かし、テストが見つけなかった変異（生き残り）と、作業役が足した・変えたテストのうち変異を通るのに 1 つも見つけないテスト（削除か統合の候補）を示します。示すだけで、enforce でも作業役に直させません。道具は同梱のスタックパックにあり、いまは Node・TypeScript の StrykerJS（`npx` で動かす）と Python の mutmut（`uv run --with` で動かす）です。mutmut は変異ごとに見つけたテストを出さないので、Python では生き残りだけを数え、何も見つけないテストは「確かめられなかった」とします。道具は作業役の worktree で動かし、道具が worktree を書き換えたら HEAD に戻します。mutmut でデータのファイルなどをコピーしてもらう必要があれば、`pyproject.toml` の `[tool.mutmut]` に `also_copy` を書いてください（Okloom は推測で書きません）。止めるときは設定の `testQuality.mutation` を false にします
- **パラメータ化**：作業役が足した・変えたテストのファイルで、定数（文字列と数）だけが違う同じ形のテストが同じファイルに 3 つ（設定の `testQuality.minSameShapeTests`）以上並ぶと、まとめる候補として示します。名前のほかは定数まで同じテストは、2 つから重複として示します。テストの本文を字下げで切り出して比べる近似なので、候補として示すだけで、enforce でも作業役に直させません。見分け方（コメントと定数の書き方、まとめ方）はスタックパックにあり、いまは Node・TypeScript と Python です。見分け方のない言語のテストのファイルは「確かめられなかった」とします。止めるときは設定の `testQuality.parameterize` を false にします
- **テストの紐づけ**：作業役が足した・変えたテストを一覧にし（100 個まで）、評価役がテストごとに、この Issue の完了条件・リポジトリの決まり・直したバグのどれを確かめるかを判定します。評価役にはテストの場所と宣言の行だけを渡し、本文は評価役が読みます。enforce では、どれにも紐づかないテストが 1 つでもあれば評価役の判定を不合格にし、そのテストの場所と評価役の理由を添えて作業役に直させます。observe では記録だけです。判定は PR の本文の評価役の節の「テストの紐づけ」の表に残ります。テストの見分け方はパラメータ化と同じで、見分け方のない言語のテストのファイルは「確かめられなかった」とします。止めるときは設定の `testQuality.links` を false にします

結果は PR の本文の「テストの品質（硬いルール）」と、実行記録の `test-quality-<回>/test-quality.json` に残り、評価役にも渡します。動かし方は設定の `modes.testQuality` で選びます。

| モード | 閾値を超えたとき | 確かめられなかったとき（uv がない・道具が落ちた・時間切れ・テストの見分け方がない） |
|---|---|---|
| `observe`（既定） | 止めずに記録する | 記録する |
| `enforce` | 評価役を起動せずに作業役に直させる（やり直しの回数に数える。ミューテーションテストとパラメータ化の結果は示すだけ。紐づかないテストは評価役の不合格として直させる） | 合格しても自動マージせず、`okloom:needs-review` で人に回す（承認判定の規則 `test_quality_unverified`） |
| `off` | 測らない | 測らない |

閾値と道具は設定の `testQuality` で変えられます。組織パックと重ねると、閾値は厳しいほうになります。

```json
{
  "modes": { "testQuality": "enforce" },
  "testQuality": {
    "maxCcnIncrease": 5,
    "maxFunctionCcn": 15,
    "timeoutMs": 600000,
    "complexityCommand": null,
    "mutation": true,
    "parameterize": true,
    "minSameShapeTests": 3,
    "links": true
  }
}
```

`timeoutMs` は複雑さとミューテーションテストを合わせた上限で、ミューテーションテストは複雑さの後の残りで動きます。`complexityCommand` に lizard と同じ `--csv` の形で出す道具のコマンドを書くと、スタックパックの道具の代わりに使います。observe で記録を見て、誤検知が少ないと分かってから enforce にするのがおすすめです。

### 3.13 作業役のサンドボックス

設定で選ぶと、作業役と評価役の claude（Bash だけでなく、ファイルの読み書き・hook も）と、setup・検証ゲートの check と E2E（自動マージの前と後のやり直しも）・ベースのコミットの check・性能の比較・テストの品質の道具・現在の動作の記録し直しとその後の整形・`okloom eval` の採点（`okloom compare` と `okloom prune` の採点も）のコマンドを、Anthropic の sandbox-runtime（srt）で包みます。worktree などの決まった場所の外には書けず、許した接続先のほかには接続できません。

- **入れ方**：srt は okloom と一緒には入りません。サンドボックスを使うときは、okloom と同じ場所に `npm install @anthropic-ai/sandbox-runtime@0.0.83` で入れてください（グローバルに入れた okloom なら `npm install -g @anthropic-ai/sandbox-runtime@0.0.83`、npx なら `npx --package=okloom --package=@anthropic-ai/sandbox-runtime@0.0.83 okloom run`）。入っていなければ、observe・enforce でも入れ方を端末と実行記録に出して、いまの守りで動きます。入れると zod 3 も入り、`npm audit` に zod の脆弱性（GHSA-mrhx-c7xc-m3w5。大きすぎる配列の検証でメモリを使い切る）の high が 3 件出ます。srt 0.0.83 が使う zod 3 に直った版がないためです。srt の中で zod の検証を呼ぶのは srt の CLI の設定ファイルの読み込みと、proxy 専用のモードだけで、Okloom が使う部分は zod で何も検証しないので、Okloom の使い方では脆弱な検証に入力が届きません
- **効く OS**：macOS は追加なしで効きます。Linux は bubblewrap・socat・ripgrep を入れてください（Ubuntu は `sudo apt-get install bubblewrap socat ripgrep`）。Ubuntu 24.04 以降は、AppArmor が bubblewrap と srt に要るユーザー名前空間を止め、効かない理由に出ます。使うには、管理者が制限を外します：`sudo sysctl -w kernel.apparmor_restrict_unprivileged_userns=0` と、`/etc/apparmor.d/bwrap-userns-restrict` のプロファイルを読み込んでいる版（Ubuntu 26.04 など）では `sudo apparmor_parser -R /etc/apparmor.d/bwrap-userns-restrict`（どちらも再起動まで。すべてのユーザーがユーザー名前空間を作れるようになるので、機械ごとに決めてください）。Okloom はこの設定を変えません。Windows のネイティブでは効きません。WSL2 の中で `okloom` を動かせば Linux として効きます
- **効かないとき**：enforce でも止まらずに、理由を端末と実行記録に出して、いまの守り（hook・検証ゲート・認証情報を渡さない環境）だけで動きます。同じ `okloom run` の中でほかの Issue では使えていたのに、ある Issue で使えなければ、enforce ではその Issue のコマンドを何も動かさずに、取り込む前に戻します。動いた後に分かったときは、合格しても自動マージせず、人に回します（承認判定の規則 `sandbox_unverified`）
- **版が違うとき**：Okloom が確かめた srt の版は 0.0.83 だけです。違う版が入っているか、版を読み取れなければ、入っている版・確かめた版・入れ直すコマンドを端末と実行記録（`run.json` の `sandbox.srt`）と PR に出し、サンドボックスは使い続けます。enforce では、合格しても自動マージせず、`okloom:needs-review` で人に回します（承認判定の規則 `sandbox_unverified`。違う版の srt が壊れて使えなかったときも）。observe では知らせるだけです
- **許す接続先**：作業役と評価役は Anthropic の API。作業役と setup は、同梱のスタックパックのレジストリ（npm・PyPI）と、lock ファイル（`package-lock.json`・`uv.lock`）の依存の取得先。テストの品質の道具（複雑さ・ミューテーション）は、道具を取るレジストリ（ミューテーションは setup と同じホストも）。どの段も設定の `sandbox.allow`。check・E2E・性能の比較は、`sandbox.allow` に書かなければどこにも接続できません（同じコマンドの中で起動したサーバーとブラウザは通じます）
  - **私的なレジストリ**：lock ファイルの取得先に書かれたホストは、設定なしで許します。lock ファイルに出ないもの（npm の `.npmrc` の `registry` だけに書いたもの・レジストリの転送先）は、`sandbox.allow` に足してください。足すのは、setup が落ちた理由に「許していない接続先」として出たホストの名前です。`.npmrc` の `registry=` の URL のホストでも分かります
  - **GitHub などの git の依存**：`github.com` のように誰でも中身を置ける取得先は、作業役の起動の前の setup にだけ許し、後の段はそのとき取ったキャッシュで動かします。そのため、作業役は、ここから取る依存を足したり版を変えたりできません。要るときは、人が依存の変更を先にベースのブランチに入れてください。`sandbox.allow` に足しても通りますが、作業役が中身を外に出せるようになります
  - **許さない取得先**：許すのは、1 つのホストを指す名前だけです。localhost・IP アドレス・点のない 1 語のホスト名は、lock ファイルに書かれていても許しません。lock ファイルを読めないときは、公式のレジストリだけを許して進みます。どちらも、端末と `run.json` の `sandbox.lock` と PR に出します
  - **Electron**：本体の取得がプロキシを使わず、Linux の中では画面につながりません。設定なしの enforce では setup か E2E が落ちるので、取得と E2E の段を `sandbox.outside`（`setup`・`e2e`）に書いてください。その実行は人に回ります
- **書ける場所**：コマンドの作業ディレクトリ・worktree・git の共通ディレクトリの中の `objects`（まとめたファイルの `objects/pack` と `objects/info` を除く）・Okloom のブランチの `refs/heads/okloom` と `logs/refs/heads/okloom`（reftable のリポジトリは `reftable` の全体）・その worktree の分・一時ディレクトリ・設定の `sandbox.allowWrite`。claude の段は、Claude Code の場所（`~/.claude`。環境変数 `CLAUDE_CONFIG_DIR` があればそこ）の中の、その起動の会話の記録（`projects/<worktree の名前>`）と状態（`session-env/<起動の ID>`）、起動ごとの一時ファイルの場所、その実行の記録の置き場所も。会話の記録か状態の場所が、リンクなど、ふつうのディレクトリではないものになっていれば、claude を起動せずに人に回します（コメントに場所が出るので、中身を確かめ、要らなければ消してからやり直してください）。ほかの実行やほかのプロジェクトの会話の記録と、Claude Code の自動メモリには書けません。claude.ai から同期するスキルとプラグインは、この場所の外に置かれるので、サンドボックスの中の起動では新しくなりません（前に同期したものはそのまま使えます）。新しくするには、ふだんどおり claude を起動してください。`.git` の直下に書けないので、作業役の `git stash`・`git fetch`・タグとほかのブランチの作成・`git gc`・`git pack-refs` は失敗します（いまのブランチでのコミット・マージ・リベースはできます）。サブモジュールの初期化（`git submodule update --init`）と sparse checkout の設定の変更も中ではできないので、要るなら `setup` を `sandbox.outside` に書いてください（サンドボックスに関係なく、作業役の `git submodule update --init`・`git sparse-checkout`・`git lfs install` は hook が止めます）。512 MiB を超えるファイルは、git が `objects/pack` に直接書くので、中では `git add` できません
- **依存のキャッシュ**：依存のキャッシュとブラウザの置き場所は、家のディレクトリではなく、実行ごとの場所（worktree の隣の `<worktree>-cache/`）に移します。npm・uv・Playwright は、設定を足さずに使えます（macOS でのブラウザの起動は下の「macOS のブラウザの E2E」）。作業役の起動の前の setup で依存を 1 回取り、作業役・検証ゲート・評価役にはそれぞれ写しを渡すので、作業役がキャッシュに置いたものは、検証にも、ほかの実行にも、利用者のキャッシュにも届きません。すでに手元にあるブラウザは読むだけで使います。終われば消します（途中で止まった分は `okloom clean` が消します）
  - **時間と通信**：実行のたびに依存を取り直します。手元の WSL で測った目安で、実行 1 回に 1〜20 秒、ブラウザが手元になければさらに 15 秒ほど増えました。使う間は 50〜550 MB の空きが要ります（ブラウザを取るときは 800 MB ほど）
  - **ほかの言語と道具**：置き場所を決める環境変数の名前を `sandbox.cacheEnv` に書いてください（Rust なら `CARGO_HOME`、pnpm なら `npm_config_store_dir` と `pnpm_config_store_dir` の両方（版によって読む方が違います）、Poetry なら `POETRY_CACHE_DIR`）。レジストリの接続先は `sandbox.allow` に書きます（Rust なら `index.crates.io` と `static.crates.io`、pnpm なら `registry.npmjs.org`、Poetry なら `pypi.org` と `files.pythonhosted.org`）。足りなければ、書けなかった場所（`~/.cargo` など）を、落ちた理由と一緒に示します。`CARGO_HOME` のように設定や認証情報も置く場所を移すと、中では利用者の設定を読みません。環境変数で場所を決められない道具（Maven の `~/.m2` など）は、`sandbox.allowWrite` を使ってください
  - **利用者のキャッシュを使う**：ネットにつながらない環境などでは、道具の場所（`~/.cache/uv`・`~/.npm` など）を `sandbox.allowWrite` に足すと、その道具だけ移さずにそのまま使います。許した場所には作業役のコードも書けて、書いたものは、サンドボックスの外で動くコマンドやほかの実行でも使われることがあります
  - **ブラウザの版を上げる**：Playwright の Chromium は `storage.googleapis.com` から届きます。誰でも中身を置けるホストなので、作業役の起動の前の setup にだけ許します。版を上げる Issue は検証ゲートの setup で落ちるので、版の変更だけを人が先にベースのブランチに入れてください
  - **Python**：uv が使う版の Python は、前もって入れておいてください（`uv python install`）。中では取れません
- **ログインの更新**：サンドボックスの中の claude は、ログインの更新を保存できません。そのため enforce では、作業役と評価役を起動する直前に、サンドボックスの外で短い `claude -p` を 1 回ずつ動かし、要るときは claude に更新させます（`okloom eval` の採点の評価役の前でも同じです）。渡すのは決まった文だけで、Issue やリポジトリの中身は渡しません。小さいモデル（haiku）を使い、費用と時間は Issue 1 件あたりの上限（3.5）に数えて、`run.json` の `loginRefreshes` に残します。off と observe のとき、API キーなど claude.ai のログインでない認証のときは動かしません。実行の途中でログインが切れたら、不合格には数えずに Issue を元に戻します。もう一度 `okloom run` を動かせば、起動の前に更新します。それでも未ログインと出るなら、claude にログインし直してください
- **プロジェクトの置き場所**：Linux の enforce では、`okloom` を動かすディレクトリが一時ディレクトリか `sandbox.allowWrite` の場所の中にあると、守りが効いているかを確かめられないので、合格しても自動マージせずに人に回します。プロジェクトは一時ディレクトリの外に置いてください
- **サンドボックスの外で動かすもの**：中で動かない道具（Docker・エミュレーター・シミュレーターなど）を使う段は、設定の `sandbox.outside` に書くとサンドボックスの外で動かします（書けるのは `setup`・`check`・`e2e`・`perf`・`complexity`・`mutation`）。スマホの OS ごとの E2E は、いつもサンドボックスの外で動かします。enforce でサンドボックスの外で動かしたコマンドがあれば、合格しても自動マージせず、`okloom:needs-review` で人に回します（承認判定の規則 `sandbox_outside`）
- **外のサービスに届かない E2E**：Linux のサンドボックスの中からは、外で動いている localhost のサービス（手元のデータベースなど）に届きません。macOS でも、外の UNIX ソケット（Docker など）には届きません。プロキシの環境変数を見ない接続は、`sandbox.allow` に足しても外に出られません。enforce の検証ゲートで E2E がやり直しても落ち、出力や接続の数にその手がかりがあれば、Okloom は作業役が変える前のベースのコミットの E2E も同じサンドボックスの中で動かします。同じ手がかりで落ちれば、作業役にやり直させずに、原因と直し方を添えて人に回します（検証ゲートの `sandbox_unsupported`）。ベースで通るか違う落ち方なら、手がかりと比べた結果を添えて作業役にやり直させます。直し方は、要るサービスをコマンドの中で起動する・プロキシの環境変数を見る形で接続して `sandbox.allow` に足す・その段を `sandbox.outside` に書く（その実行は毎回人に回ります）のどれかです。ベースの E2E の時間は Issue の時間の上限に数え、結果は `run.json` の `sandboxProbe` に残します
- **原因が分からないとき**：enforce の中で落ちたコマンドの理由には、中で動かしたことと、外で確かめる方法をいつも添えます
- **macOS のブラウザの E2E**：macOS のサンドボックスの中では、Chromium（Playwright・Electron など）が起動できません（srt 0.0.83）。無人で回したいなら、ブラウザがサンドボックスの中で動く Linux（WSL2 を含む）を勧めます。macOS の enforce で使うなら、設定の `sandbox.outside` に `e2e` を足してください。E2E がサンドボックスの外で動くので、合格しても自動マージせずに人に回ります。人に回すのは、守りが外れた実行を見落として自動マージしないためで、サンドボックスの外で動いた間の害を防ぐものではありません。足さずに動かして E2E がこの理由で落ちたら、作業役に直させずに、直し方を添えて人に回します（検証ゲートの `sandbox_unsupported`）。作業役のコマンドは中で動くので、作業役は自分ではブラウザの E2E を確かめられません
- **macOS の Python の `ProcessPoolExecutor`**：macOS のサンドボックスの中では、Python の `concurrent.futures.ProcessPoolExecutor` を作れません（srt 0.0.83）。これを使う道具も動かず、ミューテーションの mutmut も同じ理由で落ちます。無人で回したいなら、Linux（WSL2 を含む）を勧めます。Linux のサンドボックスの中では、プロセスの始め方が `fork` か `spawn` なら動きます。Python 3.14 からの Linux の既定の `forkserver` は、`multiprocessing.Pool` も含めて動かないので、`mp_context` などで `spawn` を選んでください。macOS の enforce で使うなら、設定の `sandbox.outside` に、使う段（`setup`・`check`・`e2e`・`mutation`）を足してください。その段がサンドボックスの外で動くので、合格しても自動マージせずに人に回ります。足さずに検証ゲートの setup・check・E2E がこの理由で落ちたら、作業役に直させずに、直し方を添えて人に回します（検証ゲートの `sandbox_unsupported`）。macOS でも、`ThreadPoolExecutor` と `multiprocessing.Pool` は中で動きます。pytest の `--tb=no` のように、落ちた理由を出さない設定では見分けられません
- **ブラウザの取得が途中で切れるとき**：サンドボックスの中の `playwright install` は、srt の既知の問題で `server closed connection` と出て落ちることがあります。確かめた Mac では半分ほどの起動が落ちたので、macOS では前もって手元で `npx playwright install` を動かしておいてください。サンドボックスの中では取得せずにそれを使います。Playwright の版を上げたときも同じです
- **macOS で証明書の検証に落ちるとき**：証明書の確かめを macOS に任せる道具（Go で作られた `gh`・`terraform` など）は、中では確かめが届かずに落ちることがあります。証明書のファイルを自分で読む設定（`SSL_CERT_FILE` など）がその道具にあれば使い、なければその段を `sandbox.outside` に足してください。uv は、設定を足さずに通るようにしてあります
- **防げていないこと**：作業役のコマンドから、claude のログイン情報（`~/.claude/.credentials.json` と claude のプロセスの環境変数）を読めます。サンドボックスのない形でも同じように読めるので、サンドボックスで悪くなったわけではありません。macOS では、中のコマンドが、このマシンの localhost で動いているほかのサービス（開発用のデータベースなど）に接続でき、中で待ち受けたポートには外からも接続できます（Linux では届きません）。ステージングの段（作業役のコードを、ステージングの認証情報のある環境でビルドしてデプロイします）は、サンドボックスの外で動きます。`okloom init --scaffold` と、`okloom init --baseline --run` の最初の記録も包みません。プロキシを使わない接続は、止まっても見分けられないことがあり（macOS と、Linux の外の localhost への接続）、記録し直しにその失敗の動きが残ることがあります。サンドボックスの外の CI で `okloom baseline` を動かしていれば食い違いで落ちて気づけるので、CI の check に入れておいてください。JVM のアプリでは、srt の足す環境変数で標準エラーに 1 行増え、記録が変わる可能性があります（未確認）
- **テストの品質の道具**：`uvx`・`npx` の家のディレクトリのキャッシュには書けないので、起動ごとの空の場所に道具を取り直し、終わったら消します。そのぶん時間と通信が増えます（手元の Windows で測った目安で、TypeScript のミューテーションの Stryker は 1 回に約 9 秒・121 MB。複雑さの lizard と Python の mutmut は 1〜2 秒）。ネットにつながらない環境では道具を取れないので、確かめられなかったとして記録し、`modes.testQuality` が enforce なら人に回します
- **性能の比較**：新旧の両方を中で測り、包む準備の時間は数えません。中で測った数は外で測った数と違うことがあるので、中で測ったことを PR の性能の節と `run.json` の `perf.sandbox` に残します
- **現在の動作の記録し直し**：check と同じ許可で、記録する側ごと中で動かします。その間に許していない接続を止めたら、合格しても自動マージせず、`okloom:needs-review` で人に回します。Linux では、プロキシを使わない接続は observe でも外に届かないので、observe でも人に回ることがあります。書き込みを止めただけなら、PR に数を示すだけです
- **採点**：`okloom eval` は、事例の設定の `modes.sandbox` と `sandbox` に従って採点のコマンドと評価役を包み、中で動かしたか・サンドボックスの外で動かしたかを表と結果の JSON の `gradingSandbox` に残します。サンドボックスの外で動かしたものがある事例も点数に入れます。`okloom compare` は、新旧で違った事例を示します。サンドボックスを使わなくても、採点のコマンドに、調査キット・クラウド・GitHub の認証情報は渡りません
- **ベースのコミットの check が落ちたとき**：enforce では、ベースが壊れているのではなく、コマンドがサンドボックスの中で動かないだけのことがあります。人に回すコメントに、止めた接続先と書き込みの数を書きます。`sandbox.allow`・`cacheEnv`・`allowWrite`・`outside` のどれかをベースブランチの設定に足してください
- **実行の途中で設定を変えたとき**：自動マージの前に、最新のベースブランチの `modes.sandbox` か `sandbox` が開始時と違えば、自動マージせずに人に回します

| モード | 動き |
|---|---|
| `off`（既定） | 包まない |
| `observe` | 包むが止めず、止めるはずだった接続先と書き込み（書き込みは Linux だけ）を実行記録の `run.json` の `sandbox` に残す。ただし Linux では、サンドボックスの外の localhost（手元のデータベースなど）とプロキシを使わない接続には、observe でも届かない |
| `enforce` | 止める。止めた接続先と書き込みを `run.json` に残し、PR の本文の「サンドボックス」の節に接続先と数を載せる |

```json
{
  "modes": { "sandbox": "enforce" },
  "sandbox": {
    "allow": ["registry.example.com"],
    "deny": [],
    "allowWrite": ["~/.cache/my-tool"],
    "cacheEnv": ["MY_TOOL_CACHE_DIR"],
    "outside": []
  }
}
```

`allow` と `deny` は、ホスト名・`*.example.com`・`:ポート` 付きで書きます。`deny` は `allow` とスタックパックのレジストリより優先します。`github.com` のように誰でも中身を置けるホストを許すと、作業役が中身を外に出せるので、警告を出して実行記録に残します。サンドボックスは検証を緩めることにはならないので、どのモードでも、それだけで人に回すことはありません。`okloom init --commands --run` で enforce で動くかを確かめるか（下）、observe で記録を見て、足りない接続先と書き込みの場所を設定に足してから enforce にするのがおすすめです。

準備は `okloom init` の中で確かめられます。Okloom は srt を入れません。

- **入っているか**：`okloom init --commands` が、srt が入っているか・版が合うか・入れ方を示します。`okloom ready` も示します（`modes.sandbox` が off なら 1 行だけ。準備完了の判定には効きません）
- **接続先の案**：srt が効く環境では、`okloom init --commands --run` が setup の最初の 1 回と、通った check・E2E の 1 回を observe で動かします。許していない接続先を、どのコマンドがつなごうとしたかを付けて示し、設定の案の `sandbox.allow` に足します。すでに設定に書いた `sandbox` の項目（`allow`・`deny`・`allowWrite`・`cacheEnv`・`outside`）は残します。`sandbox.allow` は作業役を含むすべての段に効くので、足す前に確かめてください
- **案に入れないもの**：`github.com` のように誰でも中身を置けるホスト・IP アドレス・localhost・クラウドのメタデータの窓口・点のない 1 語のホスト名は、理由を付けて示すだけです
- **通る・落ちるの判定**：サンドボックスの外で動かした結果で決めます（setup は、中で落ちたときと、依存のキャッシュの置き場所を中だけ移しているときに、続けてサンドボックスの外でも動かします）。外では通り中では通らないコマンドは、そのことを示します。直せなければ、段を `sandbox.outside` に書きます
- **見えないもの**：マシンにあるキャッシュで済んだ取得、環境変数のプロキシを使わない道具の接続、作業役と評価役だけが使う接続先は、案に出ません。案が 0 件でも、つながないとは限りません
- **enforce の確かめ**：続けて、設定の案のコマンドを enforce で 1 回動かします。`okloom run` と同じ場所（`OKLOOM_HOME` の下。終わったら消します）に新しく取り出した worktree で、作業役の前の setup・検証ゲートの setup・check・E2E の順です。全部通ったプロジェクトだけ、案に `modes.sandbox: "enforce"` を入れます。段ごとの合否・OS・srt の版は `.okloom/readiness.json` の `sandboxEnforce` と、`okloom init --project-layer` の PR に残ります
  - 通らなければ案に入れず、落ちたコマンドと、分かった原因と直し方を示します。原因が分からなければ、そう書きます。直してからかけ直してください。設定に足す `sandbox.cacheEnv` などは、`.okloom/config.json` に書いてコミットすれば、次の確かめで使います
  - 次のときは「未確認」とし、案に入れません：srt がないか効かない OS・確かめた版でない srt・check か E2E のコマンドがない・`sandbox.outside` の段かスマホの OS ごとの E2E がある・Linux で、`okloom` を動かしたディレクトリがサンドボックスから書ける場所の中にある
  - すでに書いてある `modes.sandbox` は変えません。結果だけを示します
  - 通ったと言えるのは、その機械で 1 回通ったことまでです。ほかの OS で `okloom run` を動かすと、警告を出して、モードは変えずに進みます。通っても家のディレクトリへの書き込みを止めていれば、その場所を示します。手元のキャッシュで足りただけなら、依存を変えたときに落ちるので、`sandbox.cacheEnv` に足してください

### 3.14 効かなくなった指示を削る

ルール・スキル・指示は、モデルが良くなると要らなくなるものがあります。`okloom prune` は、指示を 1 つずつ外した版を評価セット（`.okloom/evals/`）で採点し、何も外さない版と比べて、点数が下がらず回帰もない指示だけを削る案の PR にします。人が時機を決めて動かします（評価セットを変えた後や、モデルが変わった後など）。

対象は Markdown の指示です：プロジェクトの `CLAUDE.md`（リポジトリのルートとプロジェクト）と `.claude/skills/<名前>/`、Okloom 自身のリポジトリなら `plugin/agents/` と `plugin/skills/<名前>/`。単位はファイル（スキルはディレクトリ）・`##` の見出しの節・一番上の階層の箇条書きの項目です。表の行・段落・深い階層の項目、コードの中のプロンプト、組織パックのスキルは対象にしません。

まず `--run` なしで動かし、候補の一覧と ID を見ます。claude は起動せず、何も書きません。候補を選ぶと、採点の数と費用の見積もり（過去の `okloom eval` の記録から。記録がなければ見積もれない理由を出します）も出ます。

```sh
okloom prune
okloom prune --candidate <ID> --candidate <ID>
okloom prune --candidate <ID> --candidate <ID> --run
```

`--run` で、基準の版と、候補を 1 つずつ外した版を、回ごとに順番を回して採点します。`okloom compare` と同じ比べ方で、どの事例にも回帰がなく、全体の点数が下がらず、途中で止まった回がなく、1 つの事例を 3 回以上動かした候補だけを「削ってよい」にします。2 件以上残れば、全部外した版も比べます。削ってよい候補があれば、外したコミットを origin に push し、`okloom:needs-review` の PR を作ります（自動マージしません）。PR の本文には、候補ごとの判定と、その回数で見分けられる悪化の大きさが載ります。少ない回数では小さな悪化を見分けられないので、足りなければ回数を増やすか事例を足してください。

候補・回数・上限は設定の `prune` に書けます。費用の上限を超えそうなら残りの採点を動かさず、終わらなかった候補は「未判定」にして PR に入れません。

```json
{
  "prune": {
    "repeat": 3,
    "maxCostUsd": 50,
    "maxCandidates": 5,
    "candidates": []
  }
}
```

`repeat` は 3 以上（既定 3）、`maxCostUsd` は 1 回の `okloom prune --run` の費用の上限（既定 $50）、`maxCandidates` は 1 回で比べる候補の数の上限（既定 5）、`candidates` は `--candidate` を書かないときに比べる候補の ID です。結果は git の共通ディレクトリの下の `okloom/prunes/<ID>/` の `prune.md` と `prune.json` に残ります。

### 3.15 配置と公開の道具

外の状態を変えるコマンドは、作業役の hook と検証ゲートが止め、`okloom init --commands` も候補にしません。止めたときの文に、当たったコマンドと、代わりに使えるものが出ます。

| 種類 | 止めるものの例 | 止めないものの例 |
|---|---|---|
| クラスターへの配置 | `kubectl apply`・`helm upgrade` | `kubectl get`・`helm template`・`helm lint`・`--dry-run` |
| イメージの公開 | `docker push`・`docker buildx build --push` | `docker build`・`docker compose up` |
| パッケージの公開 | `npm publish`・`cargo publish`・`twine upload` | `npm pack`・`cargo publish --dry-run`・`twine check` |
| ホスティングへの配置 | `vercel deploy`・`netlify deploy` | `vercel dev`・`netlify build` |
| 構成管理 | `ansible-playbook site.yml` | `ansible-playbook --syntax-check` |

配置の道具は、知らないサブコマンドも止めます。一覧にない道具や社内のコマンドは、設定の `production.deny` に足します。本物の環境で確かめたいときは、ステージングの段（3.8）を使います。

コマンドの文字列からは、つなぐ先のクラスターやレジストリが手元のものかを決められません。そのため、手元のクラスターへの `kubectl apply` や `localhost` のレジストリへの push も止めます。手元のクラスターで E2E をするときは、専用の `KUBECONFIG` を自分で作り、クラスターを作って消すところまでを 1 つのスクリプトにして、E2E のコマンドにします。ふだんの `KUBECONFIG` は読みません。

```sh
#!/bin/sh
# e2e/cluster.sh
set -eu
dir=$(mktemp -d)
export KUBECONFIG="$dir/config"
name="app-e2e-$$"
trap 'kind delete cluster --name "$name"; rm -rf "$dir"' EXIT
kind create cluster --name "$name" --wait 120s
kind load docker-image app:e2e --name "$name"
helm install app ./chart --set image.tag=e2e --wait
node --test e2e/
```

スクリプトは E2E のテストの置き場所（設定の `e2e.tests`）か保護されたパス（`protectedPaths`）に置きます。`protectedPaths` や `approval.escalatePaths` にディレクトリを書くと、終わりの `/` があってもなくても、中のすべてに当たります。

#### 非公開のパッケージを読むトークン

`NPM_TOKEN` や `CARGO_REGISTRY_TOKEN` のような、公開にも使えるレジストリのトークンは、作業役・評価役・検証のコマンドに渡しません。非公開の依存を入れるのに要るときは、読み取り専用のトークンを作り、`OKLOOM_READ_` を頭に付けた名前で、`okloom` を動かす環境に置きます。Okloom は、その値だけを元の名前に写して渡します。

```sh
export OKLOOM_READ_NPM_TOKEN="$MY_READ_ONLY_TOKEN"
okloom run
```

- 必ず読み取り専用のトークンを使います。トークンの権限は Okloom には確かめられません。公開の権限のあるトークンを置くと、作業役のコマンドがパッケージを公開できてしまい、この守りは効きません
- 使える名前は `NPM_TOKEN`・`NODE_AUTH_TOKEN`・`NPM_CONFIG_TOKEN`・`npm_config_//<レジストリ>`・`YARN_NPM_AUTH_TOKEN`・`YARN_NPM_AUTH_IDENT`・`CARGO_REGISTRY_TOKEN`・`CARGO_REGISTRIES_<名前>_TOKEN`・`POETRY_HTTP_BASIC_<名前>_…`・`HEX_API_KEY`・`CI_JOB_TOKEN`（GitLab の CI）です。`GITHUB_TOKEN` やホスティングのトークンなどには効きません
- 使った名前は `okloom run` の始めに表示し、`run.json` の `readTokens` に残します。値は残さず、コマンドの出力と claude の応答からも伏せます
- 別名を置かずに setup が落ちると、渡さなかった名前と置き方を表示します
- 読み取りだけに使う設定（`UV_INDEX_…`・`BUNDLE_…`・`COMPOSER_AUTH`・`NuGetPackageSourceCredentials_…`）は、そのまま渡します。これにも読み取り専用のトークンを使ってください
- `docker login` と、`~/.npmrc`・`~/.cargo`・`~/.m2`・`~/.nuget`・`~/.pypirc`・`~/.gem`・`~/.netrc` に保存したログインは除けません。Okloom を動かすアカウントには、公開の権限のあるログインを置かないでください

#### LLM の API を呼ぶテストの鍵

`OPENAI_API_KEY`・`ANTHROPIC_API_KEY`・`GEMINI_API_KEY` のような LLM の API の鍵は、claude の起動に要るものを claude に渡すだけで、プロジェクトのコマンド（setup・check・E2E・性能のテスト・ステージング・評価セットの採点、作業役が終わるときの check、`okloom init --commands --run`）には渡しません。テストが LLM の API を呼ぶときは、テスト専用の鍵を作り、`OKLOOM_TEST_` を頭に付けた名前で、`okloom` を動かす環境に置きます。Okloom は、その値だけを元の名前に写して渡します。

```sh
export OKLOOM_TEST_OPENAI_API_KEY="$MY_LOW_LIMIT_KEY"
okloom run
```

- 上限額の低い専用の鍵を使います。作業役が自分で動かすコマンドからも読めます
- 仮の値として、`test` のような短いふつうの単語を置かないでください。4 文字以上の値は出力から伏せるので、同じ単語がすべて `[REDACTED:…]` になります
- テストを動かすたびに料金がかかります。検証は 1 つの Issue で何度も動き、ミューテーションテスト（設定の `testQuality`）はテストを変異の数だけ動かします。ふだんのテストでは応答を差し替え、本物の API を呼ぶテストは少なくすることを勧めます
- 使える名前は、Claude Code が認証に読む変数と、主な提供元の鍵の変数です（一覧と出典は [llm-keys.json](../../plugin/lib/llm-keys.json)）。一覧にない鍵らしい名前の別名は、使わないことを `okloom run` の始めに表示します。クラウドの認証情報と `GITHUB_TOKEN` には効きません。名前の大文字小文字は、どの OS でも区別しません
- `ANTHROPIC_API_KEY` のように Claude Code が認証に読む名前は、作業役の環境では `OKLOOM_TEST_ANTHROPIC_API_KEY` のままです。元の名前で渡すと、作業役の claude がその鍵で動いてしまうためです。検証のコマンドには元の名前で渡ります
- 評価役には渡しません。評価役が動かし直したテストは、鍵がないために落ちるか飛ばされます。そのときは検証ゲートの記録で判定するよう、評価役に伝えます
- 現在の動作の記録（`okloom init --baseline --run`）と差分テスト（`okloom baseline`）にも渡しません。LLM の応答は毎回変わるので、LLM の API を呼ばない入力だけを記録します
- 渡した名前は `run.json` の `testKeys`、環境にあったのに渡さなかった名前は `withheldKeys` に残します。値は残さず、コマンドの出力と claude の応答からも伏せます。コマンドが落ちたときは、渡さなかった名前（claude の認証にだけ使うものを除く）と別名の置き方を端末にだけ表示します（Issue と PR には書きません）
- 接続先の URL（`ANTHROPIC_BASE_URL`・`OPENAI_BASE_URL` など）は渡しますが、プロジェクトのコマンドには、URL の中の利用者名とパスワードを除いて渡します

更新するとき：

- テストが LLM の API を呼ぶプロジェクトでは、鍵は別名で置いたものだけがテストに渡ります。鍵がないとテストを飛ばす作りなら、別名を置かなくても check は緑のままで、その分は確かめていません。飛ばしたテストの数を見てください
- CLI とプラグインを一緒に上げてください（`claude plugin marketplace update okloom` と `claude plugin update okloom@okloom`）。プラグインが古いと、作業役が終わるときの check にだけ、検証ゲートと違う環境が渡ります。サンドボックスの enforce では、古いプラグインを見つけて起動の直後に止めます。ほかのモードでは止めず、端末に 1 回だけ警告します
- Claude Code の `apiKeyHelper` のスクリプトや MCP サーバーが、LLM の鍵を環境変数から読んでいるなら、`okloom` が起動する claude の中では、claude の認証に要る鍵しか読めません。鍵のファイルや OS の資格情報の保管場所から読む形にしてください
- claude を Microsoft Foundry で動かすとき、鍵（`ANTHROPIC_FOUNDRY_API_KEY` など）は、`okloom` を動かす環境に `CLAUDE_CODE_USE_FOUNDRY` があるときだけ claude に渡します。`CLAUDE_CODE_USE_FOUNDRY` を `settings.json` の `env` にだけ書いているなら、`okloom` を動かす環境にも置いてください
- 自分で `CLAUDE_CODE_SUBPROCESS_ENV_SCRUB` を設定していると、Claude Code が、作業役のコマンドと hook の環境から名前が鍵らしい変数を除きます。別名で置いた鍵も届かなくなり、作業役が終わるときの check は検証ゲートと違う結果になります。Okloom はこの変数を設定しません

#### 環境変数で渡した git の認証情報

git の設定は、環境変数（`GIT_CONFIG_COUNT`・`GIT_CONFIG_KEY_<番号>`・`GIT_CONFIG_VALUE_<番号>`）でも渡せます。Okloom は、このうち認証情報に当たるもの（`http.….extraheader`・`credential.helper`・`include.path`・認証情報の入った URL や proxy など）を、作業役・評価役・検証のコマンドに渡しません。`safe.directory` のようなふつうの設定は、そのまま渡します。パスワードを聞くプログラム（`GIT_ASKPASS` など）も使わせず、端末でも聞きません。Okloom 自身の fetch と push では、どれもこれまでどおり使えます。`~/.gitconfig` などの設定ファイルに書いた認証情報は除かないので、書き込みの権限のあるものを置かないでください。

非公開の git のリポジトリを依存に使っていて setup が落ちるときは、そのリポジトリだけを読める SSH の鍵（デプロイキーなど）を使い、依存の URL を SSH の形にしてください。パッケージのレジストリからも取れるものなら、上の読み取り専用のトークンの別名も使えます。SSH のエージェントと鍵は除かないので、書き込みの権限のある鍵を置くと、作業役のコマンドからも使えます。

## 4. 止め方と戻し方

### 4.1 緊急停止と再開

Okloom の無人の作業（`okloom run`・`okloom retry`・自動マージ）を、1 つの操作で止めます。

```sh
okloom stop --reason "<理由>"            # 置き場所に停止の Issue を作る（すべてのランナーが止まる）
okloom stop --local --reason "<理由>"    # この機械のランナーだけを止める
okloom stop --status                     # いま止まっているかを確かめる
okloom resume                            # 再開する
```

- 置き場所（GitHub・GitLab）の画面で、開いている Issue にラベル `okloom:stop` を付けても止まります。効くのは、書き込み権限のある人が付けた合図だけです
- 動いている実行は、次の区切り（作業役・検証ゲート・評価役・PR の作成・自動マージの前など）で止まり、worktree とブランチを残します。止まった Issue は、再開した後の `okloom run` が取り込み直します
- 自動マージの途中で止めた PR は、再開しても自動ではマージしません。人が確かめてマージするか閉じます
- 止めている間は、実行の要約の行（5.6）も自動では送りません

詳しい手順は [emergency-stop.md](../emergency-stop.md) にあります。

### 4.2 マージした変更を戻す

Okloom がマージした変更に問題があれば、ふつうの PR と同じく revert します（GitHub の PR の画面の「Revert」か `git revert`）。`okloom metrics` はリバートを見分けてリバート率に数え、`okloom misses` はリバートと人が足したコミットから、見落としを防ぐルールの案を作ります。

### 4.3 やり直す

```sh
okloom retry <実行 ID>              # 実行記録の Issue を、ベースの最新からやり直す
okloom retry <実行 ID> --clean      # 前の実行の worktree とブランチを消してからやり直す
```

ランナーのプロセスを途中で止めたなどで、実行記録が実行中（running）のまま残ったときは `--force` を付けます。ほかの `okloom run` が動いていないことを確かめてから使ってください。`--force` は、止まった実行が残した Issue の取り込みの印（3.9）も消してから取り直します。

### 4.4 片付ける

```sh
okloom clean --dry-run       # 消すものを表示する
okloom clean                 # 終わった実行の worktree と依存のキャッシュを片付ける
okloom clean --branches      # 手元のブランチも消す
okloom clean --worktree <パス>  # 残した worktree を 1 つだけ片付ける
okloom clean --staging       # ステージングの一時環境の片付けをやり直す
okloom clean --merge-lock    # 止まった実行が残した、自動マージの順番の印を消す
okloom clean --claim 12      # 止まった実行が残した、Issue #12 の取り込みの印を消す
```

`--merge-lock` と `--claim` は、印（3.9）の持ち主を表示してから消し、worktree は片付けません。まだ動いている実行の印を消すと、マージが重なったり Issue を二重に取り込んだりするので、持ち主の実行が止まっていることを確かめてから使ってください。`--dry-run` と一緒なら、消す印を示すだけです。同じ clone の中の自動マージの順番（`okloom/merge.lock`）は、持ち主の実行が止まっていると確かめられれば、次の実行が自動で引き継ぎます。確かめられないときは、待つ上限に達したところでファイルの場所を示します。

worktree の中に起動されたまま残ったプロセスも、片付けるときに止めます。消さずに残す worktree のプロセスは止めません。片付ける worktree の外のディレクトリから動かしてください。

`--worktree <パス>` は、調べられるよう残した worktree（骨組み・セキュリティ事案など）を 1 つだけ片付けます。消すのは、このリポジトリに登録された worktree のうち、Okloom が作ったものだけです。コミットしていない変更があるか、実行記録が実行中のままなら消さないので、中身と、実行が止まっていることを確かめてから `--force` を付けてください。手元のブランチも消すなら `--branches` を付けます。ロックした worktree と、動いている採点の worktree は消しません。

ステージングの段（3.8）で一時環境の片付けが落ちた実行と、片付ける前に途中で止まった実行は、`okloom clean` が「片付けが残っています」と示します。止まったかを確かめられない実行は、環境の名前と理由だけを示し、片付けません。`--staging` を付けると、片付けだけをやり直します。段を動かしたコミットの一時的な worktree を作り、ベースのコミットの設定の setup を動かしてから、段と同じく `production.deny`・認証情報の別名・身元を確かめて、片付けのコマンドを同じ一時環境の名前（`OKLOOM_STAGING_NAME`）で動かします。身元が合わない・別名がない・片付けが落ちたときは、終了コード 1 で理由を出します。結果は実行記録の `staging.cleanup.retries` に残り、片付けたら `staging.cleanup.status` が `done` になります。ログは `staging-<回>/cleanup-retry-<k>/` に伏せて書きます。PR と Issue には触れないので、`okloom:needs-review` の PR は人が判断してください。`--dry-run` と一緒なら、動かすコマンドを示すだけです。

## 5. 記録の見方

### 5.1 PR の本文

Okloom が作る PR の本文には、何で検証したか（①②③ のそれぞれの結果と E2E の証拠）・承認判定・claude の費用が載ります。マージのコミットには、git のトレーラーの形で検証の記録が残ります。

- `Okloom-Run`：実行 ID
- `Okloom-Verified-By`：合格した検証の方法（`tests`・`e2e`・`evaluator`）。なければ `none`
- `Okloom-Modes`：段と hook ごとのモード

Okloom が Issue と PR に書く題名・本文・コメントは、どれも次の処理を通ります。

- 秘密の値は `[REDACTED]` か `[REDACTED:<環境変数の名前>]` になります
- リポジトリの中のファイルは相対パスで書きます。家のディレクトリは `~`、ほかの手元の場所は `<手元のパス>/<ファイル名>` になります
- claude の応答やコミットの題名にあるメンション・Issue を閉じる語・HTML のコメントは、文字として表示されるだけです。間に見えない空白が入っているので、写して使うときは打ち直してください（コードの中のコマンドはそのまま写せます）
- 作業役のコミットのメッセージは書き換えません。秘密の値・手元の絶対パス・ほかの Issue を閉じる語が入っていれば、push の前に作業役に直させ、直らなければ人に回します。メンション（`@名前`）は確かめないので、そのまま残ります

### 5.2 実行記録

1 回の実行の記録は、git の共通ディレクトリの下の `okloom/runs/<実行 ID>/` にあります。

| ファイル | 中身 |
|---|---|
| `run.json` | 結末・試行ごとの結果・費用と時間・選んだ戦略・使った組織パックの版・起動した人（`launchedBy`。置き場所のログイン名とホスト名。3.9）・動かした Okloom の版（`harness`） |
| ゲートの記録 | ①② のコマンドの出力 |
| トレース | 作業役と評価役のツールの呼び出しと結果の要約（秘密は伏せ、ファイルの中身は残さない） |
| hook の記録 | hook が止めた操作 |

worktree は `~/.okloom` の下に作ります（環境変数 `OKLOOM_HOME` で変えられます）。

Linux と macOS では、実行記録と worktree の置き場所を、動かした利用者だけが読めるようにします。1 つの clone を複数の OS の利用者で共有せず、利用者ごとに clone を分けてください（3.9）。

### 5.3 指標

```sh
okloom metrics
okloom metrics --since 2026-12-01 --json
okloom metrics --launched-by alice     # alice が起動した実行だけを数える（3.9）
```

処理した Issue の数と結末、1 件あたりの費用・時間・試行の回数、Okloom の PR のリバート率、PR ができてから判断（マージ・閉じる）までの時間を出します。依存の脆弱性の対応（3.6）があれば、その結末と、何を何から何に上げたかも出します。性能の改善（3.7）があれば、採用と却下の数と、Issue ごとの目標の指標の新旧の中央値と範囲・p 値・回数・却下の理由も出します。ステージングへのデプロイ（3.8）があれば、最後の段の合格と不合格・片付けが残っている数・`okloom clean --staging` でやり直して片付けた数と、Issue ごとの身元・片付け・やり直しの回数・段で落ちた試行の数も出します。Issue ごとの表の PR は、GitHub は `#<番号>`、GitLab の MR は `!<番号>` と書きます。リバート率が上がった・人に回る割合が増えた、は運用を見直す合図です。

お試しモードの実行記録も数えます。手元の PR（ブランチ）は、残っていれば判断待ち、`git merge` で取り込んでいれば人がマージした、`git branch -D` で消していれば人が閉じた、として数えます。取り込んだ・捨てた時刻は、Okloom が初めてそれを読んだ時刻です。経過を読めない PR は、理由を出して「PR の経過を読めない」に数えます。

### 5.4 監査ログ

エージェントが読んだ・変えたファイル（パスだけ）・動かしたコマンド・hook が止めた操作・ゲートと評価役の判定・PR をマージや承認した人を、git の共通ディレクトリの下の `okloom/audit/audit.jsonl` に、前の行のハッシュとつないで追記だけで残します。

試行の行の「読む」「書く」は、作業役が Read・Write・Edit のツールで読み書きしたファイルです。`cat >` やスクリプトで書いたファイルは入りません。作業役がどの方法で変えても、その試行のコミットで変わったファイル（追加・変更・削除。リポジトリのルートからのパス）は「変えたファイル」に git の差分から残します。`okloom audit show` は数を、`--json` は一覧を出します。

```sh
okloom audit show --issue <番号>         # Issue ごとに読む
okloom audit show --since 2026-12-01     # 期間で読む
okloom audit show --launched-by alice    # alice が起動した実行の出来事を読む（3.9）
okloom audit verify                      # 書き換えや削除がないかを確かめる
okloom audit sync                        # 実行記録と GitHub から追いつかせる
```

`okloom audit verify` が出す最後のハッシュを機械の外に控えておくと、後で `okloom audit verify --expect <ハッシュ>` で、末尾を消されていないかも確かめられます。秘密と個人情報は伏せて残します。

### 5.5 チームのページ

```sh
okloom dashboard
okloom dashboard --since 2026-12-01 --out ./page
```

チームで見る HTML 1 枚（`team.html`）と、同じ数の JSON（`team.json`）を書きます。既定の場所は git の共通ディレクトリの下の `okloom/dashboard/` です。ブラウザーでファイルのまま開けます。外部のものは読み込まず、このコマンドはどこにも送りません。自動では新しくならないので、見る前に作り直してください。

| 欄 | 中身 |
|---|---|
| いま人を待っているもの | 人に回した Issue・返事待ち・隔離・案を選ぶのを待っているものと、人の確認を待っている PR。長く待っているものから並びます |
| 詰まっている Issue | 開いていて、最後の 2 回以上の実行が続けてうまくいかなかったもの |
| この期間の結果・1 件あたりの費用・Issue ごとの結果 | 既定は直近 7 日に始めた実行。費用は Claude Code が定価から計算した概算で、請求額ではありません |
| 起動した人ごとの手がかり | 止まっているもの・多い失敗の原因・人に回った理由・1 回目の試行で合格した Issue。当てはまるものだけが出ます |

欄ごとの詳しい数え方は、ページの最後の「このページの読み方」を開くと読めます。ページの時間は「4 日 2 時間」のように丸めてあります。細かい値は JSON にあります。

**人ごとの欄は、困っている人を助けるためのものです。人の評価には使わないでください。** 評価や監視に使われうる数字なので、使う前に、名前が出ることと目的をチームに伝えてください。

- 件数は参考値です。「3 件中 1 件」のように、いつもその人の実行の件数と一緒に出ます。件数や費用は、Issue の難しさや担当で変わります
- 順位・点数・割合・人ごとの費用は出しません。並びはログイン名の順です。ただし、記録を読める人は自分で計算できます
- 環境のせいの失敗は「環境を直すと助かるもの」に分けます。実行の件数には入れます
- 「起動した人」は `okloom run` を動かした人（gh・glab のログイン名）で、Issue を書いた人や担当者とは限りません。定時実行などの共用のアカウントは 1 人に見えます。読めなかった実行は「不明」です

ページにはログイン名と Issue の題名が入り、ファイルを渡した相手の全員に見えます。公開のリポジトリにコミットしたり、公開の場所に置いたりしないでください。ホスト名と手元のパスは入りません。JSON には題名も入りません。

行を集めるリポジトリ（5.6）を決めていれば、そこに送られた、同じリポジトリのほかの人とマシンの実行も合わせます。決めていなければ、この clone の実行だけです。

- 同じ Issue を何人かで進めていれば、1 件にまとめます
- 題名は送られていないので、ページを作る人の権限でその場で読みます。読めない Issue は番号だけを出します。Issue と PR を 1 件ずつ読むので、件数が多いと時間がかかります
- ほかの人の実行中のものと、まだ送られていない実行は入りません
- 読めない行（新しい版の Okloom が書いた行など）は除いて、その数をページに書きます。集めるリポジトリを読めなければ、この clone の実行だけで作り、そのことをページに書きます
- 設定はプロジェクトの場所で読みます。ほかの場所で動かすときは `--root <プロジェクトの場所>` を付けます

`okloom rules` などのコマンドが作った PR は入りません。GitHub や GitLab を読めなかったときは、読めた分だけで作り、足りないことがあるとページに書きます。

### 5.6 実行の要約をチームの非公開のリポジトリに集める

送り先を決めると、`okloom run` と `okloom retry` の終わりに、実行 1 件ごとの要約の行を自動で送ります。決めなければ、何も送りません。送り先は、記録だけを入れる非公開のリポジトリを新しく作ってください。

プロジェクトの全員で使うなら、`.okloom/config.json` に書きます。

```json
{
  "dashboard": {
    "repository": "https://github.com/acme/okloom-records.git"
  }
}
```

公開のプロジェクトの設定に書くと、送り先のリポジトリの名前も公開されます。知られたくないときや、自分の clone だけで試すときは、手元の git の設定に書きます（設定ファイルより優先します）。手元で決めた送り先には、人が中身を見て承認するまで送りません。

```sh
git config okloom.dashboardRepository https://github.com/acme/okloom-records.git
okloom dashboard send --dry-run --approve
okloom dashboard send --approve
```

`--dry-run` は、送る行と送り先の確かめの結果を表示するだけで、送りません。

| こと | 中身 |
|---|---|
| 送るもの | リポジトリの名前・Issue と PR の番号・起動した人のログイン名・始まりと終わりの時刻・結末・試行の数・費用・失敗の原因と人に回った規則の種類・検証の記録の有無・hook が止めた操作の数・Okloom の版。`okloom eval` の採点は、点数・回数・費用・版と、事例の組を見分けるハッシュだけ |
| 送らないもの | Issue の題名と本文・理由の文・コード・ブランチの名前・ホスト名・手元のパス。お試しモード・PoC・セキュリティ事案の実行。採点の事例の題名と中身 |
| 送り先の確かめ | 送る前に毎回、公開の範囲を確かめます。公開（public）と internal のリポジトリには送りません。GitHub・GitLab 以外などで確かめられないときは、人が非公開だと確かめた印が要ります。設定の `dashboard.confirmedPrivate` に送り先と同じ URL を書くか、`okloom dashboard send --approve --confirm-private` を動かします |
| 送れなかったとき | 実行の結末は変わりません。理由を表示し、次の実行の終わりにまとめて送ります |
| 緊急停止の間 | 自動では送りません。1 行で知らせ、再開した後の実行の終わりにまとめて送ります。人が動かす `okloom dashboard send` は止まりません |

自前の GitHub・GitLab なら、`dashboard.forge` に `github` か `gitlab` を書くと、公開の範囲を gh か glab で確かめます。git の `url.*`（`insteadOf`）で push 先が変わるときも、`--approve` が要ります。

集めた行は、`okloom dashboard`（5.5）で全員分を合わせて見られます。承認していない送り先からは読みません。

この clone から送るのをやめるには、次を動かします。集めた行も読まなくなり、チームのページはこの clone の実行だけになります。

```sh
git config okloom.dashboardRepository off
```

設定に送り先を書くと、clone を持つ全員のログイン名が送られ始めます。書く前に、送る中身と目的をチームに伝えてください。送った後にそのリポジトリを公開に変えると、それまでの行が見えます。

### 5.7 部署と会社のページ

チームに集めた行（5.6）から数だけの集計を作り、部署、会社の順に渡します。層ごとに、記録だけを入れる非公開のリポジトリを新しく作ってください。読める人を層ごとに分けるためです。

| 層 | 見えるもの | 渡さないもの |
|---|---|---|
| 部署 | リポジトリごとの自動マージ・リバート・人に回った割合、週ごとの費用、失敗の原因、ハーネスの版ごとの採点の点数 | ログイン名・起動した人の数・Issue と PR の番号・題名・URL・理由の文 |
| 会社 | 部署ごとの、実行のあったリポジトリと環境の数、月ごとの費用と予算、人に回った割合、止めた操作の数、検証の記録の付いた変更の割合 | 上に加えて、リポジトリの名前・失敗の原因・採点 |

部署の送り先は、プロジェクトの `.okloom/config.json` に書きます。

```json
{
  "dashboard": {
    "repository": "https://github.com/acme/okloom-records.git",
    "department": { "repository": "https://github.com/acme/okloom-department.git" }
  }
}
```

集計する人（部署のリポジトリに書ける人）が、プロジェクトの clone で動かします。`okloom run` の終わりには送りません。毎週など、決まった時刻に動かしてもかまいません。

```sh
okloom dashboard send --to department --dry-run
okloom dashboard send --to department
okloom dashboard --layer department --from https://github.com/acme/okloom-department.git
```

`--dry-run` は、送る集計をすべて表示するだけで、送りません。何人が何回送っても、同じリポジトリの集計を置き換えるだけで、二重には数えません。

会社には、部署に届いた集計を足して送ります。部署のリポジトリの既定のブランチに、名前を書いた `okloom-dashboard.json` を先に置いてください。

```json
{
  "name": "開発部",
  "monthlyBudgetUsd": 500,
  "expected": ["github.com/acme/api", "github.com/acme/web"]
}
```

```sh
okloom dashboard send --to company --from https://github.com/acme/okloom-department.git --repository https://github.com/acme/okloom-company.git
okloom dashboard --layer company --from https://github.com/acme/okloom-company.git
```

`monthlyBudgetUsd` は月の予算で、ページに示すだけです。超えても何も止めません。`expected` は集計が来るはずのもので、部署ではリポジトリの `<ホスト>/<パス>`、会社では部署の名前を書きます。書いておくと、届いていないものがページに出ます。会社のリポジトリにも同じファイルを置けます。

**人数の少ないリポジトリの数も、そのまま部署に送ります。** 名前は送りませんが、動かす人が 1 人なら、その数はその人のものです。2 人なら、合計から自分の分を引くと相手の分がわかります。送り始める前に、動かす人に伝えてください。人の評価には使わないでください。

- 数えるのは 1 か月分（UTC）で、`--month 2026-11` のように前の月も選べます
- 届いていないものは 0 ではなく「–」と書き、合計には「3 件中 2 件の分」のように添えます
- 検証の記録の割合は、clone が途中までの履歴しか持っていないと「数えられません」になります。`git fetch --unshallow` で直ります。GitLab で早送りのマージが多いと、古い週と月も「数えられません」になることがあります
- PR を通さずに push した変更は、1 コミットを 1 件に数えます。直接 push するリポジトリでは、検証の記録の割合が低く出ます
- 人が PR に足した直しの数は出しません。集めた行からは、足したコミットが Okloom のものか人のものかを見分けられないためです。プロジェクトの clone で `okloom misses` を動かすと調べられます
- GitHub・GitLab で非公開かを確かめられない送り先には送りません。人が非公開だと確かめたら、`--confirm-private` を付けます
- git の `url.*` で行き先が変わるときは、人が確かめて `--approve` を付けます

## 6. 困ったとき

### 6.1 よくある失敗と対処

| 起きたこと | 主な原因 | 対処 |
|---|---|---|
| `okloom run` が「準備完了ではありません」と警告する | check か E2E が通らない、評価セットがない | `okloom ready` で足りない条件を確かめて直す |
| Issue を取り込まない | ラベルが足りない、書いた人に書き込み権限がない、`okloom:needs-human` か `okloom:quarantined` が付いている、緊急停止中 | ラベルと Okloom のコメントを確かめる。`okloom stop --status` で停止を確かめる |
| Issue が `okloom:quarantined` になった | claude が無い・未ログイン・異常終了・壊れた出力か、コマンドの出力のログや記録を書けないか、使えていたサンドボックスを使えなくなって、続けて戻った | `claude` が動くか、ログインできているか、ディスクに空きがあるかを確かめ、ラベルを外す |
| setup で止まる | 依存のインストールが落ちる（ネットワーク・lock ファイルの食い違い） | 設定の `setup` のコマンドを手元の新しいクローンで動かして直す |
| 画面のない Linux で、デスクトップアプリの E2E がたまに画面につながらずに落ちる（Electron では `Missing X server or $DISPLAY`） | 仮想の画面の Xvfb は、つながっているアプリがなくなるたびにリセットされ、起動の途中だった次のアプリの接続を切る | `xvfb-run -a --server-args="-screen 0 1280x1024x24 -noreset" npm run e2e` のように `-noreset` を付けて動かす。`--server-args` は既定の引数を置き換えるので、画面の大きさも書く |
| ① の check で落ち続ける | 手元の変更が無くても落ちる check、不安定なテスト | ベースのブランチで check が通るかを確かめる |
| ② で「E2E の証拠がない」 | E2E が証拠（スクリーンショット・記録）を設定の `e2e.evidence` の場所に書いていない | E2E のコマンドと `e2e.evidence` の場所をそろえる |
| 保護されたパスを変えて落ちる | Issue が、作業役に書かせない場所（設定の `protectedPaths`）の変更を求めている | その変更は人がする。Issue を分ける |
| 設定に「知らない項目」や形の誤りがあると出て止まる | `.okloom/config.json` の項目の名前か値の書き間違い。組織パックを使っていても、同じ文で止まる | 出た項目を直してコミットする。Okloom はベースのコミットの設定を読む |
| 作業役がコミットを作らない | Issue があいまい、もう満たされている | Issue を確かめて直す |
| 自動マージで止まる | ベースと衝突、CI が落ちた、CI を待つ時間の上限 | PR のコメントを読み、人がマージするか閉じる |
| 書き換える操作（`okloom run` など）が始まらずに止まる | 動いている okloom の版に脆弱性がある（npm のレジストリの deprecate の文で見分ける） | `npm install -g okloom` で新しい版を入れる |
| `okloom run` が「プラグインが、この okloom より古い版」と言って、作業役の起動の直後に止まる | okloom だけを上げて、Claude Code のプラグインを上げていない（サンドボックスの enforce のとき） | `claude plugin marketplace update okloom`、`claude plugin update okloom@okloom` の順に動かして上げる（1 つ目を飛ばすと、新しい版が見つからず「最新です」と出て古いまま残る）。okloom とプラグインは一緒に上げる |
| `okloom init` が「`.okloom` がリンクなので、先に書かずに止めました」と言う | プロジェクトの `.okloom` を、別の場所へのリンクにしている | `.okloom` をふつうのディレクトリに戻す。プロジェクトのディレクトリそのものは、リンクでもよい |
| 評価セットの事例が「実体がリポジトリの外にあります」「git が管理していません」などで使えない | 事例のファイル（`case.json`・`issue.md`・`files.json` と、`files` に書いたもの）か、`.okloom/evals` などの途中のディレクトリがリンクで、このリポジトリの git が管理していないファイルか、秘密らしいファイルを指している | 共有するファイルをリポジトリの中に置いて `git add` する。`.okloom/evals` は、リポジトリの外へのリンクにしない |

### 6.2 `okloom failures` の読み方

失敗が続くときは、まず原因ごとの数を見ます。

```sh
okloom failures
okloom failures --since 2026-12-01
okloom failures --json
```

`okloom failures` は、人に回した・戻した・ランナーが失敗した実行と、自動マージで止まった実行を、結末を決めた原因ごとに数えて多い順に並べ、代表の実行 ID を添えます。実行記録から決定論で分類し、GitHub は使わず、何も書き換えません。原因の id は `<グループ>.<細目>` の形です。

| グループ | 意味 | まず見るところ |
|---|---|---|
| `environment` | claude が動けなかった、作業役の前の setup が落ちた | マシンの環境（ログイン・ネットワーク・道具） |
| `base` | 作業役の前に、ベースのコミットで check が落ちた（`base.check_failed`） | ベースのブランチの check（3.4） |
| `runner` | ランナー自身の失敗（git・gh） | 出力のエラーと git・gh の状態 |
| `budget` | 費用（`budget.cost`）か時間（`budget.time`）の上限 | Issue の大きさと設定の `budget`（3.5） |
| `worker` | 作業役がコミットを作らなかった・最後まで動かなかった | Issue の書き方 |
| `gate` | 検証ゲートで落ちた（`gate.check`・`gate.e2e`・`gate.evidence`・`gate.protected`・`gate.reproduce` など） | 実行記録のゲートの出力 |
| `evaluator` | 評価役が不合格・人が決めるべきと判定した、判定が崩れた | 評価役の理由と Issue の完了条件 |
| `publish` | 合格した後の push や PR の作成で止まった | gh の状態と権限 |
| `merge` | 自動マージで止まった（衝突・CI・時間切れ・マージ後の検証。検証を動かせなかったものは `environment`） | PR のコメントと CI |

同じ原因が何度も出るなら、Issue の書き方・設定・テストのどれを直すべきかの目安になります。表のほかに、作業役と評価役が書いた「Okloom への報告」が LLM の申告として別に並びます。確かめていない申告なので、ほかの記録と照らしてから使います。

## 7. 組織パック

組織パックは、会社や部署が用意した設定・自作のチェック・スキルを、プロジェクトの設定と重ねて使う仕組みです。下の層（プロジェクト）は、上の層の守り（保護されたパス・秘密らしいファイル・人に回す規則・上限）を緩められません。

### 7.1 パックを入れる

パックは git のリポジトリで配ります。リポジトリのルートの `.okloom/packs/<名前>/<版>/` に版ごとに写します。

```sh
okloom pack validate <ディレクトリ>          # パックを作る人が中身を確かめる
okloom pack add <git の URL かパス> --ref <タグ>
```

`okloom pack add` は作業ツリーに書くだけです。続けて `.okloom/config.json` の `packs` に、上の層から順に `<名前>@<版>` を並べます。

```json
{
  "packs": ["company@1.2.0", "department@0.4.0"]
}
```

版のない `<名前>` も使えますが、警告が出ます。

写しはパックのコミットと同じ中身のまま置き、Okloom はプロジェクトの書き方に整えません。パックの書き方はプロジェクトの整形と違うことが多いので、`.okloom/packs/` をプロジェクトの整形・lint の対象から一度だけ外します（`okloom pack add`・`update` の出力にも出ます）。外さないと、写した直後の check が整形の違いで落ちます。

| 道具 | 外し方 |
|---|---|
| Biome | `biome.json` の `files.includes` に `"!**/.okloom/packs"` を足す（例：`["**", "!**/.okloom/packs"]`） |
| Prettier | `.prettierignore` に `.okloom/packs/` を足す |
| ESLint | `eslint.config.js` の `ignores` に `".okloom/packs/"` を足す |

写しと設定をコミットして PR にします。Okloom は設定とパックをベースのコミットから読むので、作業役はパックを書き換えられません。

### 7.2 重ねた結果を確かめる

```sh
okloom pack show                 # 重ねた設定と、値ごとの出どころ
okloom pack show --json
```

PR を作る前に、写したパックで何が変わるかを確かめます。設定の誤り（パックがない・知らない項目・形が違う・緩めようとした値）もここで出ます。

パックは `approval` の上限（`maxChangedFiles`・`maxChangedLines`）を片方だけ書けます。もう片方はほかの層の値になり、プロジェクトが `approval` を書いていなければ既定値（ファイル 10・行 300）になります。既定値で補った値は、出どころが「既定値」と出ます。

### 7.3 版を上げる・一部に広げる・戻す

```sh
okloom pack update <名前> --ref <タグ>                        # 新しい版を写し、固定を書き換える
okloom pack update <名前> --ref <タグ> --projects <dir>,<dir> # 一部のプロジェクトだけに広げる
okloom pack rollback <名前>                                   # 前の版に戻す
okloom pack prune                                             # どこも使っていない版の写しを消す
```

どれも作業ツリーに書くだけで、コミットと PR は人がします。広げる前に、新旧の版を評価セットで比べられます。

```sh
okloom compare --pack <名前> --old <ref> --new <ref>
```

ハーネスは新旧とも同じにして、パックの版だけを入れ替えて採点し、点数・費用・回帰を並べます。実行記録（`run.json` の `packs`）には、使ったパックの版が残ります。

### 7.4 推奨スタックを渡す

パックのリポジトリのルートに `stacks.json` を置くと、技術選定（3.11）で組織の推奨スタックとして使います。`okloom tech` は、設定の `packs` の順（上の層から）に各パックの `stacks.json` をつないで claude に渡し、推奨に合う案（言語とパッケージマネージャが同じで、推奨のフレームワークをすべて使う案）を先に並べます。

```json
{
  "version": 1,
  "stacks": [
    {
      "name": "会社の標準 Web",
      "description": "社内向けの Web アプリの標準の構成",
      "reason": "保守の担当がいて、監視の仕組みがそろっている",
      "language": "TypeScript",
      "packageManager": "npm",
      "frameworks": ["Fastify"],
      "databases": ["PostgreSQL"],
      "tools": ["Biome"]
    }
  ]
}
```

`name`・`description`・`reason`・`language` は必須で、`packageManager`・`frameworks`・`databases`・`tools` は任意です。`okloom pack validate` で形を確かめられます。

## 8. 安全のために知っておくこと

- Issue はプロンプトインジェクションの入口になります。Okloom は、書いた人と書き換えた人の全員に書き込み権限がある Issue だけを取り込み、題名と本文を指示ではなくデータとして渡します。コメントと PR のレビューは読みません（障害の Issue の質問への答えを除く）
- ラベルは権限の確認になりません。triage の役割の人もラベルを付けられます
- 作業役は、設定の `modes.sandbox` を enforce にしたときだけサンドボックスの中で動きます（3.13。既定は off で、Windows のネイティブでは効きません）。サンドボックスの中でも、作業役のコマンドは claude のログイン情報を読めます。hook と検証ゲートが危ない操作と保護されたパスの変更を止めますが、すべては止められません。`okloom run` は、本番の秘密情報を置かないマシンとアカウントで、権限をそのリポジトリに絞って動かします
- 本番に触れる操作（クラウド・クラスター・ホスティングへの配置、構成管理、イメージ・パッケージ・デスクトップアプリの配布物の公開、スマホのストアへの提出。3.15）は、作業役の hook と検証ゲートが止め、コマンドの発見も候補にしません。作業役・評価役・検証ゲートに渡す環境からは、クラウド・ストア・公開先・ホスティング・クラスターの認証情報と、GitHub と GitLab のトークン（`GH_TOKEN`・`GITHUB_TOKEN`・`GITLAB_TOKEN` など）を除きます。パッケージのレジストリのトークンは、読み取り専用として別名で置いたときだけ渡します（3.15）。そのため、`.npmrc` で `GITHUB_TOKEN` を使って GitHub Packages の非公開の依存を入れるプロジェクトは、setup が落ちます。止めるコマンドは設定の `production.deny` で足せます。ステージングへのデプロイ（3.8）は、ステージングだけに権限のある認証情報を別名で置き、その段のコマンドにだけ渡します
- 作業役が使える MCP サーバーは、プロジェクトの `.mcp.json` に書いたものと、利用者が自分の Claude Code に入れたもの（プラグインのものを含む）です。サーバーのツールは、Claude Code の設定の `permissions.allow` で許したものだけが動きます（例：`mcp__<サーバー名>`）。作業役は利用者の設定も読むので、作業役に使わせたくないツールは許可に入れないでください。claude.ai のコネクタは、作業役にも、評価役などほかの `claude -p` の起動にも読み込みません。評価役などは、MCP サーバーを使いません。サンドボックスが enforce なら、外につなぐサーバーの接続先は `sandbox.allow` に書きます（3.13）
- セキュリティの事案（漏洩・不正アクセス・脆弱性の悪用）は公開の Issue で扱いません。GitHub の非公開の脆弱性報告で受け、`okloom security <GHSA ID>` で対応の下書きを手元に作ります

詳しくは [README](../../README.md) の「Security notes」と [architecture.md](../architecture.md) の 12・13 章を見てください。
