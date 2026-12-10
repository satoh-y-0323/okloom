# 決定事項

設計判断を変えたときは、このファイルに日付と理由を追記します。

## 2026-12-10

| 項目 | 決定 | 理由 |
|---|---|---|
| 名前 | Okloom（オーケールーム）、略称 OKL | Omni（汎用）＋Kaizen（改善）＋Loom（自働化の織機）。2026-12-10 時点で、npm・PyPI・GitHub に同じ名前は見当たらなかった。英語圏でも読み方に迷わない |
| ライセンス | MIT | 個人 OSS として、誰でも使えるようにするため |
| 基盤 | Claude Code | 最初の実装先。hook、スキル、サブエージェント、worktree、プラグインをそのまま使える |
| 運転形態 | 無人運転 | チケットを投げて任せる使い方を前提にする |
| 対象 | 自分、チーム、他部署、他社。ウォーターフォールとアジャイルの両方 | 汎用性を重視するため。プロセスの違いはプロセスプロファイルで吸収する |
| ルールパックの配布 | Claude Code プラグイン＋ Git リポジトリ | バージョン管理と上書きの仕組みを Git に任せられる |
| 人への通知・承認の窓口 | GitHub / GitLab の Issue と PR | 状態を外部の正本に置き、判断の記録も公開の場に残すため |
| 最初の試行対象 | 自チームの小さな業務アプリ 1 つ | 運用と安全の①〜④を整えながら、小さく試すため |
| 構成の選び方 | 戦略セレクタがタスクごとに自動で選ぶ | 単一エージェントと分業にはそれぞれ長所と短所があり、固定しないほうがよいため |
| E2E テスト | 必須（省略不可） | 証拠のない変更は通さないため |
| 技術選定 | 人が決める関門にする（PoC の結果を証拠にし、ADR に記録する） | 後から変えにくい決定だから |
| 構成図の正本 | `docs/architecture.png` を正本とし、architecture.md の Mermaid 図は削除して本文を図に合わせる | 図が2つあると食い違いが生じていた（独自要素の色、障害対応の分岐）。図は1枚に絞り、文章は説明に専念させる |

## 2026-12-10（見直し）

