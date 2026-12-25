/**
 * 現在の動作の記録し直し（baseline.ts の rerecordCases）で入力を回数だけ動かすところを、サンドボックスの中のプロセスで
 * 行う（docs/decisions.md「#383」）。
 *
 * アプリのコマンドだけを包むと、Linux ではネットワークの名前空間が分かれるので、外の記録する側から中のサーバーに
 * 届かない。記録する側（サーバーの起動・リクエスト・作ったファイルの読み取り）ごと中で動かすと、CLI と Web を同じ形で
 * 包め、検証ゲートの `okloom baseline` が動く環境とも同じになる。
 *
 * ランナーが依頼（対象・入力・正規化の規則）をファイルに書き、入り口の baseline-rounds-child.ts を起動する。結果の
 * ファイルは中から書けるので、ランナーは形を確かめ、頼んだ入力の出力だけを使う。どの入力をどう記録に書くかは
 * ランナーの側で決める
 */
import { lstatSync, readFileSync } from "node:fs";
import { extname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  type CaseOutput,
  type RoundsRequest,
  type RoundsResult,
  runRounds,
  SERVER_START_ATTEMPTS,
  SERVER_START_TIMEOUT_MS,
} from "./baseline.ts";
import { executeCommand } from "./gate.ts";
import { systemFallbackEncoding } from "./output-encoding.ts";
import { makeDirInside, writeInside } from "./safe-write.ts";
import { quoteArgv, type SandboxSession } from "./sandbox.ts";

/** 依頼と結果のファイルの名前（出力先のディレクトリの中） */
export const ROUNDS_REQUEST_FILE = "request.json";
export const ROUNDS_RESULT_FILE = "result.json";
/** 結果を書くディレクトリ。サンドボックスの中からは、依頼とログの隣ではなくここだけに書ける */
const ROUNDS_RESULT_DIR = "result";
const ROUNDS_LOG_FILE = "rounds.log";
/** 記録する側の起動と片付けの分の余裕（ミリ秒）。時間の上限は、止まったときに抜け出すためだけに使う */
const ROUNDS_GRACE_MS = 120_000;
/** setTimeout に渡せる最大 */
const MAX_TIMEOUT_MS = 2 ** 31 - 1;

/** 中のプロセスが書く結果。unrouted は、経路がなくて届かなかった送信の数（数えられない・読めないときは null） */
export type RoundsReport = {
  readonly rounds:
    | { readonly ok: true; readonly value: readonly (readonly [string, CaseOutput])[][] }
    | { readonly ok: false; readonly reason: string };
  readonly unrouted: number | null;
};

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
const isText = (value: unknown): value is string => typeof value === "string";
const isTextOrNull = (value: unknown): value is string | null => value === null || isText(value);
const isIntOrNull = (value: unknown): value is number | null =>
  value === null || Number.isInteger(value);

function isContent(value: unknown): boolean {
  if (!isObject(value)) return false;
  return isText(value.text) || (isText(value.sha256) && Number.isInteger(value.size));
}

function isOutput(value: unknown, kind: CaseOutput["kind"]): value is CaseOutput {
  if (!isObject(value) || value.kind !== kind) return false;
  if (kind === "cli") {
    return (
      isIntOrNull(value.exitCode) &&
      typeof value.timedOut === "boolean" &&
      isText(value.stdout) &&
      isText(value.stderr) &&
      isObject(value.files) &&
      Object.values(value.files).every(isContent)
    );
  }
  return (
    Array.isArray(value.responses) &&
    value.responses.every(
      (r) =>
        isObject(r) &&
        isIntOrNull(r.status) &&
        isTextOrNull(r.contentType) &&
        isTextOrNull(r.location) &&
        isContent(r.body) &&
        isTextOrNull(r.error),
    )
  );
}

const BROKEN = "サンドボックスの中で記録した結果の形が違います";

