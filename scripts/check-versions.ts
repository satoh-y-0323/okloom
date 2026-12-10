/**
 * プラグインと CLI の版番号が同じかを確かめる。`npm run check` から呼ぶ。
 *
 * 版を持つ場所：
 * - packages/cli/package.json の version（npm の CLI）
 * - plugin/.claude-plugin/plugin.json の version（Claude Code プラグイン）
 * - .claude-plugin/marketplace.json の各プラグインの version（書いた場合だけ）
 */
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

export type VersionSource = {
  /** リポジトリのルートからのパスと、その中の場所 */
  readonly label: string;
  readonly version: string | undefined;
};

async function readJson(path: string): Promise<unknown> {
  return JSON.parse(await readFile(path, "utf8"));
}

function versionOf(value: unknown): string | undefined {
  if (typeof value !== "object" || value === null || !("version" in value)) {
    return undefined;
  }
  return typeof value.version === "string" ? value.version : undefined;
}

/** リポジトリの中で版を持つ場所と、その値を集める。 */
export async function collectVersions(rootDir: string): Promise<VersionSource[]> {
  const cli = await readJson(join(rootDir, "packages/cli/package.json"));
  const plugin = await readJson(join(rootDir, "plugin/.claude-plugin/plugin.json"));
  const marketplace = await readJson(join(rootDir, ".claude-plugin/marketplace.json"));

  const sources: VersionSource[] = [
    { label: "packages/cli/package.json の version", version: versionOf(cli) },
    { label: "plugin/.claude-plugin/plugin.json の version", version: versionOf(plugin) },
  ];

  const entries =
    typeof marketplace === "object" && marketplace !== null && "plugins" in marketplace
      ? marketplace.plugins
      : undefined;
  if (Array.isArray(entries)) {
    entries.forEach((entry: unknown, index) => {
      if (typeof entry === "object" && entry !== null && "version" in entry) {
        sources.push({
          label: `.claude-plugin/marketplace.json の plugins[${index}].version`,
          version: versionOf(entry),
        });
      }
    });
  }
  return sources;
}

/** 版がそろっていなければ、理由を 1 行ずつ返す。そろっていれば空の配列を返す。 */
export function findProblems(sources: readonly VersionSource[]): string[] {
  const problems: string[] = [];
  for (const source of sources) {
    if (source.version === undefined || source.version === "") {
      problems.push(`${source.label} が文字列で書かれていません`);
    }
  }
  const versions = new Set(sources.map((source) => source.version).filter((v) => v));
  if (versions.size > 1) {
    problems.push(
      "版番号が食い違っています:",
      ...sources.map((source) => `  ${source.label}: ${source.version ?? "(なし)"}`),
    );
  }
  return problems;
}

async function main(): Promise<void> {
  const rootDir = fileURLToPath(new URL("..", import.meta.url));
  const sources = await collectVersions(rootDir);
  const problems = findProblems(sources);
  if (problems.length > 0) {
    console.error(problems.join("\n"));
    console.error(
      "プラグインと CLI は同じ版番号にします（docs/decisions.md の「本体の配布の形」）。",
    );
    process.exitCode = 1;
    return;
  }
  console.log(`版番号はそろっています: ${sources[0]?.version}`);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  await main();
}
