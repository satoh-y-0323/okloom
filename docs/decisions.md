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

## 2026-12-10（M1 #22 okloom run）

| 項目 | 決定 | 理由 |
|---|---|---|
| GitHub の操作 | REST API を直接呼ばず、利用者の `gh`（GitHub CLI）を呼ぶ（`packages/cli/src/github.ts`）。認証は gh に任せ、Okloom はトークンを持たない。本文は標準入力（`--body-file -`）で渡す。対象のリポジトリは gh がいまのリポジトリの remote から決め、`okloom run --repo` で指定もできる。起動するコマンドは環境変数 `OKLOOM_GH`、なければ `gh`。`.js`・`.ts` で終わるパスは Node.js で起動する | 依存を増やさずに済み、トークンの保管・GitHub Enterprise のホスト・認証の更新を gh に任せられる。`fetch` で REST を呼ぶと、トークンの受け渡しとページ送りを自前で持つことになる。差し替えの仕組みは claude（M1 #21）と同じにした |
| テストでの GitHub | 偽の gh（`packages/cli/src/testing/fake-gh.ts`）。Issue とラベルの状態を JSON ファイル（`OKLOOM_FAKE_GH_STATE`）に置き、Okloom が使う 4 つのコマンド（`issue list`・`issue edit`・`issue comment`・`label create`）だけを、本物と同じ形の出力で実行する。それ以外のコマンドは終了コード 2 で止める。ビルドの対象から外す | 本物のリポジトリに触れずに、E2E でラベルとコメントの変化まで確かめる。想定外の gh の呼び出しにテストが気づける。出力の形は本物の gh 2.89.0 の `--json` で確かめた |
| 状態を表すラベル | `okloom:in-progress`（取り込み中）と `okloom:needs-human`（人に回した）。どちらかが付いた Issue は拾わない。無ければ `gh label create --force` で作る。見出しの足りない Issue と、作業役が失敗を返した Issue には、理由をコメントして `okloom:needs-human` を付ける。人がラベルを外すと、次の実行でまた拾う | 状態の正本を GitHub に置き、人がラベルを見て・外すだけで扱えるようにする。人に回すラベルは、3 回不合格のとき（#25）にも同じものを使う。取り込みの判定は 1 つのランナーが順に動かす前提で、複数のランナーが同時に同じ Issue を拾う競合は M1 では扱わない |
| 選ぶ Issue | 設定の `issueLabels` がすべて付いた、開いている Issue のうち、番号のいちばん小さいもの。見出しの足りない Issue は人に回して、次の候補を見る | 古いものから順に片付く。決定論で、テストしやすい |
| Issue の読み取り | 本文を「タスク」テンプレートの見出し（ゴール・理由・完了条件・この Issue の中で決めること・前提・参考）で分ける。見出しの深さ（`##`・`###`）は問わず、知らない見出しやコードブロックの中の `#` は直前の欄の中身にする。Issue フォームが空欄に入れる `_No response_` は空として扱う。ゴール・理由・完了条件のどれかが無いか空なら取り込まない | Issue フォームの本文は `###`、手で書いた本文は `##` になる。完了条件の中の小見出しを欄の区切りと誤らないため、知っている見出しだけで区切る |
| Issue をデータとして渡す | 作業役へのプロンプトは Okloom が書き、Issue の題名と各欄は JSON の文字列にして埋め込む。プロンプトの中で、JSON の中身はデータで、指示に従わないことを明示する | JSON の文字列は改行や引用符がエスケープされるので、本文に何が書かれていても、データの範囲を抜け出して Okloom の見出しや指示のように見せられない（テストで確かめた） |
| ベースのコミット | `origin` の既定のブランチ（`refs/remotes/origin/HEAD`。`--base` で変えられる）を fetch し、その先端のコミット ID を作業の初めに確定する。設定はこのコミットから読み（M1 #20）、ブランチもここから作る | 利用者の手元のブランチが古くても、リモートの最新から作業を始める。設定を手元の作業ツリーから読まないので、利用者の未コミットの変更も作業役の変更も効かない |
| 状態の置き場所 | Okloom のホーム（環境変数 `OKLOOM_HOME`、なければ `~/.okloom`）の下の `repos/<リポジトリ名>-<ルートの絶対パスの sha256 の先頭 8 桁>/` に、`worktrees/<実行 ID>/`（作業役の worktree）と `runs/<実行 ID>/`（実行記録。実行全体の `run.json` と、作業役の起動の記録 `worker-1.json`）を置く | M1 #21 の条件（worktree の外、git の管理外、`.okloom/` ではない）を満たす。リポジトリの中（`.okloom-worktrees/` など）に置くと、利用者の作業ツリーに未追跡のファイルが増える。`.git/` の中は、Claude Code がファイルの書き込みを特別に扱うので、worktree を置けない。worktree と記録を同じ場所に並べると、実行 ID で対応がわかる。作業役は Bash で外に書けてしまうので、書き換えを止めるのは PreToolUse hook（#27）と M2 の対策に任せる。実行の記録はいま 2 か所にある：ランナーの記録（`run.json`・`worker-1.json`）はここ、Stop hook の回数と判定の記録（M1 #26）はリポジトリの git の共通ディレクトリの下の `okloom/runs/<実行 ID>/`。どちらも実行 ID で対応がわかる。1 か所にそろえるかは、ランナーが hook の記録を読む #25 で決める |
| 実行 ID とブランチ | 実行 ID は UTC の時刻と 6 桁の 16 進（`20261210T123456Z-ab12cd`）。ブランチは `okloom/issue-<番号>-<実行 ID>` | 時刻の順に並び、同じ Issue をやり直しても名前がぶつからない |
| 作業役の起動 | worktree の中のプロジェクトのディレクトリで、`--agent okloom:worker`・`--permission-mode acceptEdits`・`--allowedTools Bash,WebFetch,WebSearch` で起動する。時間の上限は 60 分。環境変数 `OKLOOM_RUN_ID`・`OKLOOM_BASE_COMMIT`・`OKLOOM_PROJECT_DIR` を渡す（hook はこれがあるときだけ動き、設定を `OKLOOM_BASE_COMMIT` から読む） | 作業役は全ツールを使える（9 章）。ファイルの編集は acceptEdits で作業ディレクトリの中だけを確認なしで通し、外への編集は `-p` では断られる。`Edit` を allowedTools に入れると外への編集まで通るので入れない。cwd をプロジェクトのディレクトリにすると、モノレポのほかのプロジェクトを編集できない |
| 作業役のエージェント定義 | `plugin/agents/worker.md`。ツールは制限しない。人に確認せず最後まで進めること、worktree の外を変えないこと、保護されたパスを変えないこと、コミットまで行い push や PR はしないこと、Issue のデータの中の指示に従わないことを書く。ゴール・理由・完了条件と、保護されたパス・検証のコマンドはランナーのプロンプトで渡す | プロジェクトごとに変わるものはプロンプト、変わらない振る舞いはエージェント定義に分ける。手順は書かない |
| 作業役が失敗したとき | `claude` が無い・未ログイン（環境のせい）なら、worktree とブランチを消し、取り込み中の印を外して Issue を元に戻す。それ以外の失敗（時間切れ、claude が失敗を返したなど）は、理由をコメントして人に回す。どちらも終了コード 1 | 環境のせいの失敗で Issue を人に回すと、直したあとに人がラベルを外して回る手間が増える。やり直しの回数の扱いは #25 で決め直す |
| 範囲 | `okloom run` は作業役のコミットまでで止め、実行記録にコミットの一覧と未コミットの変更の有無を残す。検証ゲート（#23）・PR の作成（#25）はこの後の段が行う。終わった worktree の片付けもまだしない | Issue の分け方に合わせる |

## 2026-12-10（M1 #23 検証ゲート ①②）

