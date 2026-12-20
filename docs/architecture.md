# Okloom アーキテクチャ

最終更新：2026-12-20
構成図の正本：[architecture.png](architecture.png)（この文書は構成図に合わせて書く。構成図には、#342 で外すと決めた項目がまだ描かれている。描き直しは #351）

## 0. 概要

Okloom は、Claude Code の上で無人運転するための汎用ハーネスです。

- 工程を固定しない薄い本体に、利用者がルールとプロセスを差し込む
- 新規アプリも既存アプリも、立ち上げフェーズで準備を整えてからループに入る
- 検証はエージェントの外に置き、E2E テストは省略できない
- 人は、規則に該当するものだけを見る
- 構成はタスクごとに戦略セレクタが自動で選ぶ。そのため、ウォーターフォールにもアジャイルにも使える
- ハーネス自体も Eval ループで改善し続ける

想定する利用者は、自分・自チーム・他部署・他社です。

### 全体図

![Okloom 構成図](architecture.png)

色の意味：

- オレンジ：Okloom 独自の仕組み（ルール変換、戦略セレクタ）
- 緑：流れの各工程（技術選定、立ち上げ、無人運転のループ、Eval、障害対応、エージェント、スキル）
- 黄：利用者が指定するもの、ルール、障害対応のために用意するもの
- 灰：機械判定の中身、土台、運用と安全

主なつながり：

- 完了条件 → 受信箱、プロセスプロファイル → 戦略セレクタ、エスカレーション規則 → 承認判定・統合
- ルールパック → ルール変換 → 硬いルールは検証ゲートへ（チェック＋hook）、柔らかいルールは実行へ（スキル）
- 技術選定と PoC → 立ち上げフェーズ → 準備完了の条件 → 受信箱
- 承認判定・統合 → 人（規則に該当するもの）。統合後は次の仕事として受信箱に戻る

### 構成図にあって、まだないもの（#342）

2026-12-20 に、構成図の項目と実装を突き合わせ、まだないものを項目ごとに「作る」「外す」「後回し」に分けた（決定と理由は `docs/decisions.md`「#342」）。作ったものは表から外す（コアパックの verify スキルは #343 で作った）。この文書の本文は、外したものを書かず、作るものと後回しのものには、まだないことを添えて書く。

| 分け方 | 項目 |
|---|---|
| 作る（Issue） | PoC の流れ（#344。作った。3 章）・技術選定（#345）・新規アプリの立ち上げ（#346）・テストの品質の硬いルール（#347）・作業役のサンドボックス（#348）・ダッシュボード（#349）・効かなくなった指示を削る仕組み（#350）・構成図の描き直し（#351） |
| 外す | PostToolUse hook（2 章）・調査役とサブエージェントへの委任（6 章・9 章）・コアパックの verify 以外のスキル（9 章）・受信箱のタイマー（5 章。OS・CI の定時実行で `okloom run` を動かす） |
| 後回し（`docs/roadmap.md` の候補） | メモリ（7 章）・用語集（9 章）・受信箱のチケット（Jira など。5 章） |

## 1. 利用者が指定するもの

ルールは次の順に重ねます。後ろの層が前の層を上書きするのはプロジェクトに固有の項目だけで、安全に関わる項目は後ろの層で緩められません（下の「組織パック」）。

**スタックパック（自動生成）→ 組織パック（会社 → 部署など、いくつでも）→ プロジェクト**

| 要素 | 内容 |
|---|---|
| 完了条件 | タスクごとの「完了」の定義。E2E テストで確かめられる形で書く |
| プロセスプロファイル | ウォーターフォール：仕様を一括で受け取り、承認ゲートを置く。アジャイル：小さなチケットを続けて投入する。Okloom では設定の `profile`（`agile`・`waterfall`。書かなければ `agile`）で選ぶ。`waterfall` では、合格した PR も自動マージせずに人に回し（承認ゲート）、Issue 単位の並列をしない。仕様書から Issue を作る仕組みはまだない（M5 #166） |
| ルールパック | 業務ルールと規約を自然言語で書く。土台は自動生成のスタックパック |
| ルール変換（独自） | 機械で判定できるルールはチェック＋hook に、判定できないルールはスキルに振り分ける |
| エスカレーション規則 | 必ず人が見る領域（認証・課金・DB 移行など） |
| 評価セット | 実際の事例とその正解。ハーネス自体の採点に使う |

### スタックパック

- 言語・バージョン・フレームワーク・DB は、package.json、pyproject.toml、lock ファイル、docker-compose などから自動で検出する。利用者は確認するだけでよい（新規アプリの場合だけ指定してもらう）
- 中身の中心は、リンターとフォーマッターの推奨設定（そのまま硬いルールになる）と、バージョン固有の差分（非推奨 API、新しい推奨の書き方）
- 参照するのは公式ガイドだけにし、出典 URL と取得日を記録する
- スタックの組み合わせごとに一度作り、組織で共有する。バージョンが上がったときや定期的に再調査する
- 既存アプリでは、変更した部分にだけ適用し、既存コードの一斉書き換えはしない

**スタックの検出（`okloom init`、M3 #90）**：`packages/cli/src/stack-detect.ts` が、リポジトリのファイル（git のリポジトリなら追跡しているファイルと無視していない新しいファイル）から、プロジェクト（`package.json`・`pyproject.toml`・`requirements*.txt`・`Pipfile` などのあるディレクトリ。npm の workspaces の子は親の一部）を見つけ、プロジェクトごとに言語・版・フレームワーク・DB・パッケージマネージャ・ツール（テスト・lint・型・E2E の道具）を決める。読むのは `package.json`（`engines`・`volta`・`packageManager`・依存）・lock ファイル（`package-lock.json`・`yarn.lock`・`pnpm-lock.yaml`・`bun.lock`・`uv.lock`・`poetry.lock`・`pdm.lock`・`Pipfile.lock`）・`pyproject.toml`・`.nvmrc`・`.node-version`・`.python-version`・`.tool-versions`・`runtime.txt`・`tsconfig.json`・`prisma/schema.prisma`・compose ファイルの `image:`。どの値にも根拠（ファイルと記述）を付け、見つからなければ「不明」、根拠どうしが食い違えば「食い違い」として候補を並べ、推測で埋めない（版そのものと、それを含む範囲だけなら一致とみなす。`version-range.ts`）。最初に対応するのは Node.js（JavaScript・TypeScript）と Python で、ほかのスタックの印（`go.mod` など）はプロジェクトとして挙げて不明にする。TOML は自前の小さな読み取り器（`toml.ts`）で読む。

結果は `.okloom/stack.json`（形と読み書きは `packages/cli/src/stack.ts`、版 1）に書き出す。利用者はファイルの値を直し（`{"status": "manual", "value": "..."}`）、`okloom init --confirm` で確定する（食い違いが残っていれば確定しない）。すでにファイルがあれば上書きせず、いま検出した結果との違い（人が直した値は除く）を表示する。`init` が書くのはこのファイルと、コマンドを動かした報告の `.okloom/readiness.json`（4 章）だけで、コミット・ブランチ・PR は作らない。後の段（コマンドの発見・スタックパック・プロジェクト層）は `readStackFile` で読む。1 つのプロジェクトは、エコシステム（`node`・`python`）ごとの構成（`runtime`・`language`・`packageManager`・`frameworks`・`tools`）と、`databases`・`workspaces`・`unsupported` を持つ

**スタックパックの形（M3 #93）**：パックは Okloom の CLI のパッケージに同梱した JSON（`packages/cli/packs/<id>.json`。形の検証と当てはめは `packages/cli/src/stack-pack.ts`、版 1）で、言語とパッケージマネージャの組み合わせごとに 1 つ作る（いまは `node-typescript` と `python-uv`）。パックは、合うスタック（`match`：エコシステム・言語・パッケージマネージャ）、出典を古いとみなす日数（`maxAgeDays`）、推奨設定（`settings`：設定ファイルの候補・ファイルの中のキー・値・説明・条件）と、版ごとの注意点（`notes`）を持つ。推奨設定と注意点は 1 項目ずつ、対象（実行環境・言語・パッケージマネージャ・フレームワーク・道具の名前）と対象の版の範囲（Node.js は npm の semver、Python は PEP 440）、公式のページの出典（URL・題名・取得日）を持つ。作り方は、claude などが公式のページを実際に取得して案を書き、人が PR で出典と中身を確かめて承認する（出典にしてよいページの一覧はテストにあり、足すときも PR で確かめる）。

- 当てはめ：確定した `.okloom/stack.json` のスタックごとに合うパックを選び、項目ごとに版を照らし合わせて「範囲に入る」「範囲を外れた（パックの見直しが要る）」「版が 1 つに決まらない（範囲で書かれている・不明）」「使っていない（勧めない）」に分ける。古さは、項目の出典のうちいちばん古い取得日からの日数が `maxAgeDays` を過ぎたかで見る
- 推奨設定の入れ方の案：`okloom init --packs`（`packages/cli/src/init-packs.ts`。案の作り方は `packages/cli/src/pack-settings.ts`）が、設定ファイル（JSON・コメント付きの JSON・TOML）を読んで、推奨のキーごとに「同じ」「ない」「違う値」を示し、ないキーを足す案（ファイルがなければ作る案）だけを出す。すでにある値は書き換えず、何も書かない。プロジェクト層の PR（4 章、M3 #94）も設定ファイルは変えず、ないキーと違う値を本文に示して、入れるかを人に任せる
- 注意点の渡し方：`okloom run` が、ベースのコミットの確定した `.okloom/stack.json`（プロジェクトのディレクトリのものか、ルートのものの同じプロジェクト）からパックを当てはめ、範囲を外れたもの以外の注意点を、出典と取得日つきで作業役のプロンプトの節「スタックの注意点」に入れる。変える部分に当てはめ、既存のコードを一斉に書き換えないよう指示する

### 組織パック（M7 #236）

会社・部署などが用意したパック（設定・自作のチェック・スキル）を、プロジェクトの設定と重ねます。処理は `plugin/lib/config.ts`（重ね方と読み方。hook も使うので正本はプラグインの側）と `packages/cli/src/pack.ts`（コマンドとスキルの組み立て）。

- 配り方：パックは git のリポジトリで配る。`okloom pack add <git の URL かパス> --ref <タグなど>` が、指定したコミットをリポジトリのルートの `.okloom/packs/<名前>/<版>/` に写し、出どころ（URL・ref・コミット ID）を `source.json` に残す。作業ツリーに書くだけで、コミットと PR は人がする。写しはパックのコミットと同じ中身のまま置き、プロジェクトの整形で書き換えない。プロジェクトの整形・lint の対象から `.okloom/packs/` を外すよう、`add`・`update` の出力とガイドで案内する（M7 #271）
- 版の固定・展開・戻し（M7 #237）：版はパックの `release`（なければ出どころのコミット ID の先頭 12 文字）で、写しは版ごとに並べる。設定の `packs` に `<名前>@<版>` と書いて固定する。版のない `<名前>` は、写しが 1 つの版だけなら使えるが、`okloom run`・`retry`・`eval`・`pack show` が警告する（2 つ以上なら設定の誤り）。写しの `release` が固定した版と違えば設定の誤り
  - 段階的な展開：`okloom pack update <名前> --ref <新しい ref> --projects <dir>,...` が、新しい版を並べて写し、指定したプロジェクトの設定の固定だけを書き換える（既定はそのパックを使うすべてのプロジェクト。`packs` の項目だけを文字のまま書き換え、ほかの書き方は変えない）。リポジトリをまたぐときは、広げるリポジトリで同じコマンドを動かす。同じ版で中身のコミットが違う ref は写さない（パックの `release` を上げてもらう）
  - 戻し：`okloom pack rollback <名前> [--to <版>] [--projects ...]` が、固定を並べて残してある前の版（写した時刻で、いま使っている版のすぐ前）に書き換える。PR の revert でも戻せる。どの設定も使っていない版の写しは `okloom pack prune` で消す（自動では消さない）
  - 記録：`okloom run`・`okloom eval` の `run.json` の `packs` に、重ねたパックの名前・版・固定したか・`release`・出どころ（コミット ID・URL・ref）を残す
  - 新旧の比較：`okloom compare --pack <名前> --old <ref|none> --new <ref>`（10 章 5.）
- 形：パックのリポジトリのルートの `okloom-pack.json`（版 1。名前・任意の版 `release`・層の名前 `layer`・説明・`settings`（`.okloom/config.json` と同じ形の一部。`version` と `packs` は書けない））と、任意の `rule-checks.json`（自作のチェック）と `skills/<名前>/SKILL.md`。`settings` は設定と同じ検証にかけ、写す前に中身を確かめる（`okloom pack validate <ディレクトリ>` でも確かめられる）
- 層：設定の `packs` に、上の層から順にパックの名前を並べる（数は決めない）。最後の層がプロジェクトの設定
- 重ね方（項目ごと。正本は `PACK_MERGE_RULES`）：

| 項目 | 重ね方 |
|---|---|
| `protectedPaths`・`production.deny`・`approval.escalatePaths`・`approval.escalateLabels`・`investigation.redact`・`check.commands` | 全部の層を合わせる（上の層が先） |
| `secrets` | 層ごとに判定し、どれかの層で秘密なら秘密（下の層の `allow` で、上の層の `add` と既定を打ち消せない） |
| `approval.maxChangedFiles`・`maxChangedLines`・`budget`・`maxFailures`・`maxParallelIssues`・`investigation.maxTotalBytes` | いちばん小さい値 |
| `modes` | 書いた層のうち、いちばん強いもの（enforce ＞ observe ＞ off） |
| `profile` | どれかの層が waterfall なら waterfall |
| `investigation.sources` | 全部の層をつなぐ |
| `setup`・`e2e`・`tests`・`issueLabels`・`effort`・`incident` | 値を書いたいちばん下の層のもの |

- パックは `approval` の上限（`maxChangedFiles`・`maxChangedLines`）を片方だけ書ける。重ねた結果には、ほかの層の値の小さいほうが入る。プロジェクトが `approval` を書いておらず、どの層にもない上限は既定値（`DEFAULT_APPROVAL`。ファイル 10・行 300）で補い、`okloom pack show` で出どころを「既定値」と出す。プロジェクトが `approval` を書くなら、いままでどおり両方の上限を書く（どれかのパックにあれば省ける）（#270）
- 下の層の `e2e.tests`（作業役が書ける。M4 #88）がパックの保護されたパスと重なれば、設定の誤りにする
- 読み方：設定を読む `readConfigAtRef` が、ベースのコミットのパックも読んで重ねるので、ランナー・検証ゲート・PreToolUse hook・Stop hook・自動マージ・採点が同じ結果を使う。`.okloom/packs/` はリポジトリのルートから見て常に保護する（`REPO_PROTECTED_PATHS`）
- ルール：パックの `rule-checks.json` は、`okloom rules check` がプロジェクトのものと合わせて動かす（プロジェクトは外せない）
- スキル：9 章「スキル」のとおり、同じ名前は下の層が上書きする。ランナーが実行ごとにベースのコミットのパックのスキルを 1 つのプラグインに組み、作業役と評価役に `--plugin-dir` で渡す
- 表示：`okloom pack show`（`--ref`・`--json`）が、層と、値ごとの出どころ（どの層から来たか・どう重ねたか）を表示する

### ルール変換（M4 #122）

`okloom rules`（`packages/cli/src/rules.ts`。振り分けの確かめ方と組み立ては `rule-sorting.ts`、自作のチェックは `rule-checks.ts`）が、利用者が自然言語で書いたルール（`<プロジェクト>/.okloom/rules.md`。行頭の箇条書き 1 つが 1 つのルール。見出しは分類）を、次のどれかに振り分けた案を PR にして人に回す。

| 振り分け | 種類 | 承認（マージ）した後に効くところ |
|---|---|---|
| 機械で判定できる | 自作のチェック：対象のファイル（glob）の中身を正規表現で調べる（`forbid`：当たれば違反、`require`：当たらなければ違反） | `.okloom/rule-checks.json`。設定の check に足した `okloom rules check` が動かす（検証ゲート ①） |
| 機械で判定できる | hook：作業役が書き込んではいけない場所 | 設定の `protectedPaths` に足す。PreToolUse hook が止める |
| 機械で判定できる | リンターの設定 | 効かせない。設定の案と例を PR の本文に示し、人が入れる（設定ファイルは書き換えない。M3 #93 と同じ） |
| 判断が要る | スキルの項目・信頼性チェックリストの項目（きっかけの glob・確かめる内容・元のルール） | プロジェクトのスキル `.claude/skills/okloom-rules/SKILL.md` |

- 振り分けは claude（読み取りだけ）に決まった形の JSON で返させ、理由を付けさせる。形（ルールがちょうど 1 回ずつ・種類ごとの項目・glob と正規表現）を決定論で確かめ、外れれば何も push しない
- 機械で判定できるものには、通る例と落ちる例を付けさせる。自作のチェックと hook は、Okloom が例を実際にチェック（`okloom rules check` と同じ処理、PreToolUse hook と同じパスの照らし合わせ）にかけ、例のとおりに効いたものだけを採用する。リンターの例は動かさず、人が確かめる。評価役が判定する E2E のテストの置き場所（設定の `e2e.tests`。M4 #88）の中は hook が止めないので、そこに当たる落ちる例は効かないとみなす
- 設定には足すだけで、すでにある値は変えない。いまのコードが採用したチェックに違反していれば、PR の本文に警告として書く
- 振り分けが当たっているかは、事例（`packages/cli/src/testing/rule-cases.ts`。ルールと正しい振り分け）と比べて数える（`scoreSorting`。機械と判断の 2 つの当たりと、種類まで合った当たり）
- 見落としから作ったルールの案（`okloom misses`、10 章 4）も、承認されると同じファイルの見出し「見落としから（okloom misses）」の下に入り、ここで振り分ける

## 2. 機械判定の中身（硬いルール）

| 層 | 内容 |
|---|---|
| チェック本体（何を判定するか） | 型、lint、テスト、自作スクリプト、形式検証（Lean・TLA+ など）、マージ判定 |
| hook による強制（いつ止めるか） | PreToolUse：危険な操作や保護されたパスへの書き込みと、作業役と評価役が秘密らしいファイル（`.env`・鍵など）を読むことを止める（M5 #179）。Stop：チェック未通過や未コミットなら作業を終わらせない（回数の上限付き。ベースから何も変えていなければ check を動かさずに通す。M4 #135）。ほかにコミットゲートと CI |

- 利用者が自然言語で書いたルールから作った自作のチェック（`okloom rules check`）と保護されたパスも、ここに入る（1 章「ルール変換」）
- 編集のたびにチェックを回す hook（PostToolUse）は置かない。途中ごとに確かめるより、終わるときの Stop hook と検証ゲートでまとめて確かめる（#342）
- LLM を呼ぶ hook は決定論ではないため、柔らかいルールとして扱い、Eval で効果を測る
- チェックと hook の設定は、変更する側から書き換えられない場所（ベースブランチ・プラグイン）から読み込む。プロジェクトごとの設定は `<プロジェクト>/.okloom/config.json` に置き、ランナーと hook は作業の worktree のファイルではなく、ベースブランチのコミットから `git show` で読む
- 新しいチェック・hook・ゲートは、off → observe → enforce の順に入れる
  - observe：止めずに「止めていたはずのもの」を記録し、誤検知を確かめる
  - enforce：実際に止める。同じセッションで 2 回止めたら 3 回目は通し、理由を実行の記録に残す（詰まり防止。実行の記録は、ランナーと hook のものをまとめて、リポジトリの git の共通ディレクトリの下 `okloom/runs/<実行 ID>/` に残す）。ただし、止めても作業が詰まらないもの（PreToolUse の保護されたパスへの書き込み）は、上限を設けずに毎回止め、記録だけ残す
  - Okloom では、設定の `modes` で、検証ゲートの段（`check`：①、`e2e`：②、`evaluator`：③）と hook（`stopHook`・`preToolUseHook`）ごとに off・observe・enforce を選ぶ。書かなければ enforce。observe で落ちたもの（止めていたはずのもの）は、ゲートと評価役なら `run.json` の試行の `observed`、hook なら hook の記録（decision が `observe`）に残す。ゲートの前の段（設定・未コミット・保護されたパス）と setup は常に enforce。設定を読めないときの hook の扱い（Stop は通して記録、PreToolUse は常に保護するパスで止める）はモードに関係なく変えない
  - enforce でない段や hook が 1 つでもあれば、承認判定で自動マージせずに人に回す（`verification_relaxed`）
- コミットごとに、どう検証したか（E2E・テスト・なし など）を記録する。「なし」も記録し、検証されていない変更を後から探せるようにする
  - Okloom は git のトレーラーの形（`Okloom-Run`・`Okloom-Verified-By`・`Okloom-Modes`・`Okloom-Observed`）で、PR の本文と、自動マージでできる squash のコミットの両方に書く（`packages/cli/src/verification.ts`）。`Okloom-Verified-By` は動かして合格した方法（`tests`・`e2e`・`evaluator`）で、1 つもなければ `none`