| 項目 | 決定 | 理由 |
|---|---|---|
| 最初の実行環境 | 利用者の手元（ローカルの Claude Code）。GitHub Actions やクラウドは、後から差し込める導入先の一つとして扱う | OSS として誰が使うかわからない。最初に試すのは手元で、いきなり CI に入れる人は少ない |
| 既存実装との関係 | Akshay Pachaar の ai-software-factory（Claude Code プラグイン）は参考にとどめ、Okloom は別に作る。コードは流用しない | 単一アプリ向けのステーション分業が中心で、Okloom が目指す汎用性（アプリの種類ごとの対応、スタックパック、ルール変換、戦略セレクタ、Eval、障害対応）とは土台が違う。状態をリポジトリ内のファイルに置く点、マージをエージェントが判定する点も Okloom の方針と異なる |
| 状態の正本 | 既定は GitHub の Issue と PR。手元で動かす場合も同じ。GitLab は差し込み口で対応し、手元のファイルだけで動く「お試し」モードは後から足す | 作業の状態を外部の正本に置く原則を守り、人への確認もそのまま PR で行えるため |
| 検証の仕組みの追加 | ① プロパティベーステストと差分テストを、E2E と並ぶ力を入れるテストにする（8 章）② 差分をきっかけにする信頼性チェックリストを組織パックに置く（9 章）③ チェック・hook・ゲートは off → observe → enforce の順に入れ、コミットに検証方法を記録する（2 章）④ 見落としをルールにする条件を決める（10 章）⑤ 不安定なテストは逃げずに直すか、理由を書いて削除する（8 章） | X のポストを全文読み直し、Claude Code チームの検証の実践（Addy Osmani）と決定論の段階（poteto）が、設計の空いているところに当てはまったため |
| 実装言語 | TypeScript で統一する。hook も bash を挟まず `node` で直接動かす | Windows の Git Bash では改行コード（CRLF）、`jq` の有無、GNU と BSD のコマンドの差、起動の遅さが問題になる。ゲート判定や GitHub とのやり取りは JSON の処理が中心で、型で守って書ける。代わりに利用者には Node が必要になる |
| Node.js のバージョン | 開発は v26 系（Active LTS）の最新を使う。利用者に求める最低版は、2026-12-09 のセキュリティリリースで修正済みの v22.24.0・v24.24.0・v26.15.0 以上とし、`package.json` の `engines` に書く。サポート終了した系列は対象外。新しいセキュリティリリースが出たら最低版を上げ、この表に追記する | 2026-12-09 のセキュリティリリース（https://nodejs.org/en/blog/vulnerability/december-2026-security-releases）で、High 4 件を含む 17 件の脆弱性が修正された。Okloom は利用者の手元で無人で動き、Issue などの外部入力を扱うため、修正前の版で動かさない |
| 依存関係の脆弱性対応 | ① Okloom 自身：Dependabot で脆弱性の検知と修正 PR を自動化し、CI の `npm audit`・`pip-audit` で既知の脆弱性が残る変更を止める。修正 PR も check と E2E を通す。脆弱性の修正はすぐ取り込み、通常の更新は公開から数日待つ（cooldown）。依存は増やさず、追加するときは理由を PR に書く。GitHub Actions はコミット ID で固定する ② 利用者：最初のリリースまでに、修正版をすぐ出す手順、脆弱な版への `npm deprecate`、CLI 起動時の自己確認、SECURITY.md を用意する ③ 利用者のアプリ：Dependabot の通知を受信箱に入れ、版の更新と検証を無人で回す機能を、M2 の後の候補にする | AI を使った攻撃が増え、脆弱性の発見と修正版の公開が頻繁になっている。開発中は確認しながら作れるが、公開後に見つかった脆弱性で利用者が危険にならないよう、人の注意ではなく仕組みで守る。乗っ取られたパッケージの悪意ある新版を避けるため、通常の更新はすぐには取り込まない |
| 本体の配布の形 | 1 つの Git リポジトリから、Claude Code プラグイン（スキル、エージェント定義、hook と hook が呼ぶ判定スクリプト）と npm の CLI（ランナー）を出す。両者は同じソースから作り、同じバージョン番号にする | ランナーは Claude Code を起動する側なので、プラグインの中には置けない。ループを 1 つの対話セッションで回すと、無人で回しにくく、文脈が膨らみ、止まったときに状態を失いやすい。ルールパックの配布（プラグイン＋Git リポジトリ）は従来どおり |
| 進め方 | ロードマップ（docs/roadmap.md）は、構成図の部品ごとではなく「通して動き、E2E で確かめられる状態」で区切る。細かいタスクは GitHub の Issue にする | 各段階で証拠をもって判断するため。最小のループができたら、Okloom 自身の Issue を Okloom に処理させられる |
| エージェントの起動方法 | ランナーは利用者の Claude Code を `claude -p`（headless）で起動し、結果を `--output-format json` で受け取る | Agent SDK は、第三者の製品では claude.ai のログインを使えず API キーが必要と公式に書かれている（https://code.claude.com/docs/en/agent-sdk/overview）。`claude -p` なら利用者は自分のプランのまま使え、プラグイン・スキル・hook もそのまま効く |
| 最初のサンプルアプリ | TypeScript の小さな Web アプリ（Playwright の E2E）と、Python の小さな CLI・バッチ（ゴールデンテスト）を Okloom のリポジトリ内に置き、ハーネス自身の評価に使う | 言語も E2E の種類も違うので、スタックの自動検出と汎用性を最初から確かめられる |
| 最初の試行対象（上の決定を置き換え） | 特定のアプリに固定しない。アプリの種類（Web、デスクトップ、スマホ、CLI・バッチ、クラウドのジョブ・サービス、API）ごとに、立ち上げフェーズと verify の組み合わせで対応する | 汎用ハーネスとして、利用者のアプリに合わせて導入できることが目的だから |
| Issue と PR のテンプレート | Issue は Issue Forms（YAML、`.github/ISSUE_TEMPLATE/task.yml`）で「ゴール・理由・完了条件・この Issue の中で決めること・前提・参考」の欄を持たせる。ランナーは見出しの名前で欄を取り出し、見出しの深さ（Forms が出す `###` と手書きの `##`）は区別しない。PR は Markdown のテンプレートで、関連 Issue・何で検証したか（証拠）・追加した依存とその理由の欄を持たせる | M1 でランナーが Issue を機械的に読み取る。Issue Forms は欄の名前がテンプレート側で固定され、必須の欄を空のまま出せないので、Markdown のテンプレートより見出しが崩れにくい。ただし API や `gh issue create` で作った Issue はフォームを通らないため、見出しの深さには頼らない。PR は本文を書き手が自由に足すので、Markdown のほうが合う |

## 2026-12-10（M0 #1 開発環境）

| 項目 | 決定 | 理由 |
|---|---|---|
| リポジトリの構成 | npm workspaces で `packages/*`（まず `packages/cli`）を管理する。プラグインは `plugin/`、サンプルアプリは `examples/` に置き、サンプルアプリは workspaces に入れない | サンプルアプリは利用者のリポジトリの代わりなので、独立したプロジェクトのまま扱い、スタックの自動検出などを現実に近い形で試す |
| lint とフォーマッター | Biome 1 つにする。Markdown は整形の対象外 | ESLint＋Prettier より依存が少ない（依存関係の脆弱性対応の方針）。Markdown の表を整形すると日本語の長い行で差分が大きくなり、読みにくくなるため |
| テストランナー | Node.js 組み込みの `node:test` を使い、`.ts` を Node の型の除去でそのまま実行する | 追加の依存がいらない。最低版の Node（v22.24.0 以上）は型の除去に対応している。npm に公開するコードは、node_modules 内では型の除去が効かないため、ビルドして JavaScript にする（#2） |
| TypeScript の設定 | strict に加え `noUncheckedIndexedAccess`・`exactOptionalPropertyTypes`・`erasableSyntaxOnly` などを有効にする。`@types/node` は最低版に合わせて v22 系にする | 型で検出できる誤りを増やす。新しい Node にしかない API を誤って使わないようにする |
| npm の設定 | `.npmrc` で `engine-strict=true`（対象外の Node では開発用の install が失敗する）と `save-exact=true`（依存の版を固定する）にする | 脆弱性が修正された Node で開発し、依存の版が知らないうちに変わらないようにする |