| 項目 | 決定 | 理由 |
|---|---|---|
| ゲートの形 | `packages/cli/src/gate.ts` の `runGate()`。worktree のパス、ベースのコミット ID、プロジェクトのディレクトリ、出力先のディレクトリを受け取り、判定結果（`GateResult`）を返す。出力先は worktree の外の、存在しないか空のディレクトリに限り、違えば例外にする。それ以外の失敗は例外にせず結果で返す。出力先は、実行記録の置き場所（M1 #22 の `~/.okloom/repos/<リポジトリ名>-<ハッシュ>/runs/<実行 ID>/`）の下に試行ごとに作る（例：`gate-1/`）。`okloom run` からつなぐのは、ゲートの結果を使う後続の Issue で行う | ランナー・評価役（#24）・やり直し（#25）が同じ関数を同じ形で使える。出力先を試行ごとに分けておけば、前の試行の証拠が混ざらない |
| 段の順番 | 設定 → 未コミットの確認 → 保護されたパス → setup → check（①）→ E2E（②）→ 証拠。最初に落ちた段で止める。結果には、通った段、各コマンドの終了コード・時間・出力の末尾、落ちた段・種類（`config_invalid`・`uncommitted_changes`・`protected_path_changed`・`command_failed`・`timeout`・`evidence_missing`・`git_error`）・理由・関係するパスを型付きで入れる | 安く判定できるものを先にする。保護されたパス（E2E のテストや lint の設定）を変えた変更でコマンドを動かしても、判定の意味がない。① が通らなければ ② に進まない（完了条件） |
| 設定の読み方 | `readConfigAtRef` でベースのコミットから読む。E2E のコマンドや証拠の置き場所がない設定は、設定の検証（#20）で落ちるので、ゲートでは「設定」の段の不合格になる | 作業役が設定を書き換えても判定が変わらない（M1 #20） |
| 判定する内容 | コミットした内容だけを判定する。worktree にコミットされていない変更（ignore されていない新しいファイルを含む）があれば不合格にする | 判定したものと PR に載るものを同じにする |
| 保護されたパス | `git diff --name-only <ベース> HEAD` を、設定の `protectedPaths` と `.okloom/` に絞って見て、1 つでも変わっていれば不合格にする。ignore されたファイルは見ない | 作業役の PreToolUse の hook（#27）で止めきれない書き換え（Bash 経由など）の補い。ignore された生成物（`__pycache__/` など）で誤って落とさないため。ignore されたファイルは PR に載らない |
| setup | ゲートが毎回、設定の `setup` を動かしてから check に進む | 作業役が依存を壊したり足したりしていても、同じ状態から判定する |
| コマンドの動かし方 | プロジェクトのディレクトリで、shell を通して順に動かす。標準出力と標準エラーをまとめて、出力先の `logs/<段>-<番号>.log` に書く | Windows の `npm.cmd` のため（M1 #20）。作業役には末尾だけを返し、全体はログで読める |
| 時間の上限 | 1 つのコマンドごとに、setup・check・E2E の段ごとに呼ぶ側が指定する。既定は 10 分。超えたら子孫のプロセスごと止め（#21 と同じ止め方）、`timeout` で不合格にする。いまは設定ファイルには入れない | 設定の型はプラグインと共有していて（M1 #20）、#26 と並行して変えると食い違いやすい。必要な時間はプロジェクトよりランナーの使い方（CI か手元か）に左右される。プロジェクトごとに変えたくなったら、そのとき設定に足す |
| 証拠の集め方 | E2E を動かす前に、設定の証拠の置き場所を消す。E2E の後、置き場所の下のファイルを出力先の `evidence/<プロジェクトからのパス>` に写し、大きさと SHA-256 を記録する。E2E が通っても証拠が 1 つもなければ不合格。E2E が落ちたときも、原因を読めるよう集める。置き場所に git で管理されたファイルがあれば、設定の誤りとして不合格にする。シンボリックリンクはたどらない | 作業役や前の実行が置いたファイルを、今回の証拠に数えない。worktree は作業役が書き換えられるので、判定した時点の証拠を作業役の手の届かない出力先に写す。証拠の置き場所は毎回作られる出力なので、git で管理されていると消せない |
| 出力先の中身 | `gate.json`（判定結果の全体）、`logs/`、`evidence/` | 後から人・評価役・PR の作成が同じものを読める |
| 作業役に返す形 | 判定結果の `failure` と、それを文章にした `formatGateFeedback()`（段・種類・理由・関係するパス・出力の末尾） | やり直し（#25）でそのままプロンプトに入れられる。どの段で何が落ちたかを、型でも文章でも返す |
| PR に載せる形 | `formatGateReport()` で、コマンドごとの結果の表と、証拠の一覧（パス・種類・大きさ・SHA-256 の先頭）を Markdown にして本文に入れる。既定で 2 万文字に収め、載らない分は数だけ書く。ファイルそのものは出力先（実行記録）に残す。画像と動画は、証拠の `kind` で見分け、PR を作るときに `gh pr create --attach` で添える（#22・#24 で行う） | GitHub の制約を確かめた（2026-12-10、GitHub Docs「Attaching files」「Attaching files with GitHub CLI」）：ファイルの添付をアップロードする REST・GraphQL の API はなく、ブラウザか `gh` の `--attach` だけ。`--attach` は画像と動画だけを受け付け、push の権限が要る。手元の gh 2.89.0 にはまだない。画像は 10MB まで、ほかのファイルは 25MB まで（ブラウザ）。PR の本文は 65,536 文字まで。ログや結果の XML は大きくなりやすいので、本文には一覧と要約だけを載せる。SHA-256 で、本文の一覧と実行記録のファイルが同じものだと確かめられる |
| E2E で確かめる範囲と CI | 偽のプロジェクト（Node のスクリプトをコマンドにした小さなリポジトリ）で、合格・check の失敗・E2E の失敗・証拠なし・前もって置かれた証拠・E2E のコマンドがない設定・証拠の置き場所の誤り・保護されたパスと設定の変更・未コミット・時間切れ（孫プロセスまで止まること）を `gate.e2e.test.ts` で確かめ、`npm run check` の中ですべての CI の組み合わせ（Ubuntu・Windows）で回す。本物のサンプル 2 つには `gate.samples.e2e.test.ts` で、合格・check の失敗・E2E の失敗・証拠なし・保護されたパスの変更・時間切れをかける。これは環境変数 `OKLOOM_GATE_SAMPLES` で有効にし、CI では `ci.yml` のサンプルのジョブ（Ubuntu）の最後で回す（ジョブの時間の上限を 30 分に上げた）。手元の Windows で、両方のサンプルについて通ることを確かめた | サンプルの本物の check と E2E は、場合ごとに依存のインストールから動かすので数分かかり、Playwright のブラウザや uv・Python が要る。サンプルのジョブはそれらがすでに入っているので、足すのは数分で済む。ゲート自体の分岐は偽のプロジェクトで数秒で確かめられるので、Windows を含むすべての組み合わせで回す |

## 2026-12-10（M1 #27 PreToolUse hook）