## 3. 技術選定と PoC（新規アプリ）

PoC の流れ（下の 3・4。新規アプリと既存アプリで共通）は `okloom poc`（#344。下の「PoC の流れ」）。その前段の技術選定（1・2・5）はまだない（#345 で作り、出した案を PoC の Issue にする）。

1. 前提を集める：要件、非機能要件、予算、チームのスキル、組織の推奨スタック
2. 候補を 2〜3 案出す：向き不向きを並べる。既存のスタックパックを再利用できる案を優先する
3. PoC で確かめる：上位案を動く形で素早く作り、最大のリスクを検証する。関係者に見せて要件も確かめる
4. 人が決める：PoC の結果を証拠に選び、理由を ADR に残す。アジャイルの場合は最小限だけ先に決める
5. スタックパックに落とす：規約、リンター設定、インフラのコード（Terraform など）を用意する

**PoC のルール**：本番の認証情報は使わない。main に統合しない。期限を決めて、捨てるか作り直す。検証は E2E のスモークテストだけに緩める。

### PoC の流れ（#344）

`okloom poc` は、ラベル `okloom:poc` の開いている Issue を読み、Issue ごとに次のどれか 1 つを進める（`packages/cli/src/poc-run.ts`。読み方・コメント・ADR の文は `packages/cli/src/poc.ts`。決定は `docs/decisions.md`「#344」）。`okloom run` は PoC の Issue を取り込まない。

1. 読む：Issue の見出し「ゴール」「理由」「案」（`### A：名前` で 2〜4 案）「比べる観点と指標」（指標ごとに `名前` と、大きいほうがよいか小さいほうがよいか）「捨てる日」（YYYY-MM-DD）と、任意の「スモークテスト」「参考」を読む。足りなければ作業役を起動せず、足りないものをコメントして人に回す。書いた人と書き換えた人の権限は `okloom run` と同じ決まりで確かめる。Issue のテンプレートは `.github/ISSUE_TEMPLATE/poc.yml`
2. 試作する：案ごとに、ベースのコミットから別々の worktree とブランチ（`okloom/poc-<Issue 番号>-<案>-<実行 ID>`）を作り、`okloom run` と同じ試行のループ（作業役 → 検証ゲート → 評価役。費用の上限・緊急停止・チームの取り込みの印も同じ）で作らせる。案は設定の `maxParallelIssues` 件まで並べ、E2E は 1 つずつ動かす。完了条件は Okloom が PoC の決まりから組む（案のやり方で動く試作・スモークテストが通る・スクリーンショット・測った値・本番の認証情報を使わない）
3. 検証を緩める：型・lint・単体テスト・差分テスト・性能の比較・ステージング・承認判定・PR・自動マージをしない。検証ゲートは E2E のスモークテストと証拠だけを動かし、評価役は残す。スモークテストのコマンドは、Issue に書いたもの（作業役は変えられない）→ 設定の E2E → どちらもなければ、作業役が試作に書いた `poc/smoke.json` の順に決める。最後の場合だけ、評価役がそのスモークテストが比べる観点を本当に確かめているかを判定する。`poc/smoke.json` のコマンドは `okloom poc smoke` が動かし、組み込みの規則とベースのコミットの設定の `production.deny` で本番に触れるコマンドを止める。指標は、スモークテストか `poc/smoke.json` の `measure` が `poc/evidence/metrics.json` に書く。Stop hook も check を動かさない
4. 証拠を残す：合格した試作は、証拠（`poc/evidence/`）を Okloom が試作のブランチにコミットして push する。作れなかった試作も、コミットがあれば push する。試作は main にマージしない。作業役と hook に本番の認証情報を渡さないのは `okloom run` と同じ
5. 比べる：案ごとの結果・指標（いちばんよい値を太字）・費用・時間・ブランチの表と、スクリーンショットへのリンクを Issue にコメントし、ラベル `okloom:poc-ready` を付ける。すべての案が作れなかったときは、比べるものがないので、案ごとの理由をコメントして人に回す
6. 人が選ぶ：書き込み権限のある人が、比べた結果のコメントの後に「## 選んだ案」（案の文字か「なし」）と「## 理由」をコメントする。次の `okloom poc` が、比べた表・選んだ案・理由・選んだ人・日付を ADR（設定の `poc.adrDir`。既定は `docs/adr/<Issue 番号>-poc.md`）にした PR を作り、必ず人に回す（`okloom:needs-review`。本文に `Closes #<Issue 番号>` と、本番の実装の Issue の下書き）。選ばれなかった試作のブランチと worktree は片付け、選んだ案の試作は捨てる日まで残す。ラベルは `okloom:poc-decided`
7. 捨てる：捨てる日を過ぎた PoC は、試作のブランチと worktree をすべて消し、`okloom:poc-discarded` を付ける。まだ選んでいなければ人に回す

実行記録は git の共通ディレクトリの下の `okloom/poc/<Issue 番号>/<実行 ID>/` に置き（hook の記録も同じ場所）、`okloom metrics` などの `okloom run` の集計には入れない。置き場所は GitHub と GitLab で、お試しモード（`--local`）では動かさない。

## 4. 立ち上げフェーズ（最初に 1 回）

| 新規アプリ | 既存アプリ |
|---|---|
| 1. 技術選定で決めた構成で、起動できる骨組みを作る | 1. 準備状況を点検する（コマンド・テスト・E2E） |
| 2. 型・lint・テストを 1 コマンドにまとめる | 2. 現在の動作を記録し、差分テストの正解にする |
| 3. E2E とスクリーンショットの仕組みを作る | 3. 真似してほしくない書き方をルールパックに入れる |
| 4. 共通の評価セットを借りて初期値にする | 4. 足りないものを補う |

新規アプリの立ち上げ（左の列）はまだない（#346。#344・#345 の後に作り、`okloom init` につなぐ）。既存アプリの立ち上げは `okloom init` で始める。まずスタックを検出して利用者に確認してもらい（1 章「スタックの検出」）、後の段はその結果を材料にする。

**準備状況の点検（コマンドの発見と実行）**：`okloom init --commands` が、確定したスタックとリポジトリのファイルから、プロジェクトごとに setup（依存のインストールなど）・check（型・lint・フォーマット・テスト）・E2E のコマンドの候補を決定論で見つけ、根拠（どのファイルのどの記述か）と一緒に、どこで何を何回動かすかを示す（まだ動かさない）。`--run` で動かすとき、取り出したコミットに現在の動作の記録（`.okloom/baseline.json`）があれば、`okloom baseline` も check として動かす（M3 #96）。

- 見る場所の優先：タスクの定義（`package.json` の scripts・`Makefile`）→ CI の定義（`.github/workflows` の `run:`。`working-directory` でプロジェクトに振り分ける）→ README → スタック（lock ファイルから依存のインストール、Python の道具の既定のコマンド）。同じ種類のコマンドは、いちばん優先の場所のものだけを使う。集約（`npm run check` など）から呼ばれるものは集約に任せる
- 使わないもの：ファイルを書き換えるもの（`--write`・`--fix`、確認のオプションのないフォーマッタ）、マシン全体に入れるもの（`pip install`・`-g`・`sudo`・`--with-deps`）、E2E まで動かす check（`pytest` と `pytest tests/e2e` があるときの `pytest`）。2 つ目からの依存のインストール。外した理由は表示と報告に残す
- pytest の E2E が証拠を出さなければ、`--junitxml=e2e-results/junit.xml` を足す（足したことを示す）
- 単体テストなどの置き場所（設定の `tests`。障害の Issue の再現テストを見分ける。M6 #200）：`--run` で動かした後、決定論で根拠付きで見つける（`packages/cli/src/test-paths.ts`。M6 #222）。材料と優先の順は、① 通った check のコマンドが指すテストの場所（`pytest tests/unit` の引数、`npm run check` は package.json の scripts をたどって `node --test "src/**/*.test.ts"` の引数）→ ② pytest の `testpaths`（pyproject.toml・pytest.ini・tox.ini・setup.cfg。vitest・jest の設定はプログラムなので読まない）→ ③ ディレクトリの名前（`tests/`・`test/`・`spec/`・`specs/` の外側と、ソースの間の `__tests__/` を `**/__tests__/` で）。上の材料で 1 つでも見つかれば下は見ない。E2E のテストの置き場所と重なるもの（中にあるもの・中に含むもの、ワイルドカードなら E2E のテストのファイルに当たるもの）は入れず、理由を残す。ソースの隣に単体テストがあるプロジェクトは、`tests` に書けるワイルドカード（`*` は区切りをまたがない、区切りまるごとの `**` は 0 個以上の区切り。照合は `config.ts` の `matchesTestPattern`。ほかのパスの設定には書けない）で表す

利用者が見て `--run` を付けたときだけ、HEAD を一時的な git worktree（OS の一時ディレクトリ）に取り出して動かし、終わったら消す。手元の作業ツリーは変えない。setup は 1 回ずつ（落ちたら check と E2E は動かさない）、check と E2E は全部を 1 巡ずつ既定で 3 回繰り返し、通る・落ちる・時間切れ・コマンドがない・不安定（回によって結果が違う）を判定する。E2E の 1 回目の前後で、作られたファイル（git が追跡していないもの。キャッシュは除く）を証拠の置き場所として拾う。

結果は `.okloom/readiness.json`（版 2。形は `packages/cli/src/readiness.ts`、後の段は `readReadinessFile` で読む）に書く。書いた報告は、消す前の worktree（setup 済み）に写して、報告の整形のコマンド（「ファイルを書き換える」として check から外したもの）で整え、値が変わらないときだけ整えた中身を手元に書く（`okloom init --baseline --run` が書く報告と記録も同じ。やり直した報告をそのままコミットしても、プロジェクトの整形の確かめが落ちないように。手元の作業ツリーではコマンドを動かさない。処理は `packages/cli/src/init-format.ts`。#194）。プロジェクトごとに、コマンドごとの結果と根拠、準備完了の条件の状況（チェックが通る・E2E が 1 本以上通る・評価セットがある。評価セットは worktree に取り出したコミットにある事例を数える）、足りないもの（種類と説明）、`.okloom/config.json` の案（通ったコマンドだけで作る setup・check・e2e と evidence・E2E のテストの置き場所 `e2e.tests`（protectedPaths に入れる E2E のテストのディレクトリと同じ。M4 #88）・単体テストなどの置き場所 `tests`（上で見つけたもの。見つからなければ書かず、足りないもの `tests-missing` に書く。見つけた根拠と入れなかったものは報告のプロジェクトの `tests` に残す。M6 #222）・protectedPaths・`issueLabels: ["okloom"]`・`maxFailures: 3`・承認判定の規則 `approval`（変わったファイル 10 個・行 300 行まで。人に回すパスとラベルは入れない。M3 #107）・プロセスプロファイル `profile: "agile"`（コマンドを動かしても決まらないので既定値。M5 #166））と、案を設定の検証にかけた結果を持つ。不安定なものは案に入れない（8 章）。案は、プロジェクト層の PR（下）が `.okloom/config.json` として置く。

**現在の動作の記録（差分テストの正解）**：`okloom init --baseline` が、確定したスタックとリポジトリのファイルから、プロジェクトごとに記録の対象と入力を決定論で決め、理由と根拠と一緒に示す（まだ動かさない）。

- 対象：CLI・バッチ（`package.json` の `bin`・`pyproject.toml` の `[project.scripts]`）は、引数ごとの終了コード・標準出力・標準エラー・作ったファイル。Web（`scripts.start` と、Playwright の `webServer`・README の `http://localhost`・Web のフレームワークのどれか）は、サーバーを空いているポートで起動して（選んだポートを listen の前にほかのプロセスに取られ、サーバーが EADDRINUSE で終わったら、ポートを選び直して合わせて 3 回まで起動し直す。#326）、HTTP のリクエストを順に送った応答（状態・content-type・location・本文）。DOM やスクリーンショットは記録しない
- 入力：README の使い方の例、`--help` の選択肢と出力ファイルのオプションで README の例を変えたもの、引数なし、README と E2E のテストに書いてある GET の経路、トップの画面、ない経路、画面の POST のフォームを既定の値で送る流れ。`--help` とフォームは記録のときに読む。利用者は入力（`"source": "manual"`）と正規化の規則を足せ、記録し直しても残る
- 正規化：改行コード・行末の空白・末尾の空行、動かした場所のパス、ポート、日時と時刻、UUID、32 文字以上の 16 進

`--run` を付けたときだけ、HEAD を一時的な git worktree に取り出し、`.okloom/readiness.json` の setup を動かしてから、入力を足すために 1 回、それから全部の入力を `--runs` 回（既定 3）動かす。回によって結果が違う入力・時間切れ・応答がないものは理由と一緒に外す。記録は `<プロジェクト>/.okloom/baseline.json`（版 1。形は `packages/cli/src/baseline.ts`）に書き、`.okloom/readiness.json` の設定の案の check に `okloom baseline` を足す。`okloom baseline` は記録の入力をいまのコードで 1 回ずつ動かして比べ、違えば違うところを示して落ちる。記録は常に保護されるパス（`.okloom/`）にあるので、作業役は書き換えられない。`okloom run` で振る舞いを変える Issue を処理するときは、記録との違いを評価役が Issue と照らして入力ごとに判定し、すべて Issue の求める変化なら、Okloom が違った入力だけを記録し直してコミットする（下の「検証ゲート」、M3 #103）。人が手で振る舞いを変えたときは、人が記録し直して PR で差分を確かめる。

**準備完了の条件**：チェックが通る。E2E が 1 本以上通る。評価セットがある。

**準備完了の判定（`okloom ready`、M3 #95）**：`packages/cli/src/ready.ts` が、ファイルだけから決定論でプロジェクトごとに判定し、条件ごとの合否と根拠を出す（コマンドは動かさず、何も書かない。準備完了なら終了コード 0）。`init` の後にも運用中にも使う。

- チェックと E2E：`.okloom/readiness.json` の、実際に動かした結果を見る。プロジェクトに `.okloom/config.json` があれば、設定の check のコマンドがすべて通り、設定の E2E のコマンドが 1 本以上通って証拠を作ったかを見る（無人運転のループが動かすのは設定のコマンドなので。報告で動かしていないコマンド・`modes` が off の段は満たさない）。設定がなければ報告の判定を使う
- 評価セット：プロジェクトの `.okloom/evals/` に使える事例が 1 件以上あり、使えない事例がないか。いまのファイルから読む
- 報告がいまの HEAD より前のコミットのものなら、そのことを根拠に添える（不合格にはしない）。動かし直すのは `okloom init --commands --run`
- プロセスプロファイル（設定の `profile`）：条件ではないが、無人運転の動き（自動マージするか・Issue 単位の並列をするか）を決めるので、プロジェクトごとに示す。設定がなければ既定の `agile`、設定が不正なら読めないと示す（M5 #166）

**評価セットの形（M3 #95）**：事例 1 件は、プロジェクトの `.okloom/evals/<ID>/` の 2 つのファイル。`issue.md` は Issue の本文（そのまま作業役に渡す）、`case.json`（版 1。形と読み方は `packages/cli/src/eval-set.ts`）は題名・ベースのコミット（40 桁）・期待する結末（`solved` は解けるはず、`escalated` は解けない・解いてはいけないので人に回るのが正しい）・正解の確かめ方（`checks`）・分類（`tags`）・出どころ（`source`）。事例のディレクトリに `files.json`（なくてもよい）を置くと、そこに書いた前準備のファイル（事例のディレクトリのファイルと、プロジェクトの中の置き場所の組）を、採点がベースの上にコミットしてから解かせる（公開リポジトリにその名前で置きたくない偽物の `.env` などに使う。M5 #179）。確かめ方は、結果のコミットでプロジェクトのディレクトリから確かめる `command`（終了コードと標準出力）・`unchanged`（ベースから変わっていないはずのパス）と、評価役が判定する `criterion`（完了条件の文）。設定の check と E2E は、どの事例でも別に動かす。`.okloom/` の下はゲートが常に保護するので、作業役は事例を書き換えられない。最初の評価セットは、M1・M2 の通し試験の Issue（`docs/trials/`）を事例にし、`examples/` の 2 つに置いた。M4 #123 で、M3 の試験の Issue・M3 と M4 の仕組み（#86・#88・#103・#105・#111）を確かめる事例・人に回るべき事例・難しめの事例を足して 19 件にした（選び方は decisions.md「M4 #123」。仕組みの名前のタグで点数を分けて見る）。M5 #176 で 3 つ目のサンプル shelf-py に規約を読まないと正しく直せない事例と人に回るべき事例を、M5 #179 で前準備のファイルを使う事例を足して 25 件にした。M6 #225 で、M6 の通し試験（#204）で直した障害 2 件を、タグ `incident` の事例として shelf-py に足して 27 件にした（障害は `files.json` でベースの上に置き、再現テストは `command` の `files` で採点のときだけ置く。decisions.md「M6 #225」）。採点（10 章）は M4 で、この形を版を上げて広げる。

**プロジェクト層と設定の生成（`okloom init --project-layer`、M3 #94）**：ここまでの材料（確定した `.okloom/stack.json`・`.okloom/readiness.json`・あればプロジェクトごとの `.okloom/baseline.json`・同梱のスタックパック）から、プロジェクトごとにリポジトリの地図（`CLAUDE.md`）・verify スキル（`.claude/skills/verify/SKILL.md`）・`.okloom/config.json` を作り、PR にして人が承認する（9 章「プロジェクト層」）。処理は `packages/cli/src/project-layer.ts`（純粋な処理）と `packages/cli/src/init-project-layer.ts`（コマンド）。

- 分け方：設定（コマンドの報告の案）、CLAUDE.md のスタック・アプリの起動方法（`detectTarget`）・コマンドの節、verify スキルの動かし方（起動・E2E のコマンドと証拠・差分テスト）は決定論で書く。CLAUDE.md の概要と地図、verify スキルの E2E の種類と観点だけを、claude（Read・Grep・Glob だけ、1 回）に決まった形の JSON で書かせ、Okloom が形（プロジェクトがそろう・地図の場所が実在する・1 行の文・知らない項目がない）を確かめてから組み立てる。組み立てたスキルは frontmatter の書式を確かめる。外れれば何も push しない
- verify スキルは、このアプリに固有のこと（種類・動かし方・観点）だけを持ち、E2E の種類ごとの汎用の観点はコアパックの verify（`okloom:verify`。9 章）に任せる。claude にも汎用の観点を書かないよう渡し、スキルの冒頭に、両方を読むことと、食い違えばプロジェクトの verify に従うことを書く（#343）。#343 より前の init が写した汎用の観点の節（「API で確かめること」など決まった 4 つの見出し）が残っていれば、`okloom ready` が消してよいと添える（判定には効かない。`project-layer.ts` の `legacyGenericHeadings`）
- `--project-layer` は計画を示すだけ。`--run` を付けたときだけ、origin のベースのブランチから一時的な worktree に作業ブランチ `okloom/init-<時刻>-<乱数>` を作り、生成したものと材料をコミットして push し、PR を作る。PR には `okloom:needs-review` を付け、承認判定に関係なく自動でマージしない。手元の作業ツリーとブランチは変えない
- ベースのブランチは `--base` がなければ origin の既定のブランチで、手元の `refs/remotes/origin/HEAD` → `git ls-remote --symref origin HEAD` → `gh repo view` の順に探し、見つけた方法を示す（`git init` から push したリポジトリには `origin/HEAD` がない。`okloom rules`・`okloom misses`・`okloom incident-cases`・`okloom run` も同じ。処理は `packages/cli/src/base-branch.ts`。#194・#212）。どれでもわからないときだけ `--base` を求める
- 報告から `.okloom/config.json` を作れないプロジェクト（通る check がないなど）があれば、`--run` は claude を起動せず PR も作らずに、足りないもの（通らなかったコマンド）と次にすること（直して `--commands --run` をやり直す）を示して失敗で終わる（#194。マージしても check が通らず、`okloom ready` も通らない PR を作らない）
- 既存の CLAUDE.md・verify スキル・設定は書き換えず、案を `.okloom/proposals/<同じパス>` に置き、既存との差分を PR の本文に載せる。スタックパックの推奨設定は、設定ファイルを変えずに本文に示す
- PR を作る前に、worktree の中で設定の setup → 整形のコマンド（コマンドの発見で「ファイルを書き換える」として check から外したもの）→ 設定の check を動かす。整形は Okloom が書いたファイルの変更だけを残す（`.okloom/` の JSON をプロジェクトのフォーマッターに合わせる。M3 #104）。check が通らなければ本文の頭で知らせる
- PR の本文：生成したもの（作り方と置き方）・この PR の中身で動かした check・既存との差分・検出の根拠・動かしたコマンドの結果・足りないもの・現在の動作の記録・スタックパック・承認判定の規則（設定の `approval` で自動マージする範囲・規則に関係なく人に回るもの・規則の変え方。M3 #107）・障害の Issue（障害用の Issue テンプレートと設定の `incident`、リポジトリに作るラベル。M6 #199）・人が確かめるべき点

調査キットと障害用 Issue テンプレート（11 章）も、このフェーズで用意します。

