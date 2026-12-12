# Okloom — Claude Code 向けの指示

## このリポジトリについて

Okloom（オーケールーム）は、Claude Code 用の汎用・無人運転ハーネスです。
名前は Omni（汎用）＋ Kaizen（改善）＋ Loom（自働化の織機）から取っています。MIT ライセンスの個人 OSS です。

現在は M0（土台）を進めています。構成図の正本は `docs/architecture.png`、その説明は `docs/architecture.md`、決定事項は `docs/decisions.md` にあります。

## リポジトリの地図

| 場所 | 中身 |
|---|---|
| `packages/cli/` | npm の CLI（パッケージ名 `okloom`）。ランナーと決定論の処理を置く。`src/` を `tsc` で `dist/` にビルドし、同梱のスタックパック（`packs/`）と一緒に公開する。Node.js の対象版は `src/node-version.ts` が正本。起動の入り口は `src/cli.ts` の `main`（Node.js の版を確かめ、次に動いている okloom の版が脆弱性のある版に当たらないかを npm のレジストリの deprecate の文で確かめて、当たれば書き換える操作を止める。確かめと結果を 1 日覚える処理・書き換える操作と読むだけの操作の分け方は `src/version-check.ts`。問い合わせ先は `OKLOOM_NPM_REGISTRY` で差し替える。deprecate の文の組み立てと読み取りの正本は `src/deprecation.ts`）。`claude -p` の起動は `src/claude.ts` に集める（出力は `--output-format stream-json` で 1 行ずつ読む）。作業役と評価役のトレース（ツールの呼び出しと結果の要約・止めた hook の判定。秘密を伏せ、ファイルの中身は残さない）の組み立てと読み書きは `src/trace.ts`、トレースを決まった観点（書き換えの後の check・E2E と証拠・hook に止められた操作・保護されたパス）で決定論で検査し数える処理は `src/trace-inspection.ts`（観点は `TRACE_INSPECTIONS` に足す）。検証ゲート（①型・lint・テスト、②E2E と証拠。E2E が落ちたら同じコミットで E2E だけを 1 回やり直し、やり直した記録を結果の `e2eRetry` に残す）は `src/gate.ts`（コマンドの出力の文字コードの読み分けは `src/output-encoding.ts`。Stop hook も使うので、正本は `plugin/lib/output-encoding.ts` で、ここはその写し）、③独立した評価役の起動と判定の検証は `src/evaluator.ts`。ゲートと Stop hook は、証拠の置き場所（設定の `e2e.evidence`）の中の git の管理外のファイルを未コミットに数えない（見分け方は設定の `isEvidencePath`）。E2E のテストの置き場所（設定の `e2e.tests`）の変更は、評価役が enforce なら PreToolUse hook とゲートが保護されたパスに数えず、ゲートが追加・書き換え・削除を見分けて評価役がファイルごとに判定する（見分け方は設定の `isE2eTestPath`）。検証の段と hook のモード（off・observe・enforce）は設定の `modes` で選び、プロセスプロファイル（`agile`・`waterfall`。waterfall は合格した PR も人に回し、Issue 単位の並列をしない。並列してよいかは設定の `allowsParallelIssues`）は設定の `profile` で選ぶ。Okloom が作る PR と自動マージのコミットに残す検証の記録（git のトレーラーの形の `Okloom-Verified-By` など）の書き方と読み方は `src/verification.ts`。渡したパスと実体のパス（macOS の `/var` → `/private/var`・リンク・Windows の短い名前）の両方で置き換えや比較をするための `withRealPath` は `src/real-path.ts`。テスト用の偽の claude は `src/testing/fake-claude.ts`（ビルドしない。環境変数 `OKLOOM_CLAUDE` と `OKLOOM_FAKE_CLAUDE_SCRIPT` で差し替える。台本の `trace` を本物と同じ形の stream-json の行で返す。台本の `stopHook` で、`--plugin-dir` のプラグインの Stop hook を本当に動かす。台本の `byPrompt` で、プロンプトに含まれる文字列（例：`Issue #2 `）ごとに台本を分け、同時に動く起動に Issue ごとの台本を渡す）。`okloom run`（準備完了でなければ警告して記録・Issue の取り込み（同時に進めてよい Issue は設定の `maxParallelIssues` 件（既定 3）まで 1 回の実行の中で並べ、Issue ごとに worktree・実行記録・費用の上限を分ける。検証ゲートの E2E は `gate.ts` の `createE2eTurn` の順番で 1 つずつ動かし、統合は自動マージの順番で 1 件ずつ。最後に各 Issue の結末を出す）・worktree・作業役の起動の前の setup（落ちたら作業役を起動せずに環境の失敗として戻す）・作業役の起動・コミットが 0 件なら検証の前に人に回す・検証ゲートと評価役・不合格のやり直し・人に回す・承認判定・push と PR の作成・自動マージへのつなぎ）と `okloom retry`（実行記録を指定して同じ Issue をベースの最新からやり直す）は `src/run.ts`、`okloom clean`（終わった実行の worktree の片付け。証拠の置き場所に残った出力だけなら消してから片付ける。`okloom eval`・`okloom compare` の採点が残した worktree とブランチも、終わったか途中で止まった採点のものを片付ける）は `src/clean.ts`、長く動く処理（いまは採点）が動いているか止まったかを後から見分ける印（`process.json`。PID・ホスト名・開始時刻と OS の起動時刻で決める）は `src/liveness.ts`、`okloom init`（立ち上げフェーズ。スタックの検出と利用者の確認）は `src/init.ts`、検出の処理は `src/stack-detect.ts`（版の範囲の照らし合わせは `src/version-range.ts`、TOML の読み取りは `src/toml.ts`）、検出結果（`.okloom/stack.json`）の形と読み書き（後の段は `readStackFile` で読む）は `src/stack.ts`、`okloom init --baseline`（既存アプリの現在の動作を記録する入力と計画の表示、`--run` で一時的な worktree で記録）は `src/init-baseline.ts`、記録の対象と入力の選び方・正規化・記録と照らし合わせ・記録（`<プロジェクト>/.okloom/baseline.json`）の形・`okloom baseline`（差分テスト。設定の check に入れる）・`okloom run` で評価役が Issue の求める変化と判定した入力だけの記録し直し（`rerecordCases`）は `src/baseline.ts`（記録し直したファイルだけを `.okloom/readiness.json` の整形のコマンドで整える処理は `src/baseline-format.ts`）（検証ゲートと Stop hook が記録との違いを見分ける報告の形と、差分テストのコマンドの見分け方は `src/config.ts`）、スタックパック（リンターとフォーマッターの推奨設定と版ごとの注意点。項目ごとに対象の版の範囲と、公式のページの出典 URL と取得日を持つ JSON を `packs/` に同梱する）の形の検証・選び方・版の照らし合わせ・古さの判定と、`okloom run` が作業役に渡す注意点は `src/stack-pack.ts`、`okloom init --packs`（推奨設定をどう入れるかの案と注意点の表示。何も書かない）は `src/init-packs.ts`、設定ファイルを読んでキーごとに同じ・ない・違う値を見分け、ないキーだけを足す案を作る処理は `src/pack-settings.ts`、`okloom init --project-layer`（プロジェクト層（リポジトリの地図の CLAUDE.md・verify スキル）と `.okloom/config.json` を作る計画の表示、`--run` で一時的な worktree に作業ブランチを作り、claude に地図と E2E の観点の下書きを書かせ、PR の中身で setup・プロジェクトの整形のコマンド（Okloom が書いたファイルにだけ効かせる）・check を動かしてからコミットし、push して必ず人に回す PR を作る。既存のファイルは書き換えず `.okloom/proposals/` に案を置く）は `src/init-project-layer.ts`、決定論で書く部分・claude の下書きの形の確かめ方（`parseLayerDraft`）・スキルの書式の確かめ方（`checkSkillFile`）・ファイルと PR の本文の組み立ては `src/project-layer.ts`、`okloom init --commands`（コマンドの候補と動かす計画の表示、`--run` で一時的な worktree で動かして報告）は `src/init-commands.ts`、setup・check・E2E のコマンドの発見（scripts・Makefile・CI の定義・README・スタックから、根拠付きで決定論で見つける）は `src/command-discovery.ts`、候補を繰り返し動かした判定（通る・落ちる・時間切れ・コマンドがない・不安定）・E2E の証拠の見分け・足りないもの・`.okloom/config.json` の案（承認判定の規則の既定値 `DEFAULT_APPROVAL` を含む）・報告（`.okloom/readiness.json`。後の段は `readReadinessFile` で読む）は `src/readiness.ts`、`okloom ready`（準備完了の条件ごとの合否と根拠を、報告・設定・評価セットのファイルだけから決定論で出す）は `src/ready.ts`、評価セット（プロジェクトの `.okloom/evals/<ID>/` の `case.json` と `issue.md`）の形と読み方は `src/eval-set.ts`、`okloom eval`（評価セットの事例を、ベースのコミットから `okloom run` と同じ試行のループ（`run.ts` の `attemptLoop`。出口の `Outlet` だけを差し替え、GitHub には何も作らない）で解かせ、結末と `checks` で採点し、点数とコストとトレースの検査の数と、評価役の理由の文が E2E のテストの変更に触れていない判定の数を表と版付きの JSON（git の共通ディレクトリの下の `okloom/evals/<採点 ID>/`）に出す）は `src/eval.ts`、評価役の理由の文と差分の事実（E2E のテストの変更）の食い違いを、実行記録から決定論で数える処理は `src/reason-check.ts`、`okloom metrics`（実行記録・PR の経過・ベースブランチの履歴から、Issue の結末・1 件あたりの費用と時間と試行・リバート率・判断までの時間・トレースの検査の数を表か JSON で出す。リバートの見分け方もここ）は `src/metrics.ts`、`okloom rules`（自然言語のルール（`<プロジェクト>/.okloom/rules.md`）を、claude に機械で判定できるもの（自作のチェック・hook・リンターの設定）と判断が要るもの（スキル・信頼性チェックリスト）に振り分けさせ、例を動かして確かめてから PR にして人に回す）は `src/rules.ts`、ルールの読み方・振り分けの形の確かめ方（`parseRulesDraft`）・例の確かめ方（`verifyRule`）・設定に足す処理・スキルと PR の本文の組み立て・事例との採点（`scoreSorting`）は `src/rule-sorting.ts`、自作のチェック（`.okloom/rule-checks.json`）の形と `okloom rules check` は `src/rule-checks.ts`、振り分けの事例（ルールと正しい振り分け）は `src/testing/rule-cases.ts`、`okloom misses`（Okloom の PR の見落とし（マージ後のリバートと、人に回した PR に人が足したコミット。レビューは書き込み権限のある人のものだけ）を実行記録・ベースブランチの履歴・PR から集め、claude に 2 件以上の PR で起きた見落としのルールの案と差分のきっかけを作らせ、決定論のふるい（2 件以上・元の差分に当たる・過去の正しいコミットといまのコードに当たらない）と観点の違う 3 体の反証に耐えた案だけを `.okloom/rules.md` に足した PR にして人に回す）は `src/misses.ts`、差分の読み方・きっかけの当て方・案と反証の形・ふるい・判定・ルールのファイルへの足し方・PR の本文は `src/miss-rules.ts`、`okloom failures`（失敗した実行を、`okloom run` の実行記録か `--eval <採点 ID>` の採点の結果から、結末を決めた原因（環境・ランナー・上限・作業役・ゲートの段・評価役・PR の作成・自動マージ・採点の正解の確かめ方）ごとに決定論で分類し、多い順に代表の事例を添えて表か JSON で出す。作業役と評価役の申告は LLM の出どころとして分けて数える）は `src/failures.ts`、分類の処理は `src/failure-causes.ts`、`okloom impossible`（`--eval <採点 ID>` の採点で解けなかった事例（期待が solved で 1 回も合わず、1 回以上は環境とランナー以外の理由で落ちた）を、タスク・作業役に渡したプロンプト・文脈・失敗したチェック・原因の分類・実行記録の場所とともにプロジェクトの `.okloom/IMPOSSIBLE.md` に記録し、記録した事例が解けたら「解けるようになった」に移して示す。正本は `.okloom/impossible.json`）は `src/impossible.ts`、通し試験（`docs/trials/`）の実行を写した分類の事例は `src/testing/failure-cases.ts`、`okloom compare`（観察モード。新旧の 2 つのコミットのハーネスを同じ評価セットで、回ごとに順番を入れ替えて順に採点し、事例ごと・全体の点数とコスト・回帰・差が偶然でないかの目安・採用してよいかの判定と、評価役の理由の文が E2E のテストの変更に触れていない判定の数を `okloom/compares/<比較 ID>/` に出す。始めるときに計画（`plan.json`）を書き、止まった比較は `--resume <比較 ID>` で、採点を終えた回を使って残りの回だけを動かす）は `src/compare.ts`、採点に使うハーネス（`packages/cli/` と `plugin/`）を指定したコミットから固定の場所（`okloom/harnesses/<コミット>/`）に取り出す処理と、動いているハーネスの記録（`result.json` の `harness`）は `src/harness.ts`（claude には環境変数 `OKLOOM_PLUGIN_DIR` のプラグインを `--plugin-dir` で渡す。`src/claude.ts`）、環境のせいで続けて失敗した Issue の隔離（`okloom:quarantined`）の判定は `src/quarantine.ts`、作業役と評価役が Okloom 自身の問題を報告する形（最後の応答の `okloomReports`）と読み方は `src/problem-report.ts`、承認判定（自動マージしてよいか人に回すかを、設定のエスカレーション規則と差分から決める純粋な関数）は `src/approval.ts`、戦略セレクタ（Issue の大きさ（完了条件の数・本文の文字数）・リスクのラベル・プロファイル・過去の実行記録の集計から、ほかの Issue と同時に進めてよいか・作業役と評価役の effort（`claude -p --effort` で渡す）を決定論で選び、理由と判定の材料と一緒に実行記録（`run.json` の `strategy`）に残す純粋な関数。実際にほかの Issue と並べた実行は `withStructure` で構成を `parallel` にする。設定の `effort` の固定が優先する。`okloom eval` では過去の実行記録を使わない）は `src/strategy.ts`、入力の安全対策（Issue の題名と本文を、書いた人と書き換えた人の権限で受け付けるか）は `src/trust.ts`、Issue 1 件あたりの費用と時間の上限（使った額と時間を数え、作業役・評価役の起動に残りを渡す）は `src/budget.ts`、自動マージ（マージの順番・最新のベースの取り込みと ①② のやり直し・GitHub のチェックを待つ・マージ後のベースブランチの検証）は `src/merge.ts`、実行記録の置き場所（git の共通ディレクトリの下の `okloom/runs/<実行 ID>/`。hook の記録と作業役・評価役のトレースも同じ場所。採点の実行は `okloom/evals/<採点 ID>/runs/<実行 ID>/`）・`run.json` の形と検証・読み取り（`readRunRecords`）は `src/records.ts`、PR の本文と人に回すコメントの文章は `src/report.ts`、GitHub の操作（`gh`）は `src/github.ts`、テスト用の偽の gh は `src/testing/fake-gh.ts`（`OKLOOM_GH` と `OKLOOM_FAKE_GH_STATE` で差し替える。`pr create` は origin に head のブランチがあるときだけ成功する。`pr merge` は origin の bare リポジトリのベースブランチを本当に進め、マージしたときの head を残す。PR のレビューは状態の `reviews`。Issue の書き手と権限は状態の `author`・`bodyEditors`・`titleEditors`・`permissions` で、取り込んだ後の書き換えは `issueEdits` で再現する） |
| `plugin/` | Claude Code プラグイン `okloom`（スキル、エージェント定義、hook と hook が呼ぶ判定処理）。作業役の定義は `plugin/agents/worker.md`、評価役の定義は `plugin/agents/evaluator.md`。判定処理はビルドせず `.ts` のまま `node` で動かし、npm の依存を持たせない。`plugin/lib/config.ts` はプロジェクトごとの設定の読み込み、`plugin/lib/output-encoding.ts` はコマンドの出力の文字コードの読み分け（UTF-8 として読めない行を、Windows は ANSI コードページ、Linux・macOS はロケールの文字コードで読み直す）で、どちらも `packages/cli/src/` に同じ内容の写しを置く（食い違いは `scripts/shared-files.test.ts` が検出する。正本の plugin 側を直して写す）。Stop hook（`plugin/lib/stop-hook.ts`）は、ベースから何も変えていなければ check を動かさずに通す。hook は `plugin/hooks/hooks.json` に書き、判定処理は `plugin/lib/` に置く。hook は環境変数 `OKLOOM_RUN_ID` があるとき（ランナーが作業役を起動したとき）だけ動く |
| `.claude-plugin/` | このリポジトリをプラグインのマーケットプレイスにする `marketplace.json` |
| `.okloom/` | Okloom 自身を `okloom run` で処理するときの設定 `config.json`（下の「Okloom 自身で処理してよい Issue」） |
| `scripts/` | リポジトリのチェック用スクリプト（プラグインと CLI の版番号の一致など）、npm に公開する前の確かめ（`release-check.ts`。版番号とタグ・package.json・`npm pack` の中身）と、脆弱性のある版に付ける `npm deprecate` の文とコマンドの組み立て（`deprecate.ts`）、テストと CI で CLI が npm のレジストリに問い合わせないようにする読み込み（`test-env.ts`。`node --test` に `--import` で付ける。テストが同期で起動するコマンドに上限を付ける `test-timeout.ts` もここから読む）、通し試験の実行記録を集計する `trial-summary.ts`（`packages/cli/src/records.ts` の読み取りを使う） |
| `examples/` | Okloom の試行と評価に使うサンプルアプリ。`web-ts/`（TypeScript の Web、タスク一覧。Playwright の E2E）と `cli-py/`（Python の CLI、CSV の集計。uv で動かし、ゴールデンテストの E2E）。それぞれ独立したプロジェクトとして扱い、ルートの workspaces や lint の対象に入れない。コマンドは各ディレクトリの README にある。Okloom が読む設定は各ディレクトリの `.okloom/config.json`、評価セット（M1〜M3 の試験の Issue と、M3・M4 の仕組みや人に回るべき場面を確かめる事例。選び方は `docs/decisions.md`「M4 #123」）は `.okloom/evals/` |
| `SECURITY.md` | 脆弱性の報告窓口（GitHub の Private vulnerability reporting だけ）・サポートする版（最新だけ）・報告から告知までの流れ。英語の読者向けの短い節もある。直した版の出し方は `docs/release.md` |
| `docs/` | 設計・決定事項・ロードマップ・参考文献。リリースの手順（パッチ版・セキュリティアドバイザリー・`npm deprecate`）は `docs/release.md`。本物の claude での通し試験の手順と結果は `docs/trials/`（M1 は `docs/trials/m1.md`、M2 は `docs/trials/m2.md`、M3 は `docs/trials/m3.md`、M4 は `docs/trials/m4.md`） |