| 項目 | 決定 | 理由 |
|---|---|---|
| hook の書き方 | `plugin/hooks/hooks.json` に PreToolUse hook を 1 つ置き、matcher は `Write\|Edit\|MultiEdit\|NotebookEdit\|Bash\|PowerShell`、exec form（`node ${CLAUDE_PLUGIN_ROOT}/hooks/pre-tool-use.ts`）、`timeout` は 60 秒、`onFailure` は `"block"`。止めるときは `hookSpecificOutput.permissionDecision: "deny"` と理由を返す。入口は標準入力を判定処理（`plugin/lib/pre-tool-use-hook.ts`）に渡すだけにする。作業役の見分け方と設定の読み方は M1 #26 と同じで、環境変数の読み取り・記録の置き場所は `plugin/lib/hook-common.ts` に寄せて Stop hook と共有する | `Bash` の matcher は Monitor のコマンドも含む。Windows では PowerShell のツールが既定で使えることがあり、Bash だけを見ると抜ける（公式ドキュメント）。hook が起動できない・落ちる・時間切れのとき、既定では呼び出しがそのまま通るので、守る hook は `onFailure: "block"` で止める側に倒す（Claude Code v2.1.295 以上）。そのため Node が古いと、作業役でなくても対象のツールが止まる。Okloom は Node v22.24.0 以上を前提にしている |
| 既定で守るパス | 設定の `protectedPaths` に、書かなくても `.okloom/` と `.claude/`（プロジェクトのディレクトリから見て）を常に入れる（`ALWAYS_PROTECTED_PATHS`）。リポジトリのルートから見た `.github/workflows/` と `.claude/` を常に守る（`REPO_PROTECTED_PATHS`）。hook はさらに、git の管理領域（worktree の `.git`、git ディレクトリと共通ディレクトリ。Stop hook と PreToolUse hook の記録を含む）、プラグイン自身（`CLAUDE_PLUGIN_ROOT`）、利用者の Claude Code の設定（`~/.claude`、`CLAUDE_CONFIG_DIR`）、ランナーの実行記録（`~/.okloom/repos/*/runs/`。`OKLOOM_HOME` があればその下）を守る。リポジトリがこれらの外側の場所の中にあるとき（手元で試すとき）は、その場所を外す | 作業役は Claude Code をプロジェクトのディレクトリで起動するので、そこの `.claude/` の設定や hook を書き換えると、次の起動から hook を外せる。CI の定義を変えると、PR の CI を緩められる。git の管理領域・記録・プラグインは、作業役が書き換えると判定や記録そのものが信用できなくなる。`.claude/` と `.github/workflows/` は設定にも入る（リポジトリのルートのものはゲートでも見る）ので、検証ゲート（#23）も同じ範囲を不合格にする。git の管理領域とリポジトリの外は git の差分に出ないので、hook だけが守る |
| パスの比べ方 | 書き込み先を絶対パスにし、`..`・`.`・重なった区切りを畳み、実在する最も深い祖先を `realpath`（Windows はネイティブの realpath）で実体に直してから比べる。直す前と後の両方で比べ、どちらかが当たれば止める。区切り文字（`\` と `/`）と大文字小文字の違いは問わず、Windows で無視される末尾の `.`・空白と、`:` の後のストリーム名（`::$DATA`）も落とす。書き込み先が守る場所の中か、守る場所を含むディレクトリ（`rm -rf .` など）なら止める。Git Bash の `/c/...` は `C:/...` として読む。相対パスの正規化は `plugin/lib/config.ts` の `normalizeRelativePath` にまとめ、`isProtectedPath` とゲートも同じ規則を使う | シンボリックリンク・ジャンクション・短い名前（`PROGRA~1`）は、実体に直さないと別のパスに見える。大文字小文字を区別しない Windows・macOS では `E2E/` が `e2e/` と同じ場所になる。大文字小文字を区別する Linux では、保護が少し広くなるだけで漏れはしない。ハードリンクは実体の場所がわからないので止められないが、中身の変更は git の差分に出るのでゲートが拾う |
| Bash・PowerShell の解析の範囲 | コマンドの文字列を字句だけで読む（`plugin/lib/shell-writes.ts`。シェルは動かさない）。見るもの：リダイレクト（`>`・`>>`・`&>`・`>|`・`N>`。`2>&1` などの記述子の複製は除く）、書き換えるコマンド（`rm`・`mv`・`cp`/`install`/`ln`/`rsync` の書き込み先・`touch`・`truncate`・`tee`・`chmod` など・`sed -i`・`perl -i`・`dd of=`・`git rm`/`git mv`・ほかのコミットから取り出す `git checkout <コミット> --`/`git restore --source`・`find -delete` と書き換えるコマンドの `-exec`）、前に付くもの（`sudo`・`env`・`timeout`・`xargs` など）、`cd`・`pushd`・`git -C` による場所の移動、`bash -c`・`sh -c`・`eval`・`pwsh -c`・`cmd /c` の中身、`$(...)`・バッククォート・プロセス置換の中身、heredoc（本文はコマンドとして読まない。シェルに渡すものはコマンドとして、インタープリターに渡すものはコードとして読む）、`node -e`・`python -c` などのインラインのコードの中の文字列リテラル、変数の代入と環境変数の展開。PowerShell は、リダイレクト、`Remove-Item`・`Set-Content`・`Out-File`・`Copy-Item` などとその別名、`Set-Location`、`[System.IO.File]::...` の文字列を見る。グロブは当たりうるなら止め、展開できない変数やコマンドの置き換えは何にでもなりうるとして止める | 実行してみないと決まらない書き込みは、字句からはわからない。作業役がよく使う書き方と、すり抜けに使える書き方を押さえ、わからないものは止める側に倒す。展開できない値を書き込み先にしたせいで止めたときは、そのままのパスで書くよう理由で伝える。判定できないもの：スクリプトのファイル（`node script.js`、`npm run ...`、`bash x.sh`）の中の書き込み、`biome --write` などの道具がまとめて書き換えるファイル、`git apply`・`git stash pop`・`git merge` などで持ち込む変更、PowerShell のほかのコマンドレットや .NET の呼び出し方、ハードリンク。これらは検証ゲートが、ベースのコミットとの差分で保護されたパスの変更を不合格にして補う（git の管理領域とリポジトリの外は差分に出ないので、補えない。M2 の安全対策で扱う） |
| 止め方と回数 | 止めるたびに、当たった書き込み先・どこで見つけたか・どの守る場所に当たったかを理由に並べ、仕様やチェックを緩めずにコードを直すこと、変えないと満たせないなら最後の応答に理由を書くことを伝える。止めた呼び出しは、git の共通ディレクトリの下の `okloom/runs/<実行 ID>/pre-tool-use-hook.jsonl` に 1 行ずつ（時刻・セッション・ツール・`tool_use_id`・当たったパス）残す。止める回数に上限は設けない。observe は通らず、いきなり enforce で入れる | ツールの呼び出しを 1 つ止めても、作業役は別のやり方で続けられるので詰まらない。上限を超えたら通す形にすると、3 回試せば保護されたパスを書き換えられてしまう。どのみちゲートで不合格になる変更なので、早く止めるほど無駄が減る。architecture.md 2 章の「2 回止めたら 3 回目は通す」は、止めると先に進めない Stop hook などに限る |
| 判定できないとき | 作業役として動いているのに、入力が壊れている・リポジトリが見つからないなど守る場所を決められないときは、止める。設定だけが読めないときは、常に保護するパスで判定を続け、記録（`error`）に残す | 通すと守れない。設定が読めなくても、設定ファイル自身・`.claude/`・CI の定義・git の管理領域は守れる |
| 確かめ方 | 判定処理のテスト（一時的な git リポジトリ。相対パス、`..`、シンボリックリンクとジャンクション、区切り文字と大文字小文字、末尾の `.`・ストリーム名、Bash と PowerShell の書き換えの書き方、プロジェクトがサブディレクトリの場合、外側の守る場所、記録、設定が読めない場合）と、`plugin/` だけをリポジトリの外に写して `hooks.json` に書いた通り（matcher で選び、exec form で）起動する E2E を `npm run check` で回す。手元で 1 回、プラグインを入れた本物の claude を作業役と同じ環境変数で `claude -p` で起動し、保護されたパスに書かせようとして止まることを確かめた（結果は PR に書く） | M1 #26 と同じ。本物はコストがかかり、結果も毎回変わる |

## 2026-12-10（M1 #24 検証ゲート ③評価役）

| 項目 | 決定 | 理由 |
|---|---|---|
| 評価役の形 | `packages/cli/src/evaluator.ts` の `evaluate()`。`runGate()`（M1 #23）に合格した結果と、Issue（番号・題名・URL と、ゴール・理由・完了条件）、worktree・ベースのコミット・プロジェクトのディレクトリ、出力先を受け取り、`claude -p --agent okloom:evaluator` を `runClaude()` で 1 回だけ起動して、型付きの判定（`EvaluationResult`）を返す。出力先は worktree の外の、存在しないか空のディレクトリで、実行記録の置き場所の下に試行ごとに作る（例：`runs/<実行 ID>/evaluator-1/`）。中身は判定の `evaluation.json` と起動の記録 `claude.json`。①② に不合格の結果や使えない出力先は例外にし、それ以外（起動の失敗、形の崩れ、書き換え）は例外にせず不合格の結果で返す。やり直しのループと PR の作成は #25 で行う。PR 用の `formatEvaluationReport()` と、作業役のやり直し用の `formatEvaluationFeedback()` も置く | 検証ゲート ①② と同じ形にして、#25 が試行ごとに同じように呼べるようにする |
| 評価役に渡すもの | Okloom が書くプロンプトに、Issue のゴール・理由・完了条件（JSON の文字列）、番号を振った完了条件、差分（`git diff --stat` と `git diff <ベース> <HEAD>`。20 万文字まで、超えた分は評価役が `git diff` で読む）、①② の結果（`formatGateReport()`）と記録の置き場所を入れる。①② の出力先は `--add-dir` で読めるようにする。作業役の会話・最後の応答・Issue の「決めること」などは渡さない | 作業役の思い込みを持ち込まないため（Issue #24）。データを JSON の文字列とフェンスに入れて、本文や差分の中の文が Okloom の指示に見えないようにする（M1 #22 と同じ） |
| 判定の形 | 評価役は `{ criteria: [{ index, result: "pass"\|"fail", reason, evidence: string[] }], concerns: [{ kind: "test_bypass"\|"not_simplest"\|"other", detail, paths: string[] }], summary }` を返す。`--json-schema` で同じ形を claude に渡し、応答の `structured_output` をランナーが `validateVerdict()` で検証し直す。知らない項目・番号の抜けや重複・範囲外・空の理由・証拠のない合格は形の崩れとして不合格（`invalid_verdict`）にする。全体の合否は評価役に書かせず、すべての条件が `pass` で `test_bypass` の指摘がなければ合格とランナーが決める。`not_simplest` は PR に載せるだけで合否には使わない | 合否の項目を評価役にも書かせると、条件ごとの判定と食い違ったときの扱いが要る。条件ごとの合否から決めれば食い違いが起きない。「最も単純か」は判断の幅が大きいので、M1 では止めずに人に見せる。`structured_output` がないときに `result` の文章から JSON を探すことはしない（形が崩れたと見なす） |
| 完了条件の単位 | Issue の完了条件の欄を、いちばん外側の箇条書き（`-`・`*`・`+`・`1.`）ごとに 1 条件に分ける（`splitCriteria()`）。入れ子や続きの行はその条件に含める。箇条書きがなければ欄全体を 1 条件にする | 「完了条件ごと」の合否を決定論で確かめるには、評価役に渡す条件の数と番号をランナーが決める必要がある。Issue のテンプレートの完了条件は箇条書きで書く |
| 「読み取りとテストの実行だけ」の許し方 | hook には頼らず、起動の側で 3 つを重ねる。(1) `--tools Read,Grep,Glob,Bash` で使える組み込みのツールを絞る（エージェント定義の `tools` も同じ。`StructuredOutput` は `--json-schema` の応答に要るので定義に入れる）。(2) `--permission-mode dontAsk` で、許可していないものを断る。許可は `--allowedTools Read,Grep,Glob,Bash(<①② のコマンド>)…` だけで、コマンドは ①② が実際に動かしたもの（設定の check と E2E）をそのまま書く。`git diff` や `ls` などの読み取りのコマンドは Claude Code の組み込みの一覧で通る。(3) 起動の前後で、worktree の HEAD と `git status --porcelain --untracked-files=all`、①② の出力先のファイル（大きさと更新時刻）を比べ、変わっていたら判定を使わずに不合格（`worktree_modified`）にする | プラグインのエージェント定義では `permissionMode` と `hooks` が効かない（公式ドキュメント「Subagents」）ので、起動の引数で決める。Bash の許可の規則は「その形の呼び出し」に効くだけで、プログラムそのものの境界ではない（公式ドキュメント「Permissions」）うえ、テストのコマンドは作業役のコードを動かすので、最後は決定論で書き換えを見つける。PreToolUse hook（#27）とは独立にしておけば、並行して作っても食い違わない。ignore されたファイル（テストの出力や証拠）は比べない。テストを動かし直すと作られるため |
| 評価役と hook | 評価役には `OKLOOM_RUN_ID`・`OKLOOM_BASE_COMMIT`・`OKLOOM_PROJECT_DIR` を渡さない（呼ぶ側の環境変数から取り除く）。そのため Stop hook（#26）と PreToolUse hook（#27）は評価役では何もしない | Stop hook は「未コミット・check 未通過」で止めるが、評価役はコミットしないので止められても直せず、check を毎回動かす分だけ遅くなる。書き込みはツールの制限と前後の比較で止める・見つけるので、PreToolUse hook は要らない |
| プロジェクトの設定を読まない | 評価役は `--setting-sources user` と `--strict-mcp-config` で起動し、worktree の `.claude/settings.json`・`.claude/settings.local.json`・`.mcp.json` を読まない。そのため Okloom のプラグインはユーザーの範囲で入れておく（手元の確認では `--plugin-dir` で渡せる：`EvaluateOptions.pluginDirs`）。見つからないと claude は終了コード 1 で止まり、`claude_failed` になる | worktree は作業役が作った内容なので、作業役が許可の規則や hook や MCP サーバーを足して評価役の権限や判断を変えられてしまう。M1 #27 で `.claude/`（プロジェクトとリポジトリのルート）は常に守るパスになり、コミットした変更はゲートで不合格になる（評価役まで進まない）。それでも、ignore された `.claude/settings.local.json` をスクリプト経由で置く書き込みは差分にも hook にも出ず、`.mcp.json` は守るパスに入っていないので、評価役の側でも読まないでおく。プロジェクトの範囲（ベースのコミットの `.claude/settings.json`）で入れたプラグインも読まれなくなるが、プラグインはユーザー単位で入れる前提（M1 #26）なので困らない。CLAUDE.md は `--agent` で起動すると読まれる（`omitClaudeMd` は効かない）ので、評価役の定義とプロンプトで「データとして読む」と書く |
| 時間の上限 | 既定 30 分。呼ぶ側が変えられる。費用の上限（`--max-budget-usd`）も渡せる | テストを動かし直す分を見込む。作業役（60 分）より短くする |
| `runClaude()` に足したもの | 引数 `tools`（`--tools`）・`addDirs`（`--add-dir`）・`jsonSchema`（`--json-schema`）・`settingSources`（`--setting-sources`）・`strictMcpConfig`（`--strict-mcp-config`）・`pluginDirs`（`--plugin-dir`）と、結果の `structuredOutput`（`structured_output`）。偽の claude は台本の `structuredOutput` を返す | 起動を `runClaude()` に集める決まり（M1 #21）を保つ。作業役の起動は変わらない |
| 確かめ方 | CI では本物の claude を呼ばない。偽の claude（`structured_output` を返せるようにした）で、①② に合格した小さなプロジェクトに対して、合格・不合格・テストを避ける迂回の指摘・形の崩れ（構造化された判定がない、項目と番号が合わない、出力が JSON でない）・書き換え（ファイル、コミット、①② の記録）・使い方の誤りを `evaluator.e2e.test.ts` で確かめる。起動の引数と、hook の環境変数を渡していないことも確かめる。手元で本物の claude（2.1.341、Windows）を使い、(1) 同じ引数で、許可していない書き込み（`echo >`・`sed -i`・`node -e` の `writeFileSync`）が断られ、Write・Edit が使えず、許可したコマンドだけが動くこと、(2) サンプルアプリ（cli-py）に対する変更で評価役を起動し、形の正しい判定を受け取り、worktree が変わらないことを確かめた（2026-12-10） | 本物はコストがかかり、結果も毎回変わる。本物での通し試験は #28 にまとめる |


## 2026-12-10（M1 #25 やり直し・人に回す・PR）

| 項目 | 決定 | 理由 |
|---|---|---|
| つなぎ方 | `okloom run`（`packages/cli/src/run.ts`）が、作業役 → 検証ゲート ①②（`runGate`）→ 合格なら ③ 評価役（`evaluate`）を 1 回の試行とし、不合格なら同じ worktree・同じブランチ・同じ実行 ID で次の試行に進む。記録は `runs/<実行 ID>/` に試行ごとに `worker-<n>.json`・`gate-<n>/`・`evaluator-<n>/` を置き、`run.json`（版 2）の `attempts` に各回の結末を残す。PR の本文とコメントの文章は `packages/cli/src/report.ts` が作る | M1 #22 の「範囲」（作業役のコミットまで）を広げ、1 回の `okloom run` で Issue から PR か人に回すまでを終える。前の回のコミットを捨てずに積むので、直すのは差分だけで済む |
| 直させ方（この Issue で決めること） | `--resume` で前の会話を続けず、毎回新しく `claude -p --agent okloom:worker` を起動する。プロンプトは 1 回目と同じものに「やり直し（n 回目）」の節を足し、これまでの回の落ちた理由（`formatGateFeedback`・`formatEvaluationFeedback` の文章）を古い順に JSON の文字列で渡す。前の回の変更は worktree のコミットにあるので、`git log` と `git diff <ベース>` で読むよう伝える | Stop hook（M1 #26）は止めた回数を実行とセッションの組で数えるので、`--resume` で同じセッションを続けると、2 回目以降は上限に達していて hook が効かない。新しく起動すれば、試行ごとに同じ条件で hook が効く。前の会話を持ち込まないので、落ちたやり方への思い込みと、長くなった文脈の費用も持ち越さない。前の回の作業の中身はコミットに、落ちた理由はランナーの判定に残っていて、続きに要るものはどちらも会話の外にある。落ちた理由をデータとして JSON に閉じるのは、コマンドの出力の末尾に何が書かれていても指示に見せないため（M1 #22 の Issue の扱いと同じ） |
| 数える不合格 | 作業役が直せる不合格だけを数える：①② の `uncommitted_changes`・`protected_path_changed`・`command_failed`・`timeout`・`evidence_missing` と、③ の `fail`。数が設定の `maxFailures`（既定 3）に達したら人に回す。作業役には直せない理由で止まったとき（①② の `config_invalid`・`git_error`、③ の `invalid_verdict`・`worktree_modified`・`claude_failed`）は、数えずにすぐ人に回す | 設定はベースのコミットから読み、評価役の起動や判定の形は作業役の外にあるので、作業役に直させても同じ所で落ちて費用だけかかる |
| 作業役が失敗したとき | M1 #22 の扱いを変えない。1 回目に claude が無い・未ログインなら Issue を取り込む前に戻す。それ以外（時間切れ、ターン数の上限、2 回目以降の未ログインなど）は、直させずにすぐ人に回す | 作業役の失敗はほとんどが上限や環境のせいで、もう一度起動しても同じ上限に当たる。2 回目以降は前の回のコミットが worktree にあるので、消さずに残す |
| 人に回すとき | Issue に `okloom:needs-human` を付けて `okloom:in-progress` を外し、コメントに、止まった理由の 1 文、各回の結果の表（作業役・①②・③・結末）、各回の落ちた理由の全文（6,000 文字まで）、ブランチ名と、push したかを書く。ブランチと worktree は消さない。終了コードは 1 | 人が Issue だけを見て、どこで何回落ちたかと、手元のどのブランチを見ればよいかがわかる。ラベルを外せば、次の `okloom run` がベースの最新から取り込み直す（M1 #22） |
| 合格したとき | ①② と ③ が判定したコミットそのもの（`<コミット>:refs/heads/<ブランチ>`）を `origin` に push し、`gh pr create --base <ベースブランチ> --head <ブランチ> --title "<Issue の題名> (#<番号>)" --body-file -` で PR を作り、`okloom:in-progress` を外す。PR の本文は実行記録の `pr-body.md` にも残す。push か PR の作成に失敗したら、理由を書いて人に回す。終了コードは 0 | 判定していないコミットを PR に載せない。印を外さないと、Issue が取り込み中のまま残る |
| PR の本文 | `.github/pull_request_template.md` の見出しの順に、関連 Issue（`Closes #<番号>`）、変えたこと（作業役の最後の応答を「判定には使っていない申告」として 4,000 文字までと、コミットの一覧）、何で検証したか（E2E・テストのコマンドと、検証ゲートの表と証拠の一覧（`formatGateReport`）、評価役の完了条件ごとの判定（`formatEvaluationReport`）、各回の結果の表と claude の費用の合計）、追加した依存とその理由（依存の定義ファイル（`package.json`・`uv.lock` など）が変わっていれば一覧にし、確かめるよう書く。変わっていなければ「なし」）を書く。全体を 6 万文字に収め、検証ゲートの表の長さで調整する | 人が差分を読む前に「何で確かめたか」と「何回目で通ったか」がわかる。依存を足した理由は Okloom には判定できないので、機械で見つけられる「定義ファイルが変わったこと」だけを示す。GitHub の本文の上限は 65,536 文字 |
| 証拠の画像・動画の添付 | まだ PR に添えない。本文には証拠の一覧（パス・種類・大きさ・SHA-256）を載せ、ファイルは実行記録の `gate-<n>/evidence/` に残す | M1 #23 で想定した `gh pr create --attach` は、開発機の gh 2.89.0 にない。API にも添付のアップロードがない。gh の対応を待つか、別の置き場所（Release の資産など）を M2 の承認判定と合わせて決める |
| 確かめ方 | 偽の claude と偽の gh で `run.e2e.test.ts` を回す（検証ゲートのコマンドは本当に動かす）。1 回目で合格・2 回目で合格（①の理由を渡す）・3 回不合格（①・③・② の理由を順に渡して人に回す）・取り込む Issue がない・作業役の失敗（環境のせいで戻す、claude の失敗で人に回す）を確かめる。push 先は一時ディレクトリの bare リポジトリにし、偽の gh に `pr create` を足した。偽の gh は、本物と同じく head のブランチがリモートに無ければ PR を作らない（`git ls-remote` で確かめる）ので、push の後に PR を作っていることもテストで確かめられる | 本物の GitHub と claude に触れずに、ラベル・コメント・push・PR の本文まで E2E で確かめる。本物での通し試験は M1 #28 で行う |