/** 中のプロセスが書いた結果を、頼んだ回数と入力の結果として確かめる。違えば中身を載せずに理由を返す */
export function parseRoundsReport(
  value: unknown,
  request: RoundsRequest,
): { readonly rounds: RoundsResult; readonly unrouted: number | null } {
  const broken = { rounds: { ok: false as const, reason: BROKEN }, unrouted: null };
  if (!isObject(value) || !isObject(value.rounds)) return broken;
  const { unrouted, rounds } = value;
  if (unrouted !== null && !(Number.isInteger(unrouted) && (unrouted as number) >= 0))
    return broken;
  const count = unrouted as number | null;
  if (rounds.ok === false && isText(rounds.reason)) {
    return { rounds: { ok: false, reason: rounds.reason }, unrouted: count };
  }
  if (rounds.ok !== true || !Array.isArray(rounds.value)) return broken;
  if (rounds.value.length !== request.runs) return broken;
  const ids = request.cases.map((c) => c.id);
  const parsed: Map<string, CaseOutput>[] = [];
  for (const round of rounds.value) {
    if (!Array.isArray(round) || round.length !== ids.length) return broken;
    const outputs = new Map<string, CaseOutput>();
    for (const [i, entry] of round.entries()) {
      if (!Array.isArray(entry) || entry[0] !== ids[i]) return broken;
      const output: unknown = entry[1];
      if (!isOutput(output, request.target.kind)) return broken;
      outputs.set(entry[0] as string, output);
    }
    parsed.push(outputs);
  }
  return { rounds: { ok: true, value: parsed }, unrouted: count };
}

/** 記録する側を抜け出させる安全の上限。入力ごとの上限と、サーバーの起動の上限を足す */
export function roundsTimeoutMs(request: RoundsRequest): number {
  const steps = request.cases.reduce(
    (sum, c) => sum + (c.input.kind === "web" ? c.input.requests.length : 1),
    0,
  );
  const start = request.target.kind === "web" ? SERVER_START_TIMEOUT_MS * SERVER_START_ATTEMPTS : 0;
  return Math.min(
    request.runs * (steps * request.timeoutMs + start) + ROUNDS_GRACE_MS,
    MAX_TIMEOUT_MS,
  );
}

/** 入り口のファイル。ビルドした CLI では .js、テストでは .ts */
const childEntry = (): string =>
  fileURLToPath(
    new URL(
      `./baseline-rounds-child${extname(new URL(import.meta.url).pathname)}`,
      import.meta.url,
    ),
  );

/**
 * 記録し直しの回を、サンドボックスの check の段で動かす。off と効かない環境ではいままでどおりこのプロセスから動かし、
 * 設定の sandbox.outside に check があれば外で動かしたことを記録する（承認判定の規則 sandbox_outside で人に回る）
 */
export function sandboxedRounds(options: {
  readonly sandbox: SandboxSession;
  /** 依頼・結果・ログの置き場所。git の共通ディレクトリの下 */
  readonly outDir: string;
}): (request: RoundsRequest) => Promise<RoundsResult> {
  return async (request) => {
    const { sandbox, outDir } = options;
    const resultDir = join(outDir, ROUNDS_RESULT_DIR);
    const wrapper = sandbox.wrapper("check", request.projectAbs, {
      rerecord: true,
      writable: [resultDir],
    });
    if (wrapper === null) return runRounds(request);
    makeDirInside(outDir, ROUNDS_RESULT_DIR);
    const requestFile = join(outDir, ROUNDS_REQUEST_FILE);
    const resultFile = join(resultDir, ROUNDS_RESULT_FILE);
    const { env, ...body } = request;
    writeInside(outDir, ROUNDS_REQUEST_FILE, JSON.stringify(body));
    const exit = await executeCommand(
      quoteArgv([process.execPath, childEntry(), requestFile, resultFile]),
      request.projectAbs,
      env,
      roundsTimeoutMs(request),
      join(outDir, ROUNDS_LOG_FILE),
      systemFallbackEncoding(),
      { sandbox: wrapper },
    );
    if (exit.exitCode !== 0) {
      return {
        ok: false,
        reason: `サンドボックスの中で入力を動かすプロセスが${exit.timedOut ? "時間切れになりました" : `終了コード ${exit.exitCode ?? exit.signal ?? exit.spawnError} で終わりました`}（ログは実行記録の置き場所の ${ROUNDS_LOG_FILE}）`,
      };
    }
    let value: unknown;
    try {
      // 中のコマンドが書けるファイルなので、ふつうのファイルだけを読む（読み終わらないパイプなどを避ける）
      if (!lstatSync(resultFile).isFile()) return { ok: false, reason: BROKEN };
      value = JSON.parse(readFileSync(resultFile, "utf8"));
    } catch {
      return { ok: false, reason: BROKEN };
    }
    const report = parseRoundsReport(value, request);
    // 数えられるのは Linux の中だけ。そこで読めなかったら 0 とみなさず、確かめられなかったことを残す
    if (wrapper.inside && process.platform === "linux") sandbox.unrouted(report.unrouted);
    return report.rounds;
  };
}
