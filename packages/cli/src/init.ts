/**
 * `okloom init`：利用者のリポジトリのスタックを検出し、利用者に確認してもらう（docs/decisions.md「M3 #90」）。
 *
 * 1. `okloom init`：検出（stack-detect.ts）して、根拠つきで表示し、`.okloom/stack.json` に書き出す（未確認）
 * 2. 利用者が表示とファイルを見て、違うところを直す（`"status": "manual"` と `"value"` で書く）
 * 3. `okloom init --confirm`：ファイルの形を確かめ、食い違いが残っていなければ `confirmedAt` を入れて確定する
 *
 * 4. `okloom init --commands`：確定した結果から setup・check・E2E のコマンドを見つけ、どこで何を動かすかを示す。
 *    `--run` を付けたときだけ、一時的な worktree で動かして準備の状況を `.okloom/readiness.json` に書く
 *    （init-commands.ts。docs/decisions.md「M3 #91」）
 * 5. `okloom init --packs`：確定した結果に合うスタックパックの推奨設定の案と、版ごとの注意点を示す
 *    （init-packs.ts。何も書かない。docs/decisions.md「M3 #93」）
 * 6. `okloom init --baseline`：既存アプリの現在の動作を記録する入力と、動かす計画を示す。`--run` を付けたときだけ、
 *    一時的な worktree で記録し、プロジェクトごとの `.okloom/baseline.json` に書く（init-baseline.ts・baseline.ts。
 *    docs/decisions.md「M3 #92」）
 * 7. `okloom init --project-layer`：プロジェクト層（CLAUDE.md・verify スキル）と `.okloom/config.json` を作る計画を
 *    示す。`--run` を付けたときだけ、一時的な worktree に作業ブランチを作ってコミットし、push して PR を作る
 *    （init-project-layer.ts・project-layer.ts。docs/decisions.md「M3 #94」）
 *
 * 8. `okloom init --scaffold`：新規アプリで、確定した `.okloom/stack.json`（と ADR）から骨組みを作る計画を示す。`--run` を
 *    付けたときだけ、worktree で作業役に骨組みを作らせて検証し、初期の評価セットと設定を足して PR を作る
 *    （init-scaffold.ts・scaffold.ts。docs/decisions.md「#346」）
 *
 * すでにファイルがあれば上書きせず、いま検出した結果との違いを表示する（`--force` で作り直す）。
 * 手元に書くのは `.okloom/stack.json`・`.okloom/readiness.json` と、プロジェクトごとの `.okloom/baseline.json` だけで、
 * コミット・ブランチ・PR を作るのは `--project-layer --run`・`--scaffold --run`・`--first-e2e --run` だけ（手元の作業ツリーとブランチは変えない）。
 */
import { existsSync, statSync } from "node:fs";
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { BASELINE_FILE, DEFAULT_CASE_TIMEOUT_SECONDS } from "./baseline.ts";
import type { Output } from "./cli.ts";
import { isCommandTimeoutSeconds, MAX_COMMAND_TIMEOUT_SECONDS } from "./config.ts";
import { baselineInitCommand } from "./init-baseline.ts";
import { commandsCommand, DROP_PROJECT_HINT } from "./init-commands.ts";
import { firstE2eCommand, firstE2eVerifyCommand } from "./init-first-e2e.ts";
import { packsCommand } from "./init-packs.ts";
import { projectLayerCommand } from "./init-project-layer.ts";
import { scaffoldCommand, scaffoldVerifyCommand } from "./init-scaffold.ts";
import { hasUnknownLanguage } from "./project-markers.ts";
import { DEFAULT_RUNS, DEFAULT_TIMEOUT_SECONDS, READINESS_FILE } from "./readiness.ts";
import { realRoot } from "./safe-write.ts";
import {
  conflictsOf,
  diffStacks,
  type Evidence,
  type Item,
  type Project,
  readStackFile,
  STACK_FILE,
  STACK_FILE_VERSION,
  type StackFile,
  showValue,
  type Value,
  writeStackFile,
} from "./stack.ts";
import { detectStacks, repoViewOf, type UnitGroup } from "./stack-detect.ts";