## 2026-12-10（M0 #2 CLI）

| 項目 | 決定 | 理由 |
|---|---|---|
| 対象の Node.js の正本 | 系列ごとの最低版は `packages/cli/src/node-version.ts` の一覧を正本にする。`package.json`（ルートと CLI）の `engines` はこの一覧から作る値と一致することをテストで確かめる。新しいセキュリティリリースが出たら、この一覧を上げる | 同じ値を複数の場所に手で書くと、上げ忘れが起きる。食い違いを決定論で検出する |
| 対象外の Node.js での動き | CLI は起動の最初に版を確かめ、対象外なら理由と上げ方を示して終了コード 1 で止まる。最新の系列より新しい系列（v27 など）は動かしてよい扱い、最低版より古い系列と奇数の系列（v23・v25）は止める | `engines` は npm の警告にとどまり、実行は止められない。新しい系列まで止めると、利用者が Node を更新したときに Okloom が使えなくなる |
| CLI の E2E | ビルドした CLI を実際に起動する。古い Node.js は `--import` で `process.version` を差し替えて再現する。公開と同じ tarball を `npm pack` で作り、一時ディレクトリに入れて `npx` で起動するところまで確かめる。npm は `npm_execpath` を使って Node から直接呼ぶ | 利用者が実際に入れて動かす経路を、そのまま確かめるため。shell を通すと Windows で引数の扱いが変わり、Node の非推奨の警告も出る |

## 2026-12-10（M0 #6 CI）

| 項目 | 決定 | 理由 |
|---|---|---|
| CI の実行タイミング | GitHub Actions（`.github/workflows/ci.yml`）で、PR と main への push のたびに `npm ci` → `npm run check` を回す。同じ PR に新しい push が来たら、古い実行は取り消す | 人への確認と承認は PR で行うので、PR 上でチェックの結果が見えれば判断の証拠になる。main への push でも回し、マージ後の状態を確かめる |
| Node.js の matrix | Ubuntu で 22.24.0・24.24.0（最低版をそのまま）と 26.x（開発で使う系列の最新。`check-latest` で毎回最新を取る）の 3 つ | 最低版で動くことと、開発で使う版で動くことの両方を確かめる。最低版（`packages/cli/src/node-version.ts`）を上げたら、この matrix も同じ変更で上げる |
| Windows で回すか | Windows は 26.x の 1 つだけ回す | 開発機が Windows で、利用者の手元でも Windows で動く前提にしている（実装言語を TypeScript にした理由が Windows 対応）。改行コードやパスの違いは OS で決まり、Node の版にはあまり左右されないので、全版を回すほどの意味はない。Windows のランナーは起動とインストールが遅いので、1 つに絞って待ち時間を抑える |
| Actions の固定と権限 | `actions/checkout`・`actions/setup-node` はタグではなくコミット ID（フル SHA）で固定し、横に版をコメントで書く。SHA は公式リポジトリのタグから `gh api` で取って確かめる。`permissions: contents: read` だけにし、checkout は `persist-credentials: false` で認証情報を残さない。npm のキャッシュは使わない | 依存関係の脆弱性対応の方針。タグは付け替えられるが SHA は変わらない。CI はコードを読むだけなので書き込み権限はいらない。依存が少なく `npm ci` は速いので、キャッシュの汚染を気にする仕組みを増やさない |
| サンプルアプリのジョブ | `examples/web-ts/`（#4）・`examples/cli-py/`（#5）の check と E2E は、それぞれがマージされた後に別のジョブとして足す | サンプルアプリは独立したプロジェクトなので、ルートの `npm run check` には入れず、ジョブも分ける |

## 2026-12-10（M0 #3 プラグイン）

| 項目 | 決定 | 理由 |
|---|---|---|
| プラグインの置き場所と登録 | リポジトリのルートに `.claude-plugin/marketplace.json`（マーケットプレイス名 `okloom`）を置き、`plugin/` のプラグイン `okloom` を相対パスで載せる。利用者は `claude plugin marketplace add satoh-y-0323/okloom` → `claude plugin install okloom@okloom` で入れる | リポジトリ 1 つで CLI とプラグインを出す方針（本体の配布の形）のまま、追加の配布先を持たずに済む。プラグインをサブディレクトリに置くと、取り込まれるのがプラグインの中身だけになり、CLI やサンプルアプリのファイルが利用者の手元に入らない |
| 版番号の置き場所 | 版は `packages/cli/package.json` と `plugin/.claude-plugin/plugin.json` の 2 か所に書き、`marketplace.json` の項目には書かない。食い違いは `scripts/check-versions.ts` が `npm run check` の中で検出する | Claude Code は `plugin.json` の version を優先し、書いた版で利用者を固定する。書く場所を減らすほど上げ忘れが減る。2 か所は配布の仕組み上どちらも必要なので、そろえるのは人の注意ではなくチェックに任せる |
| hook が呼ぶ判定処理の置き場所 | 判定処理は TypeScript のまま `plugin/` の中に置き、hook から `node` で直接動かす（ビルドしない）。書き方は「型を消すだけで動く」TypeScript に限り、Node の組み込みモジュールだけを使い、npm の依存を持たせない。型チェックと `node:test` のテストは `npm run check` に含める。CLI とコードを共有しない前提で始め、共有が要るとわかった時点で決め直す | プラグインは Git からそのまま取り込まれ、install の時にビルドも `npm install` も走らない。Node は node_modules の外にある `.ts` の型を取り除いてそのまま実行できるので（利用者に求める最低版の v22.24.0 以上では既定で有効）、ビルド済み JS をコミットして元の `.ts` との食い違いを見張る必要がない。npm の CLI を呼ぶ形は、CLI が入っていない環境や版が違う環境で hook が動かなくなり、`npx` の取得で hook が遅くなる。依存を持たせないのは、install 時に入れる手段がなく、依存を減らす方針（依存関係の脆弱性対応）にも合うため。最初の hook を作る M1 で、Git から入れたプラグインで実際に動くことを E2E で確かめる |