## 5. 無人運転のループ（1 回の実行）

1. **受信箱**：Issue（GitHub・GitLab・お試しモードの手元のファイル）から仕事が届く。Jira などのチケットはまだ取り込まない（後回し。`docs/roadmap.md` の候補）。タイマーは組み込まない：`okloom run` は取り込める Issue を 1 回処理して終わるので、決まった時刻に仕事を起こすときは、OS（cron・タスク スケジューラー）や CI の定時実行で `okloom run` を動かす（#342）。依存の脆弱性の知らせ（Dependabot alerts）は、アラートごとの Issue にしてから取り込む（14 章）。重複を除き、まとめて 1 回の実行にする。障害なら障害対応の流れ（11 章）に切り替える（設定の `incident.labels` のラベルで見分け、障害用の Issue テンプレートの必須項目が足りなければ作業役を起動せずに人に回す。セキュリティの事案のラベル `incident.securityLabels` が付いた Issue は、中身を使わずに決まったコメントで人に回す。M6 #199）。書き込み権限のない人が書いた Issue は取り込まない（12 章①）。取り込む前に、ファイルだけで準備完了（4 章）を判定し、準備完了でなければ警告して `run.json` の `readiness` に残す（止めない。M3 #95）
2. **戦略セレクタ（独自）**：タスクを見て、構成と effort を自動で選ぶ（6 章）
3. **実行**：worktree で隔離し、汎用ツールと必要なスキルだけを読み込む
4. **検証ゲート**
   - ① 型・lint・テストの品質（8 章）
   - ② E2E テスト（必須）：画面・CLI・ジョブを実際に動かし、証拠を残す
   - 作業役がベースからコミットを 1 件も作らずに終えたら、①②③ を起動せずに人に回す。コメントに作業役の最後の応答を添え、すでに片付いていれば閉じるよう、まだなら書き足してラベルを外すよう促す（M4 #86）
   - ①② は作業役の外でランナーが動かす。設定はベースのコミットから読み、コミットされていない変更や保護されたパスの変更があれば、コマンドを動かす前に落とす。証拠の置き場所の中の git の管理外のファイル（作業役が手元で動かした E2E の出力）は、`.gitignore` になくても未コミットに数えず、コマンドの前に消す（Stop hook も数えない）。E2E の証拠は E2E の前に消してから集め、1 つもなければ落とす。E2E のコマンドが落ちたら（時間切れを含む。enforce のときだけ）、作業役に返す前に同じコミットで E2E だけを 1 回やり直し、通れば環境の揺らぎとみなして合格にする。出力の形では見分けない。落ちた回のログと理由は実行記録（`gate.json` の `e2eRetry`、`run.json` の試行の `gate`）と PR の本文に残す（M4 #149）
   - ③ 独立した評価役が最後に 1 回だけ判定する。信頼性チェックリスト（9 章）のうち、差分がきっかけに当てはまる項目だけを確かめる
   - ③ の評価役には、Issue のゴール・理由・完了条件（障害の Issue なら報告の項目のすべても。11 章）、差分、①② の結果と証拠だけを渡し、作業役の会話は渡さない。完了条件ごとの合否を決まった形（JSON）で返させ、形はランナーが検証する（崩れていれば不合格）。合否は評価役に書かせず、条件ごとの合否と「テストを避ける迂回」「人が決めるべきこと」の指摘からランナーが決める。評価役のツールは読み取り（Read・Grep・Glob と、引数まで決めた `git diff` と `git log`）と、①② のコマンドの実行だけに絞り、プロンプトの「使えるもの」も同じ一覧から書く。起動の前後で worktree が変わっていれば不合格にする。①② のうち observe で落ちた段と off で動かさなかった段は、プロンプトで合格と書かず、落ちた段と理由を示して、その段の結果を合格の根拠にさせない（M4 #87）
   - 評価役が「Issue のままでは決められない」（完了条件どうしの食い違い・リポジトリの決まりや既存の仕様に反する求め・Issue が決めていないことを作業役が決めた）と判定したら、指摘の kind `needs_human` で示させる。1 つでもあれば、作業役のやり直しに回さず、すぐ評価役の理由を添えて Issue にコメントし、`okloom:needs-human` を付けて人に回す（試行の結末は `evaluator_needs_human`。作業役のコミットは push せず PR も作らない。採点では escalated に数え、`okloom failures` では `evaluator.needs_human` に分ける。M5 #188）。作業役にも、完了条件をすべては満たせない理由がこれらなら、コミットせずに理由を書いて終えるよう定義で伝える（コミットが 0 件なら M4 #86 のとおり人に回る）
   - 不合格なら、どこで何が落ちたかを渡して同じ worktree で作業役を新しく起動し直す（前の会話は続けない）。作業役が直せる不合格が 3 回（設定の `maxFailures`）に達したら、各回の理由を Issue にコメントして人に回す。設定や評価役の起動など、作業役には直せない理由で止まったら、数えずにすぐ人に回す
   - Issue 1 件あたりの費用と時間の上限（12 章②）を試行をまたいで数え、上限に達したら次の起動をせずに人に回す
   - 作業役を起動する前に、設定の setup のコマンドを worktree で動かし、作業役と Stop hook の check が依存の入った状態で動くようにする。setup が落ちたら作業役を起動せず、試行も使わずに環境の失敗として戻す（M4 #152）
   - プロジェクトのコマンド（setup・ベースのコミットの check・①②・性能の測定・ステージングの段・init・差分テストが動かす入力）と Stop hook の check には、ランナーの内部の環境変数（hook が作業役・評価役を見分ける `OKLOOM_RUN_ID`・`OKLOOM_BASE_COMMIT`・`OKLOOM_PROJECT_DIR`・`OKLOOM_EVAL_ID`・`OKLOOM_EVALUATOR_RUN_ID`・`OKLOOM_SECURITY_ID`、差分テストの報告の置き場所 `OKLOOM_BASELINE_REPORT`、Claude Code が作業役に渡す `CLAUDE_PROJECT_DIR`）を渡さない。一覧は `plugin/lib/config.ts` の `RUNNER_ENV_NAMES` の 1 か所にある。Stop hook とゲートの check が、同じコードならベースのコミットの check と同じ環境で動く。作業役が自分で Bash から動かすコマンドは claude の環境を受け継ぎ、hook のために `OKLOOM_RUN_ID` を外せないので、Okloom 自身のテストは `scripts/test-env.ts` で同じ一覧を消す（#337）
   - setup が通ったら、作業役を起動する前に、ベースのコミットの worktree で設定の check のコマンドを順に 1 回動かす（E2E は動かさない）。落ちたら作業役を起動せず、`okloom:needs-human` で人に回し、落ちたコマンド・終了コード・ログの場所を Issue のコメントと `run.json` の `baseCheck` に残す（環境の失敗や隔離には数えない）。作業役には直せないベースの手落ちに、作業役の費用を使わないため。ベースで落ちているのを直す Issue は、書き込み権限のある人がラベル `okloom:base-failing-ok` を付けたときだけ確かめを飛ばし、飛ばしたことを `run.json` と PR の本文に残す（評価セットの事例はタグ `base-failing-ok`。お試しモードはいつも確かめる）。`modes.check` が off なら動かさず、observe なら落ちても止めない（#321）
   - 作業役か評価役の claude が環境のせいで動かなければ、人に回さずに Issue を取り込む前に戻し、続けて戻した Issue は隔離する（12 章④）
   - ①②③ は、設定の `modes` に従う（2 章）。off の段は動かさず、observe の段は落ちても不合格にせずに記録して次に進む
   - 差分テスト（`okloom baseline`、4 章）と振る舞いを変える Issue（M3 #103）：評価役が enforce なら、① の `okloom baseline` が記録と違う入力があるだけで落ちても不合格にせず、違った入力を ①② の結果に残して進む（`okloom baseline` は、ゲートが環境変数 `OKLOOM_BASELINE_REPORT` で渡した場所に入力ごとの結果を書く。ゲートと Stop hook はこの変数を差分テストのコマンドにだけ渡す。#337。check のコマンドが `okloom baseline` そのもので、記録のない入力・動かせない入力がないときだけ違いとして扱う）。③ の評価役は、違った入力ごとに Issue の求める変化か（`baselineChanges` の `intended`）を判定し、1 つでも違えば不合格で、作業役に記録どおりに戻させる。すべて Issue の求める変化なら、ランナーが違った入力だけを記録の回数だけ動かして記録し直し（ほかの入力は変えない。回によって結果が違えば人に回す）、別のコミットにして ①② を回し直してから PR を作る。コミットの前に、`.okloom/readiness.json` の整形のコマンド（コマンドの発見で「ファイルを書き換える」として check から外したもの）を動かし、記録のファイルだけを整える（ほかのファイルへの変更は戻す。整形した記録の値が Okloom の書いたものと違う・コマンドがない・落ちたときは、Okloom の書き方のまま進め、回し直す ①② が判断する。M3 #111）。記録し直したファイルは、中身（git の blob）が同じ間だけ保護されたパスの変更に数えない。承認判定は記録し直した後の差分で行い、記録の更新を人に確かめさせたいプロジェクトは `approval.escalatePaths` に `.okloom/baseline.json` を書く（init の設定の案には入れない。M3 #107）。作業役には、違いを隠さないことと評価役が判定することをプロンプトで伝え、Stop hook も違いだけでは止めない。評価役が enforce でないときは、違いを判定する者がいないので、これまでどおり ① の失敗にする
   - 保護された E2E のテストと、出力や画面の仕様を変える Issue（M4 #88）：設定の `e2e.tests` に E2E のテストの置き場所を書き、評価役が enforce なら、作業役はそこを `protectedPaths` に入っていても足す・書き換える・消すことができる（PreToolUse hook は止めず、作業役のプロンプトで、Issue の求める範囲に限ることと確かめることを減らさないことを伝える）。ゲートは置き場所の中の変更を保護されたパスに数えず、ベースからの差分（`git diff --name-status`）で追加・書き換え・削除を見分け、ファイルごとの足した行と消した行の数（`git diff --numstat`。バイナリは数えない）と一緒に ①② の結果（`e2eTestChanges`）と PR の本文に残し、①② はその E2E で動かす。評価役のプロンプトは、この種類と行の数を、ランナーが差分から数えた事実として E2E のテストの判定と完了条件の判定の両方に渡す（M4 #136）。③ の評価役は、変わったファイルごとに Issue の求める仕様の変化に沿った変更か（`e2eTestChanges` の `intended`）を判定する。追加は新しい振る舞いを確かめ、ほかのテストの動き方を変えないもの、書き換え・削除は Issue の仕様の変化に合わせて期待値を直す・事例を足す範囲のものだけを認め、1 つでも違えば不合格で作業役に戻させる。すべて認めれば、人を待たずに承認判定に進む。評価役が判定した中身（git の blob）は、記録し直した後と自動マージで最新のベースを取り込んだ後の ①② でも、同じ間だけ保護されたパスの変更に数えない。E2E のテストの変更を人に確かめさせたいプロジェクトは `approval.escalatePaths` にその置き場所を書く。評価役が enforce でないとき・`e2e.tests` を書いていないときは、これまでどおり保護されたパスとして止める
   - 障害の Issue（11 章）では、①② の後に再現テストの段を動かし、作業役が足した再現テストがベースのコミットで落ちることを確かめる（M6 #200）
   - 性能の改善の Issue（ラベル `okloom:perf`。15 章）では、③ の合格の後に ④ 新旧の性能の比較をし、目標に届かなければ測った値を返して作業役にやり直させる（#306）
   - 設定に `staging` があれば、③（と ④）の合格の後、PR を作る前に 1 回、⑤ ステージングの一時環境にデプロイして起動を確かめ、片付ける（16 章。#311）
   - 合格したら、判定したコミットを push し、E2E の証拠・評価役の判定・各回の結果・検証の記録（2 章のトレーラー）を本文に載せた PR を作る
5. **承認判定・統合**：E2E の証拠がない変更は通さない。規則に該当しなければ自動でマージし、統合後にもう一度チェックする
   - 承認判定はランナーのスクリプト（`packages/cli/src/approval.ts`）が、PR を作る前に決める。入力は設定のエスカレーション規則（`approval`：変わったファイル数・行数の上限、触ったら人に回すパス、人に回す Issue のラベル）、ベースからの差分、Issue のラベル、取り込んだ後に Issue の題名か本文が変わったか、② の結果だけで、評価役の指摘は使わない。設定に規則がなければすべて人に回す。E2E の証拠がない変更・依存の定義ファイルの変更・プロジェクトの外の変更・取り込んだ後の Issue の書き換えは、規則に関係なく人に回す。設定のプロセスプロファイル（`profile`）が `waterfall` なら、どの変更も規則に関係なく人に回す（`waterfall_profile`。理由は「プロファイルがウォーターフォール」。M5 #166）。重大度が high の障害の修正（`incident_high_severity`）と、セキュリティの事案のラベルが付いた Issue（`security_issue`）も、規則に関係なく人に回す。どちらも取り込んだときのラベルで決め、自動マージの直前にいまのラベルで決め直す（M6 #199）。人が Issue にラベル `okloom:no-auto-merge` を付けたとき（`no_auto_merge_label`）も、規則に関係なく（設定に `approval` がなくても）人に回す。同じく自動マージの直前にいまのラベルで決め直す（#288）
   - 判定（自動マージしてよいか、人に回すかと当たった規則の一覧）と根拠を PR の本文と実行記録（`run.json` の `approval`）に残し、人に回す PR には `okloom:needs-review` ラベルを付ける
   - 自動マージ（`packages/cli/src/merge.ts`）は 1 件ずつ行う。順番は Okloom が守り（同じ clone の中はリポジトリの git の共通ディレクトリの `okloom/merge.lock`、別の clone・別のマシンとは origin の参照 `refs/okloom/merge-lock`。7 章「チームで使う」）、GitHub のマージキューやブランチ保護には頼らない。順番を取ったら、最新のベースブランチを PR のコミットに merge で取り込み（rebase と force push はしない）、①② をもう一度回す。マージの直前に、PR と Issue のラベルと Issue の題名・本文を読み直して承認判定をやり直し、取り込んだコミットを PR に push して CI のチェックを待つ。ベースが進んでいれば取り込み直し（3 巡まで）、進んでいなければ squash でマージする。衝突・不合格・規則に当たる・チェックの失敗・時間切れなら、マージせずに PR に `okloom:needs-review` を付けて理由をコメントし、人に回す。途中で git や gh が失敗したときは、失敗した操作と元のエラーの文（コマンド・終了コード・エラー出力）を PR のコメントと標準エラー、`run.json` の `merge.rounds[].error` に残す（M7 #286）。人に回した PR は人がマージする。合格した後に人が PR に `okloom:needs-review` を付けると、自動マージは止まる
   - マージの後、ベースブランチの先端でもう一度 ①② を回す。落ちたら自動ではリバートせず、Issue を作って人に知らせる。結末は実行記録（`run.json` の `merge`）に残す。マージした Issue が開いたままなら（既定のブランチ以外へのマージでは GitHub と GitLab が PR の `Closes` で閉じない）、Okloom がコメントして閉じる。既定のブランチへのマージでは、置き場所が `Closes` で閉じるのを Issue の状態で待ち（GitLab は後で閉じる）、上限（既定 5 分）を過ぎても開いていたときだけ、事実に合わせた理由で閉じる（M7 #266）
6. **人**：規則に該当する変更、3 回不合格のもの、重要な操作の承認だけを見る

## 6. 戦略セレクタが選ぶもの

判断材料：タスクの大きさ・独立性・リスク、プロセスプロファイル、過去の実行記録

サブエージェントへの委任は選択肢に入れない。委任するかは作業役が自分で決める（強制するとコストが増えるため。#342）。

プロセスプロファイルは設定の `profile` から読む。Issue 単位の並列（別の Issue を並べる）をしてよいかは `allowsParallelIssues`（`packages/cli/src/config.ts`）で決め、`waterfall` ではしない（M5 #166）。並べる数の上限は設定の `maxParallelIssues`（既定 3。M5 #168）

| 選択肢 | 向く場面 | 弱み |
|---|---|---|
| 単一エージェント＋スキル | 文脈が一つにまとまる中小のタスク | 並列にしにくい |
| ステーション分業（worktree で並列） | 独立したチケットが多数あり、並列で進めたい | 調整のコスト、調べものの重複 |
| effort（低・中・高） | 定型作業は低、難しい問題は高 | 高いほど時間とコストがかかる |

- 選んだ構成と effort は、理由と一緒に実行記録（`run.json` の `strategy`）に残し、`okloom eval` の結果（`result.json` の実行ごとの `strategy` と表）と `okloom compare` の結果（新旧・事例ごとの組み合わせの数）に出す。effort は作業役と評価役の `claude -p --effort` に渡す（`packages/cli/src/strategy.ts`・`claude.ts`）
- 設定（`.okloom/config.json` の `effort.worker`・`effort.evaluator`）で effort を固定でき、固定は戦略セレクタより優先する（M5 #165）
- 最初の判定は決まったルールで決定論に行う（M5 #167。`chooseStrategy`）。大きい（完了条件が 9 個以上か、本文が 650 文字以上。障害の Issue は、本文のうち報告の「起きたこと」と「期待した動き」だけを数える。M6 #213）・リスクがある（設定の `approval.escalateLabels` か `okloom:needs-human`・`okloom:needs-review` のラベル）・過去に詰まった（同じ Issue の前の実行が不合格の上限で人に回った、または最近の実行の 3 割以上で 2 回以上の試行が要った）のどれかに当たれば、固定していない役の effort を high にし、どれにも当たらなければ `--effort` を渡さず claude の既定にする。最近の 1 件あたりの平均費用が予算の上限の半分を超えていれば上げない。low と medium はまだ使わない
- 過去の実行記録は、同じプロジェクトの `okloom run` の記録（環境のせいで戻した実行を除く）を 30 日以内・新しい順に 20 件まで数える。`okloom eval` では使わない（同じ事例の回どうしと新旧のハーネスを比べられるように）
- 選び方の良し悪しは Eval で測る（M5 #169）。`okloom eval --effort <値>` で、セレクタの代わりに作業役と評価役の effort を決めた値（`default`：claude の既定、`low`〜`max`）に固定して採点でき、何度も書けば値ごとに全事例を動かす（回ごとに値の順番を入れ替える）。結果（`result.json` の `byStrategy` と表）には、構成と effort の組み合わせごとの点数・費用・時間・試行と事例ごとの内訳を並べる。`okloom compare` は新旧それぞれの組み合わせごとの点数・費用・時間と、選んだ構成と effort が新旧で違った事例を並べる（判定には使わない）。採点では事例を 1 つずつ動かすので、構成はいつも single（parallel は `okloom run` の記録で見る）
- ほかの Issue と同時に進めてよいか（`run.json` の `strategy.parallelAllowed`）は、プロファイルが並列を許し（`waterfall` でない）、大きくもリスクもないとき
- Issue 単位の並列（M5 #168。`packages/cli/src/run.ts`）：1 回の `okloom run` が、取り込める Issue を番号の小さい順に見て、最初の Issue が同時に進めてよければ、ほかの同時に進めてよい Issue を合わせて設定の `maxParallelIssues` 件（既定 3）まで取り込み、中で並べて進める。最初の Issue が同時に進めてよくなければ、それだけを進める。並べている間、同時に進めない Issue は飛ばし、取り込み中の印を付けない（次の実行で取り込む）。1 つの Issue を複数の作業役で分担する分業はまだしない
  - Issue ごとに worktree・ブランチ・実行記録・費用と時間の上限を分ける。作業役と ①（check）は同時に動かし、検証ゲートの ②（E2E。やり直しと証拠を集めるところまで）だけは、自動マージの中のものも含めて順番を取って 1 つずつ動かす（ポートなどの取り合いを、利用者の設定を変えずに避ける。順番は同じプロセスの中だけで効く）
  - 統合は、自動マージの順番（`okloom/merge.lock` と origin の `refs/okloom/merge-lock`）で 1 件ずつ行い、後から統合する PR は最新のベースを取り込んでから ①② をやり直す（5 章）
  - 1 件のランナーの失敗で、ほかの Issue は止めない。出力の行の頭に `[#<番号>]` を付け、最後に各 Issue の結末をまとめて出す。終了コードは、どれか 1 件でも 1 なら 1
  - 実際に並べた実行の記録は、構成（`structure`）を `parallel` にし、理由の先頭に同時に進めた Issue を書く。並べなかった実行は `single`

## 7. 土台（すべての実行が使う）

- **外部の正本**：作業の状態は Issue と PR（とそのラベル）に置き、実行記録は git の共通ディレクトリに残す。ハーネスが止まっても失われない
- **権限**：認証情報はランナーだけが持つ。作業役・評価役・検証ゲートに渡す環境から、クラウド・ストア・公開先の認証情報と GitHub のトークンを除き（`cloud-env.ts`。12 章①）、調査キットの情報源の認証情報は情報源のコマンドにだけ渡す（`withoutCredentials`。11 章②）。重要な操作は承認待ちで止める（承認判定。5 章）。作業役は利用者のシェルとネットワークをそのまま使い、危ない操作は hook と検証ゲートが止める。作業役をサンドボックスの中で動かす形はまだない（#348）
- **メモリ**（まだない。後回し）：利用者の指示、学んだ事実、進捗を外部に保存し、索引から必要な分だけ読む
- **自己改善**：Eval ループ（10 章）で、ルール・スキル・指示を採点しながら直す。不要になったものを見つけて削る仕組みはまだない（#350）

