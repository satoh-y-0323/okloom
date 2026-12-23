/**
 * 脆弱性のある版に付ける `npm deprecate` の文とコマンドを組み立てる（docs/release.md「脆弱性のある版に deprecate を付ける」）。
 * 既定では組み立てて表示するだけで、npm には何も送らない。`--execute` を付けたときだけ `npm deprecate` を動かす。
 *
 * 使い方:
 *   付ける:   node scripts/deprecate.ts --range "<0.1.3" --fixed 0.1.3 --advisory <アドバイザリーの URL> [--execute]
 *   取り消す: node scripts/deprecate.ts --undo --range "0.1.2" [--execute]
 *
 *   --range     脆弱性のある版の範囲（npm の semver の書き方。`<0.1.3`・`>=0.1.0 <0.1.3`・`0.1.2` など）
 *   --fixed     直した版。範囲に入っていないこと
 *   --advisory  GitHub のセキュリティアドバイザリーの URL（`https://github.com/<owner>/<repo>/security/advisories/GHSA-…`）
 *   --undo      付けた deprecate を取り消す（`npm undeprecate`）
 *   --execute   本当に `npm deprecate` を動かす。付けるときは、先に `npm view` で直した版が公開済みかを確かめる
 *
 * `npm run deprecate -- …` でも動くが、Windows の `npm.cmd` は範囲の `<`・`>` をリダイレクトと読むので、node で直接動かす。
 * npm 自身（npm-cli.js）も node で動かすので、どの OS でもシェルの引用符の違いに左右されない。npm へのログインと
 * 2 要素認証は、動かす人がする（確認は npm がこの端末で求める）。
 */
import { execFile, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs, promisify } from "node:util";
import {
  ADVISORY_URL,
  formatSecurityDeprecation,
  PACKAGE_NAME,
} from "../packages/cli/src/deprecation.ts";
import { exactVersion, parseNodeRange } from "../packages/cli/src/version-range.ts";

const execFileAsync = promisify(execFile);

export { PACKAGE_NAME };

/** npm の deprecate の文の上限（npm のレジストリの制限より短く、警告の 1 行に収まる長さにする） */
const MAX_MESSAGE_LENGTH = 300;

/** 範囲として受け付ける書き方：比較（`<` `<=` `>` `>=` `=`）か版そのものを空白で並べたもの。`||` は使わない */
const RANGE_PART = /^(<=|>=|<|>|=)?\d+\.\d+\.\d+$/;

export type DeprecateInput =
  | {
      readonly kind: "deprecate";
      readonly range: string;
      readonly fixed: string;
      readonly advisory: string;
    }
  | { readonly kind: "undo"; readonly range: string };

export type DeprecatePlan = {
  /** `npm` に渡す引数（`deprecate`・パッケージと範囲・文、または `undeprecate`・パッケージと範囲） */
  readonly args: readonly string[];
  readonly message: string;
};

/** 範囲の書き方を確かめ、版を照らし合わせる関数にする。受け付けない書き方なら理由を返す */
function parseRange(range: string): ((version: string) => boolean) | string {
  const parts = range.trim().split(/\s+/);
  if (range.trim() === "" || !parts.every((part) => RANGE_PART.test(part))) {
    return `範囲 ${JSON.stringify(range)} は受け付けません。比較と X.Y.Z の版を空白で並べます（例: "<0.1.3"・">=0.1.0 <0.1.3"・"0.1.2"）`;
  }
  const predicate = parseNodeRange(range);
  if (predicate === null) {
    return `範囲 ${JSON.stringify(range)} を読めません`;
  }
  return (version) => {
    const numbers = exactVersion(version);
    return numbers !== null && predicate(numbers);
  };
}

/** 入力を確かめ、`npm deprecate` の引数と文を組み立てる。確かめに落ちたら理由を返す */
export function planDeprecate(input: DeprecateInput): DeprecatePlan | string[] {
  const problems: string[] = [];
  const inRange = parseRange(input.range);
  if (typeof inRange === "string") {
    problems.push(inRange);
  }
  if (input.kind === "undo") {
    if (problems.length > 0) {
      return problems;
    }
    const spec = `${PACKAGE_NAME}@${input.range.trim()}`;
    return { args: ["undeprecate", spec], message: "" };
  }

  if (exactVersion(input.fixed) === null || !/^\d+\.\d+\.\d+$/.test(input.fixed)) {
    problems.push(`直した版 ${JSON.stringify(input.fixed)} が X.Y.Z の形ではありません`);
  } else if (typeof inRange !== "string" && inRange(input.fixed)) {
    problems.push(
      `直した版 ${input.fixed} が、deprecate を付ける範囲 ${input.range} に入っています`,
    );
  }
  const advisory = ADVISORY_URL.exec(input.advisory);
  if (advisory === null) {
    problems.push(
      `アドバイザリーの URL ${JSON.stringify(input.advisory)} が https://github.com/<owner>/<repo>/security/advisories/GHSA-xxxx-xxxx-xxxx の形ではありません`,
    );
  }
  if (problems.length > 0 || advisory === null) {
    return problems;
  }

  const range = input.range.trim();
  // 文の形は CLI が起動のたびに読み取るので、組み立ては packages/cli/src/deprecation.ts の 1 か所にする（docs/decisions.md「#155」）
  const message = formatSecurityDeprecation({
    id: advisory[1] ?? "",
    fixed: input.fixed,
    advisory: input.advisory,
  });
  if (message.length > MAX_MESSAGE_LENGTH) {
    return [`deprecate の文が ${MAX_MESSAGE_LENGTH} 文字を超えます（${message.length} 文字）`];
  }
  return { args: ["deprecate", `${PACKAGE_NAME}@${range}`, message], message };
}

