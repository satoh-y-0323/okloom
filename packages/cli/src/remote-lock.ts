/**
 * 別々の clone・別々のマシンの `okloom run` どうしが共有する印（docs/architecture.md「チームで使う」。
 * docs/decisions.md「#334」）。Issue の取り込み（`claims/issue-<番号>`）と自動マージの順番（`merge-lock`）に使う。
 *
 * - origin があるとき：origin に、ブランチではない git の参照 `refs/okloom/<名前>` を「なければ作る」push
 *   （`--force-with-lease=<参照>:`。期待する値が空なので、参照がもうあれば git サーバーが断る）で作る。サーバーが
 *   1 つだけを成功させるので、同時に取りに行っても 1 つの実行だけが取れる。中身は、空の木を指す親のないコミットで、
 *   本文に持ち主（実行 ID・取った時刻・起動した人）を JSON で書く。放すときは、自分のコミットを指しているときだけ消す
 *   （`--force-with-lease=<参照>:<自分のコミット>`）。ブランチではないので CI を起動せず、ブランチの一覧にも出ない
 * - お試しモード（origin なし）：git の共通ディレクトリの下の `okloom/locks/<名前>` を排他で作る
 *
 * push の返事が失われて失敗で返ることもあるので、失敗したら origin の参照を読み、いま作ったコミットを指していれば取れたと
 * 扱う。コミットの本文には乱数を入れ、ほかの印と同じコミットにならないようにする（docs/decisions.md「#468」）
 *
 * 別のマシンの実行がまだ動いているかは確かめられないので、止まった実行の印は自動では消さない。持ち主を示し、人が
 * `okloom retry --force`（取り込みの印）か `okloom clean --merge-lock`（マージの順番の印）で消す。
 * 公開のリポジトリでは参照は誰でも読めるので、持ち主にはホスト名などの手元の情報を書かない
 */

import { randomBytes } from "node:crypto";
import { readFileSync, unlinkSync } from "node:fs";
import { dirname, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { type Clock, systemClock } from "./clock.ts";
import { mkdirPrivate } from "./private-dir.ts";
import { createLockFile } from "./safe-write.ts";
import {
  captureConnection,
  pushWithConnection,
  runGit,
  WorktreeChangedError,
} from "./worktree-guard.ts";

const REMOTE = "origin";
/** origin の参照の名前空間 */
export const REMOTE_LOCK_NAMESPACE = "refs/okloom/";
/** 自動マージの順番の印の名前 */
export const MERGE_LOCK_NAME = "merge-lock";

/** Issue の取り込みの印の名前 */
export function claimLockName(issueNumber: number): string {
  return `claims/issue-${issueNumber}`;
}

/** 印の持ち主 */
export type LockOwner = {
  /** 印を取った実行の ID */
  readonly runId: string;
  /** 取った時刻（ISO 8601） */
  readonly takenAt: string;
  /** 起動した人（置き場所のログイン名。お試しモードは local）。わからなければ null */
  readonly by: string | null;
};

/** 印を読み書きできなかった（origin が参照の作成を断った・git が動かない） */
export class LockError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "LockError";
  }
}

/** origin が印の参照の作成を断った。ほかの Issue の印でも同じになる */
export class LockRefusedError extends LockError {
  constructor(message: string) {
    super(message);
    this.name = "LockRefusedError";
  }
}

export type TakeResult =
  | { readonly kind: "taken"; release(): Promise<void> }
  /** ほかの実行が持っている。持ち主を読めなければ null */
  | { readonly kind: "held"; readonly owner: LockOwner | null };

export type LockStore = {
  readonly kind: "origin" | "local";
  /** 印の置き場所の表示（origin の参照か、手元のファイル） */
  where(name: string): string;
  /** 印を取る。もうあれば、持ち主を返す */
  tryTake(name: string, owner: LockOwner): TakeResult;
  /** いまの印の持ち主。印がなければ undefined、持ち主を読めなければ null */
  holder(name: string): LockOwner | null | undefined;
  /**
   * 印を持ち主にかかわらず消す（人が止まった実行の印を片付ける）。消したら true、もうないか、ほかの実行の印に変わって
   * いれば false。shown（人に示した持ち主）を渡すと、持ち主がそれと違うものを、ほかの実行の印とみなす。消せなければ
   * LockError
   */
  remove(name: string, shown?: LockOwner | null): boolean;
};

