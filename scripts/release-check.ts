/**
 * npm に公開する前の決定論の確かめ（docs/release.md）。`npm run check` と、公開の workflow
 * （.github/workflows/release.yml）から呼ぶ。何も公開せず、何も書き換えない。
 *
 * 使い方: npm run release-check [-- --tag v0.1.0]
 *   --tag   公開するタグ。付けると、タグが `v<版番号>` の形で版番号と同じかも確かめる
 *
 * 確かめること：
 * - プラグインと CLI の版番号がそろっていて、`X.Y.Z` の形（プレリリースは使わない）
 * - CLI の package.json が公開できる形（名前・private でない・license・bin・engines・repository）。
 *   repository はプラグインの repository と同じリポジトリを指す（provenance はこのリポジトリと照らし合わされる）
 * - `npm pack --dry-run` で作る tarball の中身が、package.json・LICENSE・README.md（npm のページに出る説明）・
 *   ビルドした dist（いまの src から作られるファイルだけ。消したソースの古い出力やテストを含まない）・
 *   スタックパックだけ
 * - packages/cli/LICENSE がリポジトリの LICENSE と同じ（scripts/shared-files.test.ts でも確かめる）
 *
 * ビルドの後に動かす（dist がないと tarball の確かめで落ちる）。
 */
import { execFile } from "node:child_process";
import { readdir, readFile } from "node:fs/promises";
import { join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs, promisify } from "node:util";
import { collectVersions, findProblems } from "./check-versions.ts";

const execFileAsync = promisify(execFile);

/** 公開する版の形。安定するまでは 0.x で、プレリリースやビルドの印は使わない（docs/decisions.md「#153」） */
const RELEASE_VERSION = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;

export function checkVersionAndTag(version: string | undefined, tag?: string): string[] {
  const problems: string[] = [];
  if (version === undefined || !RELEASE_VERSION.test(version)) {
    problems.push(`版番号 ${version ?? "(なし)"} が X.Y.Z の形ではありません`);
  }
  if (tag !== undefined && tag !== `v${version}`) {
    problems.push(
      `タグ ${tag} が版番号と合いません。packages/cli/package.json の版が ${version} なら、タグは v${version} にします`,
    );
  }
  return problems;
}

/** `https://github.com/owner/repo`・`git+https://github.com/owner/repo.git` などから `owner/repo` を取り出す */
export function githubRepoOf(url: string): string | undefined {
  const match = /^(?:git\+)?https:\/\/github\.com\/([^/]+\/[^/]+?)(?:\.git)?\/?$/.exec(url);
  return match?.[1];
}

type Manifest = Record<string, unknown>;

function stringField(object: Manifest, key: string): string | undefined {
  const value = object[key];
  return typeof value === "string" ? value : undefined;
}

/**
 * CLI の package.json が公開できる形かを確かめる。
 * `expectedRepo` はプラグインの repository から取り出した `owner/repo`。
 * `actionsRepo` は GitHub Actions の中なら `GITHUB_REPOSITORY`（provenance を作るリポジトリ）。
 */