export const INIT_HELP = `使い方: okloom init [オプション]

リポジトリから、プロジェクトごとに言語・版・フレームワーク・DB・パッケージマネージャ・ツールを
検出し、根拠（どのファイルのどの記述か）と一緒に表示して ${STACK_FILE} に書き出す。
版などを自動で調べるのは Node.js と Python で、ほかの言語も同じ流れで進める（足りないことは人が書く）。
見つからないものは「不明」、根拠どうしが食い違うものは「食い違い」と示し、推測で埋めない。
書くのはこのファイルだけで、コミット・ブランチ・PR は作らない（作るのは --project-layer --run と
--scaffold --run・--first-e2e --run だけ）。

確認の流れ:
  1. okloom init で検出し、${STACK_FILE} を作る（未確認）
  2. 表示とファイルを見て、違う値を直す。値は {"status": "manual", "value": "..."} と書く。
     要らないプロジェクトや項目は消し、足りない項目は足す。食い違いは必ず直す
  3. okloom init --confirm で確定する。後の段（コマンドの発見など）は確定した結果を読む
  4. okloom init --commands で、setup・check・E2E のコマンドの候補と根拠、どこで何を何回動かすかを
     表示する（まだ動かさない）。見て問題なければ okloom init --commands --run で動かす
  5. okloom init --packs で、スタックに合うスタックパックの推奨設定をどう入れるかの案と、版ごとの
     注意点を、出典（公式のページの URL と取得日）と一緒に表示する（何も書かない）
  6. okloom init --baseline で、現在の動作を記録する入力と理由を表示する（まだ動かさない）。
     見て問題なければ okloom init --baseline --run で記録する
  7. okloom init --project-layer で、プロジェクト層（CLAUDE.md・verify スキル）と .okloom/config.json を
     どう作り、どこに置くかの計画を表示する（何も書かない）。見て問題なければ
     okloom init --project-layer --run で生成し、作業ブランチにコミットして PR を作る
  8. PR をマージしたら、評価セット（.okloom/evals/）を足し、okloom init --commands --run をかけ直す
     （コミットした現在の動作の記録があれば okloom baseline も動かす）。okloom ready で判定する

新規アプリ（まだアプリのファイルがない）は、技術選定で人が確定した ${STACK_FILE} から始める:
  okloom init --scaffold で計画を示し、okloom init --scaffold --run で骨組みを作って PR にする。PR を
  取り込んだら okloom init --project-layer --run でプロジェクト層を作る
すでに ${STACK_FILE} があれば上書きせず、いま検出した結果との違いを表示する。

コマンドの発見と準備の状況（--commands）:
  package.json の scripts・Makefile・CI の定義（.github/workflows）・README・確定したスタックから、
  依存のインストール・型・lint・フォーマット・テスト・E2E のコマンドを見つける（決定論）。
  --run を付けると、HEAD を一時的な git worktree に取り出して動かし、終わったら消す。手元の作業ツリーは
  変えない（コミットしていない変更は含まれない）。setup は 1 回ずつ、check と E2E は --runs 回ずつ動かし、
  通る・落ちる・時間切れ・コマンドがない・不安定（回によって結果が違う）を判定する。取り出したコミットに
  現在の動作の記録（.okloom/baseline.json）があれば、okloom baseline も check として動かす。準備完了の条件
  （チェックが通る・E2E が 1 本以上通る・評価セットがある）に照らして足りないものを挙げ、通ったコマンドから
  .okloom/config.json の案を作って、報告と一緒に ${READINESS_FILE} に書く。評価セットは、プロジェクトの
  .okloom/evals/ にある事例を数える。準備完了かどうかは、後から okloom ready で判定できる。
  作業役のサンドボックスに要る sandbox-runtime（srt）が入っているか・版・入れ方も示す（Okloom は入れない）。
  種類（setup・check・E2E）を決められなかったコマンドは、根拠と、${STACK_FILE} にそのまま貼れる形で示す。人が
  プロジェクトの "commands" に {"command": "...", "stage": "setup か check か e2e か skip"} と書いて決める
  （E2E には "evidence": ["結果を書く場所/"] も書ける）。書いた後に --confirm をやり直さなくてよい。
  本番に触れるコマンドとマシン全体に入れるコマンドは、書いても動かさない。
  srt が効く環境なら、--run で setup の最初の 1 回と、通った check・E2E の 1 回を observe のサンドボックスで動かし、
  許していない接続先を、根拠（どのコマンドがつなごうとしたか）を付けて設定の案の sandbox.allow に足す。続けて、設定の
  案のコマンドを、新しく取り出した worktree で okloom run と同じ順に enforce のサンドボックスで 1 回動かし、全部通れば
  案に modes.sandbox: enforce を入れる。通らなければ、落ちたコマンドと、分かった原因と直し方を示す。人が設定に書いた
  modes.sandbox は変えない。

スタックパック（--packs）:
  Okloom に同梱したパック（言語・パッケージマネージャごと）から、確定したスタックに合うものを選ぶ。
  推奨設定は、設定ファイルを読んでキーごとに「同じ・ない・違う値」を示し、ないキーを足す案だけを出す
  （すでにある値は書き換えない）。項目ごとに対象の版の範囲を照らし合わせ、外れたものと、取得日から
  パックの上限の日数を過ぎた（古い）ものを示す。注意点は okloom run が作業役のプロンプトに入れる。

現在の動作の記録（--baseline。差分テストの正解）:
  CLI（package.json の bin・pyproject.toml の [project.scripts]）は、引数ごとの終了コード・標準出力・
  標準エラー・作ったファイルを、Web（scripts.start とサーバーの印）は、サーバーを空いているポートで起動して
  HTTP の応答（状態・content-type・location・本文）を記録する。入力は決定論で選び、理由を残す（README の例、
  --help の選択肢、E2E のテストが開く経路、画面のフォーム、引数なし・ない経路）。--run を付けると、
  一時的な worktree で ${READINESS_FILE} の setup を動かしてから、入力を --runs 回動かし、結果が変わる入力は
  外して、プロジェクトごとの ${BASELINE_FILE} に書く。時刻・乱数・改行コード・行末の空白などは正規化する。
  利用者が足した入力（"source": "manual"）と正規化の規則（normalize）は、記録し直しても残す。
  記録したプロジェクトは、${READINESS_FILE} の設定の案の check に okloom baseline を足す。

プロジェクト層と設定（--project-layer）:
  材料は、確定した ${STACK_FILE}・${READINESS_FILE}・あればプロジェクトごとの ${BASELINE_FILE}・同梱の
  スタックパック。設定（.okloom/config.json）と、CLAUDE.md のスタック・起動方法・コマンドの節、verify スキルの
  動かし方は決定論で作る。CLAUDE.md の概要と地図、verify スキル（.claude/skills/verify/SKILL.md）の E2E の
  観点は、claude（読み取りだけ）が決まった形の JSON で書き、形（地図の場所が実在するかなど）を確かめてから使う。
  --run を付けると、origin のベースのブランチから一時的な worktree に作業ブランチを作ってコミットし、push して
  PR を作る（okloom:needs-review を付け、自動マージしない）。手元の作業ツリーとブランチは変えない。
  PR を作る前に、worktree の中で設定の setup・プロジェクトの整形のコマンド（Okloom が書いたファイルにだけ
  効かせる）・設定の check を動かし、check が通るかを PR の本文に書く。
  既存の CLAUDE.md・verify スキル・設定は書き換えず、案を .okloom/proposals/ の下に置き、差分を PR に載せる。

新規アプリの骨組み（--scaffold）:
  origin のベースのブランチの、確定した ${STACK_FILE}（プロジェクト 1 つ。言語は問わない。検出しない言語は
  ecosystem を other にして language.name に書く）と、あれば --adr の ADR を入力にする。--run を付けると、
  worktree に作業ブランチ okloom/scaffold-<実行 ID> を作り、okloom run と同じ試行のループで作業役に骨組みを
  作らせる。言語ごとの知識（監査のコマンド・版を日付で絞る設定・check と E2E のまとめ方）はスタックパックから取り、
  依存は公開から 7 日以上たった版にだけ解決させる。検証ゲートは、コマンドの発見（--commands と同じ。パックのない
  言語では作業役が出典付きで書いた okloom-commands.json）で setup・check・E2E を 1 つずつ見つけて動かし、
  パックの依存の監査・${STACK_FILE} の版との照らし合わせ・E2E の証拠（画面のあるアプリはスクリーンショット）を
  見る。評価役が完了条件を判定する。合格したら、同梱の共通の評価セットを写し、コマンドを動かして
  ${READINESS_FILE} と .okloom/config.json を足し、okloom ready と同じ判定をして、okloom:needs-review の PR を作る
  （自動マージしない。squash しないで取り込む）。準備完了でないか、パックがなく確かめられなかった項目（未確認）が
  あれば okloom:needs-human も付ける。
  --scaffold-verify <setup|check|e2e> は、検証ゲートが中で動かす確かめ（利用者は使わない）。

最初の E2E（--first-e2e）:
  E2E のない既存のアプリに、本物のアプリを動かして主な操作を確かめる E2E を作る。--run を付けると、origin のベースの
  ブランチから worktree に作業ブランチ okloom/first-e2e-<実行 ID> を作り、okloom run と同じ試行のループで作業役に
  作らせる。E2E は新しいディレクトリの中に閉じ、いまある依存の定義ファイルは変えない。いまある check のうち、ベースで
  落ちるものは外して PR に示す。Okloom は、そのままで 2 回続けて通るか・プロセスを残さないか・利用者のデータの置き場所が
  変わらないかを見てから、アプリのコードを一時的に 1 か所ずつ壊し、狙ったテストが落ちるかを確かめる（壊した変更は
  残さない）。評価役の判定の後、E2E のコマンドを ${STACK_FILE} の commands に書き、okloom:needs-review の PR を
  作る（自動マージしない）。確かめられなかったこと（この機械で動かせない OS など）があれば okloom:needs-human も付ける。
  E2E がもう見つかっているプロジェクトは断る。
  --first-e2e-verify <file> は、検証ゲートが中で動かす確かめ（利用者は使わない）。

終了コード: 0 = 書いた・確定した・違いを表示した・計画を表示した・動かして報告した、1 = 失敗した
（確定では、食い違いが残っているときも）

オプション:
  --root <dir>   検出するディレクトリ（既定は今のディレクトリ）。git のリポジトリなら、
                 追跡しているファイルと、無視していない新しいファイルだけを見る
  --confirm      ${STACK_FILE} の形を確かめ、食い違いがなければ確定する
  --force        すでにある ${STACK_FILE} を作り直す（人が直した値と commands は消える）
  --dry-run      書かずに表示だけする
  --json         表の代わりに、検出した結果を ${STACK_FILE} と同じ形の JSON で出す
                 （--commands では、見つけた候補か、動かした報告を JSON で出す。
                 --packs では、パックを当てはめた結果と案を JSON で出す）
  --commands     コマンドの候補と、動かす計画を表示する（${STACK_FILE} の確定が要る）
  --packs        スタックパックの推奨設定の案と注意点を表示する（${STACK_FILE} の確定が要る）
  --baseline     現在の動作を記録する入力と、動かす計画を表示する（${STACK_FILE} の確定と
                 ${READINESS_FILE} が要る）
  --project-layer
                 プロジェクト層と設定を作る計画を表示する（${STACK_FILE} の確定と ${READINESS_FILE} が要る）
  --scaffold     新規アプリの骨組みを作る計画を表示する（${STACK_FILE} の確定が要る。リポジトリのルートで動かす）
  --adr <path>   --scaffold の入力にする ADR（リポジトリのルートからのパス。okloom poc が作るもの）
  --first-e2e    最初の E2E を作る計画を表示する（${STACK_FILE} の確定が要る）
  --project <path>
                 --first-e2e の対象のプロジェクト（${STACK_FILE} の path。1 つだけなら省ける）
  --base <branch>
                 --project-layer・--scaffold・--first-e2e の PR のベース（既定は origin の既定のブランチ。refs/remotes/origin/HEAD がなければ git ls-remote・gh で調べる）
  --repo <o/r>   --project-layer・--scaffold・--first-e2e の PR を作るリポジトリ（既定は環境変数 GH_REPO か origin から決める）
  --run          --commands・--baseline・--project-layer・--scaffold・--first-e2e の計画どおりに動かす
  --runs <回数>  check と E2E（--baseline では入力）を動かす回数（既定は ${DEFAULT_RUNS}）
  --timeout <秒> 1 回のコマンドの時間の上限（1〜86400。既定は ${DEFAULT_TIMEOUT_SECONDS}。--commands では、
                 既定と違えば設定の案の commandTimeoutSeconds に入れる。--baseline では 1 つの入力の上限で、
                 既定は ${DEFAULT_CASE_TIMEOUT_SECONDS}）
  -h, --help     この説明を表示する
`;

