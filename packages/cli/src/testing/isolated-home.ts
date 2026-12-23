import { mkdirSync } from "node:fs";
import { join } from "node:path";

/**
 * 起動する CLI に渡す、テストごとの家のディレクトリ（環境変数 HOME）。
 *
 * サンドボックスを開くと Claude Code の場所（~/.claude）にディレクトリを作るので、利用者の本物の家を使わない。
 * Windows では家のディレクトリを HOME で決めず、サンドボックスも効かないので、変えない
 */
export function isolatedHome(dir: string): Record<string, string> {
  if (process.platform === "win32") return {};
  const home = join(dir, "user-home");
  mkdirSync(join(home, ".claude"), { recursive: true });
  return { HOME: home };
}