export function checkManifest(
  pkg: Manifest,
  expectedRepo: string | undefined,
  actionsRepo?: string,
): string[] {
  const problems: string[] = [];
  if (pkg.name !== "okloom") {
    problems.push(
      `packages/cli/package.json の name が okloom ではありません: ${String(pkg.name)}`,
    );
  }
  if (pkg.private === true) {
    problems.push("packages/cli/package.json が private になっています");
  }
  if (pkg.license !== "MIT") {
    problems.push("packages/cli/package.json の license が MIT ではありません");
  }
  const bin = pkg.bin;
  if (typeof bin !== "object" || bin === null || typeof (bin as Manifest).okloom !== "string") {
    problems.push("packages/cli/package.json の bin に okloom がありません");
  }
  const engines = pkg.engines;
  if (typeof engines !== "object" || engines === null || !("node" in engines)) {
    problems.push("packages/cli/package.json の engines.node がありません");
  }
  const repository = pkg.repository;
  const url =
    typeof repository === "object" && repository !== null
      ? stringField(repository as Manifest, "url")
      : undefined;
  const repo = url === undefined ? undefined : githubRepoOf(url);
  if (repo === undefined) {
    problems.push(
      "packages/cli/package.json の repository.url が GitHub のリポジトリの URL ではありません（provenance に要ります）",
    );
  } else {
    if (expectedRepo !== undefined && repo.toLowerCase() !== expectedRepo.toLowerCase()) {
      problems.push(
        `packages/cli/package.json の repository（${repo}）が、プラグインの repository（${expectedRepo}）と違います`,
      );
    }
    if (actionsRepo !== undefined && repo.toLowerCase() !== actionsRepo.toLowerCase()) {
      problems.push(
        `packages/cli/package.json の repository（${repo}）が、公開を動かしているリポジトリ（${actionsRepo}）と違います。provenance の照らし合わせで npm に断られます`,
      );
    }
  }
  return problems;
}

export type TarballExpectation = {
  /** bin が指すファイル（`dist/okloom.js`） */
  readonly bin: string;
  /** いまの src から作られる dist のファイル（`dist/cli.js` など） */
  readonly dist: readonly string[];
  /** 同梱するスタックパック（`packs/node-typescript.json` など）と、共通のデータ（`packs/common/`） */
  readonly packs: readonly string[];
  /** 同梱する共通の評価セット（`evals/common/<ID>/case.json` など。#346） */
  readonly evals?: readonly string[];
};

/** tarball に入るファイルの一覧を、入るべきものと比べる。パスは tarball の中の `/` 区切り */
export function checkTarball(files: readonly string[], expected: TarballExpectation): string[] {
  const problems: string[] = [];
  const present = new Set(files);
  const required = [
    "package.json",
    "LICENSE",
    "README.md",
    expected.bin,
    ...expected.dist,
    ...expected.packs,
    ...(expected.evals ?? []),
  ];
  for (const path of required) {
    if (!present.has(path)) {
      problems.push(
        `tarball に ${path} がありません（ビルドの前に動かしたか、files の設定が変わった）`,
      );
    }
  }
  const allowed = new Set(required);
  for (const path of files) {
    if (!allowed.has(path)) {
      problems.push(
        `tarball に余計なファイル ${path} が入ります（消したソースの古い出力・テスト・置き忘れ。dist を消してビルドし直す）`,
      );
    }
  }
  return problems;
}

/** dist に入るべきファイル。tsconfig.build.json と同じく、テストと src/testing を除き、JSON のデータを含む */
export async function expectedDistFiles(srcDir: string): Promise<string[]> {
  const entries = await readdir(srcDir, { recursive: true, withFileTypes: true });
  const files: string[] = [];
  for (const entry of entries) {
    if (!entry.isFile() || !/\.(ts|json)$/.test(entry.name) || entry.name.endsWith(".test.ts")) {
      continue;
    }
    const path = relative(srcDir, join(entry.parentPath, entry.name)).split(sep).join("/");
    if (path.startsWith("testing/") || path.endsWith(".d.ts")) {
      continue;
    }
    files.push(`dist/${path.replace(/\.ts$/, ".js")}`);
  }
  return files.sort();
}

/**
 * npm を起動する。`npm run` の中なら npm 自身（`npm_execpath`）を node で起動し、
 * どの OS でもシェルを通さない。外から直に動かしたときは PATH の npm を使う。
 */
export async function runNpm(args: readonly string[], cwd: string): Promise<string> {
  const npmCli = process.env.npm_execpath;
  const { stdout } =
    npmCli !== undefined && npmCli !== ""
      ? await execFileAsync(process.execPath, [npmCli, ...args], {
          cwd,
          maxBuffer: 64 * 1024 * 1024,
        })
      : await execFileAsync(process.platform === "win32" ? "npm.cmd" : "npm", [...args], {
          cwd,
          maxBuffer: 64 * 1024 * 1024,
          // Windows の .cmd はシェルを通さないと起動できない。引数は決まった文字列だけ
          shell: process.platform === "win32",
        });
  return stdout;
}