## コマンド

- `npm run check`：型チェック（tsc）→ lint とフォーマット（Biome）→ プラグインと CLI の版番号の一致 → ビルド → テスト（node:test）。変更したら通してからコミットする
- テストのうち `*.e2e.test.ts` は、ビルドした CLI を実際に起動する。テストと CI では本物の `claude` を呼ばず、偽の claude を使う。npm のレジストリにも問い合わせない（`npm test`・`npm run e2e` は `scripts/test-env.ts` を読み込む。`node --test` を直接動かすときも `--import ./scripts/test-env.ts` を付ける）。`npm pack` した tarball を一時ディレクトリに入れ、`npx` で起動するところまで確かめる
- テストの上限：`npm test`・`npm run e2e` はテスト 1 件を 180 秒で打ち切り（`--test-timeout`）、テストが終われば、止まった子のプロセスが残っていてもテストのファイルを終える（`--test-force-exit`）。テストが上限（`timeout`）を渡さずに同期で起動したコマンド（`spawnSync`・`execFileSync`・`execSync`）は、`scripts/test-timeout.ts` が 120 秒で止め、起動したコマンドを書いたエラーでそのテストを落とす。CI のジョブの時間切れ（15 分）の前に、止まったテストの名前とコマンドが結果に出る。長くかかると分かっているコマンドは、テストの側で `timeout` を渡す
- 検証ゲートを本物のサンプルアプリにかける E2E（`packages/cli/src/gate.samples.e2e.test.ts`）は、環境変数 `OKLOOM_GATE_SAMPLES=web-ts,cli-py` を付けて `node --test` で動かしたときだけ回る（`npm run check` では飛ばす。CI はサンプルのジョブで回す）。`okloom init --commands --run` を本物のサンプルにかけ、設定の案が手で書いた設定と同じになるか、続けて `--baseline --run` で現在の動作を記録し、`okloom baseline` が同じコードでは通り振る舞いを変えると落ちるかを確かめる E2E（`packages/cli/src/init.samples.e2e.test.ts`）も同じで、`OKLOOM_INIT_SAMPLES=web-ts,cli-py` を付けたときだけ回る
- `npm run e2e`：`*.e2e.test.ts` だけを動かし、結果を `e2e-results/`（`e2e.txt` と JUnit XML の `junit.xml`。git の管理外）に書く。Okloom 自身を `okloom run` で処理するときの E2E と証拠（`.okloom/config.json`）
- `npm run format`：Biome で自動修正する
- 版番号を上げるときは、`packages/cli/package.json` と `plugin/.claude-plugin/plugin.json` の両方を変える。食い違うと `npm run check` が止まる。公開は `v0.1.0` の形のタグの push で `.github/workflows/release.yml` がする（手順は `docs/release.md`）。`npm run release-check` で公開の前の確かめだけを動かせる
- プラグインを変えたら `claude plugin validate .` と `claude plugin validate ./plugin` で書式を確かめる
- テストは `*.test.ts` に書き、Node が型を取り除いてそのまま実行する。そのため TypeScript は型を消すだけで動く書き方に限る（`enum`、`namespace` などは使わない。`tsconfig.json` の `erasableSyntaxOnly` で検出される）
- 改行コードは LF（`.gitattributes`）。Markdown は Biome の整形対象外
- CI（`.github/workflows/ci.yml`）が PR と main への push で `npm run check` を回す（Node の最低版と v26 系を Ubuntu で、v26 系を Windows と macOS で）。サンプルアプリ 2 つの check と E2E も、別のジョブで Ubuntu で回す。Actions はコミット ID で固定し、版をコメントで添える
- 依存関係：Dependabot（`.github/dependabot.yml`）が脆弱性の修正 PR をすぐ作り、通常の更新は公開から 7 日待って PR にする。`.github/workflows/audit.yml` が PR・main への push・毎日、`npm audit`（ルートと `examples/web-ts`）と `uv audit`（`examples/cli-py`）を回し、既知の脆弱性が 1 件でもあれば失敗する。依存を足すときは、なぜ自前で書かずに入れるのかを PR に書く