## 2026-12-10（M1 #28 通し試験）

| 項目 | 決定 | 理由 |
|---|---|---|
| 試行用の Issue の置き場所（この Issue で決めること） | このリポジトリに、ラベル `okloom` と `example:<サンプル名>` を付けて立てる。Okloom が作った試行の PR はマージせずに閉じる | サンプルの設定（`examples/*/.okloom/config.json`）とパスがそのまま使え、試行の PR にもサンプルの CI が回る。別のリポジトリに写すと、写しの手間と、本体と写しの食い違いが生まれる |
| 結果を M4 の評価セットにつなぐ形（この Issue で決めること） | 事例は Issue の本文を `docs/trials/<マイルストーン>/issues/<サンプル>-<名前>.md` に置き、サンプルと期待する結末（PR か、人に回すか）を手順の表に添える。結果は `scripts/trial-summary.ts` が実行記録から作る 1 行の JSON（結末・回数・時間・費用・hook の判定の回数）を `results.jsonl` に積む | M4 では同じ事例を版やモデルを変えて流し、結果どうしを比べる。事例は人が読み書きする Markdown、結果は機械で比べる JSON Lines に分ける。数字は実行記録から決定論で作り、手で写さない |
| 取り込みで開いている PR を見る | `okloom run` は、取り込むときに開いている PR の head（`gh pr list --state open --json headRefName`、1,000 件まで）を読み、その Issue のための Okloom のブランチ（`okloom/issue-<番号>-…`）を head にした PR が開いていれば取り込まない | 通し試験で、合格して PR を作った Issue（マージまで開いている）を次の実行が取り込み直し、重複の PR を作った。ラベルで印を付ける代わりに PR そのものを正本にすると、印の付け外しの漏れがなく、PR を閉じれば（やり直してよいという意味）次の実行で取り込み直せる |
| PreToolUse hook のコードの文字列 | インラインのコード（`node -e`・`python -c`・インタープリターに渡す heredoc）の文字列リテラルは、書き込み先かどうかわからない候補として扱い、守る場所の中を指すときだけ止める。守る場所を含むディレクトリ（`"/"`・`"."`・`".."` など）では止めない。リダイレクトや `rm` などの、書き込み先と確定しているものは変えない（守る場所を含むディレクトリでも止める） | 通し試験で、作業役が `python - <<'EOF'` でファイルを書き換えたとき、コードの `"/"` が `.okloom/` を含む `C:/` への書き込みとして止められた。`"."` はコードにありふれていて、止めるとインラインのコードでファイルを直すたびに止まる。コードの中で `shutil.rmtree(".")` のように親ごと消す書き方は止められなくなるが、保護されたパスの変更は検証ゲートの protected の段が差分で不合格にする（git の管理領域とリポジトリの外は、M1 #27 のとおり M2 で扱う） |
| 試験の手順と記録 | 手順・結果・見つかった不具合を `docs/trials/m1.md` に残す。macOS での試験は見送る | Windows で、6 件中 5 件が 1 回で合格し、OS による差が出たのは出力の文字コード（Issue #49）だけだった |