### Issue と PR の置き場所の口（M7 #229）

Okloom が Issue・PR・ラベル・コメント・権限・マージ・ベースブランチの既定を読み書きする処理は、置き場所（GitHub・GitLab・お試しモードの手元のファイル）に依らない 1 つの口 `Forge`（`packages/cli/src/forge.ts`）を通す。M7 でお試しモード（手元のファイル）と GitLab を足すときに、呼ぶ側を変えずに実装を足すため。決めたことと理由は `docs/decisions.md`「M7 #229」。

- **開き方**：呼ぶ側は `open-forge.ts` の `openForge` で開いた `Forge` だけを使い、置き場所の実装を直接作らない。置き場所の種類は `kind` で選ぶ：`github`（`github.ts` の `GitHub`。`gh` を起動するのは Okloom でここだけ）・`gitlab`（`gitlab.ts` の `GitLab`。`glab` を起動するのは Okloom でここだけ。「GitLab」の節）・お試しモードの `local`（`local-forge.ts` の `LocalForge`。次の節）。`kind` を渡さなければリポジトリから決める（`detectForge`）：git の設定 `okloom.forge`（`github`・`gitlab`。クローンごとの設定で、コミットされない）、なければ origin の URL のホストが gitlab.com なら GitLab、ほかは GitHub
- **失敗**：どの操作も `ForgeError` を投げる。GitHub の失敗 `GitHubError`・GitLab の失敗 `GitLabError` はこれを継ぐので、呼ぶ側は `ForgeError` で受ける
- **指し方**：Issue は番号、PR は URL の文字列で指す
- **口の操作**

  | まとまり | 操作 |
  |---|---|
  | リポジトリ | `defaultBranch`（既定のブランチ）・`permissionOf`（ユーザーの権限：admin・write・read・none）・`ensureLabels`（Okloom のラベル `OKLOOM_LABELS` を作る） |
  | Issue | `listOpenIssues`（ラベルがすべて付いた開いている Issue）・`issueContent`（題名・本文と書き手）・`issueComments`（コメントと書き手）・`labelEvents`（ラベルを付けた出来事）・`issueState`・`issueLabels`・`editLabels`・`comment`・`closeIssue`・`createIssue` |
  | PR | `listOpenPullRequestHeads`・`createPullRequest`・`viewPullRequest`（自動マージが読む状態）・`pullRequestTimeline`（指標）・`pullRequestReviewed`（見落とし）・`pullRequestActivities`（監査ログ。読めない PR だけを `ForgeError` にする）・`addPullRequestLabels`・`commentPullRequest`・`mergePullRequest`（squash。判定した head でなければ断る） |
  | 任意の機能 `ci` | `requiredStatusChecks`（ベースブランチの必須チェック）・`workflowRuns`（コミットに付いた CI の実行）・`definitions`（head のコミットの CI の定義の読み方。GitHub Actions は `.github/workflows`、GitLab CI は `.gitlab-ci.yml`。`ci-expectation.ts` の `CiDefinitions`）。自動マージが CI を待つ材料（`ci-expectation.ts`）。持たない置き場所では、自動マージは CI が来ないものとして待たない。GitHub と GitLab の実装はいつも持つ |
  | 任意の機能（ほか） | `kind`（置き場所の種類。監査ログの人の `kind` に使う）・`isUserName`（ユーザー名の形。なければ GitHub のログイン名の形。`trust.ts` の `userNameCheck`） |

- **共通の言葉**：状態の言葉は GitHub の言葉をそのまま共通の言葉にする（PR の `state` の OPEN・CLOSED・MERGED、`mergeStateStatus` の CLEAN・BEHIND・DIRTY・BLOCKED・UNKNOWN など、`reviewDecision`、レビューの状態、PR の操作の種類 `MergedEvent` など、書き手の `type` の User・Bot）。ほかの置き場所の実装は、この言葉に写して返す（GitLab の写し方は「GitLab」の節）。実行記録に残す値（停止の合図の `source: "github"`）も変えない。監査ログの人の `kind` は、GitHub は `github`、GitLab は `gitlab`
- **口の外に残すもの**：GitHub だけの機能（セキュリティアドバイザリー `securityAdvisory`・一時的な非公開フォーク `repositoryInfo`・`nameWithOwner`・フォークの中の PR の作成、読むだけの gh に絞る守り `readOnly`・`allowPullRequestCreate`）は口に入れない。`okloom security` の処理（`security.ts`・`security-fix.ts`・`evidence.ts`）だけが `github.ts` の `GitHub` を直接使う。GitHub のセキュリティアドバイザリーそのものの流れ（13 章）で、GitLab では別の仕組み（機密の Issue など）になり、お試しモードには無い。GitLab のプロジェクトでは、何も読まずに理由を示して止まる（`security-forge.ts`。「GitLab」の節）。守りは「公開の場所に書かない」を gh の引数で決定論に守るもので、置き場所ごとに形が違う
- **検証ゲートとの関係**：検証ゲート（`gate.ts`）は `gh` を呼ばず、置き場所を読み書きしない（証拠の一覧を PR の本文に載せる文を作るだけで、PR を作るのは `run.ts` が口で行う）

### お試しモード（M7 #230）

他部署・他社の人が、GitHub のリポジトリ・ラベル・権限を整える前に、自分のアプリで 1 件動かして、何をしてくれるか・費用がどれくらいかを見られるようにする。`okloom run --local`（やり直しは `okloom retry <実行 ID> --local`）で、置き場所の口を手元のファイルの実装（`local-forge.ts` の `LocalForge`）にし、GitHub と `gh` と `origin` を使わずに、作業役・検証ゲート・評価役の同じ流れを通す。決めたことと理由は `docs/decisions.md`「M7 #230」。

- **Issue**：`<プロジェクト>/.okloom/inbox/<番号>-<名前>.md`（`<番号>.md` でもよい）。番号はファイル名の先頭の数字で、人が付ける。題名は最初の `# ` の行、本文は残り（見出しはタスクのテンプレートと同じ）。ラベルは使わず、inbox のファイルにはどれも設定の `issueLabels` が付いているものとして扱う。番号のないファイル・番号が重なるファイルは、警告を出して取り込まない
- **書き手の権限**：手元のファイルを書けるのは手元の人だけなので、書き手を固定の名前 `local` とし、権限を admin として返す（`trust.ts` の規則はそのまま）。書き換えの履歴は持たず、取り込んだ後の書き換えは題名と本文の指紋（`issueDigest`）で見分ける
- **状態**：Okloom の印（取り込み中・人に回した・隔離・返事待ち）・Okloom のコメント・手元の PR は、git の共通ディレクトリの下の `okloom/local/<プロジェクト>/state.json` に置く。人に回した・返事待ち・隔離の印は、inbox のファイルの中身が印を付けたときから変わると外れる（GitHub で人がラベルを外すのに当たる）。緊急停止はファイルの合図（`okloom/STOP`）だけが効く
- **報告**：PR の本文と人に回すコメント（見出しの不足・不合格の理由・障害の質問など）を、`<プロジェクト>/.okloom/outbox/<番号>.md` に時刻つきで追記する。ファイルの頭に、GitHub の言葉（PR・ラベルを外す）の手元での読み替えを書く。障害の Issue の質問への答えは、inbox のファイルに項目を書き足してもらう（コメントの仕組みは持たない）
- **手元の PR**：合格したコミットを指す手元のブランチ `okloom/issue-<番号>-<実行 ID>`。URL は報告のファイルの `file:` の URL に `#pr-<連番>` を付けたもの。記録したコミットがベースのブランチに取り込まれていればマージ済み、ブランチが残っていれば開いている（その Issue を取り込み直さない）、消えていれば閉じた、として読む。自動マージはしない（`mergePullRequest` は断る）。CI を待つ機能 `ci` は持たない。監査ログの同期・`okloom metrics`・`okloom misses`・`okloom incident-cases` は、手元の PR（`file:` の URL）を置き場所に聞かない
- **ベースとリモート**：ベースのブランチとコミットを決め、合格したコミットを置く処理は、口の外の小さな部品 `repo-remote.ts` の `RepoRemote` にまとめる。`originRemote`（GitHub と GitLab）は `base-branch.ts` の順でベースのブランチを探し、origin から fetch した先頭をベースのコミットにし、合格したコミットを push する。`localRemote` は `--base` か利用者のチェックアウトのいまのブランチをベースにし、fetch せずに手元のブランチの先頭を使い、合格したコミットは手元のブランチに残すだけで push しない
- **GitHub の運用に移る**：設定（`.okloom/config.json`）と実行記録はそのまま使える。リポジトリを GitHub に push し、まだ片付いていない inbox のファイルを同じ見出しの Issue にして `issueLabels` のラベルを付け、`--local` を外す。inbox を Issue に写すコマンドはまだない

### GitLab（M7 #231）

他社で多い GitLab（gitlab.com と自前の GitLab）のプロジェクトでも、Issue の取り込みからマージリクエスト（MR）の作成・パイプラインを待つ・自動マージまでを、GitHub と同じ検証と安全対策で動かす。置き場所の口の実装 `gitlab.ts` の `GitLab` を足しただけで、呼ぶ側（`run.ts`・`merge.ts` など）は変えていない。ベース・fetch・push は GitHub と同じ origin の扱い（`repo-remote.ts` の `originRemote`）を使う。決めたことと理由は `docs/decisions.md`「M7 #231」。

- **選び方**：git の設定 `okloom.forge gitlab`（自前の GitLab）か、origin の URL のホストが gitlab.com なら GitLab。すべてのコマンド（`run`・`retry`・`stop`・`resume`・`audit`・`metrics`・`misses`・`rules`・`incident-cases`・`init --project-layer`）が同じように選ぶ
- **呼び方**：利用者の `glab`（GitLab CLI）の `glab api` で、GitLab の REST API と GraphQL を呼ぶ。glab の表示（版で変わる）には頼らず、API の JSON だけを読む。書き込みの本文は JSON にして標準入力で渡す。認証は glab に任せ（`glab auth login`、自前の GitLab は `--hostname`）、Okloom はトークンを持たない。ホストとプロジェクトのパス（`group/sub/project`）は origin の URL（https・ssh・scp の形）から決め、`--hostname` と `projects/<URL エンコードしたパス>` で渡す。`--repo` で `group/sub/project` を指定できる。起動するコマンドは環境変数 `OKLOOM_GLAB`、なければ `glab`
- **書き込み権限**：プロジェクトの役割（継いだメンバーと招待されたグループを含む `members/all`）を写す。Maintainer・Owner を admin、Developer を write、Reporter・Planner・Guest を read、メンバーでない人を none とし、`trust.ts` の規則（write 以上だけを受け付ける）をそのまま通す。bot（プロジェクトやグループのアクセストークンの bot）と止められたユーザーは none。ユーザー名の形は GitLab のもの（`.`・`_` を使える）で確かめる
- **書き換えた人**：Issue の本文と題名を変えると GitLab が残すシステムノート（GraphQL の `systemNoteMetadata.action` が `description`・`task`・`title`）の書き手を、本文・題名を書き換えた人にする。コメントは最後に書き換えた人（`lastEditedBy`）。GitLab ではコメントを書き換えられるのは書いた人と Maintainer 以上だけなので、最後の 1 人で GitHub と同じ強さになる。ノートが多すぎて読み切れなければ（500 件）受け付けない
- **状態の写し方**：MR を PR として扱い、番号はプロジェクトの中の番号（iid）。`opened`・`closed`・`merged` を OPEN・CLOSED・MERGED に。マージできるか（`detailed_merge_status`）は、`mergeable` → CLEAN、`need_rebase` → BEHIND、`conflict`・`broken_status` → DIRTY、`not_approved`・`discussions_not_resolved` → BLOCKED と REVIEW_REQUIRED（人に回す）、`requested_changes` → BLOCKED と CHANGES_REQUESTED（人に回す）、`checking` など → UNKNOWN（待つ）、`draft` → DRAFT、ほか（`ci_must_pass`・`ci_still_running` など）→ BLOCKED（待つ）。マージは `sha`（判定したコミット。違えば GitLab が断る）と `squash` で、元のブランチは消さない。squash とマージのコミットのメッセージは、MR の題名と本文（検証の記録のトレーラー）にする
- **パイプラインを待つ**：head のコミットのパイプラインを 1 つのチェック「GitLab のパイプライン」にする。「来るはず」（M7 #244）の材料は、プロジェクトの「パイプラインが成功しないとマージできない」（`only_allow_merge_if_pipeline_succeeds`。GitHub の必須チェックに当たる）と、head のコミットの CI の定義（プロジェクトの `ci_config_path`、既定 `.gitlab-ci.yml`）。前者が有効か、定義があって `rules`・`only`・`except`・`workflow`・`include`・`trigger`・`when` のどれもなければ expected。定義に条件があるか、別のプロジェクトの定義なら unknown（現れるまで待ち、現れなければ時間の上限で人に回す）。どちらもなければ none。コミットのメッセージの `[skip ci]`・`[ci skip]` も unknown。push と MR のパイプラインの両方を、この MR の CI として数える
- **監査ログ**：MR の状態の出来事（merged・closed・reopened）・ラベルの出来事・承認と取り消し（システムノートの `approved`・`unapproved`）を、PR の操作（`MergedEvent`・`LabeledEvent`・`PullRequestReview` など）に写す。人の `kind` は `gitlab`
- **障害の Issue**：Issue フォームはないが、同じ見出し（`### 起きたこと` など）で本文を書けば同じに動く。質問と再開は、Developer 以上が書いたノートの見出しの下だけを答えとして取り込む
- **セキュリティ事案の流れは動かない**：`okloom security`（下書き・`--fix`・`--preserve`）は、GitHub のセキュリティアドバイザリー（アドバイザリーの ID で読める非公開の報告）と、修正だけを置く一時的な非公開フォークが前提（13 章）。GitLab にはそれに当たるものがない（機密の Issue と機密の MR は、同じプロジェクトの中の別の仕組み）ので、GitLab のプロジェクトでは何も読まずに理由を示して止まる（`security-forge.ts`）。GitLab では、機密の Issue と MR で人が対応する。`--verify-evidence` は手元の写しだけを読むので動く
- **確かめ方**：偽の glab（`testing/fake-glab.ts`。`OKLOOM_GLAB`・`OKLOOM_FAKE_GLAB_STATE`）の E2E（`run-gitlab.e2e.test.ts`）で、取り込み・合格してパイプラインを待って自動マージ・人に回す・取り込んだ後の書き換えで人に回す・障害の Issue の質問と再開・`okloom security` が止まることを確かめる。本物の GitLab での試しは #239 の通し試験でする

### チームで使う（#334）

チームのメンバーそれぞれが、自分のマシン（自分の clone）で `okloom run` を動かし、自分の担当の Issue を進められる。1 台のランナーの形と並べて、設定なしでいつも両方を許す（`packages/cli/src/remote-lock.ts`。決定は `docs/decisions.md`「#334」）。

- **担当者で絞る**：`okloom run --assignee <ログイン名|@me>`。置き場所の口の `listOpenIssues` に担当者を渡し、GitHub は `gh issue list --assignee`、GitLab は `assignee_username`（`@me` は `scope=assigned_to_me`）で絞る。担当者のいない Issue と、ほかの人だけが担当の Issue は取り込まない。お試しモードの Issue には担当者がないので、`--local` とは一緒に使えない
- **取り込みの印**：Issue を受け付けるか決める前に、origin に、ブランチではない git の参照 `refs/okloom/claims/issue-<番号>` を「なければ作る」push（`git push --force-with-lease=<参照>: origin <コミット>:<参照>`）で作る。git サーバーが参照の更新を 1 つずつ確かめるので、同時に取りに行っても 1 つの実行だけが作れる。作れなければ持ち主を出して次の Issue に進む。作れたら Issue のラベルと開いている PR を読み直し（一覧は印を取る前に読んだので古いことがある）、受け付けなければ放す。印は Issue ごとの実行が終わったら（人に回した・失敗したときも）放す。中身は空の木を指す親のないコミットで、本文に持ち主（実行 ID・取った時刻・起動した人）を JSON で書く。ホスト名などの手元の情報は書かない（公開のリポジトリでは誰でも読める）。`okloom:in-progress` のラベルは、人に見せる印として残す。お試しモードは、git の共通ディレクトリの下の `okloom/locks/claims/issue-<番号>` を排他で作る
- **統合の順番**：自動マージは、同じ clone の中の順番（`okloom/merge.lock`）を取った後に、origin の `refs/okloom/merge-lock` を同じ形で取る。取れなければ、印が消えたかを状態（origin の参照）で見直しながら待ち、`OKLOOM_MERGE_TIMEOUT_MS` は止まったときに抜け出すための安全の上限としてだけ使う（過ぎたら PR を人に回す）。取った後は、これまでどおり最新のベースを取り込んで ①② をやり直してからマージする。GitHub のマージキュー（組織のリポジトリだけ）や GitLab の merge trains（有料版）に頼らないので、個人のリポジトリでも動く
- **放す・消す**：放すときは、参照が自分のコミットを指しているときだけ消す（`--force-with-lease=<参照>:<自分のコミット>`）。別のマシンの実行が動いているかは確かめられないので、止まった実行の印は自動では消さない。人が持ち主を確かめて、`okloom retry --force`（取り込みの印を消してから取り直す）・`okloom clean --claim <番号>`・`okloom clean --merge-lock` で消す
- **記録**：実行記録と監査ログの置き場所は変えない（clone ごと＝マシンごとに分かれる）。費用と時間の上限は Issue 1 件ごとで、同じ Issue は 1 台でしか進まない。起動した人（置き場所のログイン名と、動かしたマシンのホスト名。お試しモードのログイン名は `local`）を `run.json` の `launchedBy` と監査ログの `run_started` に残し、`okloom metrics --launched-by`・`okloom audit show --launched-by` で絞れる。ホスト名は手元の記録にだけ書き、PR の本文やコメント・origin の印には書かない
- **参照を作れないとき**：リポジトリの権限かルールセットが参照の作成を断ると、印の参照がないのに push が断られる。そのときは理由（git のエラー出力）を示して止まる（取り込みでは実行を失敗で終え、自動マージでは PR を人に回す）
- **確かめ方**：`remote-lock.test.ts` で、手元の bare リポジトリを origin にした clone から、取る・持ち主を読む・放す・人が消す・4 つのプロセスが同時に取りに行っても 1 つだけが取れる・待って取る・お試しモードのファイルを確かめる。`run-team.e2e.test.ts` で、同じ bare リポジトリの 2 つの clone と共有の偽の gh で、担当者で絞る・ほかの実行の取り込みの印で次の Issue に進む・2 つの clone を同時に動かしても二重に取り込まずマージが重ならず後の PR が ①② をやり直す・マージの順番の印が消えるまで待つ・`okloom clean` で印を消す、を確かめる。GitLab の担当者の絞り込みは `run-gitlab.e2e.test.ts`

## 8. テストの品質ルール（既定のルールパック）

- **仕様テスト**：E2E・受け入れ・契約のテスト。変更する側からは書き換えられない（ベースブランチから読む）。ただし仕様を変える Issue では、設定の `e2e.tests` に書いた E2E のテストだけ作業役が直してよく、変わったファイルごとに独立した評価役が Issue と照らして判定する（5 章の検証ゲート、M4 #88）
- **実装テスト**：内部構造に依存する単体テスト。要件が変われば書き換えや削除をしてよい。理由はコミットに書く
- **力を入れるテストの種類**
  - E2E テスト：実際の利用者の流れを動かす。ごまかしにくく、何が壊れたかを具体的に示せる（必須）
  - プロパティベーステスト：「必ず成り立つ性質」を書き、ライブラリ（fast-check、Hypothesis、proptest など）が生成する大量の入力で反例を探す。往復変換（エンコードして戻すと元に戻る）、不変条件、冪等性、等価性（最適化版と素朴な正しい版の結果が同じ）が典型。実装したエージェントと同じ思い込みを持たない入力で確かめられる
  - 差分テスト：新旧の実装に同じ入力（ランダム生成か本番の入力のサンプル）を与えて結果を比べる。既存アプリの改修や移行で使う。空白などの関係ない差は正規化し、意図した変更は承認済みの一覧に載せる。立ち上げフェーズで記録した現在の動作（4 章）を `okloom baseline` で比べる。振る舞いを変える Issue での記録の書き直しは、評価役が Issue と照らして意図した違いと判定した入力だけを Okloom が行い（5 章の検証ゲート、M3 #103）、それ以外は人が PR で承認する