type Warn = (message: string) => void;
const toStderr: Warn = (message) => {
  process.stderr.write(`okloom: ${message}\n`);
};

/** 自分の印を外すのを試す回数の上限と、その間隔 */
export const RELEASE_TRIES = 3;
export const RELEASE_RETRY_MS = 1_000;

/** 残った印を人が外すコマンド。お試しモードの Issue は origin の Issue と番号が重なるので、--local で分ける */
export function cleanLockCommand(name: string, kind: LockStore["kind"]): string {
  if (name === MERGE_LOCK_NAME) return "okloom clean --merge-lock";
  return `okloom clean --claim ${name.split("-").at(-1)}${kind === "local" ? " --local" : ""}`;
}

const sameOwner = (a: LockOwner | null | undefined, b: LockOwner | null): boolean =>
  isDeepStrictEqual(a, b);

function parseOwner(text: string): LockOwner | null {
  try {
    const value = JSON.parse(text) as Partial<LockOwner>;
    if (typeof value.runId !== "string" || typeof value.takenAt !== "string") return null;
    return {
      runId: value.runId,
      takenAt: value.takenAt,
      by: typeof value.by === "string" ? value.by : null,
    };
  } catch {
    return null;
  }
}

/** 持ち主の表示（「実行 ID … ・… が … に取った」） */
export function formatOwner(owner: LockOwner | null): string {
  if (owner === null) return "持ち主は読めません";
  return `実行 ID ${owner.runId}${owner.by === null ? "" : `・${owner.by}`}・${owner.takenAt} に取った`;
}

type Git = (
  args: readonly string[],
  options?: { readonly input?: string; readonly env?: NodeJS.ProcessEnv },
) => { readonly status: number | null; readonly stdout: string; readonly stderr: string };

function gitIn(cwd: string, baseEnv: NodeJS.ProcessEnv): Git {
  return (args, options = {}) => {
    const result = runGit(args, {
      cwd,
      input: options.input ?? "",
      env: { ...baseEnv, ...options.env },
    });
    if (result.error !== undefined) {
      throw new LockError(`git ${args.join(" ")} を起動できません: ${result.error.message}`);
    }
    return { status: result.status, stdout: result.stdout, stderr: result.stderr };
  };
}

/** 印の参照を作るコミットの作者。利用者の git の設定がなくても作れるよう、決まった名前にする */
const LOCK_AUTHOR: NodeJS.ProcessEnv = {
  GIT_AUTHOR_NAME: "okloom",
  GIT_AUTHOR_EMAIL: "okloom@users.noreply.invalid",
  GIT_COMMITTER_NAME: "okloom",
  GIT_COMMITTER_EMAIL: "okloom@users.noreply.invalid",
};

/**
 * origin の参照を印にする（repoRoot は利用者の clone）。放すときに clone の git の設定が変わっていて git を動かせなければ、
 * 取ったときに控えた接続の設定だけで外す（docs/decisions.md「#446」）。それでも外せなければ、warn に人が外すコマンドを渡す
 */