function evidenceText(evidence: readonly Evidence[]): string {
  return evidence.map((e) => `${e.file}: ${e.detail}`).join(" / ");
}

function valueLines(value: Value, indent: string): string[] {
  if (value.status === "detected" && value.evidence.length > 0) {
    return [`${indent}根拠: ${evidenceText(value.evidence)}`];
  }
  if (value.status === "conflict") {
    return value.candidates.map((c) => `${indent}- ${c.value}（${evidenceText(c.evidence)}）`);
  }
  return [];
}

function itemLines(label: string, item: Item, indent: string): string[] {
  const lines = [`${indent}${label} ${item.name}: ${showValue(item.version)}`];
  const versionLines = valueLines(item.version, `${indent}    `);
  lines.push(...versionLines);
  if (versionLines.length === 0 && item.evidence.length > 0) {
    lines.push(`${indent}    根拠: ${evidenceText(item.evidence)}`);
  }
  return lines;
}

function itemsLines(label: string, items: readonly Item[], indent: string): string[] {
  if (items.length === 0) {
    return [`${indent}${label}: 不明（見つからない）`];
  }
  return items.flatMap((item) => itemLines(label, item, indent));
}

/** 検出した結果を、人が読む文章にする */
export function formatProjects(
  projects: readonly Project[],
  warnings: readonly string[],
  groups: readonly UnitGroup[] = [],
): string {
  const lines: string[] = [];
  for (const project of projects) {
    lines.push(`プロジェクト ${project.path}`);
    if (project.workspaces.length > 0) {
      lines.push(`  workspaces: ${project.workspaces.join(", ")}`);
    }
    const group = groups.find((g) => g.path === project.path);
    if (group !== undefined) {
      lines.push(
        `    1 つにまとめた理由: ${group.reason}。分けたいときは、${STACK_FILE} の projects にそのディレクトリのプロジェクトを足し、ここの workspaces から消す`,
      );
    }
    if (project.unsupported.length > 0) {
      lines.push(`  見つけた印: ${project.unsupported.join(", ")}`);
    }
    if (hasUnknownLanguage(project)) {
      lines.push(
        project.stacks.length > 0
          ? "  この印の言語は、版・フレームワーク・ツールを自動では調べない（なくても進める。コマンドは CI の定義・Makefile・README から探す）"
          : "  言語・版・フレームワーク・パッケージマネージャ: 自動では調べない（なくても進める。コマンドは CI の定義・Makefile・README から探す）",
      );
    }
    if ((project.commands ?? []).length > 0) {
      lines.push(`  人が決めたコマンド: ${(project.commands ?? []).length} 個`);
    }
    for (const stack of project.stacks) {
      lines.push(`  [${stack.ecosystem}]`);
      if (stack.runtime !== null) {
        lines.push(...itemLines("実行環境", stack.runtime, "    "));
      }
      lines.push(...itemLines("言語", stack.language, "    "));
      const pm = stack.packageManager;
      lines.push(`    パッケージマネージャ: ${showValue(pm.name)}（版: ${showValue(pm.version)}）`);
      lines.push(...valueLines(pm.name, "        "));
      lines.push(...valueLines(pm.version, "        "));
      lines.push(...itemsLines("フレームワーク", stack.frameworks, "    "));
      lines.push(...itemsLines("ツール", stack.tools, "    "));
    }
    lines.push(...itemsLines("DB", project.databases, "  "));
    lines.push("");
  }
  if (projects.length > 1) lines.push(DROP_PROJECT_HINT, "");
  if (warnings.length > 0) {
    lines.push("読み飛ばしたもの:");
    lines.push(...warnings.map((w) => `  - ${w}`));
    lines.push("");
  }
  return lines.join("\n");
}

