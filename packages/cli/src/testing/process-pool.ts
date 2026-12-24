/** Python の ProcessPoolExecutor を本物の python3 で使う E2E（docs/decisions.md「#426」）の部品 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";

/**
 * ProcessPoolExecutor に 1 つ計算させるスクリプト（標準ライブラリだけ）。始め方は macOS の既定の spawn にそろえる。
 * Python 3.14 からの Linux の既定の forkserver は UNIX ソケットを使い、Linux のサンドボックスの中では動かない
 */
export const POOL_PY = `from concurrent.futures import ProcessPoolExecutor
from multiprocessing import get_context

if __name__ == "__main__":
    with ProcessPoolExecutor(1, mp_context=get_context("spawn")) as pool:
        assert pool.submit(abs, -1).result() == 1
`;

/** python3 がない手元の機械で飛ばす理由。あれば false。CI では、なければ落とす */
export function missingPython3(): string | false {
  const found = spawnSync("python3", ["--version"], { encoding: "utf8" }).status === 0;
  assert.ok(found || process.env.CI === undefined, "CI に python3 がありません");
  return found ? false : "この機械に python3 がない";
}