/** `npm pack --dry-run --json` の出力から、tarball に入るファイルのパスを取り出す */
export function packedFiles(json: string): string[] {
  const parsed: unknown = JSON.parse(json);
  const first = Array.isArray(parsed) ? parsed[0] : undefined;
  const files =
    typeof first === "object" && first !== null && "files" in first ? first.files : undefined;
  if (!Array.isArray(files)) {
    throw new Error("npm pack --json の出力に files がありません");
  }
  return files
    .map((file: unknown) =>
      typeof file === "object" && file !== null && "path" in file ? String(file.path) : "",
    )
    .sort();
}

export async function releaseProblems(rootDir: string, tag?: string): Promise<string[]> {
  const sources = await collectVersions(rootDir);
  const problems = [...findProblems(sources)];
  problems.push(...checkVersionAndTag(sources[0]?.version, tag));

  const cliDir = join(rootDir, "packages/cli");
  const pkg = JSON.parse(await readFile(join(cliDir, "package.json"), "utf8")) as Manifest;
  const plugin = JSON.parse(
    await readFile(join(rootDir, "plugin/.claude-plugin/plugin.json"), "utf8"),
  ) as Manifest;
  const pluginRepoUrl = stringField(plugin, "repository");
  // 公開するとき（タグを付けたとき）だけ、動かしているリポジトリと照らし合わせる。フォークの CI では違って当然なので
  const actionsRepo =
    tag !== undefined && process.env.GITHUB_ACTIONS === "true"
      ? process.env.GITHUB_REPOSITORY
      : undefined;
  problems.push(
    ...checkManifest(
      pkg,
      pluginRepoUrl === undefined ? undefined : githubRepoOf(pluginRepoUrl),
      actionsRepo,
    ),
  );

  const [rootLicense, cliLicense] = await Promise.all([
    readFile(join(rootDir, "LICENSE"), "utf8"),
    readFile(join(cliDir, "LICENSE"), "utf8").catch(() => undefined),
  ]);
  if (cliLicense !== rootLicense) {
    problems.push(
      "packages/cli/LICENSE がリポジトリの LICENSE と違います。ルートの LICENSE を写してください",
    );
  }

  const bin = (pkg.bin as Manifest | undefined)?.okloom;
  const packs = (await readdir(join(cliDir, "packs"), { recursive: true }))
    .filter((name) => name.endsWith(".json"))
    .map((name) => `packs/${name.split(sep).join("/")}`);
  const evals = (await readdir(join(cliDir, "evals"), { recursive: true, withFileTypes: true }))
    .filter((entry) => entry.isFile())
    .map((entry) => relative(cliDir, join(entry.parentPath, entry.name)).split(sep).join("/"));
  const files = packedFiles(await runNpm(["pack", "--dry-run", "--json"], cliDir));
  problems.push(
    ...checkTarball(files, {
      bin: typeof bin === "string" ? bin.replace(/^\.\//, "") : "dist/okloom.js",
      dist: await expectedDistFiles(join(cliDir, "src")),
      packs,
      evals,
    }),
  );
  return problems;
}

async function main(): Promise<void> {
  const { values } = parseArgs({ options: { tag: { type: "string" } } });
  const rootDir = fileURLToPath(new URL("..", import.meta.url));
  const problems = await releaseProblems(rootDir, values.tag);
  if (problems.length > 0) {
    console.error(problems.join("\n"));
    console.error("公開の前の確かめで止めました（docs/release.md）。");
    process.exitCode = 1;
    return;
  }
  const version = (await collectVersions(rootDir))[0]?.version;
  console.log(
    `公開の前の確かめを通りました: okloom ${version}${values.tag === undefined ? "" : `（タグ ${values.tag}）`}`,
  );
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  await main();
}