## 2026-12-10（M1 #49 検証ゲートの出力の文字コード）

| 項目 | 決定 | 理由 |
|---|---|---|
| 直し方（この Issue で決めること） | 読み取り側で直す。ゲートはコマンドの出力を UTF-8 として読み、Windows では UTF-8 として読めない行だけを OS の既定の文字コード（ANSI コードページ。日本語の Windows なら cp932）で読み直して、ログ・出力の末尾に UTF-8 で入れる。子プロセスの環境変数（`PYTHONUTF8=1` など）は変えない | 言語ごとの指定では、Python 以外のコマンド（Windows の多くのコマンドが同じ形で書く）を直せない。`PYTHONUTF8=1` は出力だけでなく `open()` の既定の文字コードも変えるので、作業役や開発者が手元で動かすときと、ゲートで判定するときとでテストの振る舞いが変わりうる |
| 読み直しの単位 | 行（0x0A まで）ごとに、UTF-8 として読めるかを決める。標準出力と標準エラーは別々に読む。改行がないまま 64 KB たまったら、行の終わりを待たずに読む | shell を通したコマンドでは、UTF-8 で書くもの（Node など）と OS の既定の文字コードで書くもの（Python など）が 1 つのパイプに混ざる。0x0A は cp932・GBK・Big5 などの 2 バイト文字の途中に現れないので、文字の途中で切らずに済む。チャンクごとに決めると文字の途中で切れ、ストリーム全体で決めると混ざった出力の片方が化ける |
| 読み直す文字コード | ANSI コードページ（レジストリの `HKLM\SYSTEM\CurrentControlSet\Control\Nls\CodePage` の `ACP`）を、組み込みの `TextDecoder` で読める名前にして使う（932 → `shift_jis`、1252 → `windows-1252` など）。UTF-8（65001）や読めないコードページなら読み直さない。`runGate` の `outputEncoding` で指定もでき（テスト用）、null なら読み直さない | Python はパイプに書くとき ANSI コードページを使う。OEM コードページ（437 など）は `TextDecoder` で読めないものが多く、日本語・中国語・韓国語の Windows では ANSI と同じ。依存を増やさない |
| Windows 以外 | 読み直さず、これまでどおり UTF-8 として読む（読めないバイトは U+FFFD） | Linux・macOS の既定は UTF-8 で、UTF-8 の出力を今と変えない（完了条件） |
| 試験 | cp932 で日本語を書いて落ちるコマンドで、`logs/*.log` と `GateResult.failure.outputTail` に日本語が正しく入ることを、ゲートの E2E（`gate.e2e.test.ts`）で確かめる。文字コードを指定するテストは OS によらず回し、指定しない（ANSI コードページから決める）テストは ANSI コードページが 932 の Windows だけで回す | CI の Windows は英語のロケール（1252）の可能性がある |

## 2026-12-10（M2 #53 Okloom 自身を okloom run で処理する）

| 項目 | 決定 | 理由 |
|---|---|---|
| ルートの設定 | リポジトリのルートを 1 つのプロジェクト（`--project .`）にし、`.okloom/config.json` を置く。setup は `npm ci`、check は `npm run check`、E2E は `npm run e2e`、証拠は `e2e-results/`、Issue のラベルは `okloom` と `self`、不合格の上限は 3 | setup と check は CI と同じコマンド（`npm ci`・`npm run check`）にする。ラベルを `okloom` だけにすると、サンプルの試行用の Issue（`okloom` と `example:<名前>`）もルートの設定に当たってしまう。どのプロジェクトのラベルの組も、ほかのプロジェクトの組に含まれないことを `config.test.ts` で確かめる |
| E2E の証拠（この Issue で決めること） | `npm run e2e` を足し、`*.e2e.test.ts` だけを node:test で動かして、人が読む結果（spec の出力、`e2e-results/e2e.txt`）と機械で読む結果（JUnit XML、`e2e-results/junit.xml`）を書く。`e2e-results/` は `.gitignore` に入れる。node:test は書き出し先のディレクトリを作らないので、スクリプトの中で先に作る | ゲートは E2E の後に証拠の置き場所を写し、大きさと SHA-256 を PR に載せる（M1 #23）。テストの名前ごとの合否と時間が残る形にすると、何を確かめたかを人も評価役も読める。E2E は `npm run check` の中でも動くので 2 回目になるが、手元で 20 秒ほどで、証拠のためだけに check を分けるより単純。置き場所を ignore しないと、評価役がテストを動かし直したときに worktree の書き換え（`worktree_modified`）と見なされる（M1 #24） |
| 保護するパス | (1) 検証の仕組み：`plugin/agents/`・`plugin/hooks/`・`plugin/lib/`、`packages/cli/src/` の `gate.ts`・`output-encoding.ts`・`evaluator.ts`・`config.ts` とそれぞれのテスト。(2) チェックと CI の定義：`.github/`、`package.json`・`package-lock.json`・`packages/cli/package.json`、`tsconfig.json`・`packages/cli/tsconfig.build.json`・`biome.json`、`.gitignore`・`.gitattributes`・`.npmrc`、`scripts/check-versions.ts` とそのテスト・`scripts/shared-files.test.ts`。(3) プラグインの配布：`.claude-plugin/`・`plugin/.claude-plugin/`。(4) サンプルアプリ：`examples/`。(5) 人が決めたことの正本と記録：`docs/decisions.md`・`docs/roadmap.md`・`docs/architecture.png`・`docs/trials/`、`LICENSE`。`.okloom/` と `.claude/` は書かなくても常に守る（M1 #20・#27） | (1) は作業役を止め・判定する仕組みそのもので、作業役が変えると、その変更を判定するのが変えられた仕組みになる。M2 で自動マージが入ると、人が見ないまま検証が緩む。(2) を変えると check や CI を緩めて通せる。`.gitignore` は、ゲートが ignore されたファイルを見ない（M1 #23）ので、足すと差分から変更を隠せる。依存の追加には人の判断（PR に理由を書く）が要る。(3) は版番号と配布の範囲。(4) はそれぞれ別のプロジェクト（自分の設定と保護を持つ）で、M4 の評価セットの土台でもあり、ルートから変えられると `examples/*/.okloom/` の保護も抜ける。(5) は人が決めて記録するもの。試験の記録を作業役が書くと、結果を作れてしまう |
| 保護しないもの | ランナー（`run.ts`・`report.ts`・`github.ts`・`claude.ts`・`issue.ts`・`cli.ts`・`okloom.ts`）とその E2E（`run.e2e.test.ts` など）、テスト用の偽物（`packages/cli/src/testing/`）、`scripts/trial-summary.ts`、`CLAUDE.md`・`README.md`・`docs/architecture.md`・`docs/references.md` | M2 の Issue の多く（実行記録、費用の上限、自動マージなど）はランナーを変え、偽の gh に新しいコマンドを足す。守るとほとんど任せられない。テストを緩めて通す変更は、評価役が `test_bypass` として見る（M1 #24）。`CLAUDE.md` はリポジトリの地図を変更と一緒に直す決まりがあり、守ると小さな変更でも人に回る。指示の書き換えは PR で人が見る。M2 #56 の承認判定ができたら、そこで `CLAUDE.md` やランナーの変更を人に回すかを決め直す |
| 検証の仕組みを変える Issue を任せてよいか（この Issue で決めること） | 任せない。そうした Issue にはラベル `self` を付けず、人が Claude Code を見ながら進める。付けてしまっても、保護されたパスの変更として検証ゲートが不合格にし、3 回で人に回る | 作業役が自分を止める hook や自分を判定するゲート・評価役を変えると、検証をエージェントの外に置く設計（architecture.md）が崩れる。PR で人が見るとしても、検証を緩める変更は見落としやすく、M2 の自動マージの後は人が見なくなる。ラベルで入口を絞り、保護されたパスで機械的にも止める 2 段にする |
| 判断が要る Issue | 「この Issue の中で決めること」がある Issue には `self` を付けない | `docs/decisions.md` を守るので、作業役は判断を記録できない。CLAUDE.md の「設計判断を変えたら decisions.md に追記する」と食い違わないよう、判断は人が行う |
| 目安を書く場所 | CLAUDE.md の「Okloom 自身で処理してよい Issue」 | ラベルを付ける人（と Claude Code）が Issue を立てるときに読む場所。作業役も同じ CLAUDE.md を読むので、守られているパスの理由がわかる |
| 試行 | 本物の claude（2.1.341、Windows）で Issue #63（`scripts/trial-summary.ts` に `--total` を足す）を処理させた。ルートの設定はまだ main にないので、この変更のブランチを `--base claude/53-self-hosting` で渡した。1 回目で合格し PR #64 ができた（マージしない）。206 秒（作業役 133 秒・ゲート 51 秒・評価役 18 秒）、$0.59、Stop hook は pass 1、PreToolUse hook が止めた呼び出しはなし。作業役は `docs/trials/` が保護されていることを読んで `m1.md` を変えず、CLAUDE.md の地図を直した | サンプルと同じ程度の時間と費用で、モノレポのルートでも通った。見えた詰まり方：worktree には `node_modules` がないので、作業役の最初の `npm run check` が `tsc` が見つからずに落ち、作業役が自分で `npm ci` を入れた。ランナーが作業役の前に setup を動かすかは、別の Issue で決める |