## 2026-12-10（M0 #4 Web サンプル）

| 項目 | 決定 | 理由 |
|---|---|---|
| Web サンプルの構成 | `examples/web-ts/` に、Node 標準の `node:http` で動くタスク一覧を置く。HTML はサーバー側で組み立て、操作はフォームの POST で行う。データはメモリ上に持つ。Web フレームワークとバンドラーは使わない | 依存を増やさない方針に合わせ、実行時の依存を 0 にする。評価に必要なのは「型・lint・テスト・E2E・スクリーンショットが揃った、ありふれた TypeScript の Web アプリ」で、フレームワークの有無は問わない。機能を足すときにフレームワークが必要になれば、それも Okloom に渡す Issue の候補になる |
| Web サンプルの開発用の依存 | ルートと同じ版の TypeScript・`@types/node`・Biome に、`@playwright/test` 1.65.2 を足す。Playwright のブラウザは `npm run e2e:install` で Chromium だけを入れる | E2E（Playwright）はこの Issue の完了条件。ブラウザは利用者のアプリでも同じ手順になるので、install の手順を別のコマンドにして見えるようにする |
| E2E とスクリーンショットの分け方 | Playwright の 1 つの設定に `e2e` と `screenshot` の 2 つのプロジェクトを置き、`npm run e2e` と `npm run screenshot` で別々に実行する。どちらも実行ごとに新しいサーバーを起動する | スクリーンショットは決まったデータで撮りたいので、E2E が作ったタスクが混ざらないよう、実行を分けて毎回空のサーバーから始める |

## 2026-12-10（M0 #5 Python サンプル）

| 項目 | 決定 | 理由 |
|---|---|---|
| Python の版 | `examples/cli-py/` は Python 3.14 系で作り、最低版を 2026-12-08 のリリースで修正済みの 3.14.11 にする（`requires-python = ">=3.14.11"`、`.python-version` は `3.14.11`）。新しいセキュリティ修正が出たら最低版を上げ、この表に追記する | 2026-12-10 時点でバグ修正が続く系列は 3.14 と 3.15。3.15 は出てから 2 か月で、道具の対応が追いついていないことがある。3.14.11 は libexpat・tarfile・`http.cookies` などの脆弱性の修正を含み、3.11〜3.13 の最新（2026-10-25）にはまだ入っていない |
| パッケージ管理 | uv（0.13.13 以上）。依存は `uv.lock` で固定し、`uv sync --locked` で入れる。ビルドバックエンドは `uv_build`（版を固定） | 1 つの道具で Python の版の用意・仮想環境・ロックファイル・コマンドの実行ができ、Windows と Linux で同じコマンドになる。ロックファイルがあるので、後で `pip-audit`（#8）に渡す依存の一覧も決まる |
| lint とフォーマッター | ruff 1 つにする。日本語の全角の括弧やコロンを誤りとする RUF001〜003 は外す | flake8・isort・black を 1 つで置き換えられ、依存が少ない。Okloom 本体で Biome を 1 つにしたのと同じ考え |
| 型チェック | mypy を strict で、`src` と `tests` の両方にかける | 利用者のリポジトリでもっともよく使われている型チェッカーで、ありふれた構成に近づけるため。pyright は Node.js で動く別の配布物になり、Python のロックファイルで版を固定しにくい |
| テスト | pytest。単体テストは `tests/unit`、E2E（ゴールデンテスト）は `tests/e2e` に分け、どちらも `uv run pytest <場所>` で動かす | Python でもっとも広く使われ、利用者のリポジトリの代わりとして自然。E2E を同じ道具で書くと、Windows と Linux で同じコマンドのまま、終了コード・標準出力・出力ファイルを比べられる |
| E2E のやり方 | `uv sync` で入った `csvsum` コマンドを一時ディレクトリで起動し、期待値のファイル（`tests/e2e/golden/`）と比べる。期待値は環境変数で作り直せるようにする。出力は OS によらず UTF-8 と LF にそろえる | 利用者が実際に動かす経路をそのまま確かめるため。改行コードや文字コードを OS ごとに変えると、同じ期待値で Windows と Linux の両方を確かめられない |

開発用の依存（2026-12-10 時点で PyPI に既知の脆弱性の登録がなく、公開から数日以上たった版）：ruff 0.17.6、mypy 2.4.1、pytest 9.2.0 と、その推移的依存。実行時の依存はない。