export function originLocks(
  repoRoot: string,
  env: NodeJS.ProcessEnv = process.env,
  warn: Warn = toStderr,
  clock: Clock = systemClock,
): LockStore {
  const git = gitIn(repoRoot, env);
  const must = (args: readonly string[], input?: string, extraEnv?: NodeJS.ProcessEnv): string => {
    const result = git(args, {
      ...(input === undefined ? {} : { input }),
      ...(extraEnv === undefined ? {} : { env: extraEnv }),
    });
    if (result.status !== 0) {
      throw new LockError(`git ${args.join(" ")} が失敗しました: ${result.stderr.trim()}`);
    }
    return result.stdout.trim();
  };
  const refOf = (name: string): string => `${REMOTE_LOCK_NAMESPACE}${name}`;
  /** origin の参照が指すコミット。なければ null */
  const remoteOid = (name: string): string | null => {
    const out = must(["ls-remote", REMOTE, refOf(name)]);
    const line = out.split("\n").find((l) => l.endsWith(`\t${refOf(name)}`));
    return line === undefined ? null : (line.split("\t")[0] ?? null);
  };
  const ownerOf = (name: string, oid: string): LockOwner | null => {
    // 持ち主はコミットの本文にある。手元になければ取ってくる（参照は作らない）
    if (git(["cat-file", "-e", `${oid}^{commit}`]).status !== 0) {
      const fetched = git([
        "fetch",
        "--quiet",
        "--no-tags",
        "--no-write-fetch-head",
        REMOTE,
        refOf(name),
      ]);
      if (fetched.status !== 0) return null;
    }
    const body = git(["log", "-1", "--format=%B", oid]);
    return body.status === 0 ? parseOwner(body.stdout.trim()) : null;
  };
  const holder = (name: string): LockOwner | null | undefined => {
    const oid = remoteOid(name);
    return oid === null ? undefined : ownerOf(name, oid);
  };
  /** push する。起動できなかったときも、失敗の理由を返す（git の設定が変わっていれば投げる） */
  const push = (args: readonly string[]): { readonly ok: boolean; readonly error: string } => {
    try {
      const result = git(["push", "--quiet", "--no-verify", ...args]);
      return { ok: result.status === 0, error: result.stderr.trim() };
    } catch (error) {
      if (!(error instanceof LockError)) throw error;
      return { ok: false, error: error.message };
    }
  };
  /** 自分のコミットを指しているときだけ消す。origin から消えたか、ほかの印に変わっていれば true */
  const dropOwn = (name: string, commit: string): boolean => {
    const ref = refOf(name);
    if (push([`--force-with-lease=${ref}:${commit}`, REMOTE, `:${ref}`]).ok) return true;
    try {
      return remoteOid(name) !== commit;
    } catch (error) {
      if (!(error instanceof LockError)) throw error;
      return false;
    }
  };
  return {
    kind: "origin",
    where: (name) => `${REMOTE} の ${refOf(name)}`,
    holder,
    tryTake(name, owner) {
      const tree = must(["mktree"], "");
      const body = JSON.stringify({ ...owner, nonce: randomBytes(16).toString("hex") });
      const commit = must(["commit-tree", tree, "-m", body], undefined, LOCK_AUTHOR);
      const ref = refOf(name);
      const connection = captureConnection(repoRoot);
      const taken: TakeResult = {
        kind: "taken",
        release: async () => {
          // 消せなくても実行は止めない（残った印は人が消す）
          try {
            for (let attempt = 1; ; attempt++) {
              if (dropOwn(name, commit)) return;
              if (attempt === RELEASE_TRIES) break;
              await clock.sleep(RELEASE_RETRY_MS);
            }
          } catch (error) {
            if (!(error instanceof WorktreeChangedError)) throw error;
            const target = [`--force-with-lease=${ref}:${commit}`, REMOTE, `:${ref}`];
            if (connection !== null && (await pushWithConnection(connection, target, env, commit)))
              return;
            warn(
              `${REMOTE} の ${ref} の印を外せませんでした。git の設定を確かめてから、${cleanLockCommand(name, "origin")} で外してください`,
            );
            return;
          }
          warn(
            `${REMOTE} の ${ref} の印を外せませんでした。origin につながることを確かめてから、${cleanLockCommand(name, "origin")} で外してください`,
          );
        },
      };
      // 参照が消えた直後に読むと「断られたのに無い」になるので、そのときは取り直す。
      // 2 回続けて「無いのに作れない」なら、origin が参照の作成を断っている
      let refused = "";
      for (let attempt = 0; attempt < 2; attempt++) {
        const pushed = push([`--force-with-lease=${ref}:`, REMOTE, `${commit}:${ref}`]);
        if (pushed.ok) return taken;
        let oid: string | null;
        try {
          oid = remoteOid(name);
        } catch (error) {
          if (!(error instanceof LockError)) throw error;
          // 取れたかを確かめられないので、取れていないことにする。作れていたら残るので、消してみる
          if (!dropOwn(name, commit)) {
            warn(
              `${REMOTE} に ${ref} の印が残ったかを確かめられませんでした。origin につながることを確かめてから、残っていれば ${cleanLockCommand(name, "origin")} で外してください`,
            );
          }
          throw error;
        }
        // 返事だけが失われて、印はできていた
        if (oid === commit) return taken;
        if (oid !== null) return { kind: "held", owner: ownerOf(name, oid) };
        refused = pushed.error;
      }
      throw new LockRefusedError(
        `${REMOTE} に ${ref} を作れませんでした（チームで使う印。リポジトリの権限かルールセットが参照の作成を断っていないかを確かめてください）: ${refused}`,
      );
    },
    remove(name, shown) {
      const oid = remoteOid(name);
      if (oid === null) return false;
      if (shown !== undefined && !sameOwner(ownerOf(name, oid), shown)) return false;
      const ref = refOf(name);
      const pushed = push([`--force-with-lease=${ref}:${oid}`, REMOTE, `:${ref}`]);
      if (pushed.ok) return true;
      // 返事だけが失われて消えていることも、その間にほかの実行が取り直していることもある
      const now = remoteOid(name);
      if (now !== oid) return now === null;
      throw new LockError(`${REMOTE} の ${ref} を消せませんでした: ${pushed.error}`);
    },
  };
}