## 作業の前に読むもの

- `docs/architecture.png`：構成図（正本）
- `docs/architecture.md`：構成図の説明
- `docs/decisions.md`：決まったことと、その理由
- `docs/roadmap.md`：マイルストーンごとのゴール・理由・完了条件
- `docs/references.md`：設計の根拠にした記事

## 設計の原則（Okloom 自体の実装にも当てはめる）

- エージェントには、ゴール・理由・完了条件を渡す。手順は固定しない
- 検証はエージェントの外に置く。決定論的なチェックを先に行い、独立した評価は最後に1回だけ行う
- E2E テストは省略しない
- 機械で判定できるものは決定論（型・lint・テスト・スクリプト・hook）に任せ、LLM の判断はそれ以外に限る
- 作業の状態は外部の正本（Issue・PR・DB）に置く
- 不要になった指示・ルール・スキルは削る。モデルが良くなるほど減らす
- 強調語（MUST や IMPORTANT など）や「念のため再確認」のような儀式は書かない

## 作業のルール

- コードを変えたら、関係する docs も同じ変更の中で更新する
- 設計判断を変えたら、`docs/decisions.md` に日付と理由を追記する
- 人への確認や承認は、GitHub の Issue と PR で行う
- Issue は「タスク」テンプレート（`.github/ISSUE_TEMPLATE/task.yml`）の形（ゴール・理由・完了条件、必要なら決めること・前提・参考）で書く。`gh issue create` などで本文を直接書くときも、同じ見出しを使う
- PR はテンプレート（`.github/pull_request_template.md`）に沿って、関連 Issue、何で検証したか（証拠）、追加した依存とその理由を書く