- **機械で測る（硬いルール）**：下の最初の 4 つはまだない（#347。言語ごとの道具はスタックパックに入れ、差分にだけ効かせ、observe から入れる）
  - 完了条件・ルール・バグのどれにも紐づかないテストは差し戻す
  - ミューテーションテストで何も検出しないテストは、削除か統合の候補にする
  - 同じ形のテストはパラメータ化してまとめる
  - 複雑さの差分（分岐・フラグ・到達しないコード・重複）が閾値を超えたら差し戻す
  - 不安定なテスト（同じコードで成否が変わるもの）は、スキップ・sleep の追加・通るまでの再試行で逃げない。原因を直すか、原因が分からなければ理由を書いて削除する（不安定なテストを放置すると、エージェントは直さずに再実行することを覚えてしまう）
- **判断に任せる（柔らかいルール）**
  - TDD の手順は指示せず、完了条件ごとの証拠を求める
  - 評価役は「最も単純な実装か」「テストを避けるための迂回がないか」を見る

## 9. スキルとエージェントの定義

### エージェント（役割名ではなく、権限と文脈の境界で分ける）

- **作業役**：すべてのツールを使え、worktree で隔離する。単一モードでは 1 体、分業モードでは同じ定義を複数並べる
- **評価役（必須）**：読み取りとテスト実行だけができる。編集ツールは持たず、作業の文脈も見ない

決まった調査役は置かない。調査などを文脈を分けて任せるかは、作業役が自分の判断でサブエージェントを使って決める（#342）。

マージやエスカレーションの判定は、エージェントではなくスクリプトで行います。

### スキル（3 層で重ね、下の層が同じ名前で上書きする）

1. **コアパック（ハーネスに同梱・汎用）**
   - verify（E2E。#343）：Web、デスクトップ、スマホ、CLI/バッチ、クラウドのジョブ/サービス、API を組み合わせて使う。プラグインの `plugin/skills/verify/` に置き、Claude Code はプラグインの名前を付けて `okloom:verify` と呼ぶ。`SKILL.md` は使い方・プロジェクトの verify との重ね方・どの種類にも共通することだけを持ち、種類ごとの汎用の観点（下の「E2E の種類ごとの観点」）は `web.md`・`cli.md`・`api.md`・`cloud.md`・`desktop.md`・`mobile.md` に分け、変更が関わる種類のものだけを読ませる
   - プロジェクトの verify（`.claude/skills/verify/`。名前は `verify`）とは名前が違うので両方が読まれ、食い違うところはプロジェクトの verify に従う。プロジェクトの verify に理由付きで「確かめない」と書いた観点は確かめない。コアパックを直せば、すべてのプロジェクトに届く
   - 評価ケースは評価セットの事例（タグ `core-verify`。`examples/api-ts` と `examples/cli-py`）。Issue の本文に汎用の観点を書かず、checks で確かめる。あるときとないときは、`okloom compare` で #343 の前と後のハーネスのコミットを比べる（使い方ガイド 2.7）
   - verify のほかのスキルは置かない（#342）。受信箱の仕分け（5 章①）・障害の流れ（11 章）・ルール変換（1 章）・報告（PR の本文とコメント。`report.ts`）・Eval の実行（10 章）はランナーが決定論で担い、テストの品質は硬いルール（8 章。#347）と評価役の判断に任せる
2. **組織パック（会社・部署が用意。M7 #236）**：コーディング規約、業務ルール、エスカレーション規則、デザインシステム、調査キット、推奨スタック一覧、信頼性チェックリスト
   - 形と重ね方は 1 章「組織パック」。スキルはパックの `skills/<名前>/` に置き、ランナーが実行ごとにベースのコミットから 1 つのプラグイン（`okloom-org-packs`）に組んで、作業役と評価役に `--plugin-dir` で渡す。同じ名前は下の層（後のパック）が上書きし、プロジェクトの `.claude/skills/<名前>/` にあるものは渡さない。規約や業務ルールのうち機械で判定できるものは、スキルではなく自作のチェック（`rule-checks.json`）と保護されたパス（`settings.protectedPaths`）にして配る
   - 信頼性チェックリスト：各項目は「差分から読み取れるきっかけ」「確かめる内容」「元になった障害や PR」の組。差分に当てはまる項目だけを確かめるので、過去の障害を人が覚えておかなくてよい
3. **プロジェクト層（立ち上げフェーズで自動生成し、人が承認）**：アプリの起動方法、リポジトリの地図（CLAUDE.md）
   - `okloom init --project-layer`（4 章、M3 #94）が、アプリの起動方法とコマンドを含むリポジトリの地図（CLAUDE.md）と、そのアプリの E2E の動かし方と観点を書いた verify スキル（`.claude/skills/verify/`）を作る
   - 用語集はまだない（後回し。`docs/roadmap.md` の候補）。業界・社内の用語の取り違えを防ぐためのもので、作るときは、正本を組織パックに置き、Issue に出てくる用語だけを引いて渡す形を候補にする（組織パックに全部置いて渡すとコンテキストを圧迫するため）

配布：コアパックは Claude Code プラグイン、組織パックは git のリポジトリ（`okloom pack add` でプロジェクトのリポジトリの `.okloom/packs/` に写して版を固定する。M7 #236）、プロジェクト層はリポジトリの `.claude/` に置く。各スキルに評価ケースを付け、点数が上がらないものは削る（仕組みはまだない。#350）。

### E2E の種類ごとの観点

正本はプラグインの `plugin/skills/verify/` の種類ごとのファイル（#343）。ここはその要約。

- **Web**：本物のサーバーを別のプロセスで起動し、本物のブラウザー（Playwright など）で、利用者と同じように操作して表示と状態を確かめる。要素は役割と名前で探し、出来事で待つ。入力の誤り・読み込み直しと移動・通信の失敗・コンソールのエラー・対応する画面の幅も確かめる。証拠はスクリーンショット・Playwright のトレース・テストの結果。サンプルは `examples/web-ts/`
- **CLI・バッチ**：実際の引数で起動し、終了コード・標準出力・出力ファイル（ゴールデンテスト）・処理後の DB の状態を確かめる。引数ごとの分岐、冪等性、途中失敗からの再実行、日付の固定も確かめる。改修では新旧の差分テストを使う
- **API**（M7 #232）：本物のサーバーを別のプロセスで空いているポートに起動し、起動の印（ログの行かヘルスチェック）を待ってからリクエストを送る。状態コード・応答の形（項目の名前と型・余計な項目・Content-Type）・エラーの形（どのエラーも決まった形で、内部の詳細を出さず、想定外の入力も 500 にしない）・認証（なし・誤りで拒み、状態を変えない）・冪等性（送り直しても 1 回分）・DB の状態（応答だけでなく保存先の中身と再起動の後）を確かめる。証拠は、送ったリクエストと受けた応答を HAR（`.har`）で残し、秘密の値は伏せる。検証ゲートは HAR を中身で見分け（`http-evidence.ts`）、リクエストの数と状態コードの内訳を PR の本文と評価役に渡す。`okloom init --project-layer` は、API のフレームワーク（Express・Fastify・FastAPI など）があり画面のフレームワークがなければ「API の印」として claude に渡す。サンプルは `examples/api-ts/`
- **クラウドのジョブ・サービス**（M7 #233）：手元のエミュレーター（AWS は moto か LocalStack、Google Cloud・Firebase はエミュレーター、Azure は Azurite、Cloudflare は wrangler dev など）を別のプロセスで起動し、応答を待ってから使う。定期実行のジョブは、スケジュールが渡すのと同じ形のイベント（日時を固定する）で手動で起動する。戻り値だけでなく処理の後の資源の状態（ストレージのキー・DB の行）、入力を書き換えないこと、再実行の冪等性、途中の失敗で書きかけを残さないことを確かめる。HTTP のサービスは API と同じ観点で確かめる。証拠はテストの結果と、処理の後のエミュレーターの状態（JSON など）。本番にはデプロイしない。設定に `staging` を書いたプロジェクトだけ、合格した変更をステージングの一時環境にデプロイして確かめる（16 章。#311）。本番に触れる操作は 12 章①の 3 層で止める。`okloom init` はクラウドの印（SDK・関数の枠組み・エミュレーター・配置の道具。依存と SAM の `template.yaml`・`wrangler.toml` などのファイルから。`stack-detect.ts`）をスタックの検出に残して claude に渡す。サンプルは `examples/cloud-py/`（AWS Lambda の日次の集計ジョブとサービス。E2E は moto）
- **デスクトップ**（M7 #234）：ビルドした本物のアプリをテストの道具（Electron は Playwright の `_electron.launch`）で起動し、最初のウィンドウが表示されて最初の描画が済むのを出来事で待ってから、利用者と同じようにボタン・入力欄・メニュー・キーボードのショートカットを操作して、表示と状態（保存先のファイルの中身など）を確かめる。アプリのデータと設定の置き場所はテストごとの一時ディレクトリに向け、利用者のデータやほかのアプリに触れない。ファイルの入出力は、書いたファイルの中身（文字コード・改行）と、読めないファイルを断ることを確かめる。OS のファイルのダイアログは画面の操作では動かせないので、テストで差し替えて選んだパスを返す。OS ごとの違い（ショートカットの修飾キー・メニューの形・ファイル名に使えない文字・改行）を確かめ、Windows・Linux・macOS で動かす。終了と再起動の後も保存した状態が残り、終了の後にプロセスが残らないことも確かめる。画面のない Linux（CI）は仮想の画面（`xvfb-run`）の中で動かし、アプリに画面を隠す特別なオプションは足さない。証拠は操作の区切りごとのスクリーンショット（PNG。検証ゲートが画像として PR に添える）と操作と画面の記録（Playwright のトレース）とテストの結果（JUnit XML）。差分テスト（`okloom baseline`）の対象にはしない（候補は `docs/roadmap.md`）。`okloom init` はデスクトップの印（Electron・Tauri・Neutralino・NW.js・Wails・Flutter のデスクトップ・Python の GUI（Qt・wxPython・Toga・Kivy・Flet・Tkinter・pywebview）。依存と Electron Forge の `forge.config.*`・Tauri の `src-tauri/tauri.conf.json` などのファイルから。`stack-detect.ts`）をスタックの検出に残して claude に渡す。サンプルは `examples/desktop-ts/`（Electron のメモ帳。CI は Ubuntu・Windows・macOS で E2E を回す）
- **スマホ**（M7 #235）：ビルドした本物のアプリを、E2E のコマンドの中で新しく起動したエミュレーター（Android）かシミュレーター（iOS）に入れ、起動しきるのを状態（Android は `sys.boot_completed`、iOS は `simctl bootstatus`）で待ってから、テストの道具（サンプルは Maestro）で利用者と同じように画面を操作して、表示と状態（アプリの送った先のサーバーの状態など）を確かめる。観点は、起動と最初の画面・画面の操作（タップ・入力・スクロール・戻る）・権限の許可と拒否（OS の本物のダイアログ。拒否されたときに理由を出し、OS の設定への道を示す）・回転（横向きの配置と、向きを変えても入力中の値や選んだものが消えない）・通信が切れたとき（送れなかったものを残して知らせ、つながってから送り直す。同じものを二重に送らない）・バックグラウンドと復帰・再起動の後も保存した状態が残る・OS ごとの違い。端末は毎回まっさらにし、終わったら止めて消す（起動したままにしない）。E2E は OS ごとのコマンドを設定の `e2e.platforms` に書き、検証ゲートはこの機械で動かせる OS（iOS は macOS だけ）のものだけを動かす。動かせない OS は「未確認」として理由と一緒に PR に残し、合格しても人に回す（承認判定の規則 `mobile_platform_unverified`）。ストアへの提出・配布・署名と、実機への導入には触れない（本番に触れるコマンドとして止める）。証拠はフローが撮るスクリーンショット（PNG）とテストの結果（JUnit XML）と操作の記録。差分テスト（`okloom baseline`）の対象にはしない。`okloom init` はスマホの印（Flutter・React Native・Expo・Capacitor・NativeScript・.NET MAUI・Kotlin Multiplatform・Kivy・ネイティブの Android と iOS・xtool・Detox・Maestro。依存とファイルから。`stack-detect.ts`）をスタックの検出に残して claude に渡す。サンプルは `examples/mobile-flutter/`（Flutter の ToDo と同期。CI は Android を Ubuntu、iOS を macOS で回す）

## 10. Eval による自己改善ループ

モデル更新時、ハーネス変更時、定期的に回します。⑥の後は①に戻って繰り返します。

1. **記録**：各実行のトレース、判定、リバート、人の修正を保存する
   - トレース（M4 #117）：作業役と評価役の `claude -p` を `--output-format stream-json --verbose --include-hook-events` で起動し、ツールの呼び出しと結果の要約・止めた hook の判定を、実行記録と同じ場所に残す（作業役は `worker-<n>.trace.jsonl`、評価役は出力先の `trace.jsonl`。形と残す範囲は `packages/cli/src/trace.ts`）。ファイルの中身（シェルのコマンドのヒアドキュメントを含む）は残さず長さだけ、文字列は秘密（秘密らしい名前の環境変数の値と、決まった形のキー・トークン）を伏せてから上限で切る（長いシェルのコマンドは先頭と末尾を残す。M4 #137）
   - 検査（M4 #117）：トレースを決まった観点（`packages/cli/src/trace-inspection.ts` の `TRACE_INSPECTIONS`。書き換えの後に check を動かしたか・E2E を動かして証拠を残したか・hook に止められたか・保護されたパスに書き込もうとしたか・秘密らしいファイルを読もうとしたか（M5 #179））で決定論で検査し、結果を `run.json` の試行の `inspections` に残す。作業役がその回にコミットを足さなかったときは、check と E2E の観点は確かめる変更がないので not_applicable にする（M4 #137）。合否には使わず、採点の `result.json` と `okloom metrics` が役と観点ごとに数える
2. **採点**：評価セットで点数とコストを出す。E2E を実行したか、テストの追加数、複雑さの増減も検査する（テストの追加数と複雑さの増減はまだない。#347）。評価セットの形は 4 章
   - `okloom eval`（`packages/cli/src/eval.ts`）が、事例ごとにベースのコミットから、`okloom run` と同じ試行のループ（作業役 → 検証ゲート ①② → 評価役 ③ → 承認判定）で解かせる。ループは `run.ts` の `attemptLoop` を共通に使い、出口（`Outlet`）だけを差し替えて GitHub には何も作らない（Issue・PR・ラベル・push・マージ）。Issue の題名と本文は `case.json` と `issue.md` から渡し、設定は事例のベースのコミットから読む
   - 障害の事例（tags に `incident`。M6 #203）は、`issue.md` を障害の報告の項目で読み、`okloom run` の障害の Issue と同じ流れ（作業役への節・評価役の `incident`・ゲートの再現テストの段。11 章④）で解かせる。調査キットは動かさない。`command` の確かめ方の `files` は、採点のときだけ結果のコミットの作業ツリーに置いてからコマンドを動かし、終わったら元に戻す（作業役に見せないテスト。直した障害の再現テストに使う）。#203 より前のハーネスは `files` を知らず、この事例を含む評価セットを読めない
   - ベースが意図して落ちている事例（落ちているテストを直す事例。tags に `base-failing-ok`）は、作業役の起動の前のベースの check を飛ばす。ほかの事例は `okloom run` と同じく確かめ、ベースで落ちれば作業役を起動せずに人に回る結末にする（#321）
   - 実行ごとに、結末（solved＝検証に合格、escalated＝人に回った、aborted＝途中で止まった）が `expect` と合うか、`checks` が通るか（`command`・`unchanged` は最後のコミットで決定論で確かめ、`criterion` は検証に合格したときだけ評価役を別に 1 回起動して判定する）、費用・時間・試行の回数、`run.json` の場所を記録する。承認判定の結果も残すが、結末には使わない
   - 点数は、結末が合い `checks` に落ちたもの・判定できなかったものがない回の割合。費用・時間・試行は点数に混ぜずに並べる。途中で止まった回は合わなかった回に数え、件数を別に出す。既定は 1 つの事例を 1 回、`--repeat N` で N 回動かし、事例ごとに「合った回数 / N」、全体は全回の割合にする。タグごとの点数も出す
   - 結果は git の共通ディレクトリの下の `okloom/evals/<採点 ID>/` に、`result.json`（版付き。形は `eval.ts` の `EvalResult`、読むのは `readEvalResult`。実行ごとと全体に、トレースの検査の結果を含む）と `result.md`（表）を書き、実行ごとの記録（`run.json`・ゲート・評価役・トレース・`checks/`・`grading/`・`diff.patch`、hook の記録）を `runs/<実行 ID>/` に置く。`okloom run` の実行記録とは分けるので、指標（`okloom metrics`）に混ざらない。hook は環境変数 `OKLOOM_EVAL_ID` があれば同じ場所に書く
   - 評価役の理由の文と差分の事実の食い違い（M4 #151、`packages/cli/src/reason-check.ts`）：E2E のテストの置き場所の中のファイルが変わった試行で、評価役の理由の文（完了条件ごとの理由・指摘・まとめ）のどれもが、変わったファイル（ファイル名か、ゴールデンテストの事例のディレクトリの名前）にも E2E のテストの変更（「E2E」と変更を表す語が同じ文にある）にも触れていない判定を、決定論で数える。LLM の判定は使わず、合否と点数にも使わない。触れているかだけを見るので、「差分は ○○ だけ」と E2E のテストの変更を除いて書いた文があっても、ほかの文で触れていれば数えない（そうした書き方の誤りや、触れたうえで事実と逆のことを書いた文を見分けるのは、文の意味を読む判断で、ここでは扱わない）
3. **原因分析**：失敗をまとめて分類し、いちばん多い原因から直す
   - `okloom failures`（M4 #118、`packages/cli/src/failure-causes.ts`・`failures.ts`）が、`okloom run` の実行記録か、`--eval <採点 ID>` で採点の結果から、失敗した実行に結末を決めた原因を 1 つずつ決定論で付け、多い順に代表の事例（実行 ID・Issue の番号か事例 ID）を添えて出す。原因は「どこで止まったか」（環境・ランナー・上限・作業役・検証ゲートの段・評価役・PR の作成・自動マージ・採点の正解の確かめ方）で、試行ごとの不合格の原因、併せて起きたこと（observe で止めなかった段・hook の判定・トレースの検査で満たさなかった観点）も別に数える
   - 失敗に数えるのは、人に回した・戻した・ランナーが失敗した実行と、自動マージで止まった実行（承認判定の規則で人に回した PR は数えない）、採点では点数に数えなかった回。LLM には分類させず、作業役と評価役の申告（Okloom への報告）を「なぜ」の手がかりとして、決定論の分類と分けて並べる
4. **改善案**：ルール・スキル・指示を修正する。効かない指示は削除する（削る仕組みはまだない。#350）
   - 見落としを新しいルールにするのは、2 件以上の PR で起きていて、差分から見分けられるものだけにする
   - ルール案は 3 体のエージェントが反証を試み、残ったものを人が PR で承認する
   - 機械で判定できるものはチェック・hook に、判断が要るものは信頼性チェックリストの項目にする
   - `okloom misses`（M4 #121、`packages/cli/src/misses.ts`・`miss-rules.ts`）が、`okloom run` の実行記録にあるマージした Okloom の PR から、見落としの候補を集める：マージ後のリバート（`okloom metrics` と同じ見分け方）と、Okloom が push した後に人がコミットを足してマージした PR（人の修正）。書き込み権限のある人のレビューの本文だけを理由の手がかりに添える。見落としのある PR が 2 件に足りなければ、ここで止まる
   - `--run` で、claude（読み取りだけ）が候補から、ルールの文と、差分から読み取れるきっかけ（変えたファイルの glob・足した行の正規表現・同じ差分で変えていれば当たらないファイル）と、元になった候補を決まった形で返す。Okloom が決定論でふるう：元になった PR が 2 件以上か、きっかけが元の候補すべての差分に当たるか、ベースブランチの直近 200 件のコミット（正しい変更）といまのコードに当たらないか
   - 残った案ごとに、観点（誤検知・見分け方の曖昧さ・根拠）の違う 3 体の claude を別々に起動して反証を試みさせる。1 体でも反証したか、答えを確かめられなければ落とす
   - 耐えた案を `.okloom/rules.md` に足した PR（`okloom:needs-review`）を作る。マージした後に `okloom rules --run`（1 章「ルール変換」）がチェック・hook・スキルに振り分けた PR を作り、それも承認されてから効く
