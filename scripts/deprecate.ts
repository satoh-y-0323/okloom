/**
 * 脆弱性のある版に付ける `npm deprecate` の文とコマンドを組み立てる（docs/release.md「脆弱性のある版に deprecate を付ける」）。
 * 既定では組み立てて表示するだけで、npm には何も送らない。`--execute` を付けたときだけ `npm deprecate` を動かす。
 *
 * 使い方:
 *   付ける:   npm run deprecate -- --range "<0.1.3" --fixed 0.1.3 --advisory <アドバイザリーの URL> [--execute]
 *   取り消す: npm run deprecate -- --undo --range "0.1.2" [--execute]
 *
 *   --range     脆弱性のある版の範囲（npm の semver の書き方。`<0.1.3`・`>=0.1.0 <0.1.3`・`0.1.2` など）
 *   --fixed     直した版。範囲に入っていないこと
 *   --advisory  GitHub のセキュリティアドバイザリーの URL（`https://github.com/<owner>/<repo>/security/advisories/GHSA-…`）
 *   --undo      付けた deprecate を取り消す（`npm undeprecate`）
 *   --execute   本当に `npm deprecate` を動かす。付けるときは、先に `npm view` で直した版が公開済みかを確かめる
 *
 * npm は `npm run` の中で起動された npm 自身（`npm_execpath`）を node で動かすので、どの OS でもシェルの
 * 引用符の違いに左右されない。npm へのログインと 2 要素認証は、動かす人がする。
 */
import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";
import { parseArgs, promisify } from "node:util";
import { exactVersion, parseNodeRange } from "../packages/cli/src/version-range.ts";

const execFileAsync = promisify(execFile);

export const PACKAGE_NAME = "okloom";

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

const ADVISORY_URL =
  /^https:\/\/github\.com\/[^/\s]+\/[^/\s]+\/security\/advisories\/(GHSA(?:-[23456789cfghjmpqrvwx]{4}){3})$/;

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
  // npm install のときに英語で表示される。npm の利用者は日本語を読めるとは限らないので英語で書く（docs/decisions.md「#154」）
  const message =
    `Security vulnerability ${advisory[1]}. ` +
    `Upgrade to okloom ${input.fixed} or later (npm install -g okloom@latest) ` +
    `and update the Claude Code plugin (claude plugin update okloom@okloom). ` +
    `Details: ${input.advisory}`;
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

async function runNpm(args: readonly string[]): Promise<string> {
  const npmCli = process.env.npm_execpath;
  if (npmCli === undefined || npmCli === "") {
    throw new Error(
      "npm run deprecate -- … の形で動かしてください（npm 自身の場所が分かりません）",
    );
  }
  const { stdout } = await execFileAsync(process.execPath, [npmCli, ...args]);
  return stdout;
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
      await runNpm(["view", `${PACKAGE_NAME}@${input.fixed}`, "version"]).catch(() => "")
    ).trim();
    if (published !== input.fixed) {
      console.error(
        `直した版 ${input.fixed} が npm にまだありません。先に直した版を公開してから deprecate を付けます`,
      );
      process.exitCode = 1;
      return;
    }
  }
  await runNpm(plan.args);
  console.log("npm deprecate を動かしました。npm view okloom で確かめてください。");
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  await main();
}
