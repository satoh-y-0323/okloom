import { mkdirSync } from "node:fs";
import { join } from "node:path";

/**
 * 起動する CLI に渡す、テストごとの家のディレクトリ（環境変数 HOME）。
 *
 * サンドボックスの claude の段は `~/.claude` の設定への書き込みを禁じる（sandbox.ts）。Linux の srt は、ないファイルへの
 * 書き込みを禁じるために仮のファイルを置き、終わると消す。srt が動いている数を数えるのは 1 つのプロセスの中だけなので、
 * 並んで動くテストのファイルが本物の `~/.claude` を共有すると、ほかのプロセスが消したファイルを bwrap が開けずに
 * 起動に失敗する（docs/decisions.md「#383」）。利用者の本物の設定にも触れなくなる。
 * Windows では家のディレクトリを HOME で決めず、サンドボックスも効かないので、変えない
 */
export function isolatedHome(dir: string): Record<string, string> {
  if (process.platform === "win32") return {};
  const home = join(dir, "user-home");
  mkdirSync(join(home, ".claude"), { recursive: true });
  return { HOME: home };
}