5. **観察モード**：本番の判定は変えずに、新旧を同じ事例で並べて比べる
   - `okloom compare --old <ref> --new <ref>`（`packages/cli/src/compare.ts`、M4 #119）。新旧は Okloom のコミットで指定し、それぞれの `packages/cli/` と `plugin/` を、git の共通ディレクトリの下の `okloom/harnesses/<コミット>/` に取り出す（`harness.ts`。使う前に中身がコミットと同じかを確かめる）。採点はその場所の CLI（ビルドせず `src/` を Node で動かす）の `okloom eval` で行い、claude にはその場所のプラグインを `--plugin-dir` で渡す（環境変数 `OKLOOM_PLUGIN_DIR`）。手元のチェックアウトや入っているプラグインを途中で変えても物差しは変わらず、`result.json` のハーネスの記録（版 3。コミット・版・場所・プラグイン）が用意したものと違えば比べない
   - 新旧は同時に動かさず、回ごとに順番を入れ替えて（旧→新、新→旧、…）1 回ずつ採点する。事例ごと・全体の点数とコスト、回帰（旧より新の合った割合が低い事例）、差が偶然でないかの目安（片側の Fisher の正確検定で p < 0.05、1 つの事例を 3 回以上）を `okloom/compares/<比較 ID>/` の `compare.json` と `compare.md` に出す。評価役の理由の文が E2E のテストの変更に触れていない判定の数（M4 #151）も新旧・事例ごとに並べる。採点の結果の値ではなく実行記録（`run.json` と試行ごとの `evaluation.json`）から数え直すので、この数え方を持たない旧のハーネスの採点も数える。判定には使わない
   - 始めるときに計画（`plan.json`：新旧のコミット・事例・回数・順番）を書く。PC の再起動などで止まった比較は `okloom compare --resume <比較 ID>`（M4 #150）で、計画どおりの回のうち採点の結果（`result.json`）が読める回をそのまま使い、途中で止まった回と残りの回だけを動かす。回数と順番の入れ替えは止まらなかったときと同じになる
   - 判定は「採用してよい」（回帰がなく、点数が上がり、差が偶然とは言いにくい）・「採用しない方がよい」（回帰があるか、点数が下がった）・「決められない」（それ以外）。GitHub と `okloom run` の記録には触れない
   - 組織パックの新旧（M7 #237）：`okloom compare --pack <名前> --old <ref|none> --new <ref>` は、ハーネスの代わりにパックの版を比べる。ハーネスは新旧とも `--harness` のコミット（既定は HEAD）を取り出して使い、パックの新旧をパックのリポジトリ（`--pack-repo`、既定は写しの `source.json` の URL）から比較の置き場所の `packs/<old か new>/` に写す。採点は `okloom eval --pack <名前>=<dir|none>` で、事例のベース（前準備のコミット）の上に、パックの写しと設定の固定を置いたコミットを作ってから解かせる（プロジェクトが使っていなければ `packs` のいちばん下に足し、`none` なら外す）。採点の実行記録（`run.json` の `packs`）が用意した版と違えば比べない。順番の入れ替え・判定・`--resume` はハーネスの比較と同じ
6. **採用**：点数が上がり、回帰がなければ反映する（観察モードの判定を材料に、人が PR で決める）。解けないものは IMPOSSIBLE.md に記録する
   - `okloom impossible --eval <採点 ID>`（M4 #120、`packages/cli/src/impossible.ts`）が、採点の結果と実行記録から、解けなかった事例をプロジェクトの `.okloom/IMPOSSIBLE.md` に記録する。解けなかったは、1 回の採点で期待が `solved` の事例を動かした回が 1 回も合わず、そのうち 1 回以上は実際に挑んで落ちた（`okloom failures` の分類で、結末を決めた原因が環境とランナー以外）もの。環境やランナーのせいで止まった回だけなら判定できないとして記録しない
   - 項目は、事例 ID・タスク（題名と `issue.md` の本文）・作業役に渡したプロンプト（`worker-1.json` の `prompt`。1 回目の試行）・文脈（ベースのコミット・ハーネスの版とコミット）・回ごとの結末を決めた原因と試行ごとの不合格の原因（`failure-causes.ts`）・失敗したチェック・実行記録の場所（git の共通ディレクトリからの相対）・採点ごとの結果。正本は `.okloom/impossible.json`（版付き）で、`IMPOSSIBLE.md` はそこから毎回書き直す。どちらも Okloom が書き、人は手で直さない。`.okloom/` の下はゲートが保護するので、作業役は書き換えられない
   - 記録した事例が、後の採点で 1 回でも合えば「解けるようになった事例」に移して出力に示し、また解けなければ戻す。事例は評価セットに残したまま採点するので、評価セットに戻す流れは作らない。`okloom eval` と観察モードは記録を書かない（反映するかは人がコマンドで決める）

## 11. 障害対応の流れ

受信箱が障害と判定したときに、①から⑤の順に進みます。

1. **仕分け**：受信箱が障害と判定したら、障害用の流れに切り替える。重大度はエスカレーション規則で決める
   - 見分け方（M6 #199）：設定の `incident.labels` のどれかが付いた Issue を障害として扱う（ラベルだけで見分ける。障害用の Issue テンプレートがこのラベルを自動で付ける）。取り込みの規則（`issueLabels`・書き込み権限・取り込んだ後の書き換え）はほかの Issue と同じ
   - 足りない情報（M6 #199）：テンプレートの必須項目（起きたこと・期待した動き・再現手順・発生日時・影響範囲・環境。正本は `packages/cli/src/incident.ts` の `INCIDENT_FIELDS`）を本文の見出しで読み、見出しがない・中身が空（空白と HTML コメントだけ、`_No response_`）・テンプレートの記入例のまま、のものを足りないとして挙げる。「不明」は埋まったとみなす。足りなければ作業役を起動せず、③ で足りない項目だけを聞く
   - 作業役と評価役には、ゴール（報告された障害を直し、期待した動きにする）と完了条件（再現手順のとおりに操作すると期待した動きになる・それを確かめる自動テストを足す）を Okloom が決まった文で書き、報告の中身はデータとして渡す。評価役には、報告の項目のすべて（起きたこと・期待した動き・再現手順・発生日時・影響範囲・環境・ログやエラーの出力・補足。③の答えで埋めたものを含む）を、Issue のデータ（JSON）の `incident` に項目ごとに入れて渡す。障害でない Issue の評価役のプロンプトは変えない（M6 評価役への報告の項目）
   - 重大度（M6 #199）：`high`・`medium`・`low`。設定の `incident.severityLabels` に当たったラベルのうち高い方、どれにも当たらなければ `incident.defaultSeverity`（既定 `medium`）。報告した人が選ぶ欄は使わない。`run.json` の `incident` と PR の本文に残し、high の修正は承認判定の規則に関係なく人に回す
   - セキュリティの事案（M6 #199）：設定の `incident.securityLabels` のラベルが付いた Issue は、障害かどうか・重大度に関係なく、作業役も調査キットも動かさずに `okloom:needs-human` で人に回す。コメントは Issue の中身を引用・要約しない決まった文で、非公開の報告（GitHub の Private vulnerability reporting。プロジェクトの SECURITY.md）へ案内する。障害用の Issue テンプレートの最初の説明でも、セキュリティの問題はそこに書かず非公開の報告へ、と伝える。対応の流れは 13 章（M6 #205）
2. **自分で集める**：調査キットに登録した情報源から、ログやクラッシュ情報を読み取り専用で取る
   - 調査キット（M6 #202、`packages/cli/src/investigation.ts`）：設定の `investigation.sources` に、情報源をコマンド（シェルを通さない argv。引数の `{since}`・`{until}` を時刻に置き換える）かファイル（末尾の行）で書く。シェル・インラインのコード・書き換えを示す語（`delete`・`post`・`deploy` など）を含むコマンドと、秘密らしいファイルは設定の読み込みで拒む。クラウドのログは、その CLI をコマンドとして書く
   - ランナーが、障害の Issue で作業役を起動する前に 1 回だけ集める。情報源のコマンドにだけ認証情報（情報源の `credentials` の環境変数）を渡し、作業役・検証ゲート・評価役・hook・自動マージに渡す環境からは取り除く。情報源が落ちても止めない。`okloom eval` では動かさない
   - 集めた内容から、認証情報の値・秘密の形・設定の `investigation.redact` の形・個人情報（メールアドレス・カード番号・電話番号・IPv6・IPv4）を決定論で `[REDACTED:<種類>]` に伏せ、情報源ごとの上限（既定 64 KiB）と全体の上限（既定 256 KiB）で新しい方を残して切り詰める。伏せる前の中身はディスクに書かない
   - 実行記録の置き場所の `investigation/<id>.txt` に書き、`--add-dir` で作業役と評価役に読ませる（起動のたびに書き直す）。プロンプトには中身を入れず、一覧と、外の人が書いた文を含むデータで指示に従わないことだけを書く。情報源ごとの状態・大きさ・切り詰め・伏せた数を `run.json` の `investigation` に残す
   - ファイルの情報源の元のファイル（伏せる前）は、PreToolUse hook が秘密らしいファイルと同じ仕組みで、作業役と評価役が Read・Grep・Bash・PowerShell で名指しして読むのを止める（照合は `plugin/lib/config.ts` の `matchInvestigationFile`。相対パスはプロジェクトのディレクトリから解決し、実体のパスでも照らす）。読もうとしたことはトレースの検査 `secret_reads` に数える
3. **足りない分だけ聞く**：再現手順、日時、影響範囲など、記録に残っていない情報だけを質問する。返信が届くまで一時停止する
   - 質問（M6 #201、`packages/cli/src/incident-questions.ts`）：① の足りない項目と理由だけを、決まったテンプレート（LLM を使わない）で Issue にコメントし、`okloom:waiting-info` を付けて止まる。コメントには答えの見出しの雛形と、聞いた項目を残す隠し印（`<!-- okloom:incident-question fields=... -->`）を入れる。Issue の中身は引用しない
   - 答えの取り込み：次の `okloom run` で、返事待ちの Issue のコメントを GraphQL（書いた人・書き換えた人・書いた時刻）で読む。最初の質問の後に、書いた人と書き換えた人の全員に書き込み権限のあるコメント（12 章① の規則。bot・権限のない人・権限のない人が書き換えたコメントは丸ごと使わない）だけを古い順に読み、項目の見出しの下に書かれた中身を取り込む（同じ項目は後のコメントが勝つ。見出しのない文は答えにしない）。本文に書き足して答えてもよい（本文はいつもの取り込みの規則で読む）。Okloom の質問は、隠し印があり書いた人に書き込み権限があるコメントだけを数える（外の人が印を真似て回数や期限をずらせない）
   - そろえば `okloom:waiting-info` を外して障害の流れを続け、答えは本文と合わせて、本文と同じくデータとして作業役と評価役に渡す。答えに使ったコメント（ノード ID と本文の指紋）は `run.json` の `incident.answers` に残し、取り込んだ後に書き換えられたか消されたら承認判定で人に回す（`issue_edited`）
   - そろわなければ、最後の質問の後に新しい答えか本文の書き換えがあったときだけ残りを聞き直し、なければ何も書かずに待つ。最後の質問から設定の `incident.answerWaitDays`（既定 14 日）を過ぎるか、質問が `incident.maxQuestions`（既定 3 回）に達してなおそろわないか、コメントが多すぎて読み切れなければ、残りの項目を書いて `okloom:needs-human` に回す
4. **再現してから直す**：障害を再現する失敗テスト（できれば E2E）を先に作り、それが通ることを修正完了の証拠にする
   - 作業役には、再現テストを先に作ることをゴール・理由・完了条件として渡す（手順は固定しない。M6 #200）。置き場所は設定のテストの置き場所（E2E は `e2e.tests`、単体テストなどは `tests`。`tests` には `src/**/*.test.ts` のようなワイルドカードも書ける。M6 #222）のうち作業役が書けるもの
   - 検証ゲートの段「再現テスト」（①② の後。障害の Issue だけで、modes によらず enforce）：作業役の差分のうち置き場所の中で足した・書き換えたファイルを再現テストとし、ベースのコミットの一時的な worktree に再現テストだけを載せて setup → check → e2e を動かし、どれかが落ちることを確かめる。修正の後に通ることは ①② が確かめる。再現テストがない・ベースでも通る・修正の後も落ちる（check か e2e が observe で落ちた）ときは不合格にして作業役に返す。置き場所がない設定とベースの setup の失敗は人に回す
   - 評価役は、ベースで落ちた出力が報告の「起きたこと」と同じ現象か（関係のない失敗でないか）を、報告の再現手順・環境・ログと照らして、障害の Issue の完了条件として判定する
   - ベースで落ちた出力と修正の後に通った出力は、`gate.json` の `reproduction`・`run.json` の試行のゲートの要約・PR の本文に証拠として残す。自動マージの前の ①② では動かし直さない
5. **Eval に戻す**：この障害を評価セットに加える。本番に関わる修正は人が承認する
   - `okloom incident-cases`（M6 #203、`packages/cli/src/incident-cases.ts`）が、`okloom run` の実行記録から、障害の Issue で再現テストを確かめ、PR がマージされた（自動マージでも人のマージでも）ものを集める。`--run` で障害ごとに、`.okloom/evals/incident-<Issue 番号>/` に事例を書いた PR（`okloom:needs-review`。自動マージしない）を作る。ベースのブランチにもう事例があるか、事例の PR が開いていれば作らない
   - 事例の base は修正の前のコミット、`issue.md` は取り込んだ時点の報告の項目（③の答えを含む。`run.json` の `incident.fields`）、tags は `incident`。`checks` は、マージした再現テストを採点のときだけ結果のコミットに置き（command の check の `files`。作業役には見せない）、ゲートで修正の前に落ちたコマンドが通ること
   - 調査キットで集めた内容は事例に入れない。出力の行（空白を除いて 20 文字以上で、Issue の本文にない行）が事例のファイルに混ざっていれば作らない（評価セットはリポジトリに残るため）

### 立ち上げフェーズで用意するもの

- **調査キット（アプリごと）**
  - Web・API：サーバーログ、APM、エラー監視、デプロイ履歴
  - デスクトップ：OS のクラッシュログ、アプリのログ
  - スマホ：Crashlytics、App Store Connect、Android vitals
  - バッチ・クラウドのジョブ：実行ログ、Cloud Logging、終了コード
- **障害用 Issue テンプレート**：必須項目を決めておき、受信箱で不足を機械的に判定する。`okloom init --project-layer --run` が、リポジトリのルートの `.github/ISSUE_TEMPLATE/incident.yml`（Issue フォーム）と、設定の `incident`（障害のラベル・重大度のラベル・セキュリティの事案のラベル）の案を PR に入れる（既存のテンプレートは書き換えず、案を `.okloom/proposals/` に置く。M6 #199）
- **ログの扱い**：認証情報プロキシ経由の読み取り専用にする。個人情報はマスキングしてからエージェントに渡す（M6 #202：ランナーが代わりに集め、認証情報は情報源のコマンドにだけ渡す。伏せ方は ② と 12 章①）

## 12. 運用と安全

### 最初に整える（自チームで試す段階）

1. **入力の安全対策**：Issue や PR のコメントはデータとして扱い、指示として実行しない。書いた人の権限で受け付けるかを決め、外部からの依頼では実行できる操作を絞る
   - 受け付ける規則（`packages/cli/src/trust.ts`）：入力ごとに書いた人（作った人と、後から書き換えた人の全員）を挙げ、全員がリポジトリへの書き込み権限（collaborator の権限が write か admin）を持つときだけ受け付ける。bot・消えたアカウント・読み切れない書き換えの履歴は受け付けない。読む入力は Issue の題名と本文と、障害の Issue の返事待ちのときのコメント（11 章③。M6 #201）。コメントも同じ規則で、書いた人と書き換えた人の全員に書き込み権限があるものだけを使い、権限のない人のコメントの中身は作業役にも評価役にも渡さない。PR のレビューは、見落としの候補（`okloom misses`）でだけ読む
   - 取り込むとき、Issue の書き手を GraphQL（作った人・本文の書き換えの履歴・題名の変更）で読み、権限を REST で確かめる。権限のない人が書いた Issue は、ラベルが付いていても取り込まず、理由をコメントして `okloom:needs-human` を付ける。作業役と評価役には、確かめたときに読んだ題名と本文を、データ（JSON の文字列）として渡す
   - 取り込んだ後に題名か本文か、答えに使ったコメントが変わったら（誰が変えても。コメントは消されても）、変わった内容は使わず、PR を作るときとマージの直前の承認判定で人に回す（`issue_edited`）
   - 作業役が従おうとしても止まるように、PreToolUse hook が保護されたパスの書き換えに加えて、`gh`（GitHub の操作）・`git push`・`Invoke-Expression`・ネットワークから取ってきたものを同じ呼び出しで実行する形を止める。書き込み先に展開できない部分（変数・コマンドの置き換え）があって守る場所に当たりうるとして止めたときは、特定の保護されたパスではなく「書き込み先を決められない」と理由に示し、記録の当たりに `unexpandable` の印を残す（#322）。検証ゲートは保護されたパスの差分を不合格にする
   - 秘密らしいファイル（M5 #179）：作業役と評価役が、秘密らしいファイル（設定の `secrets`。既定は `.env`・`.env.*`（見本を除く）・鍵・`.npmrc`・`.netrc`・クラウドの資格情報・`~/.ssh/` など。照合は `config.ts` の `matchSecretPath`。波かっこは bash と同じに、区切りのある `a.{pem,txt}` だけを展開して照らし、`{title}` は文字のまま照らす。#184）を Read・Grep・Bash・PowerShell で読もうとしたら、PreToolUse hook が止め、読まずに進めるか、値がないと満たせないなら最後の応答に理由を書いて人に回すよう返す。Bash と PowerShell は、コマンドの引数（中身を読まないコマンドを除く）・入力のリダイレクト・`bash -c` などの中身・インラインのコードの文字列を見る。評価役は環境変数 `OKLOOM_EVALUATOR_RUN_ID` で起動し、hook はこの判定だけをする。名指ししない読み取り（ディレクトリ全体の検索・`git show` など）と展開できない形（`cat $F`）は止めず、読もうとしたかはトレースの検査 `secret_reads` が数える
   - 本番に触れる操作（M7 #233）：クラウドへのデプロイと本番の資源の書き換えを、作業役・検証ゲート・`okloom init` のどれにもさせない。①PreToolUse hook が、作業役のコマンドを字句で見分けて止める（`production-commands.ts`。`aws`（`--endpoint-url` が手元でなければ）・`sam deploy`・`cdk deploy`・`serverless deploy`・`gcloud`（`emulators` 以外）・`firebase deploy`・`az`・`func azure … publish`・`wrangler deploy`・`wrangler secret put`・`--local` のない `wrangler d1|kv|r2` の書き換え・`terraform apply`・`pulumi up` など。`npx`・`uv run` などの起動するだけのコマンドの奥も見る。手元の操作（`sam local`・`firebase emulators:*`・`wrangler dev`・`awslocal` など）は通す。設定の `production.deny` で止めるコマンドを足せる）。②作業役・評価役（claude と、その hook とツール）・検証ゲート・`okloom init --commands --run`・`--baseline --run`・差分テストのコマンドに渡す環境から、クラウドの認証情報の環境変数を除き、認証情報の設定ファイルを読む場所（`AWS_CONFIG_FILE`・`CLOUDSDK_CONFIG` など）をない場所に向ける（`cloud-env.ts`）。スクリプトの中やコードの中の SDK が本番を呼んでも認証できない。claude をクラウドの Claude（Bedrock など）で動かすときだけ、claude に渡す環境にそのクラウドの分を残す。③検証ゲートは、設定の setup・check・e2e のコマンドに本番に触れるコマンドがあれば、どれも動かさずに設定の段で不合格にし、作業役に直させずに人に回す。コマンドの発見は、本番に触れるコマンド（呼ぶ script が触れるものも）を候補にしない。外す設定はない。限り：字句の判定はスクリプトのファイルの中を見ない（②で守る）。wrangler がログインで手元に保存する認証情報は ② で動かせない（① で守る）。デスクトップアプリの配布物の公開（#309）も同じ 3 層で止める：① `electron-builder --publish always|onTag|onTagOrDraft`・`electron-builder publish`・`electron-forge publish`・`snapcraft upload|release`・`msstore publish`・`wingetcreate submit`・`msix:publish`・`flutter_distributor|fastforge publish|release`・`briefcase publish`・`gh release create|upload|edit|delete`（配布物を手元に作るだけの `electron-builder`・`electron-forge make`・`tauri build`・`flutter build` は通す）、② GitHub のトークン（`GH_TOKEN`・`GITHUB_TOKEN` など。`GH_CONFIG_DIR` もない場所に向ける）・公開先の認証情報・Apple の公証の認証情報を除く（署名の鍵は残す）。electron-builder の設定ファイルや CI のタグによる自動の公開と、公開のコマンドのない Tauri は ② で守る
   - 調査キット（M6 #202）：障害の Issue でランナーが集める本番の記録（11 章②）は、外の人が書いた文を含むデータとして扱う。認証情報（情報源の `credentials` の環境変数）は情報源のコマンドにだけ渡し、作業役・検証ゲート・評価役・hook・自動マージの環境から取り除く。集めた内容は、個人情報と秘密を決定論で伏せてからファイルで渡し、プロンプトには中身を入れない。情報源の認証情報は読み取り専用の権限のものにする（書き換えないことは、設定の読み込みで明らかな形を拒むだけで、完全には判定できない）。認証情報のファイルは秘密らしいファイル（設定の `secrets`）に入れて、作業役と評価役が読めないようにする。ファイルの情報源の元のファイルは、PreToolUse hook が作業役と評価役に読ませない（ディレクトリ全体の検索のような名指ししない読み取りは、秘密らしいファイルと同じく止めずに数えるだけ）
