/**
 * 記録し直しの回を動かすプロセスの入り口（baseline-rounds.ts がサンドボックスの中で起動する。docs/decisions.md「#383」）。
 * 引数は依頼のファイルと結果のファイル
 */
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { caseEnv, type RoundsRequest, runRounds } from "./baseline.ts";
import type { RoundsReport } from "./baseline-rounds.ts";
import { searchProgramsInPathOnly } from "./git.ts";
import { unroutedPackets } from "./unrouted.ts";

searchProgramsInPathOnly();

const [requestFile = "", resultFile = ""] = process.argv.slice(2);
const request = JSON.parse(readFileSync(requestFile, "utf8")) as Omit<RoundsRequest, "env">;
const before = unroutedPackets();
const result = await runRounds({ ...request, env: caseEnv() });
const after = unroutedPackets();
const report: RoundsReport = {
  rounds: result.ok
    ? { ok: true, value: result.value.map((round) => [...round]) }
    : { ok: false, reason: result.reason },
  unrouted: before === null || after === null ? null : after - before,
};
rmSync(resultFile, { force: true });
writeFileSync(resultFile, JSON.stringify(report));
