/**
 * テストが止める・片付けるプロセスの記録（`packages/cli/src/testing/process-log.ts`。Issue #287）の既定の置き場所。
 *
 * `node --import ./scripts/test-env.ts --test …` の `--import` は、テストのファイルごとの子のプロセスでだけ動き、
 * テストを動かす親のプロセス（レポーターが動く）では動かない（Issue #300）。そのため、子の `test-env.ts` と親の
 * `exit-reporter.ts` が、環境変数を受け渡さずに同じ場所を指せるよう、ここに 1 か所で書く。
 * 前の回の記録を消すのは `scripts/reset-process-log.ts`（`npm test`・`npm run e2e` の先頭の段）だけ。
 */
import { resolve } from "node:path";

/** いまのディレクトリの `test-results/process-log/` */
export function defaultProcessLogDir(): string {
  return resolve("test-results", "process-log");
}
