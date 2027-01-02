/**
 * テストと CI で、ビルドした CLI が npm のレジストリに問い合わせないようにする（docs/decisions.md「#155」）。
 * `node --test --import ./scripts/test-env.ts …` の形で読み込む（`npm test`・`npm run e2e`・CI のサンプルのジョブ）。
 *
 * - `OKLOOM_NPM_REGISTRY` を空の一時ディレクトリの `file:` の URL にする。CLI は自分の版を「未公開」と見分けて黙って続ける
 * - 結果を覚える場所（Okloom のホーム `OKLOOM_HOME` の下）を、決まっていなければ同じ一時ディレクトリの下にして、
 *   利用者の `~/.okloom` に書かない
 *
 * テストのファイルと、そこから起動する CLI は環境変数を受け継ぐ。すでに決まっていれば（テストが起動した子のプロセス・
 * 自分で決めて動かした人）変えない。確かめそのものを試すテスト（`version-check*.test.ts`）は、自分で決めた値を渡す。
 *
 * テストの品質の段（#347）がスタックパックの複雑さの道具（本物の lizard を uvx で取ってくる）を起動しないよう、
 * 決まっていなければ `OKLOOM_COMPLEXITY_COMMAND` を偽の lizard（`packages/cli/src/testing/fake-lizard.ts`）にする。
 * ミューテーションの道具（本物の Stryker を npm で、mutmut を uv で取ってくる）も同じく、決まっていなければ
 * `OKLOOM_MUTATION_COMMAND` を偽の道具（`packages/cli/src/testing/fake-mutation.ts`）にする。
 * 本物を確かめるテスト（`test-quality.samples.e2e.test.ts`）は、この 2 つの変数を除いた環境を渡す。
 *
 * GitHub のホストとリポジトリを、決まっていなければ github.com の example/repo にする（`GH_HOST`・`GH_REPO`）。テストの
 * リポジトリの origin は手元のパスで、CLI が origin から決められないため（Issue #493）。決め方を試すテストは、自分で決めた環境を渡す。
 *
 * テストが同期で起動するコマンドに上限を付ける処理（`scripts/test-timeout.ts`）も、ここから読み込む。
 *
 * テストが止める・片付けるプロセスの記録（`packages/cli/src/testing/process-log.ts`。Issue #287）の置き場所を、
 * 決まっていなければ、いまのディレクトリの `test-results/process-log/`（`scripts/process-log-dir.ts`）にして
 * `TEST_PROCESS_LOG` で渡す。`--test` と一緒に付けた `--import` は、テストのファイルごとの子のプロセスでだけ動き、
 * 親のプロセスでは動かないので、ここでは消さない。消すとほかのファイルの記録を途中で消す（Issue #300）。
 * 前の回の記録は `scripts/reset-process-log.ts` が `npm test`・`npm run e2e` の始めに 1 回だけ消す。
 *
 * ランナーの内部の環境変数（作業役・評価役を見分ける OKLOOM_ の変数・差分テストの報告の置き場所・Claude Code の
 * CLAUDE_PROJECT_DIR。一覧は `plugin/lib/config.ts` の `RUNNER_ENV_NAMES`）を消す。Okloom 自身を `okloom run` で
 * 処理したとき、作業役が動かすテストはこれらを受け継ぎ、テストが起動した CLI と hook が作業役の中だと見なして
 * 振る舞いを変えるため（Issue #337）。テストが要る値は、起動する子のプロセスに自分で渡す。
 *
 * Windows のプログラムの探し方を変える変数（NoDefaultCurrentDirectoryInExePath。Claude Code の中では付いている）と、それを
 * Okloom が足した印も消す。動かす人の環境に付いているかどうかで、CLI が子に渡す環境が変わるため（Issue #438）。
 *
 * git の裏の自動の整理（auto gc・auto maintenance）を、git の設定を環境変数（`GIT_CONFIG_COUNT` と
 * `GIT_CONFIG_KEY_<n>`・`GIT_CONFIG_VALUE_<n>`）で渡して止める（Issue #369）。テストは作って commit してすぐ手元の
 * パスから clone する。手元のパスからの clone はオブジェクトのファイルを写すので、commit の後に git が裏で動かした整理が
 * ばらばらのオブジェクトをパックにまとめて元のファイルを消すと、`fatal: failed to copy file` で落ちる。環境変数は
 * テストのファイルから、ビルドした CLI・偽の gh と偽の claude・それらが動かす git まで受け継がれる。元からある
 * `GIT_CONFIG_COUNT` の分（作業役の封じた環境が足す push 先の設定など。`security-fix.ts` の `sealedEnv`）は残して
 * 後ろに足し、すでに同じ設定があれば足さない。`GIT_CONFIG_*` はランナーの内部の環境変数ではないので、上で消さない。
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { RUNNER_ENV_NAMES } from "../plugin/lib/config.ts";
import { defaultProcessLogDir } from "./process-log-dir.ts";
import "./test-timeout.ts";

/** Windows のプログラムの探し方を変える変数と、それを Okloom が足した印（小文字） */
const SEARCH_ENV_NAMES = ["nodefaultcurrentdirectoryinexepath", "okloom_search_path_only"];