## 2026-12-10（M0 #6 CI、サンプルアプリ）

| 項目 | 決定 | 理由 |
|---|---|---|
| サンプルアプリのジョブ | `ci.yml` に `example-web-ts`・`example-cli-py` の 2 つのジョブを足す。各サンプルのディレクトリで、README のコマンドどおりに依存を入れ、check と E2E を回す（web-ts：`npm ci` → `npm run check` → Playwright の Chromium を入れて `npm run e2e`。cli-py：`uv sync --locked` → ruff・ruff format の確認・mypy・単体テスト → `pytest tests/e2e`）。変更のあった場所に関係なく、PR ごとに毎回回す | M0 の完了条件「サンプルアプリ 2 つが check と E2E を持ち、どちらも通る」を PR 上の証拠にする。Okloom 本体の変更（プラグインやランナー）がサンプルでの動きに効くので、パスで絞らない |
| サンプルの OS と版 | どちらも Ubuntu の 1 つだけにする。web-ts は Node 26.x、cli-py は `.python-version` の Python 3.14.11 | サンプルは利用者のアプリの代わりで、複数の版や OS への対応を売りにするものではない。Okloom 自身の Windows 対応はルートのジョブで確かめている。開発機（Windows）では各サンプルを作ったときに手元で確かめていて、cli-py は Linux で未確認だったので、Ubuntu で回す意味がある |
| cli-py の Python の入れ方 | Python は `actions/setup-python` で `.python-version` の版を入れ、uv（0.13.13 に固定）はそれを使う。`UV_PYTHON_DOWNLOADS=never` で uv にダウンロードさせない | uv 0.13.13 の配布一覧には Linux 用の 3.14.11 がまだない（3.14.10 まで）。setup-python の配布（actions/python-versions）には 3.14.11 がある。uv の版を固定するのは、ルートの依存と同じく知らないうちに変わらないようにするため |
| 追加した Actions | `actions/setup-python`（v7.1.0）・`astral-sh/setup-uv`（v10.4.2）。どちらもフル SHA で固定し、キャッシュは使わない | ルートのジョブと同じ方針（依存関係の脆弱性対応） |

## 2026-12-10（M0 #8 依存関係の脆弱性対応）

| 項目 | 決定 | 理由 |
|---|---|---|
| Dependabot の対象 | `.github/dependabot.yml` で、npm（ルートと `examples/web-ts`）、uv（`examples/cli-py`）、GitHub Actions を毎週見る。リポジトリの設定で Dependabot alerts と security updates を有効にする | 脆弱性の修正 PR（security updates）は設定ファイルの schedule と cooldown を受けず、検知したらすぐ作られる。Actions もコミット ID で固定しているので、更新は Dependabot に任せる。`examples/cli-py` は `uv.lock` で固定しているので、pip ではなく uv のエコシステムで見る |
| cooldown | 通常の版の更新（version updates）は `cooldown.default-days: 7` で、公開から 7 日待って PR にする。minor と patch は 1 つの PR にまとめる | 乗っ取られたパッケージの悪意ある新版は、公開から数日のうちに見つかって取り下げられることが多い。脆弱性の修正は cooldown を受けないので、待つのは通常の更新だけになる。まとめるのは PR の数を減らして見落としを防ぐため |
| 監査のワークフロー | `.github/workflows/audit.yml` を `ci.yml` と分けて置き、PR・main への push に加えて毎日（cron）と手動で回す。`npm audit --audit-level=low` と `uv audit --locked` で、既知の脆弱性が 1 件でもあれば失敗する。開発用の依存も対象にする | 変更がなくても、新しく公表された脆弱性に main で気づけるようにする。毎日回すのは監査だけにし、時間のかかる check と E2E は回さない。開発用の依存も CI や開発機で動くので、区別しない |
| Python の監査の道具 | Issue では `pip-audit` の予定だったが、`uv audit`（uv 0.13.13 の組み込み、OSV を引く）に変える。実験的な機能なので `--preview-features audit-command` を付け、uv の版は固定のまま。動きが変わったら Dependabot の uv の更新 PR で気づける | `pip-audit` を CI で動かすには、それ自体と版の固定されていない推移的依存（10 個以上）を毎回入れることになり、依存を増やさない方針に反する。`uv audit` は追加の依存がなく、`uv.lock` をそのまま読める。既知の脆弱性がある版（requests 2.25.0）を入れたプロジェクトで、終了コード 1 になることを確かめた |
| `@types/node` のメジャー更新 | Dependabot の npm の更新から、`@types/node` のメジャー更新だけを外す（`ignore`）。最低版の系列（v22）を上げるときに、人が合わせて上げる | 型は利用者に求める最低版の Node 22 に合わせている。v26 の型にすると、Node 22 にない API を使っても型チェックで気づけない。Dependabot が最初に作った更新 PR（#18・#19）で気づいた |
| Dependabot の PR の検証 | 特別な扱いはせず、ほかの PR と同じく `ci.yml`（check・E2E）と `audit.yml` を通す。自動マージはまだしない | 依存の更新も、動作を変えうる変更であることは同じ。自動マージは M2 の承認判定ができてから決める |

## 2026-12-10（M1 #20 設定）

