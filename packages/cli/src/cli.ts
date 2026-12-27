import { readFileSync } from "node:fs";
import { auditEntry, auditSecurity } from "./audit.ts";
import { baselineCommand } from "./baseline.ts";
import { cleanCommand } from "./clean.ts";
import { compareCommand } from "./compare.ts";
import { dashboardCommand } from "./dashboard.ts";
import { dashboardSendCommand } from "./dashboard-send.ts";
import { upperPageCommand } from "./dashboard-upper.ts";
import { evalCommand } from "./eval.ts";
import { failuresCommand } from "./failures.ts";
import { installedGitProblem } from "./git-version.ts";
import { impossibleCommand } from "./impossible.ts";
import { incidentCasesEntry } from "./incident-cases.ts";
import { initCommand } from "./init.ts";
import { metricsCommand } from "./metrics.ts";
import { missesEntry } from "./misses.ts";
import { checkNodeVersion } from "./node-version.ts";
import { noticedCommand } from "./noticed-command.ts";
import { packCommand } from "./pack.ts";
import { perfEntry } from "./perf-propose.ts";
import { pocEntry } from "./poc-run.ts";
import { pruneEntry } from "./prune.ts";
import { readyCommand } from "./ready.ts";
import { rulesEntry } from "./rules.ts";
import { retryCommand, runCommand } from "./run.ts";
import { logWriteErrorOf, UnsafePathError } from "./safe-write.ts";
import { SandboxLostError } from "./sandbox.ts";
import { securityEntry } from "./security.ts";
import { resumeCommand, stopCommand } from "./stop.ts";
import { upperSendCommand } from "./summary-send.ts";
import { techEntry } from "./tech-run.ts";
import {
  cacheDirFor,
  checkOwnVersion,
  commandAccess,
  registryFor,
  type VersionCheckOptions,
} from "./version-check.ts";
import { WorktreeChangedError } from "./worktree-guard.ts";

export type Output = {
  readonly stdout: (text: string) => void;
  readonly stderr: (text: string) => void;
};

const HELP = `使い方: okloom <コマンド>

コマンド:
  init           リポジトリのスタック（言語・版・フレームワーク・DB など）を検出し、確認してもらう
  baseline       記録した現在の動作（.okloom/baseline.json）と、いまの動作を比べる（差分テスト）
  ready          準備完了の条件（チェック・E2E・評価セット）を、プロジェクトごとに根拠つきで判定する
  run            Issue を取り込み、worktree で作業役を起動する（並べてよい Issue は同時に進める）
  retry <実行ID> 実行記録の Issue を、ベースの最新からやり直す
  stop           緊急停止。okloom run と自動マージを次の区切りで止め、再開まで新しい作業を始めない
  resume         緊急停止を解く
  clean          終わった実行と止まった採点の worktree を片付ける
  metrics        実行記録と GitHub から指標（結末・費用・リバート率・判断までの時間）を出す
  noticed        評価役が気付いた、脆弱性と、完了条件にないバグを手元の記録から読み、当たっていたかの印を付ける
  dashboard      チームのページ（人を待っているもの・結末・費用・人ごとの手がかり）を HTML 1 枚と JSON に書く。--layer で部署と会社のページ
  eval           評価セットの事例を GitHub を使わずに解かせ、点数とコストを出す
  compare        新旧のハーネス（Okloom の 2 つのコミット）を同じ評価セットで採点して比べる（観察モード）
  failures       失敗した実行を原因ごとに分類し、多い順に代表の事例を添えて出す
  impossible     採点で解けなかった事例を .okloom/IMPOSSIBLE.md に記録し、解けるようになったら示す
  rules          自然言語のルールを、チェック・hook とスキルに振り分けた案を PR にする（rules check で動かす）
  misses         見落とし（リバート・人の修正）から、2 件以上の PR で起きて反証に耐えたルールの案を PR にする
  prune          指示（ルール・スキル・エージェントの定義）を 1 つずつ外した版を採点で比べ、効かない指示を削る案を PR にする
  perf propose   プロファイラーをベースのブランチで動かし、性能の改善案を okloom:perf の Issue にする
  tech           技術選定の依頼の前提を集め、技術の候補を 2〜3 案出して PoC の Issue にする。PoC で選んだ構成を .okloom/stack.json の PR にする
  poc            PoC の Issue の案ごとの試作を並べて作り、証拠を比べて Issue に書く。人が選んだ案を ADR の PR にし、試作を片付ける
  incident-cases 直した障害（マージした障害の Issue の PR）を、評価セットの事例にする PR を作る
  security <ID>  セキュリティアドバイザリーを読み、対応の手順の下書きを手元にだけ書く（GitHub には書かない）。--fix で作業役に非公開フォークの中で直させる
  pack           組織パック（会社・部署の設定・チェック・スキル）を写し（add・update）、重ねた設定と出どころを表示する（show）
  audit          監査ログ（何を読み・変え・誰が承認したか）を出す（show）・つなぎを確かめる（verify）・追いつかせる（sync）

各コマンドの説明は okloom <コマンド> --help で表示する。

オプション:
  -v, --version  版を表示する
  -h, --help     この説明を表示する
`;

function readOwnVersion(): string {
  const packageJson: unknown = JSON.parse(
    readFileSync(new URL("../package.json", import.meta.url), "utf8"),
  );
  if (
    typeof packageJson === "object" &&
    packageJson !== null &&
    "version" in packageJson &&
    typeof packageJson.version === "string"
  ) {
    return packageJson.version;
  }
  throw new Error("package.json に version がありません");
}

