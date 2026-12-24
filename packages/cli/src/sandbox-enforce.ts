/**
 * `okloom init --commands --run` で、設定の案のコマンドを enforce のサンドボックスで 1 回動かし、全部通ったプロジェクトの
 * 案にだけ `modes.sandbox: "enforce"` を入れる（docs/decisions.md「#420」）。
 *
 * `okloom run` と同じになるよう、一時ディレクトリでなく Okloom のホームの下に新しく取り出した worktree で、作業役の起動の
 * 前の setup → 検証ゲートの setup・check・E2E の順に、同じキャッシュの範囲で動かす。通る・落ちるの判定（readiness.ts）は変えない。
 */
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import {
  CONFIG_FILE,
  DEFAULT_SANDBOX,
  MODES,
  type Mode,
  type OkloomConfig,
  type SandboxSettings,
} from "./config.ts";
import { type LockReader, type LockRecord, lockNotes } from "./lock-hosts.ts";
import {
  type DraftConfig,
  type Executor,
  type Outcome,
  outcomeOf,
  type ProjectReport,
  verdictLabel,
} from "./readiness.ts";
import { withRealPath } from "./real-path.ts";
import {
  deniedPlaces,
  type openSandbox,
  SANDBOX_CWD_WRITABLE,
  type SandboxScope,
  srtVersionProblem,
} from "./sandbox.ts";
import { loadPacks } from "./stack-pack.ts";
import { worktreeGit } from "./worktree-guard.ts";

/** 動かした段。base-setup は作業役の起動の前の setup、setup は検証ゲートの setup */
export type EnforceStage = "base-setup" | "setup" | "check" | "e2e";

export type EnforceCommand = {
  readonly stage: EnforceStage;
  readonly command: string;
  readonly outcome: Outcome;
  readonly durationMs: number;
  /** 設定の sandbox.outside の段なので、サンドボックスの外で動かした。中で動かしたら書かない */
  readonly outside?: true;
  /** 落ちた原因の心当たりと直し方。心当たりがなければ、分からないことと確かめ方。通ったら null */
  readonly note: string | null;
  /**
   * 通ったが、書き込みを止めた家のディレクトリの中の置き場所。この機械にあるもので足りただけなら、依存を変えると落ちうる。
   * なければ書かない
   */
  readonly blockedPlaces?: readonly string[];
};

/** 1 つのプロジェクトの、enforce で確かめた記録（readiness.json の projects[].sandboxEnforce） */
export type SandboxEnforceCheck = {
  /**
   * passed：この機械で 1 回、全部が中で通った。failed：通らないコマンドがある。unverified：確かめられなかったか、
   * 確かめていないものが残る（reasons に理由）
   */
  readonly status: "passed" | "failed" | "unverified";
  readonly platform: string;
  /** 使おうとした srt の版。srt を使えなければ null */
  readonly srt: string | null;
  readonly commands: readonly EnforceCommand[];
  /** 案に入れなかった理由。passed なら空 */
  readonly reasons: readonly string[];
  /** 人がプロジェクトの設定に書いていた modes.sandbox（案でも変えない）。書いていなければ null */
  readonly written: Mode | null;
  /** lock ファイルの取得先から決めたこと（#421）。`okloom run` でも同じになる。なければ書かない */
  readonly lock?: LockRecord;
};

/** 通ったことの限界。通ったと書くところに必ず添える */
export const ENFORCE_LIMITS =
  "確かめたのは、この OS と srt の版で 1 回通ったことだけ。ほかの機械・ほかの OS・作業役と評価役が自分で動かすコマンドは確かめていない";

const isMode = (value: unknown): value is Mode => (MODES as readonly unknown[]).includes(value);

/** 人が `.okloom/config.json` に書いた modes.sandbox。書いていなければ（既定値に任せていれば）null */
export function writtenSandboxMode(projectAbs: string): Mode | null {
  const path = join(projectAbs, ...CONFIG_FILE.split("/"));
  if (!existsSync(path)) return null;
  try {
    const mode = JSON.parse(readFileSync(path, "utf8"))?.modes?.sandbox;
    return isMode(mode) ? mode : null;
  } catch {
    return null;
  }
}