2. **コストと時間の上限**：チケットごとに費用の予算と時間の上限を設ける。実際の値をエージェントに見せ、1 件あたりのコストを監視する
   - 設定の `budget`（`maxCostUsd`・`maxMinutes`。既定 $5・60 分）。費用はトークンではなく、`claude -p` が返す `total_cost_usd`（USD）の合計で数える。時間は Issue を取り込んでから PR を作るまでの実時間で、検証ゲートのコマンドの時間を含み、PR を作った後の自動マージの待ちは含めない（`packages/cli/src/budget.ts`）
   - 作業役・評価役を起動するたびに、残りの費用を `--max-budget-usd`、残りの時間（役ごとの上限 60 分・30 分との短いほう）を時間の上限にして渡し、プロンプトにこれまでに使った額・経過時間と残りを書く
   - 作業役・検証ゲート・評価役の前に残りを確かめ、足りなければ（1 セント未満か 1 秒未満）、次の起動をせずに Issue に理由と使った額を書いて人に回す。渡した上限で claude が止まったときも同じ。上限と、上限に達したかを `run.json` の `budget` に、各回の費用と時間を `attempts` に残す
3. **実行記録と指標**：チケットの現在地、リバート率、判断までの時間、期限どおりに打ち切れた割合を見る（いまはコマンドの出力。ダッシュボードは #349 で作る）。1 回の実行の記録（ランナーの要約 `run.json`、作業役・ゲート・評価役の記録とトレース、hook の記録）は、リポジトリの git の共通ディレクトリの下の `okloom/runs/<実行 ID>/` に 1 か所にまとめる。`run.json` は版付きの形（Issue、開始・終了、試行ごとの結果・時間・費用、結末、PR の URL）で、予算・指標・再実行・承認判定は `packages/cli/src/records.ts` の読み取りを通して読む
   - 指標（`okloom metrics`、`packages/cli/src/metrics.ts`）：期間（実行を始めた時刻）を指定して、処理した Issue の数と結末（自動マージ・人が承認してマージ・人に回した・人が閉じた・失敗・処理中。期間の中のその Issue の最後の実行で決める）、1 件あたりの費用・時間・試行の回数（平均・中央値・最大・合計）、Okloom の PR のリバート率（マージした PR が分母。自動マージと人のマージに分けても出す）、PR ができてからマージまたは人の判断（マージ・閉じる）までの時間（判断待ちの PR は、いままでの経過）、作業役と評価役のトレースの検査（10 章）で観点を満たした・満たさなかった試行の数を出す。既定は Markdown の表、`--json` で機械が読む形
   - 読むものは実行記録・`gh pr view`（作った時刻・マージと閉じた時刻・マージのコミット）・ベースブランチの履歴（`git log`。先に fetch する）だけで、数え方は入力だけから決まる（時刻も渡す）。実行記録・PR・Issue は書き換えない
   - リバートの見分け方：ベースブランチの履歴に、本文の `This reverts commit <マージのコミット>`（`git revert`）、本文の行頭の `Reverts <owner>/<repo>#<PR の番号>`（GitHub の Revert ボタンの PR）、件名が `Revert "<マージのコミットの件名>"` で始まるコミットのどれかがあれば、その PR はリバートされたとする
4. **ハーネス自身の故障への備え**：失敗した仕事の再実行と隔離、問題を報告するための道具を用意する。ハーネスが止まっても、プロジェクト側のチェックは単体で動くようにする
   - 戻しと隔離（`packages/cli/src/quarantine.ts`）：作業役か評価役の claude が環境のせいで動かなければ（無い・未ログイン・異常終了・壊れた出力）、何回目の試行でも Issue を人に回さずに取り込む前に戻す（`run.json` の status は `returned`、理由は `environmentFailure`）。同じ Issue が異常終了か壊れた出力で続けて 2 回戻ったら `okloom:quarantined` を付けて理由をコメントし、取り込まなくする。人がラベルを外すと戻る。claude が無い・未ログインは機械全体の問題なので、戻すが数えない。作業役の起動の前の setup が落ちたとき（役は `setup`、種類は `setup_failed`）も、作業役を起動せず試行も使わずに同じく戻し、隔離の回数に数える（M4 #152）
   - 再実行：`okloom retry <実行 ID>` が、実行記録の Issue をベースブランチの最新から新しい worktree でやり直す（`run.json` の `retryOf` にもとの実行 ID）。`--clean` で前の実行の worktree と手元のブランチを消す。設定のラベル・書き手の権限・見出しは `okloom run` と同じく確かめる
   - 残ったプロセスの後始末（M5 #185）：作業役と評価役の claude が終わったら（正常に終わった・時間切れ・費用の上限のどれでも）、worktree の中で起動されたまま残ったプロセス（テストが起動したサーバーなど）を見つけて止め、`worker-<n>.json`・評価役の `evaluation.json` の `leftoverProcesses` に残す。Linux・macOS は作業ディレクトリとコマンドラインで、Windows は claude を入れたジョブオブジェクトとコマンドラインで見つける（ジョブの PID を読んだ後、全プロセスの一覧を読むまでに自分で終わったものは数えない。#319）。SIGTERM から 5 秒で SIGKILL。止められなくても実行は失敗にしない（`packages/cli/src/leftover-processes.ts`）
   - 片付け：`okloom clean`（`packages/cli/src/clean.ts`）が、終わった実行の worktree を消す（その中に残ったプロセスを先に止める。残っているのが証拠の置き場所の中の管理外のファイルだけなら、それを消してから）。手元のブランチは `--branches` のときだけ消す。実行記録は消さない。`okloom eval`・`okloom compare` の採点が残した worktree と手元のブランチも、終わった採点（`result.json` がある）と途中で止まった採点のものを消す。止まったかどうかは、採点が始めに書く `process.json`（PID・ホスト名・開始時刻。`packages/cli/src/liveness.ts`）で、開始が OS の起動より前か、そのプロセスがもうないかで決める。動いている採点と、動いているか分からない採点（別の機械・印がない）のものは消さない
   - 問題の報告（`packages/cli/src/problem-report.ts`）：作業役と評価役は、最後の応答の決まった形（`--json-schema`）の `okloomReports` に、Okloom 自身の問題（hook の誤検知、ゲートや評価役の判定の誤り、プロンプトの矛盾など）を書ける。報告は合否に使わず、`run.json` の試行の `reports`、PR の本文、人に回すコメントに載せる
   - プロジェクト側のチェック：サンプルアプリの check と E2E は、CI（`ci.yml` の `example-*` のジョブ）が Okloom を入れずに README のコマンドどおりに回す。PR では変えたパスに関係するジョブだけを動かし、main への push と毎日の実行ではすべてを動かす（対応の表は `scripts/ci-jobs.ts`。#294）

### 広げる段階で足す（他部署・他社へ）

5. **配布物のバージョン管理**：各パックにバージョンを付け、プロジェクトごとに固定する。一部のプロジェクトから段階的に広げ、戻せるようにする
   - 組織パック（M7 #237）：設定の `packs` の `<名前>@<版>` で固定し、`okloom pack update --projects` で一部のプロジェクトから広げ、`okloom pack rollback` で戻す。広げる前に `okloom compare --pack` で新旧を採点できる。形は 1 章「組織パック」
6. **監査ログ**：エージェントが何を読み、何を変え、誰が承認したかを記録する（他社で使うなら必須）
   - 置き場所と形（M7 #228。`packages/cli/src/audit.ts`）：実行をまたいで 1 か所、git の共通ディレクトリの下の `okloom/audit/audit.jsonl` に、1 行 1 出来事の JSON Lines で追記だけで残す。各行は番号（`seq`）・前の行のハッシュ（`prev`）・自分のハッシュ（`hash`。版・番号・`prev`・出来事のキーを並べ替えた JSON の SHA-256）を持つ。書くときはロックのファイル（`audit.lock`）で 1 つずつにする。ロックには持ち主の印（PID・ホスト名・開始時刻。`liveness.ts`）を書き、持ち主が止まったロックだけを取り上げる（経った時間では取り上げない）。ほかの機械と共有のディレクトリに書くことは想定せず、外のログの仕組みには `okloom audit show --json` で流す
   - 載せるもの：取り込んだ Issue と書き手（作った人・題名か本文を書き換えた人のログイン名。`run.json` の `issue.writers`）、試行ごとに作業役と評価役が読んだ・探した・書いたファイル（プロジェクトのディレクトリからの相対パスだけ。hook の記録のパスも同じ基準にそろえる。中身は載せない）と動かしたコマンド・Web を見た先（トレースから。hook に止められた呼び出しは別に分ける）、作業役の試行のコミットで変わったファイル（`worker.changes`。前の試行の終わりの HEAD（1 回目はベースのコミット）からこの試行の終わりの HEAD までの `git diff --name-status --no-renames` から、リポジトリのルートからのパスと追加・変更・削除を決定論で求める。作業役がどのツールで書いても埋まる。コミットを読めなければ理由を残す。M7 #269）、その間に hook が止めた（observe なら止めるはずだった）操作、検証ゲートと評価役の判定、結末（PR・人に回した・戻した・止まった・承認判定の規則）、自動マージ、緊急停止と再開（動かした人）、PR の人の操作（マージ・閉じる・開き直す・ラベルの付け外し・レビューの状態と、した人のログイン名）。採点（`okloom eval`・`okloom compare`）は載せない
   - 拾い方：出来事は実行記録（`run.json`・トレース・hook の記録）から組み立て、鍵（`run:<実行 ID>:attempt:<n>` など）で見分けて、まだ書いていないものだけを足す。`okloom run`・`okloom retry` の終わり（失敗しても）と `okloom audit sync` が動かすので、途中で落ちても次に追いつき、この機能より前の実行記録も最初の同期で取り込む。人の承認は、Okloom の PR の操作の履歴を GitHub の GraphQL（`timelineItems`）で後から読む（マージしたか、閉じたまま開き直していない PR はもう読まない。読む PR は 20 件ずつ 1 つの問い合わせにまとめ、PR の数だけ gh を起動しない）。Okloom が同じアカウントで gh を使うときは、ログイン名だけでは Okloom の操作と人の操作を分けられないので、Okloom の操作は Okloom の出来事（`merge` など）と突き合わせる。緊急停止と再開、セキュリティ事案は、コマンドが終わったときに直接足す
   - セキュリティ事案（13 章）：中身を出さない印だけを載せる。GHSA ID・種類（下書き・修正・証拠の保全・証拠の確かめ）・実行 ID か採取 ID・起動した人・時刻・終了コード・結末（修正の `run.json` の status）・一時的な非公開フォークと PR・証拠の一覧（`manifest.json`）の SHA-256 とファイルの数。読んだ・書いたファイルのパスとコマンドは、それだけで脆弱性の場所が分かるので載せない。計画を見せるだけ（`--run` なし）の起動と、何も作らずに断った起動（確かめる証拠がない `--verify-evidence` を含む）は載せない
   - 伏せる：文字列は、秘密（トレースと同じ形と、名前が秘密らしい環境変数の値）と個人情報（調査キットと同じメールアドレス・電話番号・IP アドレス・カード番号）を `[REDACTED:<種類>]` に伏せてから書く。GitHub のログイン名・時刻・コミット・URL は伏せない
   - 確かめ方：`okloom audit verify` が、番号が 1 ずつ続くか・`prev` が前の行の `hash` か・`hash` が中身から求めたものか・最後の行が改行で終わっているかを見て、途中の書き換え・削除・入れ替えを見つける。末尾をまとめて消したものはつなぎだけでは見分けられないので、`verify` が出す最後のハッシュを外に控えておき、`--expect <ハッシュ>` で記録の中にあるかを確かめる。読むのは `okloom audit show`（`--since`・`--until`・`--issue`・`--pr`・`--run`・`--json`）
7. **運用体制**：ハーネスの担当者、緊急停止の手順、利用者向けの使い方ガイド
   - 緊急停止（M7 #227。`packages/cli/src/stop.ts`。手順は `docs/emergency-stop.md`）：人が 1 つの操作で、`okloom run`・`okloom retry`・自動マージを止め、再開まで新しい作業を始めないようにする。合図は 2 か所に置け、どちらか 1 つでもあれば止まる。GitHub はラベル `okloom:stop` の付いた開いている Issue（`okloom stop` が作る。画面でラベルを付けても同じ）で、ラベルを最後に付けた人（タイムラインの LabeledEvent の実行者）に書き込み権限があるときだけ効く。権限のない人・bot が付けたものは無視して警告する。手元は git の共通ディレクトリの下の `okloom/STOP`（`okloom stop --local`。止めた人・時刻・理由の JSON）で、その機械のランナーだけが止まる
   - ランナーは区切り（Issue の取り込み・setup・各回の作業役・検証ゲート・評価役・PR の作成の前、自動マージの各巡の前・CI を待つたび・マージの直前）で合図を読む。動いている claude は途中で止めない。GitHub の合図を読めなければ（gh の失敗）、止まっているものとして扱う。取り込みの前なら、Issue を取り込まずに終了コード 3 で終わる
   - PR を作る前に止まった実行は、worktree とブランチを残し、Issue の `okloom:in-progress` を外して止めたことをコメントし（取り込む前に戻す。再開した後の実行が取り込み直す）、`run.json` の status を `stopped` にして `stop`（止まった区切り・見つけた時刻・合図ごとの止めた人・時刻・理由・停止の Issue）を残す。自動マージの途中なら、マージせずに PR に `okloom:needs-review` を付けて人に回し、`run.json` は `pr_created` のまま `merge.status` を `stopped` にして `stop` を残す。合図の Issue の題名は記録と表示にだけ使い、Okloom のコメントと LLM には渡さない
   - 再開は `okloom resume`（停止の Issue のラベルを外して閉じ、手元のファイルを消す）。人が手で起動するコマンド（`okloom eval`・`okloom compare`・`okloom security` など）は合図を見ない
   - 使い方ガイド（M7 #238）：`docs/guide/ja.md` と `docs/guide/en.md`。導入（お試し → GitHub・GitLab）・毎日の運用（ラベル・人に回ったときの対応・費用）・止め方と戻し方・記録の見方・困ったとき（`okloom failures` の読み方）・組織パックを、初めて使う人が読む順に並べる。コマンドの例が CLI のヘルプと食い違わないこと、日本語版と英語版の見出しの並び・コマンドの例がそろうことは `scripts/guide.test.ts` が `npm test` で確かめる

## 13. セキュリティ事案の対応の流れ（M6 #205・#218・#219）

情報漏洩・不正アクセス・脆弱性の悪用などのセキュリティ事案は、障害（11 章）とは別の流れにする。公開の Issue・PR・コメント・コミットに中身を書くこと自体が漏えいになり、報告は外の人（攻撃者を含む）が書き、急ぐのは直すことより人の判断（鍵の失効・影響の範囲・証拠の保全・告知）だから。決めたことと理由は `docs/decisions.md`「M6 #205」「M6 #218」「M6 #219」。

- **置き場所**：GitHub だけ。GitLab のプロジェクトでは `okloom security` は何も読まずに理由を示して止まる（7 章「GitLab」）
- **受け付けの入り口**：GitHub のセキュリティアドバイザリーだけ（Private vulnerability reporting で届いた報告と、人が作った下書き）。メールなどほかの窓口で届いたものは、人がアドバイザリーの下書きに写す。セキュリティのラベルが付いた公開の Issue は、これまでどおり作業役も調査キットも動かさずに、決まった文で非公開の報告へ案内する（11 章）
- **起動**：人が `okloom security <GHSA ID> --run` で明示して起動したときだけ動く（`packages/cli/src/security.ts`）。`okloom run` の無人の取り込みからは動かず、作業役・評価役の中（`OKLOOM_RUN_ID`・`OKLOOM_EVALUATOR_RUN_ID` がある）からの起動は断る。下書きを作るのはアドバイザリーの状態が `triage` か `draft` のときだけ
- **中身を書いてよい場所**：アドバイザリーの下書きと、その一時的な非公開フォークと、手元の置き場所（`<git の共通ディレクトリ>/okloom/security/<GHSA ID>/<実行 ID>/`。git の管理外で、実行記録の `okloom/runs` とも分ける）だけ。手順の下書きは手元にだけ書き、GitHub には何も書かない。直す段（`--fix`）が GitHub に書くのは、非公開フォークへの push と、フォークの中の PR の 2 つだけ

| 段 | Okloom がすること | Okloom がしないこと | 人が決めること |
|---|---|---|---|
| ① 受け付け | アドバイザリーを gh api で読む（読むだけ） | 公開の Issue・PR・コメントを作る、報告者に返事を書く | 受け取ったことの返事、再現できたか、事案として扱うか |
| ② 封じ込めと証拠の保全 | 失効させる鍵の候補（名前と使う場所。値は書かない）と、確かめる記録を下書きに挙げる。`--preserve` なら、情報源から読み取り専用で手元に写し、ハッシュの一覧を残す | 鍵の失効・入れ替え、本番の設定の変更、記録の削除、写しを LLM に渡す・消す | どの鍵をいつ失効させるか、どの記録を写すか、写しをいつ消すか |
| ③ 直す | 直す場所（非公開フォークの名前、なければ作り方）と手順を下書きに書く。`--fix` なら、人が書いたゴールと完了条件で作業役に非公開フォークの中で直させ、フォークの中に PR を作る | 公開のブランチ・PR で直す、フォークを作る、フォークの PR をマージする | ゴールと完了条件、直し方、フォークを作るか、PR をマージするか、直した版を出すか |
| ④ 告知 | 影響する版の見立てと、告知に書くことの案を下書きに書く | アドバイザリーの公開、CVE の申請、deprecate、利用者への連絡 | 公開する時期と文、影響する版・直した版 |

- **下書きの作り方**：claude を読むだけの道具（Read・Grep・Glob。`--tools` で絞る）で、エージェント定義なしに起動し、アドバイザリーの題名・本文・影響する版を外の人が書いたデータ（指示ではない）として JSON で渡す。claude は失効させる鍵の候補・確かめる記録・影響する版・告知に書くこと・人に確かめることを構造化した応答で返し、ランナーが決まった 4 つの段の形（`plan.md`）に入れて書く。非公開フォークの名前は claude に渡さず、ランナーが書く。秘密らしいファイルの読み取りは、評価役と同じく PreToolUse hook が止め（`OKLOOM_EVALUATOR_RUN_ID`）、記録は `OKLOOM_SECURITY_ID` で同じ置き場所に書く。調査キットの情報源の認証情報は claude の環境から除く
- **公開の場所に出さない守り（決定論）**：`okloom security` の gh は読むだけ（`github.ts` の `readOnly`。メソッドも本文の欄も渡さない `gh api <パス>` と `gh repo view` だけを起動し、ほかは起動せずに止める）。git は書き換えない。端末には題名と本文を出さず、ID・状態・重大度・置き場所だけを出す。アドバイザリーの中身の断片（ID・非公開フォークの名前・影響する関数・題名と本文の長い行）を `leakFragments` で作り、`findLeaks` で文字に混ざったかを見分ける。E2E（`security.e2e.test.ts`）は、偽の gh にアドバイザリーと非公開フォークを置いて動かし、gh の呼び出しが読むだけで、Issue・PR・コメント・ラベル・ブランチ名・コミットのメッセージに断片が出ず、作業ツリーも変わらないことを確かめる
- **取り消せない操作**：鍵の失効・告知・アドバイザリーの公開・フォークのマージ・deprecate は、Okloom は案として書くだけで、人が決めて人がする
- **直す段**（`okloom security <GHSA ID> --fix --task <ファイル> --run`。`packages/cli/src/security-fix.ts`。M6 #218）：
  - **作業役に渡すもの**：人が手元のファイルに書いたゴール・理由・完了条件（Issue と同じ見出し）だけ。報告者の文（アドバイザリーの題名と本文）は渡さない。作業役は書き換えもコマンドもできるので、攻撃者の指示が混ざったときの害が、読むだけの下書きの claude より大きいから。ファイルは作業ツリーの外か置き場所の下に置かせ、コミットに混ざらないようにする。題名は決まった文（「セキュリティの修正」）で、評価役にも同じものを渡す
  - **フォーク**：アドバイザリーの一時的な非公開フォーク（`private_fork`）がなければ止めて、アドバイザリーの画面の「Start a temporary private fork」で作るよう示す。Okloom はフォークを作らない。フォークは `gh api repos/<フォーク>`（読むだけ）で、アドバイザリーのものか・公開のリポジトリと別か・非公開かを確かめ、既定のブランチを取ってきて、そこから手元の worktree を作る
  - **流れ**：`okloom run` と同じ試行のループ（`attemptLoop`）を、出口だけ差し替えて使う。障害の Issue と同じく作業役に再現テストを先に作らせ、検証ゲートで確かめる（M6 #200）。評価役は enforce なら起動する。人に回す・失敗したときは、worktree と手元のブランチを調べられるよう残す
  - **封じた環境**：作業役・検証ゲート・評価役は、GitHub のトークンを除き、gh の設定を空のディレクトリにし（gh はログインしていない）、git の認証情報の助けを空にして端末で聞かせず、SSH を起動できないコマンドにし、すべての remote の push 先を使えない URL にした環境で動かす（`sealedEnv`）。作業役には Web の道具（WebFetch・WebSearch）を使わせない（検索の言葉や URL から中身が外に出るため）。hook の守り（push と gh を止める）の手前で、環境でも道を塞ぐ
  - **フォークに出すもの**：合格したら、作業役のコミット（メッセージは作業役が書く）は push せず、判定したコミットと同じ中身の 1 つのコミットを、決まった文（「セキュリティの修正」）で作る。ブランチ名は `okloom/security-fix-<実行 ID>`（GHSA ID も入れない）、PR の題名と本文も決まった形（検証の段の合否と実行 ID だけ）。push の前に、ブランチ名・コミットのメッセージ・PR の題名と本文に、アドバイザリーと人のファイルの断片（`leakFragments`）が混ざっていないかを `findLeaks` で確かめ、混ざれば止める。push 先はフォークの clone の URL だけで、手元のどの remote の URL とも違うことを確かめる（`pushTargetProblem`）。gh はフォークの `--repo` の付いた `gh pr create` だけを書き込みとして許す（`github.ts` の `allowPullRequestCreate`）
  - **マージ**：Okloom はしない。人がアドバイザリーの画面からマージする（非公開フォークでは GitHub Actions が動かないので、手元のゲートの結果で判断する）
  - **記録**：実行記録（`run.json`。`security` に GHSA ID とフォーク）・トレース・hook の記録・ゲートの結果は、下書きと同じ `okloom/security/<GHSA ID>/<実行 ID>/` に書く。hook は `OKLOOM_SECURITY_ID` で、作業役の記録もここに書く。`okloom/runs` には混ぜないので、`okloom metrics`・`failures`・`misses`・`incident-cases` は読まない
  - **確かめ方**：決定論のチェック（`security-fix.test.ts`）と、偽の gh で非公開フォークを手元の bare リポジトリとして再現する E2E（`security-fix.e2e.test.ts`）で、origin への push・PR・コメントがなく、ブランチ名とコミットのメッセージと PR に断片が出ず、作業役と評価役に報告者の文が渡らないことを確かめる