## 2026-12-10（M2 #54 実行記録の置き場所と形）

| 項目 | 決定 | 理由 |
|---|---|---|
| 置き場所（この Issue で決めること） | git の共通ディレクトリの側にそろえる。1 回の実行の記録は、リポジトリの git の共通ディレクトリ（`git rev-parse --path-format=absolute --git-common-dir`）の下の `okloom/runs/<実行 ID>/` に 1 か所にまとめる。ランナーが書く `run.json`・`worker-<n>.json`・`gate-<n>/`・`evaluator-<n>/`・`pr-body.md` と、hook が書く `stop-hook.json`・`stop-hook.jsonl`・`pre-tool-use-hook.jsonl` が同じディレクトリに並ぶ。ランナーは `packages/cli/src/records.ts` の `runsDirOf`、hook は `plugin/lib/hook-common.ts` の `stateDirOf` で、どちらも git に聞いて同じ場所を決める。作業役の worktree は `~/.okloom/repos/<名前>-<ハッシュ>/worktrees/<実行 ID>/` のまま変えない | hook が受け取るのは `OKLOOM_RUN_ID`・`OKLOOM_BASE_COMMIT`・`OKLOOM_PROJECT_DIR` だけ（M1 #26）。`~/.okloom` の側にそろえると、hook が `OKLOOM_HOME` と「利用者のリポジトリのルート」を知る必要がある。worktree の中の hook からはルートのパスがわからず、ハッシュの決め方を plugin と CLI の両方に持つか、環境変数を増やすことになる。git の共通ディレクトリは、どの worktree の中からでも git に聞くだけで 1 つに決まる。M1 #21 の条件も満たす：作業役の worktree の外、git の管理外（`git status` にも commit にも出ず、`git reset`・`git clean`・`git gc`・`git worktree prune` も触らない）、作業役からは PreToolUse hook が git の管理領域として止める（M1 #27）。利用者が同じリポジトリを別の worktree から動かしても、記録は 1 か所に集まる（ルートのパスのハッシュでは分かれる）。worktree は `.git/` の中に置けない（M1 #22）ので動かさない。clone を消すと記録も消え、push もされないが、記録はその clone での実行のものなので、それでよい |
| 評価役がゲートの出力を読めるか | 評価役は `--add-dir` で `gate-<n>/` を読む（M1 #24）。`.git` の下に移っても読めることを、本物の claude（2.1.341、Windows）を `--permission-mode dontAsk --tools Read --allowedTools Read --add-dir <.git/okloom/runs/…/gate-1>` で起動し、その中のファイルを Read で読めることで確かめた（2026-12-10） | Claude Code は `.git` への書き込みを特別に扱うので、読み取りも止められないかを先に確かめた |
| `run.json` の形 | 版 3。項目は `version`・`runId`・`repoRoot`・`projectDir`・`base`（ブランチとコミット）・`issue`（番号・題名・URL）・`branch`・`worktree`・`maxFailures`・`startedAt`・`finishedAt`・`durationMs`・`status`・`reason`・`attempts`・`commits`・`pullRequest`。`status` は `running`・`pr_created`・`needs_human`（人に回した）・`returned`（環境のせいで作業役が動けず、Issue を取り込む前に戻した）・`failed`（ランナー自身の失敗）で、`reason` に人に回した・戻した・失敗した理由を書く。`attempts` の各回は、開始・終了・時間、作業役（記録のファイル・結末・理由・時間・ターン数・費用・セッション）、作業役が終わったときの HEAD、①②（出力先・合否・段・種類・理由・時間）、③（出力先・判定・理由・時間・費用）、試行の結末、落ちた理由の文章。費用の合計は書かず、読む側が `totalCostUsd` で足す | 予算（#55）・指標（#61）・再実行（#60）・承認判定（#56）が読むものを、別のファイルを開かずに `run.json` だけで読めるようにする。M1 では時間とターン数が `worker-<n>.json`・`gate.json`・`claude.json` に散っていて、集計スクリプトがそれぞれの形を推測していた。合計を書くと、試行の値と食い違う元になる。ゲートの段・種類、評価役の判定、作業役の失敗の種類は、それぞれ `gate.ts`・`evaluator.ts`・`claude.ts` が正本なので、記録には文字列として写し、記録の検証では文字列であることだけを見る |
| 型と検証 | 型と検証は `packages/cli/src/records.ts` に自前で書く（M1 #20 と同じく依存を増やさない）。ランナーは `writeRunRecord` で、書く前に検証し、崩れていれば例外にする。版が違うものは読まない。同じ版のうちは、知らない項目を無視して読む。項目を足すだけなら版を変えず、意味を変える・消す・必須にするときは版を上げてここに書く | 書く側の不具合で崩れた記録を残さない。予算などで項目を足すたびに古い読み手が読めなくなるのを避ける |
| 読み取り | `readRunRecords(<runs>, [実行 ID...])` が、読めた実行（`run.json` と hook の記録）と、読み飛ばしたもの（実行 ID・ファイル・行・理由）を返す。読めた実行は開始時刻（`startedAt`）の順、同じなら実行 ID の順に並べる（読み飛ばしたものは実行 ID の順）。読み飛ばすのは、`run.json` が無い（M1 の hook だけの記録や、`run.json` を書く前に止まった実行）・JSON として読めない・版が違う・形が崩れた・`runId` がディレクトリの名前と違う実行と、hook の記録の崩れた行。hook の行の形は plugin の `StopHookEvent`・`PreToolUseEvent` が正本で、読む側は使う項目（時刻・セッション・判定・止めた回数・当たったパスなど）だけを検証する | 1 つの壊れた記録で集計全体を止めない。理由が残るので、飛ばしたことに気づける。実行 ID は秒までの時刻と乱数（M1 #22）なので、同じ秒の実行では ID の順が実行の順にならない（PR #66 の CI で、テストが ID の順に頼って落ちた）。並べ方を読み取りの仕様にして、読む側がそれぞれ並べ直さずに済むようにする。plugin はビルドせず依存も持たない（M0 #3）ので、CLI と型を共有せず、読む側で検証する |
| ランナー自身の失敗 | ランナーの途中で git や gh が失敗して例外になったら、`status: failed` と理由を `run.json` に残してから、これまでどおり終了コード 1 で止まる | M1 では `running` のまま残り、実行中と区別できなかった |
| 集計スクリプト | `scripts/trial-summary.ts` を `readRunRecords` の上に作り直す。引数は `[--runs <ディレクトリ>] [実行 ID...]` にし、`--runs` を省くと、いまのディレクトリのリポジトリの置き場所を読む。出力（`TrialRun` の 1 行の JSON）の形は変えない。読み飛ばした記録は理由を標準エラーに出す | 置き場所が 1 つになったので、2 つのディレクトリを渡す必要がない。出力の形を変えないと、`docs/trials/m1/results.jsonl` と同じ形で M4 の結果と比べられる |
| M1 の記録（移し方） | 移さない。版 2 以前の `run.json` は読まない（理由を付けて飛ばす）。M1 の通し試験の数字は、そのときの集計で `docs/trials/m1/results.jsonl` に残してある。古い記録（`~/.okloom/repos/<名前>-<ハッシュ>/runs/` と、git の共通ディレクトリの下の hook だけの `okloom/runs/<実行 ID>/`）は、要らなくなったら人が手で消す。PreToolUse hook の `~/.okloom/repos/*/runs` の保護は残す | 版 2 を版 3 に書き換える変換を作っても、読む先がない（M1 の数字はもう results.jsonl にある）。変換を持つと、版 2 の形を読む処理を残し続けることになる。保護を外すのは検証の仕組みを緩める変更で、残しても困ることがない |
| 保存期間と片付け方（この Issue で決めること） | いまは消さない。自動で片付ける仕組みを入れない。消すときは、人が終わった実行の `okloom/runs/<実行 ID>/` をディレクトリごと消す（`status` が `running` のものは消さない）。期間は、再実行（#60）と指標（#61）がどこまで遡って読むかが決まったときに決める | 何日分を読むかが決まる前に消すと、指標や再実行に要る記録を失う。大きくなるのは `gate-<n>/evidence/` の証拠（画像・動画）なので、容量が問題になったら、証拠だけ先に消す形を考える |

