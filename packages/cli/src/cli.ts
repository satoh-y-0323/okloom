import { readFileSync } from "node:fs";
import { checkNodeVersion } from "./node-version.ts";

export type Output = {
  readonly stdout: (text: string) => void;
  readonly stderr: (text: string) => void;
};

const HELP = `使い方: okloom <コマンド>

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

/** CLI の本体。終了コードを返す。Node.js の版は呼び出し側から渡す（テストで差し替えるため）。 */
export function run(args: readonly string[], nodeVersion: string, output: Output): number {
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
  output.stderr(`okloom: 不明なコマンドです: ${first}\n\n${HELP}`);
  return 1;
}
