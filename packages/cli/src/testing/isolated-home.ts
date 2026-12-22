import { mkdirSync } from "node:fs";
import { join } from "node:path";

/**
 * 起動する CLI に渡す、テストごとの家のディレクトリ（環境変数 HOME）。
 *
 * Linux では、同じ利用者の okloom を同時にサンドボックス付きで動かさない。起動に失敗することがあり、正しく働くとは
 * 限らない（docs/decisions.md「#383」）。テストのファイルは並んで動くので、家を分ける。利用者の本物の設定にも触れなくなる。
 * Windows では家のディレクトリを HOME で決めず、サンドボックスも効かないので、変えない
 */
export function isolatedHome(dir: string): Record<string, string> {
  if (process.platform === "win32") return {};
  const home = join(dir, "user-home");
  mkdirSync(join(home, ".claude"), { recursive: true });
  return { HOME: home };
}