/** 案に入れるには足りない、動かす前から分かる理由 */
function missingInDraft(config: DraftConfig, settings: SandboxSettings): string[] {
  const reasons: string[] = [];
  if (config.check.commands.length === 0) reasons.push("確かめる check のコマンドが案にない");
  if (config.e2e.commands.length === 0) reasons.push("確かめる E2E のコマンドが案にない");
  if (settings.outside.length > 0) {
    reasons.push(
      `設定の sandbox.outside の段（${settings.outside.join("・")}）はサンドボックスの外で動くので、確かめたことにならない`,
    );
  }
  const platforms = Object.keys(config.e2e.platforms ?? {});
  if (platforms.length > 0) {
    reasons.push(
      `スマホの OS ごとの E2E（${platforms.join("・")}）はいつもサンドボックスの外で動くので、確かめたことにならない`,
    );
  }
  return reasons;
}

/** 報告に残す文から、この機械だけのパスを消す */
function withoutLocalPaths(text: string, scratch: string): string {
  let result = text;
  for (const path of withRealPath(scratch)) result = result.replaceAll(path, "<一時的な場所>");
  for (const path of withRealPath(homedir())) result = result.replaceAll(path, "~");
  return result;
}

/** 案のコマンドを enforce で 1 回ずつ動かして確かめる。srt は 1 つのモードだけなので、observe を閉じてから呼ぶ */
export async function checkEnforce(options: {
  readonly open: typeof openSandbox;
  /** 設定の案。observe で見つけた接続先を足したもの */
  readonly config: DraftConfig;
  readonly written: Mode | null;
  readonly worktreeDir: string;
  /** worktree を入れたディレクトリ（報告の文から消すため） */
  readonly scratch: string;
  readonly projectAbs: string;
  /** lock ファイルを読む口。`okloom run` と同じく、コミットの中身を読む（#421） */
  readonly readLock: LockReader;
  readonly execute: Executor;
  readonly timeoutMs: number;
  readonly say: (text: string) => void;
}): Promise<SandboxEnforceCheck> {
  const { config, written, worktreeDir, projectAbs, execute, timeoutMs, say } = options;
  const settings: SandboxSettings = { ...DEFAULT_SANDBOX, ...config.sandbox };
  const reasons = missingInDraft(config, settings);
  const commands: EnforceCommand[] = [];
  let lock: LockRecord | undefined;
  const result = (
    status: SandboxEnforceCheck["status"],
    srt: string | null,
  ): SandboxEnforceCheck => ({
    status,
    platform: process.platform,
    srt,
    commands,
    reasons: reasons.map((reason) => withoutLocalPaths(reason, options.scratch)),
    written,
    ...(lock === undefined ? {} : { lock }),
  });
  if (config.check.commands.length === 0 || config.e2e.commands.length === 0) {
    return result("unverified", null);
  }
  const common = spawnSync("git", worktreeGit(["rev-parse", "--git-common-dir"], worktreeDir), {
    cwd: worktreeDir,
    encoding: "utf8",
    windowsHide: true,
  });
  if (common.status !== 0) {
    reasons.push(`git の共通ディレクトリがわからない（${common.stderr.trim()}）`);
    return result("unverified", null);
  }
  const session = await options.open({
    mode: "enforce",
    settings,
    worktreeDir,
    projectAbs,
    gitCommonDir: resolve(worktreeDir, common.stdout.trim()),
    packs: loadPacks(),
    readLock: options.readLock,
    env: process.env,
  });
  const srt = session.record().srt?.version ?? null;
  lock = session.record().lock;
  let stopped = false;
  /** 1 つのコマンドを動かす。通ったかを返す */
  const once = async (
    scope: SandboxScope,
    stage: EnforceStage,
    command: string,
  ): Promise<boolean> => {
    const wrapper = scope.wrapper(stage === "base-setup" ? "setup" : stage, projectAbs);
    say(`  ${stage}（enforce） ${command} …\n`);
    const log = join(options.scratch, "logs", `enforce-${commands.length + 1}.log`);
    let attempt: Awaited<ReturnType<Executor>>;
    try {
      attempt = await execute(command, projectAbs, timeoutMs, wrapper ?? undefined, log);
    } catch (error) {
      stopped = true;
      reasons.push(
        `サンドボックスで包めない（${command}）: ${error instanceof Error ? error.message : String(error)}`,
      );
      return false;
    }
    const outcome = outcomeOf(attempt);
    const outside = wrapper?.inside !== true;
    const note =
      outcome === "pass" || outside ? null : ((await scope.failureNote(log))?.text ?? null);
    commands.push({
      stage,
      command,
      outcome,
      durationMs: attempt.durationMs,
      ...(outside ? { outside: true as const } : {}),
      note: note === null ? null : withoutLocalPaths(note, options.scratch),
    });
    say(`    ${verdictLabel(outcome)}（${(attempt.durationMs / 1000).toFixed(1)} 秒）\n`);
    return outcome === "pass";
  };
  const setups = async (scope: SandboxScope, stage: "base-setup" | "setup"): Promise<boolean> => {
    for (const command of config.setup) if (!(await once(scope, stage, command))) return false;
    return true;
  };
  try {
    if (session.status !== "active") {
      reasons.push(session.record().reason ?? "サンドボックスが効かない（理由の記録なし）");
      return result("unverified", srt);
    }
    const base = session.scope("base-setup");
    let ready: boolean;
    try {
      ready = await setups(base, "base-setup");
    } finally {
      base.release();
    }
    if (ready) {
      const group = session.scope("group");
      try {
        if (await setups(group, "setup")) {
          // 落ちてもほかを続けて、直すところを一度に示す
          for (const command of config.check.commands)
            if (!stopped) await once(group, "check", command);
          for (const command of config.e2e.commands)
            if (!stopped) await once(group, "e2e", command);
        }
      } finally {
        group.release();
      }
    }
    await session.settle();
    const record = session.record();
    if (record.commands.length === commands.length) {
      for (const [index, command] of commands.entries()) {
        const places = deniedPlaces(record.commands[index]?.denied ?? []);
        if (command.outcome === "pass" && places.length > 0)
          commands[index] = { ...command, blockedPlaces: places };
      }
    }
    const version = srtVersionProblem(record.srt);
    if (version !== null) reasons.push(version);
    if (record.cwdWritable === true) reasons.push(SANDBOX_CWD_WRITABLE);
    const failed = commands.filter((c) => c.outcome !== "pass");
    if (failed.length > 0) {
      reasons.push(
        `enforce のサンドボックスで通らないコマンドがある（${[...new Set(failed.map((c) => c.command))].join("、")}）`,
      );
      return result("failed", srt);
    }
    return result(reasons.length === 0 ? "passed" : "unverified", srt);
  } catch (error) {
    // キャッシュの置き場所を片付けられないなど。init は落とさず、確かめられなかったことにする
    reasons.push(error instanceof Error ? error.message : String(error));
    return result("unverified", srt);
  } finally {
    await session.close();
  }
}