/** お試しモード：git の共通ディレクトリの下のファイルを印にする */
export function localLocks(
  repoRoot: string,
  warn: Warn = toStderr,
  clock: Clock = systemClock,
): LockStore {
  const common = runGit(["rev-parse", "--path-format=absolute", "--git-common-dir"], {
    cwd: repoRoot,
  });
  if (common.status !== 0) {
    throw new LockError(`git の共通ディレクトリを決められません: ${common.stderr.trim()}`);
  }
  const dir = join(common.stdout.trim(), "okloom", "locks");
  const pathOf = (name: string): string => join(dir, ...name.split("/"));
  const read = (name: string): string | null => {
    try {
      return readFileSync(pathOf(name), "utf8");
    } catch {
      return null;
    }
  };
  return {
    kind: "local",
    where: pathOf,
    holder: (name) => {
      const content = read(name);
      return content === null ? undefined : parseOwner(content);
    },
    tryTake(name, owner) {
      const path = pathOf(name);
      mkdirPrivate(dirname(path));
      const content = JSON.stringify({ ...owner, nonce: randomBytes(16).toString("hex") });
      try {
        createLockFile(path, content);
      } catch (error) {
        // Windows では、消している途中のファイルを作ろうとすると EPERM になる
        const code = (error as NodeJS.ErrnoException).code;
        if (code !== "EEXIST" && code !== "EPERM") throw error;
        const held = read(name);
        return { kind: "held", owner: held === null ? null : parseOwner(held) };
      }
      return {
        kind: "taken",
        release: async () => {
          if (await releaseFile(path, content, clock)) return;
          warn(
            `${path} の印を外せませんでした。${cleanLockCommand(name, "local")} で外してください`,
          );
        },
      };
    },
    remove(name, shown) {
      const content = read(name);
      if (content === null) return false;
      if (shown !== undefined && !sameOwner(parseOwner(content), shown)) return false;
      if (unlinked(pathOf(name))) return true;
      throw new LockError(`${pathOf(name)} を消せませんでした`);
    },
  };
}

/** ファイルを消す。もうなければ、消せたことにする */
function unlinked(path: string): boolean {
  try {
    unlinkSync(path);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT";
  }
}

/**
 * 自分が作った印のファイルを外す。中身が自分のもの（content）と確かめたときだけ消し、読めないか消せなければ、間を空けて
 * 合計 3 回まで試す。もうないか、ほかの実行の印に変わっていれば、外れている。外せなければ false
 */
export async function releaseFile(path: string, content: string, clock: Clock): Promise<boolean> {
  for (let attempt = 1; ; attempt++) {
    try {
      if (readFileSync(path, "utf8") !== content || unlinked(path)) return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return true;
    }
    if (attempt === RELEASE_TRIES) return false;
    await clock.sleep(RELEASE_RETRY_MS);
  }
}

/** 待って取った印 */
export type WaitedLock = { readonly waitedMs: number; release(): Promise<void> };

/**
 * 印を取れるまで待つ（自動マージの順番）。印が消えたかを状態（origin の参照）で見直し、timeoutMs は止まったときに
 * 抜け出すための安全の上限としてだけ使う。過ぎたら null
 */
export async function waitForLock(
  store: LockStore,
  name: string,
  owner: LockOwner,
  timing: { readonly pollMs: number; readonly timeoutMs: number },
  onWait: (owner: LockOwner | null) => void = () => {},
  clock: Clock = systemClock,
): Promise<WaitedLock | null> {
  const started = clock.now();
  let told = false;
  for (;;) {
    const result = store.tryTake(name, owner);
    if (result.kind === "taken") {
      return { waitedMs: clock.now() - started, release: result.release };
    }
    if (!told) {
      onWait(result.owner);
      told = true;
    }
    if (clock.now() - started >= timing.timeoutMs) return null;
    await clock.sleep(timing.pollMs);
  }
}
