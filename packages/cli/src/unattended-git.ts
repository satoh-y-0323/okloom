/**
 * 人のいないところで、ほかのリポジトリと通信する git を動かす（docs/decisions.md「#349」の 2a）。
 *
 * - 入力を求めない：端末・askpass・資格情報の補助の画面・ssh の問い合わせを止める。求められたら失敗にする
 * - 止まらない：通信が途切れたら git 自身が終わり（http.lowSpeed*）、それでも終わらなければ、安全の上限で子孫ごと止める。
 *   git だけを止めると、残った子孫が出力の口を持ち続けて待ちが終わらない
 * - 利用者の clone を使わない：渡された bare リポジトリだけで動かす。clone の `.git/config`（url.*・credential.*）・hook・
 *   参照には触れない。利用者全体の設定（~/.gitconfig）は、認証のために読む
 */
import { spawn } from "node:child_process";
import { basename } from "node:path";
import { killTree } from "./claude.ts";

/** git 1 回の安全の上限（ミリ秒） */
export const GIT_TIMEOUT_MS = 60_000;
/** git が終わった後、出力の口が閉じるのを待つ上限（残った子孫が持っているとき） */
const DRAIN_MS = 2_000;

/** ほかのリポジトリを指す・設定を差し込む、git の環境変数。hook の中や git の子で動いたときに受け継がない */
const REPOSITORY_ENV = [
  "GIT_DIR",
  "GIT_WORK_TREE",
  "GIT_INDEX_FILE",
  "GIT_COMMON_DIR",
  "GIT_OBJECT_DIRECTORY",
  "GIT_ALTERNATE_OBJECT_DIRECTORIES",
  "GIT_NAMESPACE",
  "GIT_PREFIX",
];

const SETTINGS = [
  "credential.interactive=false",
  "http.lowSpeedLimit=1",
  "http.lowSpeedTime=30",
  "protocol.ext.allow=never",
  "push.gpgSign=false",
  "push.followTags=false",
  "push.recurseSubmodules=no",
  "gc.auto=0",
  "maintenance.auto=false",
];

export class UnattendedGitError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UnattendedGitError";
  }
}

/** URL の認証情報を伏せる（表示と失敗の文に使う） */
export function withoutUserinfo(text: string): string {
  return text.replace(/\b([a-z][a-z0-9+.-]*:\/\/)[^/\s@]*@/gi, "$1");
}

/**
 * 問い合わせをしない ssh のコマンド。OpenSSH の形のコマンドにだけオプションを足し、ほか（plink など）と GIT_SSH は
 * そのまま使う（端末を持たせないので、問い合わせは失敗になる）
 */
export function batchSshCommand(command: string): string {
  const first = /^\s*(?:"([^"]+)"|'([^']+)'|(\S+))/.exec(command);
  const program = basename((first?.[1] ?? first?.[2] ?? first?.[3] ?? "").replaceAll("\\", "/"));
  return /^ssh(?:\.exe)?$/i.test(program)
    ? `${command} -o BatchMode=yes -o ConnectTimeout=20`
    : command;
}

export type GitResult = {
  readonly status: number | null;
  readonly stdout: string;
  readonly stderr: string;
};

export type UnattendedGit = {
  /** 終了コードを返す。起動できない・上限を過ぎたときは UnattendedGitError */
  run(args: readonly string[], input?: string): Promise<GitResult>;
  /** 終了コードが 0 でなければ UnattendedGitError。標準出力を返す */
  must(args: readonly string[], input?: string): Promise<string>;
};

/** gitDir（bare リポジトリ）で動かす git */
export function unattendedGit(
  gitDir: string,
  options: { readonly env: NodeJS.ProcessEnv; readonly timeoutMs?: number },
): UnattendedGit {
  const timeoutMs = options.timeoutMs ?? GIT_TIMEOUT_MS;
  const env: NodeJS.ProcessEnv = {
    ...options.env,
    GIT_TERMINAL_PROMPT: "0",
    GCM_INTERACTIVE: "never",
    GIT_ASKPASS: "",
    SSH_ASKPASS: "",
    SSH_ASKPASS_REQUIRE: "never",
  };
  for (const name of REPOSITORY_ENV) delete env[name];

  const execute = (args: readonly string[], input: string): Promise<GitResult> =>
    new Promise((resolve, reject) => {
      const shown = `git ${args[0] ?? ""}`;
      const child = spawn(
        "git",
        ["--git-dir", gitDir, ...SETTINGS.flatMap((s) => ["-c", s]), ...args],
        {
          cwd: gitDir,
          env,
          windowsHide: true,
          // killTree が子孫ごと止められるように、POSIX では別のプロセスグループにする。端末からも離れる
          detached: process.platform !== "win32",
          stdio: ["pipe", "pipe", "pipe"],
        },
      );
      const out: Buffer[] = [];
      const err: Buffer[] = [];
      let timedOut = false;
      let drain: NodeJS.Timeout | undefined;
      const timer = setTimeout(() => {
        timedOut = true;
        killTree(child, "SIGKILL");
      }, timeoutMs);
      child.stdout.on("data", (chunk: Buffer) => out.push(chunk));
      child.stderr.on("data", (chunk: Buffer) => err.push(chunk));
      // 読み終える前に git が終わると EPIPE になる。結果は終了コードで見る
      child.stdin.on("error", () => {});
      child.stdin.end(input);
      child.on("error", (error) => {
        clearTimeout(timer);
        reject(new UnattendedGitError(`${shown} を起動できません: ${error.message}`));
      });
      child.on("exit", () => {
        clearTimeout(timer);
        drain = setTimeout(() => {
          child.stdout.destroy();
          child.stderr.destroy();
        }, DRAIN_MS);
      });
      child.on("close", (status) => {
        clearTimeout(timer);
        clearTimeout(drain);
        if (timedOut) {
          reject(
            new UnattendedGitError(
              `${shown} が ${Math.round(timeoutMs / 1000)} 秒で終わらないので止めました（返事のないサーバーか、入力を待つ資格情報の補助）`,
            ),
          );
          return;
        }
        resolve({
          status,
          stdout: Buffer.concat(out).toString("utf8"),
          stderr: withoutUserinfo(Buffer.concat(err).toString("utf8").trim()),
        });
      });
    });

  let ssh: Promise<void> | undefined;
  /** ssh のコマンドは、環境変数 → 利用者の設定 → 既定の順（git と同じ）に決めて、問い合わせを止める */
  const prepareSsh = (): Promise<void> => {
    ssh ??= (async () => {
      let command = env.GIT_SSH_COMMAND ?? "";
      if (command === "") {
        const configured = await execute(["config", "--get", "core.sshCommand"], "");
        command = configured.status === 0 ? configured.stdout.trim() : "";
      }
      if (command === "" && (env.GIT_SSH ?? "") !== "") return;
      env.GIT_SSH_COMMAND = batchSshCommand(command === "" ? "ssh" : command);
    })();
    return ssh;
  };

  const run = async (args: readonly string[], input = ""): Promise<GitResult> => {
    await prepareSsh();
    return await execute(args, input);
  };
  return {
    run,
    must: async (args, input) => {
      const result = await run(args, input);
      if (result.status !== 0) {
        throw new UnattendedGitError(
          `git ${args[0] ?? ""} が失敗しました（終了コード ${result.status}）: ${result.stderr.slice(-600)}`,
        );
      }
      return result.stdout;
    },
  };
}