const hasOption = (args: readonly string[], name: string): boolean =>
  args.some((arg) => arg === `--${name}` || arg.startsWith(`--${name}=`));

/**
 * CLI の本体。終了コードを返す（時間のかかるコマンドは Promise で返す）。
 * Node.js の版は呼び出し側から渡す（テストで差し替えるため）。
 */
export function run(
  args: readonly string[],
  nodeVersion: string,
  output: Output,
): number | Promise<number> {
  const check = checkNodeVersion(nodeVersion);
  if (!check.ok) {
    output.stderr(`okloom: ${check.reason}\n`);
    return 1;
  }

  const [first] = args;
  if (first === "-v" || first === "--version") {
    output.stdout(`${readOwnVersion()}\n`);
    return 0;
  }
  if (first === undefined || first === "-h" || first === "--help") {
    output.stdout(HELP);
    return 0;
  }
  if (first === "init") {
    return initCommand(args.slice(1), output);
  }
  if (first === "baseline") {
    return baselineCommand(args.slice(1), output);
  }
  if (first === "ready") {
    return readyCommand(args.slice(1), output);
  }
  if (first === "run") {
    return runCommand(args.slice(1), output);
  }
  if (first === "retry") {
    return retryCommand(args.slice(1), output);
  }
  if (first === "stop") {
    return stopCommand(args.slice(1), output);
  }
  if (first === "resume") {
    return resumeCommand(args.slice(1), output);
  }
  if (first === "clean") {
    return cleanCommand(args.slice(1), output);
  }
  if (first === "metrics") {
    return metricsCommand(args.slice(1), output);
  }
  if (first === "noticed") {
    return noticedCommand(args.slice(1), output);
  }
  // 部署と会社の層。チームのページと、チームへの行の送信は、これまでの入口のまま
  if (first === "dashboard" && args[1] === "send" && hasOption(args, "to")) {
    return upperSendCommand(args.slice(2), output);
  }
  if (first === "dashboard" && args[1] !== "send" && hasOption(args, "layer")) {
    return upperPageCommand(args.slice(1), output);
  }
  if (first === "dashboard" && args[1] === "send") {
    return dashboardSendCommand(args.slice(2), output);
  }
  if (first === "dashboard") {
    return dashboardCommand(args.slice(1), output);
  }
  if (first === "eval") {
    return evalCommand(args.slice(1), output);
  }
  if (first === "compare") {
    return compareCommand(args.slice(1), output);
  }
  if (first === "failures") {
    return failuresCommand(args.slice(1), output);
  }
  if (first === "impossible") {
    return impossibleCommand(args.slice(1), output);
  }
  if (first === "rules") {
    return rulesEntry(args.slice(1), output);
  }
  if (first === "misses") {
    return missesEntry(args.slice(1), output);
  }
  if (first === "prune") {
    return pruneEntry(args.slice(1), output);
  }
  if (first === "perf") {
    return perfEntry(args.slice(1), output);
  }
  if (first === "tech") {
    return techEntry(args.slice(1), output);
  }
  if (first === "poc") {
    return pocEntry(args.slice(1), output);
  }
  if (first === "incident-cases") {
    return incidentCasesEntry(args.slice(1), output);
  }
  if (first === "security") {
    // 監査ログには、中身を出さない印だけを残す（decisions.md「M7 #228」）
    return auditSecurity(args.slice(1), output, () => securityEntry(args.slice(1), output));
  }
  if (first === "pack") {
    return packCommand(args.slice(1), output);
  }
  if (first === "audit") {
    return auditEntry(args.slice(1), output);
  }
  output.stderr(`okloom: 不明なコマンドです: ${first}\n\n${HELP}`);
  return 1;
}

/**
 * 起動の入り口（`okloom.ts`）。Node.js の版を確かめた後、動いている okloom の版が脆弱性のある版に当たらないかを
 * npm のレジストリで確かめ（`version-check.ts`）、当たれば書き換える操作を止める。そのあと `run` に渡す。
 */
export async function main(
  args: readonly string[],
  nodeVersion: string,
  output: Output,
  env: NodeJS.ProcessEnv = process.env,
  versionCheck: Partial<VersionCheckOptions> = {},
): Promise<number> {
  if (!checkNodeVersion(nodeVersion).ok) {
    return run(args, nodeVersion, output);
  }
  const check = await checkOwnVersion({
    version: readOwnVersion(),
    access: commandAccess(args),
    registry: registryFor(env),
    cacheDir: cacheDirFor(env),
    ...versionCheck,
  });
  if (check.message !== "") output.stderr(check.message);
  if (!check.proceed) return 1;
  // 古い git では中身を確かめられないので、書き換える操作を止める（docs/decisions.md「#438」）
  if (commandAccess(args) === "write") {
    const problem = installedGitProblem();
    if (problem !== null) {
      output.stderr(`okloom: ${problem}\n`);
      return 1;
    }
  }
  try {
    return await run(args, nodeVersion, output);
  } catch (error) {
    // 書く場所を直せば動くので、失敗した位置ではなく理由を示す（docs/decisions.md「#439」）
    // git の設定の変化で止めたときも、理由と直し方だけを示す（同「#446」）
    // ディスクの側の理由で書けないときと、サンドボックスを使えなくなったときも同じ（同「#461」）
    const shown =
      error instanceof UnsafePathError ||
      error instanceof WorktreeChangedError ||
      error instanceof SandboxLostError
        ? error
        : logWriteErrorOf(error);
    if (shown === null) throw error;
    output.stderr(`okloom: ${shown.message}\n`);
    return 1;
  }
}
