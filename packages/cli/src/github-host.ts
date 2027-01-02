/**
 * GitHub のどのホスト（github.com か GitHub Enterprise）の、どのリポジトリとやりとりするかを、1 か所で決める
 * （docs/decisions.md「#493」）。github.ts は、決めたホストをすべての `gh api` に `--hostname` で渡し、決めた名前をパスに書く。
 *
 * 1. 名指し（`--repo` か環境変数 GH_REPO。`[HOST/]OWNER/REPO` か `https://HOST/OWNER/REPO`）があれば、
 *    名前はその値。ホストは、名指しのホスト → GH_HOST → origin のホスト → github.com の順
 * 2. 名指しがなければ、ホストも名前も origin の URL から読む。URL は git が使う形（`url.*.insteadOf` で書き換えた後）で、
 *    ssh の別名は `ssh -G` で本当のホスト名にする
 * 3. origin のホストがループバックか IP アドレス・手元のパス・origin がないときは、origin を読めないものとして扱う
 * 4. GH_HOST が、名指しのホスト（なければ、読めた origin のホスト）と食い違えば止める
 *
 * 決められなければ、推測せずに失敗にし、GH_HOST か GH_REPO を案内する
 */
import { spawnSync } from "node:child_process";
import { homedir } from "node:os";
import { ForgeError } from "./forge.ts";
import { runGit } from "./worktree-guard.ts";

const SSH_TIMEOUT_MS = 10_000;

const HOST_GUIDE = "環境変数 GH_HOST に GitHub のホスト名（github.com など）を指定してください";
const REPO_GUIDE =
  "環境変数 GH_REPO に OWNER/REPO の形（GitHub Enterprise なら HOST/OWNER/REPO）で指定してください";
const BOTH_GUIDE =
  "環境変数 GH_REPO に OWNER/REPO の形で、GH_HOST に GitHub のホスト名（github.com など）を指定してください";

const HOST_NAME = /^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/;
/** ssh の設定に書く名前。`-` で始まるものは ssh の引数になるので受け付けない */
const SSH_NAME = /^[A-Za-z0-9_][A-Za-z0-9_.-]*$/;
const REPO_NAME = /^(?!\.{1,2}(?:\/|$))[A-Za-z0-9_.-]+\/(?!\.{1,2}$)[A-Za-z0-9_.-]+$/;

/** 環境変数の値。Windows では名前の大文字小文字を区別しない（env を写したオブジェクトでは、区別して引かれるため） */
export function envValue(
  env: NodeJS.ProcessEnv,
  name: string,
  platform: NodeJS.Platform = process.platform,
): string | undefined {
  if (platform !== "win32" || env[name] !== undefined) return env[name];
  // 綴りの違う名前が並ぶときは、Node が子のプロセスに渡すものと同じく、並べて先に来るもの
  const key = Object.keys(env)
    .sort()
    .find((key) => key.toUpperCase() === name && env[key] !== undefined);
  return key === undefined ? undefined : env[key];
}

/** 小文字にし、ポートを除く。`ssh.github.com`・`www.github.com` などは、gh と同じく github.com にする */
export function normalizeHost(host: string): string {
  const name = host.trim().toLowerCase().replace(/:\d+$/, "");
  return name.endsWith(".github.com") ? "github.com" : name;
}