## Okloom 自身で処理してよい Issue（ラベル `okloom` と `self`）

Okloom 自身の Issue は、ラベル `okloom` と `self` の両方を付けると `okloom run --project .` が取り込む（設定はルートの `.okloom/config.json`、決定は `docs/decisions.md`「M2 #53」）。付けるのは、次をすべて満たす Issue だけにする。

- ゴール・理由・完了条件が書いてあり、「この Issue の中で決めること」がない（設計の判断が要るものは人が進める。`docs/decisions.md` は保護されたパスなので、作業役は判断を記録できない）
- 変えるのが、保護されたパス（`.okloom/config.json` の `protectedPaths`）の外だけで済む。検証の仕組み（ゲート・評価役・設定・hook・エージェント定義）、チェックと CI の定義、依存（`package.json` と lock ファイル）、サンプルアプリ、試験の記録を変える Issue には付けない。付けても検証ゲートで不合格になり、3 回で人に回る
- 完了条件を、`npm run check` と `npm run e2e` と差分を読むことで確かめられる（本物の `claude` や GitHub を動かさないと確かめられないものは、人が確かめる）

合格した PR は、ルートの設定の承認判定の規則（`approval`。`CLAUDE.md`・`plugin/`・`run.ts`・`claude.ts`・`github.ts` を触る、15 ファイルか 400 行を超える、依存の定義ファイルを変えるなど）に当たると、`okloom:needs-review` を付けて人に回る（`docs/decisions.md`「M2 #56」）。

ラベルは satoh-y-0323 が付ける。外の人が書いた Issue は、ラベルを付けても Okloom が取り込まない（書いた人と書き換えた人の全員に書き込み権限が要る。`docs/decisions.md`「M2 #58」）。satoh-y-0323 が書き直した Issue を立てて付ける。