/** 検出したが、ファイルにないプロジェクト。人が消したものなら、そのままで対象にならない（#409） */
function droppedText(saved: readonly Project[], detected: readonly Project[]): string {
  const paths = detected.map((p) => p.path).filter((path) => !saved.some((p) => p.path === path));
  if (paths.length === 0) return "";
  return `プロジェクト ${paths.join("・")} はファイルにないので、Okloom は対象にしません（消したものなら、このままでかまいません）。\n`;
}

/** Okloom が道具の知識を持たない言語のプロジェクトで、次にすること（#409） */
function nextSteps(projects: readonly Project[], confirmed: boolean): string {
  const unknown = projects.filter(hasUnknownLanguage).map((p) => p.path);
  if (unknown.length === 0) return "";
  return [
    `次にすること（プロジェクト ${unknown.join("・")}。スタックパックのない言語でも、同じ流れで okloom run まで進める）:`,
    ...(confirmed ? [] : ["  - okloom init --confirm で確定する"]),
    "  - okloom init --commands で、見つけたコマンドを見る。種類（setup・check・E2E）を決められなかったものと足りないものは、",
    `    表示に従って ${STACK_FILE} の commands に書く（書いた後に --confirm をやり直さなくてよい）`,
    "  - okloom init --commands --run で動かし、okloom ready で、あと何が要るかを見る",
    "",
  ].join("\n");
}