/** ループバックか IP アドレス（手元のプロキシなど、GitHub のホストの名前ではないもの） */
function isAddress(host: string): boolean {
  return /^(?:.*\.)?localhost$|^[\d.]+$|^\[|:/.test(host);
}

/** リモートの URL のホスト・パス・ssh でつなぐか。手元のパスなどホストのない URL なら null */
function parseRemote(
  url: string,
): { readonly host: string; readonly path: string; readonly ssh: boolean } | null {
  const web = /^(?:https?|git):\/\/(?:[^@/]+@)?([^/]+)\/(.*)$/i.exec(url);
  const ssh = /^(?:git\+)?ssh:\/\/(?:[^@/]+@)?([^/:]+)(?::\d+)?\/(.*)$/i.exec(url);
  // scp の形（user@host:path）。Windows のドライブ（C:\…）と手元のパスは除く
  const scp = /^(?:[^@/\\\s]+@)?([^/:\\\s]{2,}):(?!\/\/)(.*)$/.exec(url);
  const found = web ?? ssh ?? scp;
  if (found === null) return null;
  const path = (found[2] ?? "").replace(/^\/+|\/+$/g, "").replace(/\.git$/, "");
  return { host: found[1] ?? "", path, ssh: web === null };
}

/** `ssh -G` の出力の hostname の行。なければ null */
export function sshHostNameOf(stdout: string): string | null {
  return /^hostname (\S+)\r?$/im.exec(stdout)?.[1] ?? null;
}

/** ssh の設定を当てた後のホスト名。読めなければ null、ssh を起動できなければ undefined */
export type ResolveSsh = (host: string, env: NodeJS.ProcessEnv) => string | null | undefined;

const sshHostName: ResolveSsh = (host, env) => {
  const result = spawnSync("ssh", ["-G", host], {
    // 動かすディレクトリの中の ssh を起動しない
    cwd: homedir(),
    env,
    encoding: "utf8",
    timeout: SSH_TIMEOUT_MS,
    windowsHide: true,
  });
  const code = (result.error as NodeJS.ErrnoException | undefined)?.code;
  if (code === "ENOENT" || code === "EACCES") return undefined;
  if (result.error !== undefined || result.status !== 0) return null;
  return sshHostNameOf(result.stdout);
};

export type GitHubTargetOptions = {
  readonly cwd: string;
  readonly env: NodeJS.ProcessEnv;
  /** 名指ししたリポジトリ（--repo）。あれば GH_REPO は使わない */
  readonly repo?: string | undefined;
  /** 省略時は `ssh -G` */
  readonly resolveSsh?: ResolveSsh;
};

export type GitHubTarget = {
  /** 小文字。ポートなし */
  readonly host: string;
  /** OWNER/REPO */
  readonly repo: string;
};

/** origin から読めたもの。host の null は、ssh の別名の本当の名前を決められない */
type Origin = { readonly host: string | null; readonly alias: string; readonly path: string };

function readOrigin(options: GitHubTargetOptions): Origin | null {
  const { cwd, env, resolveSsh = sshHostName } = options;
  const read = runGit(["remote", "get-url", "origin"], { cwd, env });
  const remote =
    read.error === undefined && read.status === 0 ? parseRemote(read.stdout.trim()) : null;
  if (remote === null) return null;
  const { path } = remote;
  const alias = normalizeHost(remote.host);
  if (isAddress(alias)) return null;
  if (!remote.ssh || alias === "github.com") {
    return { host: checkedHost(alias, "origin のホスト"), alias, path };
  }
  const resolved = SSH_NAME.test(remote.host) ? resolveSsh(remote.host, env) : null;
  // ssh を起動できなければ、点のある名前だけをそのまま使う（応答のリポジトリのホストと照らして確かめる）
  const real = normalizeHost((resolved === undefined ? remote.host : resolved) ?? "");
  if (isAddress(real)) return null;
  // 点のない名前は、ssh の設定で本当の名前にならなかった別名
  if (!real.includes(".")) return { host: null, alias, path };
  return { host: checkedHost(real, "origin のホスト"), alias, path };
}

/** やりとりするホストとリポジトリ。決められなければ ForgeError */
export function gitHubTarget(options: GitHubTargetOptions): GitHubTarget {
  const { env } = options;
  const value = options.repo ?? (envValue(env, "GH_REPO") ?? "").trim();
  const named = value === "" ? null : parseNamed(value, options.repo !== undefined);
  const hostName = (envValue(env, "GH_HOST") ?? "").trim();
  const configured =
    hostName === "" ? null : checkedHost(normalizeHost(hostName), "環境変数 GH_HOST");
  if (named !== null && named.host !== null) {
    return { host: agreed(configured, named.host, "名指ししたリポジトリ"), repo: named.repo };
  }

  const origin = readOrigin(options);
  if (named === null && origin === null) {
    throw new ForgeError(
      `origin の URL から、GitHub のホストとリポジトリを決められません。${BOTH_GUIDE}`,
    );
  }
  const repo = named?.repo ?? origin?.path ?? "";
  if (!REPO_NAME.test(repo)) {
    throw new ForgeError(`origin の URL のパスが OWNER/REPO の形ではありません。${REPO_GUIDE}`);
  }
  if (origin === null) return { host: configured ?? "github.com", repo };
  if (origin.host !== null) return { host: agreed(configured, origin.host, "origin"), repo };
  if (configured !== null) return { host: configured, repo };
  throw new ForgeError(
    `origin の ssh のホスト ${origin.alias} の本当の名前を、ssh -G で決められません。${HOST_GUIDE}`,
  );
}

function parseNamed(
  value: string,
  option: boolean,
): { readonly host: string | null; readonly repo: string } {
  const web = /^https:\/\//i.test(value);
  const what = option ? "リポジトリの名前" : "環境変数 GH_REPO";
  // URL にはログインの情報が入っていることがあるので、中身は示さない
  if (value.includes("@")) {
    throw new ForgeError(`${what}に、ログインの情報（@ の前）を入れないでください。${REPO_GUIDE}`);
  }
  const remote = web ? parseRemote(value) : null;
  const parts = (remote === null ? value : `${remote.host}/${remote.path}`).split("/");
  const host = parts.length === 3 ? normalizeHost(parts.shift() ?? "") : null;
  const repo = parts.join("/");
  if (!REPO_NAME.test(repo) || (web && host === null) || (host !== null && !HOST_NAME.test(host))) {
    throw new ForgeError(
      `${what}が OWNER/REPO か HOST/OWNER/REPO、https://HOST/OWNER/REPO の形ではありません${web ? "" : `: ${value}`}`,
    );
  }
  return { host, repo };
}

function agreed(configured: string | null, host: string, what: string): string {
  if (configured === null || configured === host) return host;
  throw new ForgeError(
    `環境変数 GH_HOST（${configured}）と、${what}のホスト（${host}）が違います。GH_HOST を合わせるか、${REPO_GUIDE}`,
  );
}

function checkedHost(host: string, what: string): string {
  if (HOST_NAME.test(host)) return host;
  throw new ForgeError(`${what}をホスト名として読めません: ${host}。${HOST_GUIDE}`);
}

/**
 * github.com 以外に送るとき、GitHub Enterprise のトークンの環境変数があれば、そのホストを GH_HOST で指定していることを求める。
 * トークンの値は読まず、あるかどうかだけを見る
 */
export function requireNamedEnterpriseHost(host: string, env: NodeJS.ProcessEnv): void {
  if (host === "github.com" || normalizeHost(envValue(env, "GH_HOST") ?? "") === host) return;
  const token = ["GH_ENTERPRISE_TOKEN", "GITHUB_ENTERPRISE_TOKEN"].find((name) =>
    envValue(env, name),
  );
  if (token === undefined) return;
  throw new ForgeError(
    `環境変数 ${token} を使って ${host} とやりとりするには、環境変数 GH_HOST に ${host} を指定してください`,
  );
}