/** 効かない環境で、動かさずに残す記録 */
export function unverifiedEnforce(reason: string, written: Mode | null): SandboxEnforceCheck {
  return {
    status: "unverified",
    platform: process.platform,
    srt: null,
    commands: [],
    reasons: [reason],
    written,
  };
}

/** 確かめた結果を報告に足す。人が modes.sandbox を書いていればその値のまま、書いていなければ全部通ったときだけ案に入れる */
export function withEnforceCheck(report: ProjectReport, check: SandboxEnforceCheck): ProjectReport {
  const mode = check.written ?? (check.status === "passed" ? "enforce" : null);
  return {
    ...report,
    sandboxEnforce: check,
    ...(mode === null ? {} : { config: { ...report.config, modes: { sandbox: mode } } }),
  };
}

/** 確かめた後に、確かめていないコマンド（`okloom baseline`）を案に足したとき。Okloom が入れた enforce は案から外す */
export function withUncheckedCommand(report: ProjectReport, command: string): ProjectReport {
  const check = report.sandboxEnforce;
  if (check === undefined || check.status !== "passed") return report;
  const { modes, ...config } = report.config;
  return {
    ...report,
    sandboxEnforce: {
      ...check,
      status: "unverified",
      reasons: [
        `確かめた後に check に足した ${command} を、enforce で確かめていない。記録をコミットしてから okloom init --commands --run をかけ直すと確かめる`,
      ],
    },
    config: check.written === null || modes === undefined ? config : { ...config, modes },
  };
}