| 項目 | 決定 | 理由 |
|---|---|---|
| 置き場所と形式 | プロジェクトのディレクトリの `.okloom/config.json`。JSON にする。項目は `version`（いまは 1）・`setup`（依存のインストールなど、任意）・`check.commands`・`e2e.commands`・`e2e.evidence`（証拠の置き場所）・`protectedPaths`（任意）・`issueLabels`（すべてが付いた Issue を拾う）・`maxFailures`（任意、既定 3）。コマンドは文字列で書き、プロジェクトのディレクトリで順に動かす（shell を通す）。パスはプロジェクトのディレクトリからの相対で `/` 区切り、`/` で終わるものはディレクトリ、それ以外は 1 つのファイル。`.okloom/` は書かなくても常に保護する | YAML は Node の組み込みで読めず、依存を増やすことになる。JSON なら hook も CLI も `JSON.parse` だけで読める。`.okloom/` というディレクトリにしておくと、設定ファイル自身をまとめて保護でき、後で増える設定も同じ場所に置ける。コマンドを文字列にするのは、README に書くコマンドをそのまま写せて、Windows で `npm`（`npm.cmd`）を呼ぶにも shell が要るため。glob にしないのは、組み込みの `path.matchesGlob` が最低版の Node 22 でまだ実験的で、パスとディレクトリの 2 種類で足りるため |
| スキーマ（型と検証） | 型と検証は自前の TypeScript（`validateConfig`）で書き、JSON Schema のファイルや検証ライブラリは使わない。知らない項目は書き間違いとして止める。不正な点はすべて、項目の場所と理由を並べて `ConfigError` で止める | 依存を増やさない。hook は依存を持てない（M0 #3）。書き間違えた項目を黙って無視すると、保護したつもりのパスが保護されない |
| 読む場所 | ランナー・検証ゲート・hook は、設定を作業の worktree のファイルではなく、ベースブランチのコミットから `git show <ref>:<path>` で読む（`readConfigAtRef`）。ref にはブランチ名ではなく、作業を始めるときに確定したコミット ID を渡す | git のオブジェクトは worktree 間で共有されるので、作業役が作業中のファイルを書き換えても、自分のブランチにコミットしても結果は変わらない。ブランチ名だと、作業役が `git update-ref` でベースブランチを動かせてしまう（テストで確かめた）。hook にコミット ID をどう渡すか（環境変数など）は、ランナーと hook の Issue（#22・#26）で決める |
| モノレポ内のサンプルの指し方 | 「プロジェクト」は、リポジトリのルートからのディレクトリ（ルートなら `.`）で指す。設定はそのディレクトリの `.okloom/config.json`。`examples/web-ts` と `examples/cli-py` はそれぞれ 1 つのプロジェクトで、Issue のラベル（`example:web-ts`・`example:cli-py`）で取り込む Issue を分ける | 利用者のリポジトリでもモノレポはよくあるので、サンプル専用の仕組みにしない。同じリポジトリの Issue を複数のプロジェクトで分けるには、ラベルがいちばん単純 |
| CLI とプラグインでの共有 | 設定の型・検証・読み込みは、依存も相対 import も持たない 1 ファイルにし、正本を `plugin/lib/config.ts`、同じ内容の写しを `packages/cli/src/config.ts` に置く。食い違いは `scripts/shared-files.test.ts` が `npm run check` の中で検出する。M0 #3 の「CLI とコードを共有しない前提」は、この形で共有するように決め直す | ランナー（CLI）と hook（プラグイン）が同じ規則で読まないと、片方だけ通る設定ができてしまう。プラグインは install 時にビルドできず、npm の CLI には `plugin/` が入らないので、1 か所から import はできない。ビルド時に写す形は、型チェックがビルドより先に走るので新しい clone で失敗する。コミットした写しとテストなら、どちらも単体で動き、食い違いは決定論で止まる |
| サンプルの設定 | web-ts：setup は `npm ci`・`npm run e2e:install`、check は `npm run check`、E2E は `npm run e2e`・`npm run screenshot`、証拠は `screenshots/`・`test-results/`、保護は `e2e/`・Playwright と TypeScript と Biome の設定・`package.json`・lock ファイル。cli-py：setup は `uv sync --locked`、check は README の 4 つ、E2E は `pytest tests/e2e --junitxml=e2e-results/junit.xml`、証拠は `e2e-results/`、保護は `tests/e2e/`（期待値を含む）・`pyproject.toml`・`uv.lock`・`.python-version`。どちらも Issue のラベルは `okloom` と `example:<名前>`、不合格の上限は 3 | E2E は仕様テストなので作業役に書き換えさせない（8 章）。lint・型・テストの設定と依存の定義を書き換えられると、チェックを緩めて通せてしまう。保護の範囲は M1 の hook（#26）で実際に止めながら見直す |

## 2026-12-10（M1 #21 claude の起動）