function confirm(root: string, output: Output, now: Date): number {
  const read = readStackFile(root);
  if (!read.ok) {
    output.stderr(`okloom init: ${read.reason}\n`);
    return 1;
  }
  const conflicts = conflictsOf(read.value);
  if (conflicts.length > 0) {
    output.stderr(
      `okloom init: 食い違いが残っているので確定しません。${STACK_FILE} で次の値を {"status": "manual", "value": "..."} か {"status": "unknown"} に直してください:\n${conflicts.map((c) => `  - ${c}\n`).join("")}`,
    );
    return 1;
  }
  writeStackFile(realRoot(root), { ...read.value, confirmedAt: now.toISOString() });
  output.stdout(
    `${formatProjects(read.value.projects, [])}${STACK_FILE} を確定しました（${now.toISOString()}）。\n${nextSteps(read.value.projects, true)}`,
  );
  return 0;
}

/** `--timeout` の値（秒）。設定の commandTimeoutSeconds と同じ範囲の整数だけを受け付ける */
function timeoutOf(text: string | undefined, fallback: number): number | null {
  const seconds = positiveInt(text, fallback);
  return isCommandTimeoutSeconds(seconds) ? seconds : null;
}

function positiveInt(text: string | undefined, fallback: number): number | null {
  if (text === undefined) return fallback;
  return /^[1-9]\d*$/.test(text) ? Number(text) : null;
}

