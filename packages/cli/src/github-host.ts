/**
 * GitHub のどのホスト（github.com か GitHub Enterprise）とやりとりするかを決める（docs/decisions.md「#493」）。
 * 決めたホストは、github.ts がすべての `gh api` に `--hostname` で渡す。
 *
 * 1. 環境変数 GH_HOST か、リポジトリを決める GH_REPO（`[HOST/]OWNER/REPO` か URL）に書いたホスト。食い違えば失敗
 * 2. origin の URL のホスト。ssh の URL なら、`gh` と同じく `ssh -G` で本当のホスト名にする（`git@github-work:…` の
 *    ような別名）。URL は git が使う形（`url.*.insteadOf` で書き換えた後）で読む
 * 3. origin からホストを読めず（手元のパス・origin がない）、リポジトリを名指ししていれば github.com
 *
 * どれでも決められなければ、推測せずに失敗にし、GH_HOST を案内する
 */
import { spawnSync } from "node:child_process";
import { homedir } from "node:os";
import { ForgeError } from "./forge.ts";
import { runGit } from "./worktree-guard.ts";

const SSH_TIMEOUT_MS = 10_000;

const GUIDE = "環境変数 GH_HOST に GitHub のホスト名（github.com など）を指定してください";

const HOST_NAME = /^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/;

/** 小文字にし、ポートを除く。`ssh.github.com`・`www.github.com` などは、gh と同じく github.com にする */
export function normalizeHost(host: string): string {
  const name = host.trim().toLowerCase().replace(/:\d+$/, "");
  return name.endsWith(".github.com") ? "github.com" : name;
}

/** GH_REPO に書いたホスト。なければ null */
function hostOfRepo(value: string): string | null {
  const url = /^(?:https?|ssh|git):\/\/(?:[^@/]+@)?([^/]+)\//i.exec(value);
  if (url !== null) return normalizeHost(url[1] ?? "");
  const scp = /^[^@/\s]+@([^/:\s]+):/.exec(value);
  if (scp !== null) return normalizeHost(scp[1] ?? "");
  const parts = value.split("/");
  return parts.length === 3 ? normalizeHost(parts[0] ?? "") : null;
}

/** リモートの URL のホストと、ssh でつなぐか。手元のパスなどホストのない URL なら null */
function hostOfRemote(url: string): { readonly host: string; readonly ssh: boolean } | null {
  const web = /^(?:https?|git):\/\/(?:[^@/]+@)?([^/]+)\//i.exec(url);
  if (web !== null) return { host: web[1] ?? "", ssh: false };
  const ssh = /^(?:git\+)?ssh:\/\/(?:[^@/]+@)?([^/:]+)(?::\d+)?\//i.exec(url);
  if (ssh !== null) return { host: ssh[1] ?? "", ssh: true };
  // scp の形（user@host:path）。Windows のドライブ（C:\…）と手元のパスは除く
  const scp = /^(?:[^@/\\\s]+@)?([^/:\\\s]{2,}):(?!\/\/)/.exec(url);
  return scp === null ? null : { host: scp[1] ?? "", ssh: true };
}

/** `ssh -G` で、ssh の設定を当てた後のホスト名を読む。読めなければ null */
function sshHostName(host: string, env: NodeJS.ProcessEnv): string | null {
  const result = spawnSync("ssh", ["-G", host], {
    // 動かすディレクトリの中の ssh を起動しない
    cwd: homedir(),
    env,
    encoding: "utf8",
    timeout: SSH_TIMEOUT_MS,
    windowsHide: true,
  });
  if (result.error !== undefined || result.status !== 0) return null;
  return /^hostname (\S+)\r?$/im.exec(result.stdout)?.[1] ?? null;
}

export type GitHubHostOptions = {
  readonly cwd: string;
  readonly env: NodeJS.ProcessEnv;
  /** 名指ししたリポジトリ（--repo）。あれば GH_REPO は使わない */
  readonly repo?: string | undefined;
  /** ssh の別名を本当のホスト名にする。省略時は `ssh -G` */
  readonly resolveSsh?: (host: string, env: NodeJS.ProcessEnv) => string | null;
};

/** やりとりするホスト（小文字。ポートなし）。決められなければ ForgeError */
export function gitHubHost(options: GitHubHostOptions): string {
  const { cwd, env, repo, resolveSsh = sshHostName } = options;
  const ghRepo = repo === undefined ? (env.GH_REPO ?? "").trim() : "";
  const named = ghRepo === "" ? null : hostOfRepo(ghRepo);
  const configured = (env.GH_HOST ?? "").trim() === "" ? null : normalizeHost(env.GH_HOST ?? "");
  if (named !== null && configured !== null && named !== configured) {
    throw new ForgeError(
      `環境変数 GH_REPO のホスト（${named}）と GH_HOST（${configured}）が違います。どちらかに合わせてください`,
    );
  }
  const chosen = named ?? configured;
  if (chosen !== null) return checked(chosen, "環境変数 GH_HOST か GH_REPO のホスト");

  const read = runGit(["remote", "get-url", "origin"], { cwd, env });
  const url = read.error === undefined && read.status === 0 ? read.stdout.trim() : "";
  const origin = hostOfRemote(url);
  if (origin === null) {
    if (repo !== undefined || ghRepo !== "") return "github.com";
    throw new ForgeError(`origin の URL から GitHub のホストを決められません。${GUIDE}`);
  }
  const host = normalizeHost(origin.host);
  if (!origin.ssh || host === "github.com") return checked(host, "origin のホスト");
  const resolved = HOST_NAME.test(host) ? resolveSsh(origin.host, env) : null;
  const real = resolved === null ? "" : normalizeHost(resolved);
  // 点のない名前は、ssh の設定で本当の名前にならなかった別名
  if (!real.includes(".")) {
    throw new ForgeError(
      `origin の ssh のホスト ${host} の本当の名前を、ssh -G で決められません。${GUIDE}`,
    );
  }
  return checked(real, "origin のホスト");
}

function checked(host: string, what: string): string {
  if (HOST_NAME.test(host)) return host;
  throw new ForgeError(`${what}をホスト名として読めません: ${host}。${GUIDE}`);
}