| 項目 | 決定 | 理由 |
|---|---|---|
| 起動部分の置き場所と形 | `packages/cli/src/claude.ts` の `runClaude()` に集め、作業役（#22）と評価役（#24）はここだけを通す。作業ディレクトリ・プロンプト・許可するツール（`--allowedTools`）・エージェント定義（`--agent`）・時間の上限を受け取り、`claude -p --output-format json` を 1 回起動する。権限モードと費用の上限（`--max-budget-usd`）も渡せる。結果は、成功なら `ok: true` と最後の応答・コスト・セッション ID など、失敗なら `ok: false` と失敗の種類・人が読む理由を返し、例外は投げない | 起動の仕方と失敗の扱いを 1 か所にまとめ、呼ぶ側は種類で分岐して Issue へのコメントなどにそのまま理由を使える |
| プロンプトの渡し方 | 引数ではなく標準入力で渡す | Windows のコマンドラインの長さの上限（約 32K 文字）と、OS ごとのクォートの違いを避ける。Issue の本文を含むプロンプトは長くなりうる |
| 失敗の種類 | `not_found`（`claude --version` が起動できない）、`not_logged_in`（結果の `api_error` が `no_credential` か `authentication_failed`、または HTTP 401）、`timeout`、`crashed`（結果の JSON を返さずに 0 以外で終了）、`invalid_output`（終了コード 0 だが JSON を読めない）、`error`（claude が `is_error` を返した。ターン数・費用の上限など） | 未ログインの判定は、本物の claude 2.1.341 を空の設定ディレクトリで起動して確かめた出力（`is_error: true`、`api_error: "no_credential"`、終了コード 1。API は呼ばれない）に合わせた。結果の文言ではなく値で判定する |
| 時間切れの止め方 | 上限を超えたら、Linux・macOS はプロセスグループに SIGTERM、5 秒後に SIGKILL を送る。Windows は `taskkill /T /F` で子孫ごと止める | claude が起動したコマンドまで止めないと、時間切れの後も動き続ける。claude は SIGTERM で実行中のコマンドを止めてから終了する（公式ドキュメント） |
| 起動するコマンドの差し替え | `command` の指定、環境変数 `OKLOOM_CLAUDE`、`claude` の順に決める。`.js`・`.ts` などで終わるパスは、いま動いている Node.js で起動する | テストでは偽の claude を、設定ファイルを書かずに差し替えたい。Node のスクリプトを直接起動すると、Windows で `.cmd` の shim を通さずに済む。Windows で npm から入れた claude（`claude.cmd`）は起動できないので、公式のネイティブ版（`claude.exe`）を前提にし、見つからないときの理由に `OKLOOM_CLAUDE` を案内する |
| 偽の claude | `packages/cli/src/testing/fake-claude.ts`。台本は JSON で、環境変数 `OKLOOM_FAKE_CLAUDE_SCRIPT` で渡す。起動のたびに `runs` を先頭から 1 つずつ使い、1 つの run で「期待する引数とプロンプト（`expect`）」「書くファイル・消すファイル」「作業ディレクトリで実行するコマンド（git のコミットなど）」「待つ時間」「返す JSON（応答・subtype・コスト・`api_error`・終了コード、または壊れた出力そのもの）」を指定する。呼び出しは台本の隣の `<台本>.calls.jsonl` に 1 行ずつ残し、何回目かもこの行数で決める。ビルドの対象から外し、公開する tarball に入れない | ランナーの E2E を、認証情報のない CI でも決定論的に回すため。作業役と評価役のやり直し（#25）のように、1 回の実行で何度も起動する流れも台本の順番で書ける。呼び出しの記録で、ランナーが渡した引数やプロンプトをテストが確かめられる |
| 実行記録 | 1 回の起動につき 1 つの JSON を、呼ぶ側が指定したパス（`recordFile`）に書く。中身は、開始・終了の時刻、作業ディレクトリ、コマンドと引数、`claude --version` の出力、時間の上限、プロンプト、終了コードとシグナル、結果の種類と理由、claude が返した JSON 全体、標準エラーの末尾。実際の置き場所はランナー（#22）で決める。条件は、作業役の worktree の外で、git の管理に入らず、作業役から書き換えられないこと。`.okloom/` はプロジェクトの設定の置き場所（M1 #20。ベースブランチのコミットから読み、常に保護する）なので、実行記録は置かない | M2 で予算・監査・Eval に広げる前提の最小の形。claude が返した JSON をそのまま残せば、使用量の内訳など、いま使わない値も後から読める。作業役のコミットに混ざったり、作業役に書き換えられたりすると、記録として使えない。設定と記録を同じディレクトリに置くと、コミットする設定とコミットしない記録が混ざる |
| 本物の claude での確認 | CI では本物を呼ばない。手元で 1 回だけ、ビルドした `runClaude()` から小さなプロンプトで起動し、結果を受け取れることを確かめた（2026-12-10、claude 2.1.341、Windows） | 本物はコストがかかり、結果も毎回変わる。本物での通し試験は #28 にまとめる |

## 2026-12-10（M1 #26 Stop hook）