for (const name of RUNNER_ENV_NAMES) delete process.env[name];
for (const name of Object.keys(process.env)) {
  if (SEARCH_ENV_NAMES.includes(name.toLowerCase())) delete process.env[name];
}

if (process.env.OKLOOM_NPM_REGISTRY === undefined || process.env.OKLOOM_NPM_REGISTRY === "") {
  const dir = mkdtempSync(join(tmpdir(), "okloom-test-registry-"));
  process.env.OKLOOM_NPM_REGISTRY = pathToFileURL(join(dir, "registry")).href;
  if (process.env.OKLOOM_HOME === undefined || process.env.OKLOOM_HOME === "") {
    process.env.OKLOOM_HOME = join(dir, "home");
  }
  process.on("exit", () => rmSync(dir, { recursive: true, force: true }));
}

if (
  process.env.OKLOOM_COMPLEXITY_COMMAND === undefined ||
  process.env.OKLOOM_COMPLEXITY_COMMAND === ""
) {
  process.env.OKLOOM_COMPLEXITY_COMMAND = JSON.stringify([
    process.execPath,
    fileURLToPath(new URL("../packages/cli/src/testing/fake-lizard.ts", import.meta.url)),
  ]);
}

if (
  process.env.OKLOOM_MUTATION_COMMAND === undefined ||
  process.env.OKLOOM_MUTATION_COMMAND === ""
) {
  process.env.OKLOOM_MUTATION_COMMAND = JSON.stringify([
    process.execPath,
    fileURLToPath(new URL("../packages/cli/src/testing/fake-mutation.ts", import.meta.url)),
  ]);
}

if (process.env.GH_HOST === undefined || process.env.GH_HOST === "") {
  process.env.GH_HOST = "github.com";
}
if (process.env.GH_REPO === undefined || process.env.GH_REPO === "") {
  process.env.GH_REPO = "example/repo";
}

if (process.env.TEST_PROCESS_LOG === undefined || process.env.TEST_PROCESS_LOG === "") {
  process.env.TEST_PROCESS_LOG = defaultProcessLogDir();
}

/** テストの git で止める裏の自動の整理（git-gc の `gc.auto`・git-maintenance の `maintenance.auto`） */
export const GIT_AUTO_MAINTENANCE_OFF: ReadonlyArray<readonly [string, string]> = [
  ["gc.auto", "0"],
  ["maintenance.auto", "false"],
];

/** 環境変数で渡す git の設定（`GIT_CONFIG_COUNT` の形）に、まだない項目を後ろに足す。元からある分は残す */
export function addGitConfig(
  env: NodeJS.ProcessEnv,
  entries: ReadonlyArray<readonly [string, string]>,
): void {
  const parsed = Number.parseInt(env.GIT_CONFIG_COUNT ?? "0", 10);
  let count = Number.isInteger(parsed) && parsed > 0 ? parsed : 0;
  const present = new Set<string>();
  for (let index = 0; index < count; index++) {
    present.add(`${env[`GIT_CONFIG_KEY_${index}`]}=${env[`GIT_CONFIG_VALUE_${index}`]}`);
  }
  for (const [key, value] of entries) {
    if (present.has(`${key}=${value}`)) continue;
    env[`GIT_CONFIG_KEY_${count}`] = key;
    env[`GIT_CONFIG_VALUE_${count}`] = value;
    count++;
  }
  env.GIT_CONFIG_COUNT = String(count);
}

addGitConfig(process.env, GIT_AUTO_MAINTENANCE_OFF);