/**
 * 人が読む形で表示する。記号を含む引数は単一引用符で囲む（POSIX のシェルと PowerShell のどちらでも同じに読まれる）。
 * 文と範囲は単一引用符を含まない形に限っているので、引用符の中を逃がす必要はない。
 */
export function displayCommand(args: readonly string[]): string {
  const quote = (arg: string) => (/^[\w@.\-/]+$/.test(arg) ? arg : `'${arg}'`);
  return ["npm", ...args.map(quote)].join(" ");
}

/**
 * npm 自身（npm-cli.js）の場所。`npm run` の中なら npm が渡すもの、直接動かしたときは、動いている node と一緒に入った
 * npm（Windows は node の隣、ほかは `../lib`）。見つからなければ null
 */
export function findNpmCli(
  npmExecpath: string | undefined,
  nodePath: string,
  exists: (path: string) => boolean,
): string | null {
  if (npmExecpath !== undefined && npmExecpath !== "") return npmExecpath;
  const cli = join("node_modules", "npm", "bin", "npm-cli.js");
  const nodeDir = dirname(nodePath);
  return [join(nodeDir, cli), join(nodeDir, "..", "lib", cli)].find(exists) ?? null;
}

function npmCliPath(): string {
  const path = findNpmCli(process.env.npm_execpath, process.execPath, existsSync);
  if (path === null) {
    throw new Error("npm 自身の場所が分かりません。npm run deprecate -- … の形で動かしてください");
  }
  return path;
}

/** npm を動かし、標準出力を返す（読むだけの操作） */
async function readNpm(args: readonly string[]): Promise<string> {
  const { stdout } = await execFileAsync(process.execPath, [npmCliPath(), ...args]);
  return stdout;
}

/**
 * npm を、この端末の入出力のまま動かし、終了コードを返す。npm は、入力と出力が端末のときだけ 2 要素認証の確認
 * （ブラウザーか確認コード）を求めるので、出力を受け取る形で動かすと、確認を求めずに失敗する。
 */
function runNpmInTerminal(args: readonly string[]): Promise<number> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [npmCliPath(), ...args], { stdio: "inherit" });
    child.on("error", reject);
    child.on("close", (code) => resolve(code ?? 1));
  });
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      range: { type: "string" },
      fixed: { type: "string" },
      advisory: { type: "string" },
      undo: { type: "boolean", default: false },
      execute: { type: "boolean", default: false },
    },
  });
  if (values.range === undefined) {
    console.error("--range を指定してください（docs/release.md）");
    process.exitCode = 2;
    return;
  }
  const input: DeprecateInput = values.undo
    ? { kind: "undo", range: values.range }
    : {
        kind: "deprecate",
        range: values.range,
        fixed: values.fixed ?? "",
        advisory: values.advisory ?? "",
      };
  const plan = planDeprecate(input);
  if (Array.isArray(plan)) {
    console.error(plan.join("\n"));
    process.exitCode = 1;
    return;
  }
  console.log(input.kind === "undo" ? "取り消すコマンド:" : "付けるコマンド:");
  console.log(`  ${displayCommand(plan.args)}`);
  if (plan.message !== "") {
    console.log(`表示する文（${plan.message.length} 文字）:`);
    console.log(`  ${plan.message}`);
  }
  if (!values.execute) {
    console.log("npm には何も送っていません。動かすときは --execute を付けます。");
    return;
  }
  if (input.kind === "deprecate") {
    const published = (
      await readNpm(["view", `${PACKAGE_NAME}@${input.fixed}`, "version"]).catch(() => "")
    ).trim();
    if (published !== input.fixed) {
      console.error(
        `直した版 ${input.fixed} が npm にまだありません。先に直した版を公開してから deprecate を付けます`,
      );
      process.exitCode = 1;
      return;
    }
  }
  const command = `npm ${plan.args[0]}`;
  const code = await runNpmInTerminal(plan.args);
  if (code !== 0) {
    console.error(`${command} が失敗しました（終了コード ${code}）。上の npm の出力を見てください`);
    process.exitCode = 1;
    return;
  }
  console.log(`${command} を動かしました。npm view okloom で確かめてください。`);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  await main();
}