const STAGE_LABELS: Readonly<Record<EnforceStage, string>> = {
  "base-setup": "作業役の前の setup",
  setup: "検証ゲートの setup",
  check: "check",
  e2e: "E2E",
};

/** 確かめた結果の行（端末と PR の本文で同じ。字下げは呼ぶ側が付ける） */
export function enforceLines(check: SandboxEnforceCheck): string[] {
  const machine = `${check.platform}${check.srt === null ? "" : `、srt ${check.srt}`}`;
  const status = {
    passed: `- 案のコマンドは、この機械（${machine}）の enforce で 1 回、すべて通った`,
    failed: `- この機械（${machine}）の enforce で、通らないコマンドがある`,
    unverified: `- enforce で動くかは未確認（${machine}）`,
  }[check.status];
  const lines = [status];
  lines.push(
    ...check.commands.map(
      (c) =>
        `  - ${STAGE_LABELS[c.stage]}：${verdictLabel(c.outcome)} \`${c.command}\`${c.outside === true ? "（サンドボックスの外）" : ""}${c.note === null ? "" : `。${c.note}`}`,
    ),
  );
  const blocked = [...new Set(check.commands.flatMap((c) => c.blockedPlaces ?? []))];
  if (blocked.length > 0) {
    lines.push(
      `- 通ったが、家のディレクトリへの書き込みを止めた（${blocked.map((p) => `\`${p}\``).join("、")}）。この機械にあるキャッシュで足りただけなら、依存を変えたときに落ちる。依存の道具の置き場所なら、それを決める環境変数の名前を \`sandbox.cacheEnv\` に足す`,
    );
  }
  lines.push(...lockNotes(check.lock).map((note) => `- ${note}`));
  if (check.written !== null) {
    lines.push(
      `- 設定に人が書いた \`modes.sandbox\`（\`${check.written}\`）は、案でも変えていない`,
    );
  } else if (check.status === "passed") {
    lines.push('- 設定の案に `modes.sandbox: "enforce"` を入れた');
  } else {
    lines.push("- 設定の案に `modes.sandbox` を入れていない（既定の `off` のまま）");
  }
  if (check.reasons.length > 0) {
    lines.push("- 確かめたことにならない理由：", ...check.reasons.map((reason) => `  - ${reason}`));
  }
  if (check.status === "failed") {
    lines.push(
      "- 直したら、`okloom init --commands --run` をかけ直すと確かめ直す。直せない段を `sandbox.outside` に書くと外で動くが、その実行は毎回人に回る（案には入れない）",
    );
  }
  if (check.status === "passed") lines.push(`- ${ENFORCE_LIMITS}`);
  return lines;
}

/** enforce の設定で動かすとき、報告で確かめた OS がこの機械と違えば、その注意。違わなければ null（モードは変えない） */
export function enforceMachineNotice(
  report: Pick<ProjectReport, "sandboxEnforce"> | undefined,
  config: Pick<OkloomConfig, "modes">,
  platform: NodeJS.Platform = process.platform,
): string | null {
  const check = report?.sandboxEnforce;
  if (config.modes.sandbox !== "enforce" || check === undefined) return null;
  if (check.commands.length === 0 || check.platform === platform) return null;
  return `サンドボックスの enforce を確かめた機械の OS は ${check.platform} で、この機械（${platform}）では確かめていない。中で動かないコマンドがあるかもしれない。この機械で okloom init --commands --run をかけると確かめられる`;
}
