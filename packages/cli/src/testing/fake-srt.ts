/**
 * ビルドした CLI の写しの隣に、偽の sandbox-runtime（srt）のパッケージを置く（docs/decisions.md「#382」「#407」）。
 *
 * 偽の srt はコマンドを包まずに返し、止めた操作を 1 件も記録しない。OS の記録が欠けた場面を、いつも同じ形で起こせる。
 * macOS の settle が待つ印だけは、印のコマンドが本当に動いた（印のファイルができた）ときに届ける
 */
import assert from "node:assert/strict";
import { cpSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { SRT_PACKAGE } from "../sandbox.ts";
import { cliEntry } from "./cli-run.ts";
import { workDir } from "./merge-e2e-fixture.ts";

const fakeSrt = (broken: boolean): string => `
import { existsSync } from "node:fs";
let listener = () => {};
let violations = [];
let mark = null;
export const SandboxManager = {
  initialize: async () => {},
  isSupportedPlatform: () => true,
  checkDependencies: () => ({ warnings: [], errors: [] }),
  wrapWithSandbox: async (command, _shell, _config, _signal, options) => {
    if (${broken}) throw new Error("偽の srt は形が違う");
    if (options?.commandText === "okloom-sandbox-mark") {
      mark = { id: options.commandId, path: command.replace(/^: > /, "").replaceAll("'", "") };
    }
    return command;
  },
  registerCommandNetworkLists: () => {},
  unregisterCommandNetworkLists: () => {},
  getSandboxViolationStore: () => ({
    getViolationsForCommand: (id) => violations.filter((v) => v.encodedCommand === id),
    subscribe: (next) => { listener = next; return () => {}; },
  }),
  getConfig: () => undefined,
  updateConfig: () => {},
  cleanupAfterCommand: () => {
    if (mark === null || !existsSync(mark.path)) return;
    violations = [...violations, { line: "deny file-write-create /mark", encodedCommand: mark.id }];
    mark = null;
    listener(violations);
  },
  reset: async () => {},
};
`;

/** CLI の写しと偽の srt を置き、写しの入り口を返す。broken なら、srt は使い始めるところで例外になる */
export function cliWithFakeSrt(name: string, version: string, broken = false): string {
  assert.ok(
    existsSync(cliEntry),
    `${cliEntry} がありません。先に npm run build を実行してください`,
  );
  const cli = join(workDir, `${name}-cli`);
  const source = dirname(dirname(cliEntry));
  for (const part of ["dist", "packs", "package.json"]) {
    cpSync(join(source, part), join(cli, part), { recursive: true });
  }
  const srt = join(cli, "node_modules", ...SRT_PACKAGE.split("/"));
  mkdirSync(srt, { recursive: true });
  writeFileSync(
    join(srt, "package.json"),
    JSON.stringify({ name: SRT_PACKAGE, version, type: "module", main: "index.js" }),
  );
  writeFileSync(join(srt, "index.js"), fakeSrt(broken));
  return join(cli, "dist", "okloom.js");
}