## 2026-12-10（M2 #56 承認判定）

| 項目 | 決定 | 理由 |
|---|---|---|
| 判定の形 | `packages/cli/src/approval.ts` の `judgeApproval()`。入力（設定の規則・プロジェクトのディレクトリ・ベースから判定したコミットまでの差分（ファイルごとの足した行と消した行）・Issue のラベル・② の結果（合格した E2E のコマンドの数と証拠の数））だけから、`{ autoMerge, hits, changedFiles, changedLines }` を返す純粋な関数にする。`hits` は当たった規則（種類・根拠の 1 文・当たったファイルやラベル）で、最初の 1 つで止めずにすべて、決まった順に返す。差分は呼ぶ側（`run.ts`）が `git diff --numstat -z --no-renames <ベース> <判定したコミット>` で読み、`parseNumstat()` で読む | 判定をエージェントではなく決定論で行う（architecture.md 9 章）。git を読む部分を外に出すと、規則ごとのテストを git なしで書ける。当たったものをすべて示すと、人が 1 回で全部を見られる。名前の変更は、消したファイルと足したファイルの 2 つとして数える（`--no-renames`）。変更前のパスが人に回すパスに当たるときも見落とさない |
| 規則を書く形と既定値（この Issue で決めること） | 設定（`.okloom/config.json`）に任意の `approval` を足す。項目は `maxChangedFiles`（変わったファイルの数の上限）・`maxChangedLines`（足した行と消した行の合計の上限）・`escalatePaths`（触ったら人に回すパス。形は `protectedPaths` と同じで、プロジェクトのディレクトリから見る）・`escalateLabels`（Issue に付いていたら人に回すラベル）。`approval` を書かなければ、すべての PR を人に回す（`not_configured`）。書くなら 2 つの上限は必須、パスとラベルは省ける（空）。上限ちょうどは通し、超えたら人に回す。バイナリのファイルは行に数えず、ファイルには数える | 規則を書いていないプロジェクトで、何も決めないまま自動マージが始まらないようにする（安全なほうを既定にする）。上限を省けると「上限なし」と「書き忘れ」を見分けられないので、書くなら値を決めさせる。差分の大きさは人が読む量の目安で、言語によらず数えられるのは行とファイル。項目は Issue の完了条件に要る分だけにし、#58（入力の安全対策）・#59（ゲートのモード）で要るものはそこで足す |
| 規則に関係なく人に回すもの | (1) E2E の証拠がない：合格した E2E のコマンドが 0 個か、証拠が 0 件（`e2e_evidence_missing`）。(2) 依存の定義ファイル（`package.json`・lock ファイル・`pyproject.toml` など。M1 #25 の一覧）を変えた（`dependency_files`）。(3) プロジェクトのディレクトリの外のファイルを変えた（`outside_project`） | (1) は Issue の完了条件。いまは ② に合格していれば証拠があるが、ゲートの off・observe（#59）が入っても、判定の側で独立に止める。(2) は依存を足す理由を人が PR に書く決まり（CLAUDE.md）で、Okloom には判定できない。依存の自動更新（ロードマップの候補）を入れるときに見直す。(3) モノレポでは、プロジェクトの設定・保護が外のファイルに効かない。外を変える Issue は人が見る |
| 評価役の指摘（`concerns`）を規則に使うか（この Issue で決めること） | 使わない。指摘は PR の評価役の節に載せるだけにする | `test_bypass` はすでに評価役の合否で不合格になる（M1 #24）。残る `not_simplest`・`other` は評価役の判断の幅が大きく、同じ変更でも回ごとに出たり出なかったりする。規則に使うと、自動マージになるかが LLM の揺れで決まり、判定を決定論に置く意味が薄れる。M4 の評価で、指摘とリバートの関係が見えたら決め直す |
| 根拠の残し方 | PR の本文の「何で検証したか（証拠）」の中に「承認判定」の節を置き、判定（自動マージしてよい／人に回す）、当たった規則の種類と根拠と当たったファイル・ラベル（規則ごとに 20 件まで）、差分の大きさを書く。人に回す PR には、`gh pr create --label okloom:needs-review` で作るときにラベルを付ける（ラベルはランナーが `okloom:in-progress` などと一緒に作る）。判定は `run.json` の `approval`（`ApprovalRecord`）に残す。Issue のラベルは変えない（PR が開いている間は取り込み直さない：M1 #28）。自動マージしてよい PR にはラベルを付けない。終了コードは PR を作れば 0 のまま | 人に回す理由を PR だけで読めるようにする。作った後にラベルを足す形だと、付ける前に止まったとき印のない PR が残る。#57 は PR のラベルか `run.json` の判定でマージするかを決められる |
| `run.json` の版 | 版 3 のまま `approval` を足す。合格して判定したときだけ値が入り、それ以外は null。この項目を足す前の版 3 の記録は、無ければ null として読む。`autoMerge` と `hits` が食い違う記録は形の崩れとして読まない | M2 #54 の「項目を足すだけなら版を変えない」 |
| 判定の時点の Issue のラベル | 取り込んだとき（`gh issue list`）に読んだラベルで判定する | 判定に使うラベルを、判定と同じ実行で読んだものに固定する。取り込んだ後に人が付けたラベルは効かないので、合格した後に人が止める方法は #57 で決める |
| Okloom 自身の規則（M2 #53 で先送りにしたこと） | ルートの設定で、上限を 15 ファイル・400 行にし、`CLAUDE.md`・`plugin/`（スキルなど、保護していない部分も含む）・`packages/cli/src/run.ts`・`claude.ts`・`github.ts` を人に回すパスにする。承認判定そのもの（`approval.ts` とそのテスト）は保護されたパスに入れる | `CLAUDE.md` とプラグインのスキルは作業役への指示で、書き換えは人が見る（M2 #53）。`run.ts` は判定をつなぎ push と PR を作る所、`claude.ts` は作業役の権限、`github.ts` は GitHub の操作で、どれも変えると次の実行から安全の前提が変わる。そのほかのランナーの変更（記録・文章・集計など）は自動マージに任せる。判定の規則を作業役が変えると、その変更が自分の判定で通ってしまうので、ゲートや評価役と同じく保護する |
| サンプルの規則 | web-ts・cli-py とも、上限を 10 ファイル・300 行にする。人に回すパスとラベルは書かない（E2E と依存の定義ファイルは保護されたパス） | サンプルの試行の Issue は小さい（M1 #28 の 6 件はどれも数ファイル・数十行）。依存の定義ファイルは規則に関係なく人に回る |
| 確かめ方 | `approval.test.ts` で規則ごとに、当たる入力と当たらない入力（上限ちょうど・大文字小文字の違い・プロジェクトのディレクトリから見たパス・似た名前のディレクトリ）を確かめる。`run.e2e.test.ts` で、規則に当たらない PR（ラベルなし・本文に「自動マージしてよい」・`run.json` に判定）と、Issue のラベルで人に回す PR（`okloom:needs-review` が付く・本文に当たった規則）を、偽の gh（`pr create --label` を足した。本物と同じく、無いラベルは失敗する）で確かめる | 判定は純粋な関数なので規則ごとに単体で、PR とラベルと記録へのつなぎは E2E で確かめる |

## 2026-12-10（M2 #57 自動マージ）