/** `okloom init` の本体。now はテストで差し替える */
export function initCommand(
  args: readonly string[],
  output: Output,
  now: () => Date = () => new Date(),
): number | Promise<number> {
  let values: {
    root?: string;
    confirm?: boolean;
    force?: boolean;
    "dry-run"?: boolean;
    json?: boolean;
    commands?: boolean;
    baseline?: boolean;
    packs?: boolean;
    "project-layer"?: boolean;
    scaffold?: boolean;
    adr?: string;
    "scaffold-verify"?: string;
    "first-e2e"?: boolean;
    "first-e2e-verify"?: string;
    project?: string;
    base?: string;
    repo?: string;
    run?: boolean;
    runs?: string;
    timeout?: string;
    help?: boolean;
  };
  try {
    ({ values } = parseArgs({
      args: [...args],
      options: {
        root: { type: "string" },
        confirm: { type: "boolean" },
        force: { type: "boolean" },
        "dry-run": { type: "boolean" },
        json: { type: "boolean" },
        commands: { type: "boolean" },
        baseline: { type: "boolean" },
        packs: { type: "boolean" },
        "project-layer": { type: "boolean" },
        scaffold: { type: "boolean" },
        adr: { type: "string" },
        "scaffold-verify": { type: "string" },
        "first-e2e": { type: "boolean" },
        "first-e2e-verify": { type: "string" },
        project: { type: "string" },
        base: { type: "string" },
        repo: { type: "string" },
        run: { type: "boolean" },
        runs: { type: "string" },
        timeout: { type: "string" },
        help: { type: "boolean", short: "h" },
      },
      strict: true,
      allowPositionals: false,
    }));
  } catch (error) {
    output.stderr(
      `okloom init: ${error instanceof Error ? error.message : String(error)}\n\n${INIT_HELP}`,
    );
    return 1;
  }
  if (values.help === true) {
    output.stdout(INIT_HELP);
    return 0;
  }
  const root = resolve(values.root ?? ".");
  if (!existsSync(root) || !statSync(root).isDirectory()) {
    output.stderr(`okloom init: ディレクトリがありません: ${root}\n`);
    return 1;
  }
  if (values["scaffold-verify"] !== undefined) {
    return scaffoldVerifyCommand(values["scaffold-verify"], root, output);
  }
  if (values["first-e2e-verify"] !== undefined) {
    return firstE2eVerifyCommand(resolve(values["first-e2e-verify"]), root, output);
  }
  const layer = values["project-layer"] === true;
  const firstE2e = values["first-e2e"] === true;
  if (values.project !== undefined && !firstE2e) {
    output.stderr("okloom init: --project は --first-e2e と一緒に使ってください\n");
    return 1;
  }
  const scaffold = values.scaffold === true;
  if (values.adr !== undefined && !scaffold) {
    output.stderr("okloom init: --adr は --scaffold と一緒に使ってください\n");
    return 1;
  }
  if (
    (values.base !== undefined || values.repo !== undefined) &&
    !layer &&
    !scaffold &&
    !firstE2e
  ) {
    output.stderr(
      "okloom init: --base・--repo は --project-layer・--scaffold・--first-e2e のどれかと一緒に使ってください\n",
    );
    return 1;
  }
  if (firstE2e) {
    if (
      layer ||
      scaffold ||
      values.commands === true ||
      values.baseline === true ||
      values.packs === true ||
      values.confirm === true ||
      values.force === true ||
      values["dry-run"] === true ||
      values.json === true ||
      values.runs !== undefined ||
      values.timeout !== undefined
    ) {
      output.stderr(
        "okloom init: --first-e2e は --run・--project・--base・--repo のほかのオプションと一緒に使えません\n",
      );
      return 1;
    }
    return firstE2eCommand(
      {
        root,
        run: values.run === true,
        project: values.project,
        base: values.base,
        repo: values.repo,
        now,
      },
      output,
    );
  }
  if (scaffold) {
    if (
      layer ||
      values.commands === true ||
      values.baseline === true ||
      values.packs === true ||
      values.confirm === true ||
      values.force === true ||
      values["dry-run"] === true ||
      values.json === true ||
      values.runs !== undefined ||
      values.timeout !== undefined
    ) {
      output.stderr(
        "okloom init: --scaffold は --run・--adr・--base・--repo のほかのオプションと一緒に使えません\n",
      );
      return 1;
    }
    return scaffoldCommand(
      {
        root,
        run: values.run === true,
        adr: values.adr,
        base: values.base,
        repo: values.repo,
        now,
      },
      output,
    );
  }
  if (layer) {
    if (
      values.commands === true ||
      values.baseline === true ||
      values.packs === true ||
      values.confirm === true ||
      values.force === true ||
      values["dry-run"] === true ||
      values.json === true ||
      values.runs !== undefined ||
      values.timeout !== undefined
    ) {
      output.stderr(
        "okloom init: --project-layer は --run・--base・--repo のほかのオプションと一緒に使えません\n",
      );
      return 1;
    }
    return projectLayerCommand(
      { root, run: values.run === true, base: values.base, repo: values.repo, now },
      output,
    );
  }
  const commandOnly =
    values.run === true || values.runs !== undefined || values.timeout !== undefined;
  if (commandOnly && values.commands !== true && values.baseline !== true) {
    output.stderr(
      "okloom init: --run・--runs・--timeout は --commands・--baseline・--project-layer と一緒に使ってください\n",
    );
    return 1;
  }
  if (values.packs === true) {
    if (
      values.commands === true ||
      values.confirm === true ||
      values.force === true ||
      values["dry-run"] === true
    ) {
      output.stderr(
        "okloom init: --packs は --commands・--confirm・--force・--dry-run と一緒に使えません\n",
      );
      return 1;
    }
    return packsCommand({ root, json: values.json === true, now }, output);
  }
  if (values.baseline === true) {
    if (
      values.commands === true ||
      values.confirm === true ||
      values.force === true ||
      values["dry-run"] === true
    ) {
      output.stderr(
        "okloom init: --baseline は --commands・--confirm・--force・--dry-run と一緒に使えません\n",
      );
      return 1;
    }
    const runs = positiveInt(values.runs, DEFAULT_RUNS);
    const timeoutSeconds = timeoutOf(values.timeout, DEFAULT_CASE_TIMEOUT_SECONDS);
    if (runs === null || timeoutSeconds === null) {
      output.stderr(
        `okloom init: --runs は 1 以上、--timeout は 1 から ${MAX_COMMAND_TIMEOUT_SECONDS} までの整数にしてください\n`,
      );
      return 1;
    }
    return baselineInitCommand(
      { root, run: values.run === true, runs, timeoutSeconds, json: values.json === true, now },
      output,
    );
  }
  if (values.commands === true) {
    if (values.confirm === true || values.force === true || values["dry-run"] === true) {
      output.stderr(
        "okloom init: --commands は --confirm・--force・--dry-run と一緒に使えません\n",
      );
      return 1;
    }
    const runs = positiveInt(values.runs, DEFAULT_RUNS);
    const timeoutSeconds = timeoutOf(values.timeout, DEFAULT_TIMEOUT_SECONDS);
    if (runs === null || timeoutSeconds === null) {
      output.stderr(
        `okloom init: --runs は 1 以上、--timeout は 1 から ${MAX_COMMAND_TIMEOUT_SECONDS} までの整数にしてください\n`,
      );
      return 1;
    }
    return commandsCommand(
      {
        root,
        run: values.run === true,
        runs,
        timeoutSeconds,
        json: values.json === true,
        now,
        observeSandbox: true,
      },
      output,
    );
  }
  if (values.confirm === true) {
    if (values.force === true || values["dry-run"] === true || values.json === true) {
      output.stderr("okloom init: --confirm は --force・--dry-run・--json と一緒に使えません\n");
      return 1;
    }
    return confirm(root, output, now());
  }

  const detection = detectStacks(repoViewOf(root));
  const file: StackFile = {
    version: STACK_FILE_VERSION,
    detectedAt: now().toISOString(),
    confirmedAt: null,
    projects: detection.projects,
    warnings: detection.warnings,
  };
  const existing = existsSync(resolve(root, STACK_FILE)) ? readStackFile(root) : null;
  const write = values["dry-run"] !== true && (existing === null || values.force === true);

  if (values.json === true) {
    output.stdout(`${JSON.stringify(file, null, 2)}\n`);
  } else {
    output.stdout(formatProjects(detection.projects, detection.warnings, detection.groups));
  }
  const say = values.json === true ? output.stderr : output.stdout;

  if (existing !== null && values.force !== true) {
    if (!existing.ok) {
      say(`${existing.reason}\n直すか、--force で作り直してください。\n`);
      return 1;
    }
    const diff = diffStacks(existing.value.projects, detection.projects);
    const state =
      existing.value.confirmedAt === null ? "未確認" : `${existing.value.confirmedAt} に確定`;
    say(
      diff.length === 0
        ? `${STACK_FILE}（${state}）と、いま検出した結果に違いはありません。\n`
        : `${STACK_FILE}（${state}）は上書きしません。いま検出した結果との違い（人が直した値は除く）:\n${diff.map((d) => `  ${d}\n`).join("")}${droppedText(existing.value.projects, detection.projects)}作り直すなら --force を付けてください。\n`,
    );
    return 0;
  }
  if (!write) {
    say(`--dry-run なので ${STACK_FILE} は書きません。\n`);
    return 0;
  }
  writeStackFile(realRoot(root), file);
  const conflicts = conflictsOf(file);
  say(
    `${STACK_FILE} に書きました（未確認）。違う値を直し、okloom init --confirm で確定してください。${
      conflicts.length > 0
        ? `\n食い違いが ${conflicts.length} 件あります。確定の前に直してください。`
        : ""
    }\n${nextSteps(detection.projects, false)}`,
  );
  return 0;
}
