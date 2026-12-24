/**
 * `okloom init --commands --run` の報告の、enforce の確かめの結果と設定の案の `modes` を、テストを動かした環境（OS・srt・
 * okloom を動かした場所）から決まる期待値と比べる（docs/decisions.md「#420」）。入った・入らなかったのどちらでも通す
 * 確かめにしないよう、期待値は環境から先に決める。渡すプロジェクトは、サンドボックスの中でも全部通るものに限る。
 */
import assert from "node:assert/strict";
import { realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, relative } from "node:path";
import type { ProjectReport } from "../readiness.ts";
import {
  installedSrtVersion,
  SANDBOX_CWD_WRITABLE,
  SRT_VERSION,
  srtVersionProblem,
} from "../sandbox.ts";

function inTmp(dir: string): boolean {
  const path = relative(realpathSync.native(tmpdir()), realpathSync.native(dir));
  return !path.startsWith("..") && !isAbsolute(path);
}

/**
 * 期待どおりかを確かめ、設定の案の `modes` の期待値を返す（案に入らないなら undefined）。cwd は okloom を動かしたディレクトリ
 */
export function expectedDraftModes(
  project: ProjectReport,
  cwd: string,
  detail: string,
): { sandbox: "enforce" } | undefined {
  const check = project.sandboxEnforce;
  assert.ok(check !== undefined, detail);
  const version = installedSrtVersion();
  // srt があっても道具（bwrap など）が足りない手元の機械では効かない。CI の Linux と macOS は、srt があれば効くはず
  const usable =
    process.platform !== "win32" &&
    version !== null &&
    (process.env.CI !== undefined || project.sandbox !== undefined);
  assert.equal(project.sandbox !== undefined, usable, detail);
  if (!usable) {
    assert.equal(check.status, "unverified", detail);
    assert.deepEqual(check.commands, [], detail);
    assert.equal(check.reasons.length, 1, detail);
    return undefined;
  }
  assert.deepEqual(
    check.commands.filter((c) => c.outcome !== "pass"),
    [],
    detail,
  );
  // Linux の enforce は、書ける場所の中で動かすと確かめたことにならない。macOS にこの制限はない
  const reasons = [
    srtVersionProblem({ version, required: SRT_VERSION }),
    process.platform === "linux" && inTmp(cwd) ? SANDBOX_CWD_WRITABLE : null,
  ].filter((reason) => reason !== null);
  assert.deepEqual(check.reasons, reasons, detail);
  assert.equal(check.status, reasons.length === 0 ? "passed" : "unverified", detail);
  return reasons.length === 0 ? { sandbox: "enforce" } : undefined;
}