| 項目 | 決定 | 理由 |
|---|---|---|
| 作業役の見分け方 | ランナー（#22）は作業役を起動するとき、環境変数 `OKLOOM_RUN_ID`（実行の ID）・`OKLOOM_BASE_COMMIT`（ベースのコミット ID）・`OKLOOM_PROJECT_DIR`（リポジトリのルートから見たプロジェクトのディレクトリ。既定は `.`）を渡す。hook は `OKLOOM_RUN_ID` があるときだけ動き、ないときは何も出力せずに終わる。設定は `OKLOOM_BASE_COMMIT` から `readConfigAtRef` で読む。PreToolUse hook（#27）も同じ見分け方を使う | プラグインはユーザー単位で入るので、利用者がふだん使う Claude Code でも hook が起動する。hook のプロセスは claude の環境変数を受け継ぐ（公式ドキュメント）ので、ランナーが起動するときに付けた値だけで見分けられ、設定ファイルも要らない |
| 判定の中身 | `git status --porcelain --untracked-files=all` がリポジトリ全体で空であること、設定の `check.commands` をプロジェクトのディレクトリで順に動かしてすべて通ることの 2 つ。満たしていなければ `{"decision":"block","reason":...}` を返し、理由に未コミットのファイル（30 件まで）と、失敗したコマンド・終了コード・出力の末尾（4000 文字）を書く。両方を 1 回で調べて、まとめて返す。E2E と setup は動かさない | 止める回数に上限があるので、1 回で直すべきことをすべて伝える。E2E は時間がかかり、検証ゲート（#23）が必ず動かす。Stop hook は終わる前に安く気づかせるためのもの |
| 回数の数え方 | 実行（`OKLOOM_RUN_ID`）とセッション（入力の `session_id`）の組ごとに、止めた回数を数える。通しても数え直さない。上限は 2 回（`DEFAULT_MAX_BLOCKS`）で、3 回目以降は条件を満たしていなくても通し、`systemMessage` で知らせる。上限は設定に入れない | architecture.md 2 章の「2 回止めたら 3 回目は通す」に合わせる。Claude Code の `stop_hook_active` は連続した続行しか表さず、ツールを呼ぶと数え直されるので、同じセッションの合計には使えない。設定の項目を増やすと CLI の写しと検証も変わるので、要るとわかってから足す |
| 回数と記録の置き場所 | リポジトリの git の共通ディレクトリ（`git rev-parse --git-common-dir`。worktree をまたいで 1 つ）の下の `okloom/runs/<OKLOOM_RUN_ID>/`。回数は `stop-hook.json`、判定は毎回 `stop-hook.jsonl` に 1 行ずつ（時刻・セッション・`block`/`pass`/`over_limit`/`error`・回数・理由）追記する。上限を超えて通したときの理由はここに残り、ランナーが読んで Issue や PR に載せられる | 作業役の worktree の外で git の管理に入らないので、作業役のコミットに混ざらず、`git reset` や `git clean` でも消えない。ファイルの道具は作業ディレクトリの中に向くので、作業役から書き換えにくい（Bash では書けるが、PreToolUse hook（#27）で守れる）。`${CLAUDE_PLUGIN_DATA}` はランナーから場所がわからず、`.okloom/` は設定の置き場所（M1 #20）で作業役の worktree の中にある。architecture.md の「理由をコミットに残させる」は、通した後の作業役には書かせられないので、記録に残す形に改めた |
| 判定できないとき | 環境変数・入力・設定・git のどれかが読めず判定できないときは、止めずに通し、`systemMessage` と記録（`error`）に理由を残す | 原因は作業役には直せない（設定はベースのコミットから読む）ので、止めても上限まで空回りするだけ。チェックの漏れは検証ゲートが拾う |
| hook の書き方 | `plugin/hooks/hooks.json` に Stop hook を 1 つ置き、exec form（`"command": "node"`、`"args": ["${CLAUDE_PLUGIN_ROOT}/hooks/stop.ts"]`）で起動する。`timeout` は 1800 秒。入口の `plugin/hooks/stop.ts` は標準入力を読んで判定処理（`plugin/lib/stop-hook.ts`）に渡すだけにする。いきなり enforce で入れ、observe は通らない | exec form は shell を通さないので、Windows で Git Bash の有無やパスの空白・クォートに左右されない（公式ドキュメント）。check のコマンドを動かすので既定の 600 秒では足りないことがある。止める回数に上限があり、作業役にしか効かないので、誤検知でも失うのは数ターンで済む |
| 確かめ方 | CI では本物の claude を呼ばない。判定処理のテスト（一時的な git リポジトリと worktree）に加え、`plugin/` だけをリポジトリの外に写し、`hooks.json` に書いた通りに起動して、Claude Code と同じ形の入力を標準入力で渡す E2E を `npm run check` で回す。手元で 1 回、プラグインを `claude plugin marketplace add`（手元のパス）→ `claude plugin install --scope local` で入れ、本物の claude（2.1.341、Windows）を `claude -p` で起動して、未コミットで止める・止めた後にコミットして通る・2 回止めたら 3 回目は通して記録する・`OKLOOM_RUN_ID` がなければ何もしない、を確かめた（2026-12-10） | 本物はコストがかかり、結果も毎回変わる。Git から入れたプラグインはリポジトリの外に置かれ、ビルドも `npm install` もされないので、写した場所から node で起動できることを CI で確かめる |

## 未決（次に決めること）

- 戦略セレクタの判定ロジックを、最初はルールベースで作るか（ロードマップの M5 で決める）
- 評価セットの中身（サンプルアプリは決定済み。どの Issue を事例にするかは M4 で決める）
- 構成図（architecture.png）に、上の「検証の仕組みの追加」を描き足すか（いまは architecture.md の本文だけにある）