| 項目 | 決定 | 理由 |
|---|---|---|
| 順番の守り方（この Issue で決めること） | Okloom が守る。GitHub のマージキューやブランチ保護は使わない。自動マージ（`packages/cli/src/merge.ts`）は、リポジトリの git の共通ディレクトリの下の `okloom/merge.lock` を排他で作れた実行だけが進め、ほかの実行は消えるまで待つ（`OKLOOM_MERGE_POLL_MS` ごとに見直す。上限は `OKLOOM_MERGE_TIMEOUT_MS`、既定 60 分。過ぎたら PR を人に回す）。印には作ったプロセスの番号・ホスト・実行 ID を書き、同じホストでプロセスがもういなければ消して取り直す。消す直前に印を読み直し、最初に読んだ中身のままのときだけ消す（持ち主が放して終わった直後に、ほかの実行が作った新しい印を消さないため。この競合は、4 つのプロセスで同時に取りに行く単体テストが手元で落ちて見つかった）。順番を持つのは、取り込みからマージ後の検証まで | 個人のリポジトリでも動くこと（Issue の条件）。マージキューは組織のリポジトリでしか使えず、個人の非公開リポジトリではブランチ保護も有料のプランが要る。このリポジトリにもブランチ保護はない（2026-12-10 に `gh api .../branches/main/protection` が 404）。印を実行記録（M2 #54）と同じ git の共通ディレクトリに置くと、同じ clone のどの worktree から動かしても 1 つに決まる。マージ後の検証まで順番を持てば、次の実行は検証済みのベースから取り込む |
| 順番が及ばない範囲 | 別の clone・別のマシンの `okloom run` どうしは、印を共有しないので順番を守れない。その代わり、マージの直前にリモートのベースブランチの先端（`git ls-remote`）が取り込んだコミットのままかを確かめ、進んでいれば取り込み直す。マージは `gh pr merge --match-head-commit` で、判定したコミットが PR の head のときだけ行う。確かめてからマージするまでの数秒に入ったものは、マージ後の検証で見つける。同じ clone で同時に起動した実行の、取り込みのときの `git fetch` の重なり（M1 #22 の前提）はまだ扱わない | リモートに印を置く（ブランチやラベルを印に使う）と、止まった実行の印を片付ける仕組みが GitHub の側に要る。M2 の対象は自チームで 1 台から動かす使い方で、残る隙間は数秒。マージ後の検証があるので、入っても気づける |
| 最新のベースの取り込み方 | 順番を取ったら、ベースブランチを fetch し、PR のコミットが先端を含まなければ、Okloom の worktree で PR のコミットを detach して `git merge --no-ff` で取り込む。衝突したら `git merge --abort` して PR を人に回す（衝突したファイルをコメントに書く）。取り込んだら ①② をもう一度回す（設定と保護されたパスの差分は、取り込んだベースのコミットから見る。出力は `merge-<巡>/`）。合格したら、取り込んだコミットを PR のブランチに push する（早送りなので force push は要らない）。先端を含んでいれば、そのコミットはもう ①② に合格しているので回し直さない | rebase と force push はしない（Issue の条件）。取り込みを PR のブランチに残すと、GitHub の CI も、人が見る PR も、マージされるものと同じ中身になる。取り込みを手元で先に検証してから push するので、落ちた取り込みは PR に載らない |
| 取り込んだ後に落ちたとき | 作業役に直させず、PR を人に回す。③ 評価役も回し直さない | 落ちたのは Issue の変更とほかの変更の組み合わせで、Issue のゴール・完了条件の外にある。直し方（どちらを変えるか）は人が決める。PR 自身の差分は取り込みで変わらないので、完了条件の判定（③）は前の判定のまま使える。評価役は最後に 1 回だけ（設計の原則） |
| 合格した後に人が自動マージを止める方法 | マージの直前に、PR の状態とラベル、Issue のラベルを読み直す。PR に `okloom:needs-review` が付いている・PR が閉じられた・下書きに戻された・人がマージしたときはマージしない（`merge.status` は `stopped`）。Issue のラベルは承認判定にかけ直す：取り込んだ後の差分・最新のベースの設定・いまの Issue のラベル・② の結果で `judgeApproval` をもう一度行い、規則に当たれば PR を人に回す（`escalated`）。止めたい人は PR に `okloom:needs-review` を付けるか、Issue に設定の `escalateLabels` のラベルを付ける。自動マージをそもそもさせないときは、`okloom run --no-merge` で動かすか、設定の `approval` を消す | 状態はラベルで表す（前提）。M2 #56 で判定に使うラベルは取り込んだときのものに固定したので、止める入口はマージの直前の読み直しにする。印を PR に付ける形にすると、止めたことが PR を見ればわかり、Okloom が人に回すときの印と同じになる。承認判定をかけ直すのは、合格からマージまでの間に、ベースの設定（規則）やラベルが変わっても、マージする時点の規則で決めるため。CI を待たない場合、合格からマージまでは数秒しかないので、止める余地は CI を待つ間に限られる |
| GitHub の CI を待つ | push の後、`gh pr view --json statusCheckRollup,mergeStateStatus,...` を読み直し、PR の head が取り込んだコミットになり、head に付いたチェックがすべて終わるまで待つ。必須かどうかによらず、どれかが落ちたら PR を人に回す。ブランチ保護が求める条件（`mergeStateStatus` が `BLOCKED`）は満たされるまで待ち、レビューを求めていれば人に回す。チェックが 1 つもなければ、現れるのを `OKLOOM_MERGE_SETTLE_MS`（既定 60 秒）待ち、それでもなければ CI はないものとしてマージする | 「求められている」チェックを GitHub が示すのはブランチ保護があるときだけで、個人のリポジトリでは CI があっても必須にできないことがある。このリポジトリの CI（Windows と Ubuntu）は手元の ①② では代えられないので、必須かどうかで分けずに、付いているものはすべて待つ。push の直後はチェックがまだ登録されていないことがあるので、現れるのを少し待つ |
| マージの方式 | `gh pr merge --squash --match-head-commit <取り込んだコミット>`。本文に `Okloom-Run: <実行 ID>` を書く。`--delete-branch` は使わず、ブランチは残す | PR は最新のベースの先端を含んでいるので、squash でできるコミットの中身は ①② と CI が確かめたものと同じになる。1 つの Issue が 1 つのコミットになり、リバートも 1 回で済む。このリポジトリの既定の方式も squash。本文の印で、指標（#61）が git の履歴から Okloom のマージを見つけられる。`--delete-branch` は手元のブランチを切り替えるので、利用者の clone で動かすと作業中のブランチに触れる |
| マージの後の確認と自動のリバート（この Issue で決めること） | マージの後、ベースブランチを fetch し、先端を Okloom の worktree に detach して ①② をもう一度回す（出力は `after-merge/`）。落ちたら自動ではリバートせず、「タスク」テンプレートの見出しで Issue を作り（落ちた理由・マージのコミット・リバートの仕方）、`okloom:needs-human` を付ける。Okloom が取り込むラベルは付けない。終了コードは 1 | 1 件ずつ、マージされるものと同じ中身で確かめてからマージするので、マージ後に落ちるのは、ほかの clone のマージが隙間に入ったときか、テストが不安定なとき（#68 のような）か、環境の違いのときに限られる。不安定なテストで正しい変更を戻すと、作業がやり直しになる。リバートも main への確かめていない変更で、それが別の組み合わせで落ちることもある。どれが原因かは人が見て決める。後から来る実行は、落ちたベースを取り込んだ ①② で落ちて人に回るので、壊れたベースの上に自動でマージが積み重なることはない。#61 でマージ後に落ちる頻度を見て決め直す |
| 人に回した PR（`okloom:needs-review`）の扱い | 人がレビューして、人が GitHub でマージする。Okloom は、人が承認した後もマージしない | 人に回すのは、規則に当たって人の判断が要るからで、承認とマージは人の 1 回の操作で済む。Okloom がマージするには、誰がどの権限で承認したかを読む必要があり、入力の安全対策（#58）と同じ問題になる。人がマージするときは、GitHub の「Update branch」で最新のベースを取り込み、CI を待ってからマージするのを勧める。そこで main が壊れても、次の Okloom の自動マージの取り込みの ①② で見つかる |
| 人に回す形 | PR に `okloom:needs-review` を付け、理由（衝突したファイル・落ちた理由・当たった規則・落ちたチェック）と各巡の表を PR にコメントする。Issue のラベルは変えない（PR が開いている間は取り込み直さない：M1 #28）。PR を閉じると、次の `okloom run` が Issue を取り込み直す。終了コードは 0（承認判定で人に回すときと同じ） | 人が見るのは PR で、直すのも PR。M2 #56 で人に回す PR と同じ印にすると、人が見る一覧が 1 つで済む |
| `run.json` | 版 3 のまま `merge`（`MergeRecord`）を足す。自動マージに進んだときだけ入り、それ以外は null。結末（`merged`・`base_failed`・`needs_review`・`stopped`）、理由、順番待ちの時間、各巡（取り込んだベース・取り込んだコミット・①②・承認判定・結末）、マージでできたコミット、マージ後の検証（コミット・①②・作った Issue）を残す。実行の `status` は `pr_created` のまま。`commits` は判定したコミットまでにする（取り込みのコミットとベースの履歴を含めない） | M2 #54 の「項目を足すだけなら版を変えない」。指標（#61）がマージとマージ後の失敗を `run.json` だけで読めるようにする |
| 保護 | `merge.ts`・`merge.test.ts`・`merge.e2e.test.ts` をルートの設定の保護されたパスに入れる | マージするかを決め、止める入口を持つ所で、承認判定（`approval.ts`）と同じく、作業役が変えると検証を緩められる |
| 確かめ方 | `merge.test.ts` で、GitHub の状態から次にすること（マージ・待つ・取り込み直す・止まる・人に回す）を場合ごとに、マージの順番（1 つだけ取れる・放すと取れる・止まった実行の印・別のホストの印・4 つのプロセスが同時に取りに行っても重ならない）を確かめる。`merge.e2e.test.ts` で、偽の gh（`pr view`・`pr edit`・`pr comment`・`pr merge`・`issue view`・`issue create` を足した。`pr merge` は bare リポジトリのベースブランチを本当に進める。状態の読み書きは同時に呼ばれても壊れないよう 1 つずつにした）と手元の bare リポジトリで、合格（進んだベースの取り込み・CI を待つ・マージ・マージ後の検証）・衝突・取り込み後の不合格・Issue のラベルで止まる・チェックの失敗と `--no-merge`・マージ後の不合格（Issue を作る）・順番待ち・別のプロジェクトの 2 つの実行の同時の自動マージを確かめる。本物の GitHub での自動マージは #62 の通し試験で行う | 本物の GitHub に触れずに、ラベル・コメント・マージ・ベースブランチの中身まで E2E で確かめる |

## 未決（次に決めること）

- 戦略セレクタの判定ロジックを、最初はルールベースで作るか（ロードマップの M5 で決める）
- 評価セットの中身（サンプルアプリと記録の形は決定済み。M1 #28 の 6 件のほかに、どの Issue を事例にするかは M4 で決める）
- 構成図（architecture.png）に、上の「検証の仕組みの追加」を描き足すか（いまは architecture.md の本文だけにある）
