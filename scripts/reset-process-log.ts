/**
 * 前の回のテストのプロセスの記録を消す（Issue #300）。`npm test`・`npm run e2e` の先頭の段で、テストの前に 1 回だけ動かす。
 * テストのファイルのプロセスは消さない（後から起動したファイルが、先に動いているファイルの記録を消さないように）。
 */
import { rmSync } from "node:fs";
import { defaultProcessLogDir } from "./process-log-dir.ts";

rmSync(defaultProcessLogDir(), { recursive: true, force: true });