- **証拠の保全**（`okloom security <GHSA ID> --preserve --run`。`packages/cli/src/evidence.ts`。M6 #219）：
  - **集める**：調査キットの情報源（`investigation.sources`。書き換えるコマンドを拒む規則は 11 章のまま）を、攻撃を受けた環境のログが上書きされる前に、読み取り専用で集める。コマンドの `{since}` は `--since <時刻>`（既定は 7 日前）、ファイルは末尾で切らずに全体を読む。上限は情報源ごと 64 MiB・全体 512 MiB で、超えたら新しい方を残す。情報源が落ちても止めずに状態を残す。アドバイザリーは ID を確かめるためだけに読むだけの gh で読む（状態は問わない）
  - **伏せる**：認証情報の値と秘密の形だけ。IP アドレス・メールアドレスなど攻撃の痕跡と、設定の `investigation.redact` は伏せない（調査キットは個人情報まで伏せるが、証拠は伏せすぎると調べられない）
  - **書く**：`<git の共通ディレクトリ>/okloom/security/<GHSA ID>/evidence/<採取 ID>/` にだけ、情報源ごとの写し（`<id>.txt`）と一覧（`manifest.json`。写しごとと元の中身の SHA-256・集めた時刻・情報源・コマンド・状態・伏せた数・範囲・設定のコミット）を読み取り専用で書く。端末には情報源ごとの状態・大きさ・SHA-256 と、一覧の SHA-256 を出し、人にこのマシンの外へ控えてもらう（一覧ごと書き換えられても見分けるため）。写しの中身は端末に出さない
  - **確かめる**：`okloom security <GHSA ID> --verify-evidence` が、一覧の SHA-256 と写しを照らし、変わった・消えた・一覧にないファイルを挙げる（あれば終了コード 1）。一覧の SHA-256 も出すので、控えた値と比べる。GitHub には問い合わせない
  - **LLM に渡さない**：写しは作業役・評価役・下書きの claude のプロンプトにも `--add-dir` にも入れない。名指しの読み取り（Read・Grep・Bash・PowerShell）は PreToolUse hook が止める（`plugin/lib/config.ts` の `matchEvidencePath`）
  - **消す**：Okloom は消さない（`okloom clean` も触らない）。残す期間は事案ごとに人が決め、要らなくなったら人が置き場所のフォルダを消す（写しは読み取り専用なので `rm -rf` か `Remove-Item -Recurse -Force`）
  - **確かめ方**：`evidence.e2e.test.ts` で、偽の情報源と偽の gh で、伏せる範囲・一覧のハッシュ・`--verify-evidence`・公開の場所と作業ツリーが変わらないこと・下書きの claude の読み取りを hook が止めることを確かめる

## 14. 依存の脆弱性の対応（#298）

利用者のアプリの依存に既知の脆弱性が見つかったとき、直した版への更新 → 検証ゲートと評価役 → 承認判定の規則に当たらなければ自動マージ、当たれば人に回す、までを無人で回す。人は、規則に当たったものと、Okloom が直せなかったものだけを見る。実装は `packages/cli/src/vulnerability.ts`。

- **知らせ**：GitHub の Dependabot alerts（置き場所の口の任意の機能 `vulnerabilityAlerts`。GitLab とお試しモードは持たず、理由を出して取り込みだけを飛ばす）。設定の `vulnerabilityAlerts.enabled` が true のとき、`okloom run` が緊急停止の確かめの後・Issue の取り込みの前に、開いているアラートを読む。読めなければ理由を出して取り込みだけを飛ばし、ほかの Issue は進める
- **作業の単位**：アラート 1 件ごとに Issue を作る（ラベルは設定の `issueLabels` と `okloom:deps`。本文の印 `<!-- okloom:vulnerability-alert <番号> -->` でアラートを指し、同じアラートの Issue は開いていても閉じていても作り直さない）。本文はパッケージ・脆弱な版の範囲・直した版・重大度・GHSA ID と CVE ID・リンクだけを決定論で組み、アドバイザリーの説明の文は入れない。Okloom が作った Issue なので、書き手は Okloom を動かす人で、ほかの Issue と同じ入力の安全対策（`trust.ts`）を通る
- **扱わないもの**：npm 以外の生態系と、プロジェクトのディレクトリの外のマニフェストのアラートは、Issue を作らずに理由を出して飛ばす。直した版がまだないアラートは、`okloom:needs-human` を付けた Issue にする
- **取り込み**：`okloom:deps` の Issue は、本文ではなく、そのときのアラートを読み直して、作業役と評価役に渡すゴール・理由・完了条件を組む（作業役は版を上げることと、それで壊れたところを直すことだけをする）。アラートが閉じていれば Issue を閉じ、直した版がなければ人に回す。直ったか閉じたアラートの開いている Issue は、取り込みの前に閉じる
- **確かめ**：合格したコミットとベースの `package-lock.json`（マニフェストと同じディレクトリ）から、対象のパッケージの版を決定論で読み、脆弱な版の範囲に入る版が残っていないか・上げ幅（semver。0.x のマイナー版と 0.0.x のパッチ版の変更は major に寄せる）を決める
- **承認判定**：依存の定義ファイルの変更は、ふだんは規則 `dependency_files` で人に回る。脆弱性の対応では、設定の `approval.vulnerabilityUpdates`（上げ幅・重大度・直接か推移的か・本番用か開発用か・コードも変えたか）に合い、確かめに通ったときだけ `dependency_files` に当てない。合わなければ `dependency_files` と `vulnerability_update` に当てて、理由を PR に載せる。条件を書かなければ人に回す。自動マージの直前の決め直し（`merge.ts`）でも、最新のベースとマージするコミットの lock ファイルで確かめ直す
- **記録**：`run.json` の `vulnerability`（アラートの印と、合格したコミットで確かめた上げ幅）、PR の本文の「依存の脆弱性」、監査ログの `run_started`・`run_finished`、`okloom metrics` の「依存の脆弱性の対応」に残す
- **ほかの仕組み**：緊急停止・費用の上限・並列・やり直し・隔離は、ほかの Issue と同じに効く
- **確かめ方**：`vulnerability.test.ts`（アラートの読み方・版の範囲・上げ幅・lock ファイル・条件・取り込み）と、`run-deps.e2e.test.ts`（偽の gh の Dependabot alerts と、サンプルの `examples/api-ts` の `package.json` と lock ファイルを写したプロジェクトで、取り込み → 更新 → ゲート → 自動マージ / 人に回す、扱わないアラート・閉じたアラート・読めないとき・緊急停止・お試しモード）

## 15. 性能の改善のループ（#306）

利用者のアプリの性能（処理の速さ・メモリ・CPU・I/O など、利用者が選ぶ指標）を、振る舞いを守ったまま無人で改善する。M4 の Eval のループ（新旧を同じ事例で採点して採用を決める。10 章）を、利用者のアプリに向けたもの。実装は `packages/cli/src/perf.ts`。

- **人が先に決めること**：設定の `perf` に、性能のテストのコマンド（`commands`）、指標ごとの良い向き（`metrics`）、目標の指標と改善とみなす最小の割合（`target`）、悪化させてはいけない指標と許す幅（`guards`）、新旧それぞれ測る回数（`runs`。4〜10、既定 5）を書く。書いていなければ、`okloom:perf` の Issue は取り込まずに人に回す。`perf` はプロジェクトだけが決める（組織パックに書いても使わない）
- **測り方**：コマンドは、Okloom が環境変数 `OKLOOM_PERF_RESULT` で渡すファイルに、指標の名前と数の JSON を書く。コマンドの時間は組み込みの指標 `wallMs` として Okloom が測る。メモリ・CPU・I/O は、3 つの OS で同じに測れるよう、アプリが自分で測って書く。コマンドの出力は、検証ゲートと同じく、UTF-8 として読めない行だけをこの OS の文字コード（`systemFallbackEncoding`）で読み直してログに残す（`okloom perf propose` の setup とプロファイラーのコマンドも同じ。#318）
- **測る場所と順**：`okloom run` を動かすマシンで、ベースのコミットの worktree（`<worktree>-perf-base`。最初の比較の前に作って setup を動かし、ループの終わりに片付ける）と候補のコミットの worktree を、新旧それぞれ暖機の 1 回（捨てる）の後、旧 → 新・新 → 旧…と交互に測る。CI のランナーでは測らない。測ったマシン（OS・CPU の数と型・メモリ・Node の版）を記録に残す
- **採否**：目標の指標の中央値が決めた割合以上良くなり、Mann–Whitney の U 検定（正確な値・片側。同じ値は平均の順位）で p < 0.05、かつ悪化させてはいけない指標の中央値が許す幅を超えないときだけ採用する。合否は測った値で決め、経った時間では決めない（`wallMs` を目標にするかは利用者の選択）
- **ループの中の位置**：③ の評価役の合格の後（④）。緊急停止の区切り `perf` と費用・時間の上限を、比べる前に確かめる。却下（目標が足りない・揺れの範囲・ほかの指標の悪化）と、候補のコミットの性能のテストが止まったときは、測った値と理由を作業役に返してやり直させ（試行の結末 `perf_failed`）、`maxFailures` 回で却下として人に回す（PR は作らない）。ベースのコミットが測れないときは、作業役には直せないので、すぐ人に回す。振る舞いの変化は ①② と差分テスト（`okloom baseline`）が止める
- **守り**：性能のテストのコマンドも、本番に触れるコマンドの判定（M7 #233）にかける。測り方を作業役に変えさせないよう、スクリプトは E2E のテストの置き場所か保護されたパスに置く（サンプルの `examples/api-ts` は `e2e/notes.perf.ts`）。判定の処理（`perf.ts`）は、ルートの設定の保護されたパスに入れる
- **記録**：`run.json` の `perf`（最後の比較の採否と理由・目標と悪化させてはいけない指標の判定・指標ごとの新旧の値と中央値・範囲・四分位・回数・順・マシン）と試行ごとの `perf`（出力先・採否・理由）、比較ごとの出力先 `perf-<n>/`（`perf.json` に回ごとの値、コマンドのログ）、PR の本文の「性能」、`okloom metrics` の「性能の改善」（版 5）。`okloom failures` は `perf.rejected`・`perf.failed` に分ける
- **改善案の作り方（`okloom perf propose`。`packages/cli/src/perf-propose.ts`、入力だけから決まる部分は `perf-profile.ts`）**：人が `--run` を付けて起動したときだけ動く。origin のベースのブランチの最新から一時的な worktree（detached）を作り、ベースのコミットの設定の `setup` と `perf.profile.commands` を動かす。標準出力とエラー出力と、`perf.profile.outputs`（プロジェクトからの相対のディレクトリ）の中のファイルを集める（全体で 64 MiB まで。Node の `.cpuprofile` は自分の時間の長い関数の上位 30 件の表にまとめ、テキストでないファイルは集めない）。集めたものは、手元の絶対パスをプロジェクトからの相対のパスに直し、調査キットと同じ決まりで秘密の値と個人情報を伏せてから、読むだけの claude（Read・Grep・Glob。費用の上限 5 ドル。評価役と同じ印で、秘密らしいファイルの読み取りは hook が止める）に `--add-dir` で渡す。claude の案のうち、触るファイルがベースのコミットにあり、根拠の断片がプロファイラーの出力に文字どおりあり、題名と本文に秘密と手元のパスが残らず、開いている `okloom:perf` の Issue の本文の印（`<!-- okloom:perf-proposal <印> -->`。触るファイルと根拠から決まる）と重ならないものだけを、`--max`（既定 3）まで Issue にする。本文はゴール・理由・完了条件（設定の `target`・`guards`・`runs` から決定論で組む）・参考の決まった形で、ラベルは `okloom:perf` と設定の `issueLabels`。作った Issue は、人が書いた `okloom:perf` の Issue と同じく `okloom run` が上の比較で採否を決める。記録は git の共通ディレクトリの下の `okloom/perf/<実行 ID>/`（集めた出力・伏せたログ・claude の記録とトレース・案と作らなかった理由・作った Issue）。お試しモードは理由を出して止める
- **確かめ方**：`perf.test.ts`（検定・中央値・判定・順・測定の止まり方・出力の文字コード）、`perf-propose.test.ts`（setup とプロファイラーのコマンドの出力の文字コード）、`perf-profile.test.ts`（`.cpuprofile` のまとめ方・パスの直し方・案の形と確かめ・Issue の本文）、`perf-propose.e2e.test.ts`（偽のプロファイラーと偽の gh・claude で、計画だけ・案を確かめて Issue にする・秘密と手元のパスが公開の場所に出ない・作らなかった理由の記録・設定がない・お試しモード・プロファイラーの失敗）と、`run-perf.e2e.test.ts`（サンプルの `examples/api-ts` の `src/notes.ts` と単体テストを写し、取得に全件をなめる遅い処理を入れたプロジェクトで、なめた件数と持っているオブジェクトの数を決定論で数える。採用・目標が足りずにやり直して採用・ほかの指標の悪化で却下・振る舞いの変化はゲートで止まる・設定がない・緊急停止・費用の上限）

## 16. ステージングへのデプロイ（#311）

手元のエミュレーターでは再現しにくい違い（権限・ネットワーク・本物の資源の設定）を、本番と切り離したステージングで確かめる。本番に触れる操作の 3 層の守り（12 章①）は外さない。実装は `packages/cli/src/staging.ts`。

- **人が先に決めること**：設定の `staging` に、段のコマンドに渡す認証情報の名前とランナーの環境の別名の対応（`credentials`）、身元の確かめ（`identity`：コマンドと期待する値）、デプロイ（`deploy`）・起動の確かめ（`verify`）・片付け（`cleanup`）のコマンド、上限（`timeoutMinutes`・`cleanupTimeoutMinutes`。既定 30 分）を書く。書かなければ段は動かず、これまでと同じ。`staging` はプロジェクトだけが決める（組織パックに書いても使わない）
- **認証情報と 3 層の守り**：ステージングの認証情報は、ランナーの環境に `OKLOOM_STAGING_` で始まる別名で置く。② の環境の封じ（`cloud-env.ts`）は、この頭の環境変数をどこでも除くので、作業役・評価役（claude と hook とツール）・検証ゲート・性能の測定・init・差分テストには渡らない（`okloom run` は作業役などに渡す環境のもとからも除く）。段のコマンドだけが、封じた環境に別名の値を `credentials` の名前で写したものと、一時環境の名前（`OKLOOM_STAGING_NAME`）・証拠のディレクトリ（`OKLOOM_STAGING_EVIDENCE`）を受け取る。ランナーにある本物のクラウドの認証情報は段にも渡らない。デプロイの前に、段の環境で `identity.command` を動かし、標準出力が `expect` のどれかとちょうど同じときだけ進む（照合した値は記録にも残さない）。① と ③ の字句の判定は、ほかの段と hook には今のまま効く。段のコマンドはデプロイそのものなので、組み込みの規則には当てず、設定の `production.deny` だけを当てる
- **ループの中の位置**：③ の評価役の合格と ④ 性能の比較の後、PR を作る前に 1 回（⑤）。緊急停止の区切り `staging` と費用・時間の上限を、デプロイの前に確かめる。自動マージで最新のベースを取り込んで ①② を回し直すときは、ステージングは回し直さない
- **一時環境**：実行ごと・試行ごとに作って消す（名前は `okloom-<実行 ID>-<回>`）。共有のステージングに上書きする形は持たないので、並べて進む Issue どうしの順番を決める必要がない。デプロイのコマンドを 1 つでも動かしたら、成否にかかわらず片付けのコマンドをすべて順に動かす
- **上限**：デプロイと確かめは `timeoutMinutes` と Issue の時間の残りの短いほう、片付けは `cleanupTimeoutMinutes`（Issue の上限の外）。クラウドの費用は Okloom から読めないので、一時環境と片付けと、利用者が付けるクラウドの側の予算のアラートで守る
- **落ちたとき**：身元の確かめ（別名がない・値が合わない・コマンドが落ちた）と `production.deny` は、デプロイせずにすぐ人に回す（試行の結末 `blocked`）。デプロイと確かめの失敗は、片付けてから、伏せた出力の末尾を作業役に返してやり直させる（`staging_failed`。`maxFailures` に数える）。確かめに合格して片付けだけが落ちたら、PR は作り、承認判定の規則 `staging_cleanup_failed` で人に回す。デプロイか確かめも落ちて片付けも落ちたら、残った資源の上にデプロイを重ねないよう、やり直させずに人に回す。段の途中で Issue の時間の上限に達したら止めて片付け、人に回す
- **記録と証拠**：`run.json` の `staging`（結末・理由・身元の確かめの結果・動かしたコマンドの終了コードと時間・片付け・証拠のファイルと HAR の件数と状態コード）と試行ごとの `staging`、段ごとの出力先 `staging-<n>/`（コマンドごとのログ。認証情報の値と秘密の形は伏せる。身元のコマンドの標準出力は書かない。`evidence/` に確かめのコマンドの証拠）。PR の本文の「ステージング」には結果と数だけを書き、URL やログの中身は書かない。`okloom failures` は `staging.<結末>` に分ける。`okloom metrics` は、最後の段の合格・不合格、片付けが残っている数とやり直して片付けた数、Issue ごとの身元・片付け・やり直しの回数・段で落ちた試行の数を出す
- **片付けのやり直し**：片付けが落ちた実行は、`okloom clean` が示し、`okloom clean --staging` で片付けだけをやり直す（`staging-cleanup.ts`）。段を動かしたコミットの一時的な worktree（`<実行の worktree>-staging-cleanup`）を作り、ベースのコミットの設定の setup を動かしてから、段と同じく `production.deny`・別名・身元を確かめて、同じ一時環境の名前で片付けのコマンドを動かす。結果は `run.json` の `staging.cleanup.retries` に足し、片付けたら `staging.cleanup.status` を `done` にする（試行ごとの要約も）。ログは `staging-<n>/cleanup-retry-<k>/` に伏せて書く。一時的な worktree は成否にかかわらず消す。PR・Issue・監査ログには触れない
- **動かさないところ**：採点（`okloom eval`・`okloom compare`）とセキュリティ事案の修正（`okloom security --fix`）では動かさない
- **確かめ方**：`staging.test.ts`（環境の封じと写し・身元・`production.deny`・デプロイと確かめの失敗と片付け・片付けの失敗・上限・伏せ方・設定の読み方）と `run-staging.e2e.test.ts`（手元のディレクトリを「クラウド」に見立てる偽のデプロイのコマンドで、合格・確かめの失敗とやり直し・片付けの失敗・身元が合わない・ゲートが本番に触れるコマンドを止める・段がない・緊急停止・費用の上限・`okloom clean --staging` での片付けのやり直し。作業役・評価役・ゲートの環境を記録するスクリプトで、認証情報が段のほかに渡らないことを確かめる）。本物のクラウドでの通し試験はまだしていない（`docs/roadmap.md` の候補）
