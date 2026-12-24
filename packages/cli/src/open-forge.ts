/**
 * Issue と PR の置き場所の口（forge.ts の Forge）を開く。呼ぶ側は置き場所の実装を直接作らず、ここで開く
 * （docs/decisions.md「M7 #229」「M7 #230」「M7 #231」）。置き場所の種類は kind で選ぶ。
 *
 * - kind を渡さなければ、リポジトリから決める（detectForge）：
 *   1. git の設定 `okloom.forge`（`github` か `gitlab`。クローンごとの設定で、コミットされない）
 *   2. origin の URL のホストが gitlab.com なら GitLab
 *   3. ほか（github.com・GitHub Enterprise・origin がない）は GitHub。自前の GitLab は 1 で決める
 * - github：GitHub（github.ts）
 * - gitlab：GitLab（gitlab.ts）。ホストとプロジェクトのパスは origin の URL から決める
 * - local：お試しモードの手元のファイル（local-forge.ts。`okloom run --local`）
 */
import { spawnSync } from "node:child_process";
import { type Forge, ForgeError, type RawForge } from "./forge.ts";
import { GitHub } from "./github.ts";
import { GitLab } from "./gitlab.ts";
import { LocalForge, type LocalForgeOptions } from "./local-forge.ts";
import { passOutgoing } from "./outgoing.ts";

export type GitHubForgeOptions = {
  /** 省略時はリポジトリから決める（detectForge） */
  readonly kind?: "github" | "gitlab";
  /** 置き場所を決めるリポジトリの中のディレクトリ（gh・glab をここで動かし、origin から対象を決める） */
  readonly cwd: string;
  /** 対象のリポジトリ（GitHub は `OWNER/REPO`、GitLab は `group/sub/project`）。省略時は cwd から決める */
  readonly repo?: string | undefined;
  readonly env?: NodeJS.ProcessEnv;
};

export type ForgeOptions = GitHubForgeOptions | ({ readonly kind: "local" } & LocalForgeOptions);

/** git の設定 `okloom.forge` に書ける値 */
export const FORGE_CONFIG_KEY = "okloom.forge";

/** リモートの URL を分けたもの */
export type RemoteLocation = {
  /** ホスト（https の URL ならポートも含む） */
  readonly host: string;
  /** ホストの後のパス（先頭の / と末尾の .git を除く。GitHub は OWNER/REPO、GitLab は group/sub/project） */
  readonly path: string;
};

/**
 * リモートの URL（`https://host/path.git`・`ssh://git@host:22/path.git`・`git@host:path.git`）を分ける。
 * 手元のパスなど、読めなければ null
 */
export function parseRemoteUrl(url: string): RemoteLocation | null {
  const trimmed = url.trim();
  const clean = (path: string): string =>
    path
      .replace(/^\/+/, "")
      .replace(/\/+$/, "")
      .replace(/\.git$/, "");
  const web = /^(?:https?|git):\/\/(?:[^@/]+@)?([^/]+)\/(.+)$/i.exec(trimmed);
  if (web !== null) {
    const path = clean(web[2] ?? "");
    return path === "" ? null : { host: (web[1] ?? "").toLowerCase(), path };
  }
  const ssh = /^ssh:\/\/(?:[^@/]+@)?([^/:]+)(?::\d+)?\/(.+)$/i.exec(trimmed);
  if (ssh !== null) {
    const path = clean(ssh[2] ?? "");
    return path === "" ? null : { host: (ssh[1] ?? "").toLowerCase(), path };
  }
  // scp の形（user@host:path）。Windows のドライブ（C:\…）と手元のパスは除く
  const scp = /^(?:[^@/\\\s]+@)?([^/:\\\s]{2,}):(?!\/\/)(.+)$/.exec(trimmed);
  if (scp !== null) {
    const path = clean(scp[2] ?? "");
    return path === "" ? null : { host: (scp[1] ?? "").toLowerCase(), path };
  }
  return null;
}

/** git の設定 1 つ（clone と利用者全体）。なければ null */
export function gitConfig(cwd: string, key: string, env: NodeJS.ProcessEnv): string | null {
  const result = spawnSync("git", ["config", "--get", key], {
    cwd,
    env,
    encoding: "utf8",
    windowsHide: true,
  });
  if (result.error !== undefined || result.status !== 0) return null;
  const value = result.stdout.trim();
  return value === "" ? null : value;
}

/** 置き場所の種類と、それを決めた根拠 */
export type ForgeDetection = {
  readonly kind: "github" | "gitlab";
  readonly source: string;
  /** origin の URL を読めたら、そのホストとパス（insteadOf で書き換える前の URL） */
  readonly origin: RemoteLocation | null;
};

/**
 * リポジトリ（cwd）の置き場所の種類を決める。origin の URL は git の設定のまま（insteadOf で書き換える前）を読む。
 * `okloom.forge` に知らない値があれば ForgeKindError
 */
export function detectForge(cwd: string, env: NodeJS.ProcessEnv = process.env): ForgeDetection {
  const raw = gitConfig(cwd, "remote.origin.url", env);
  const origin = raw === null ? null : parseRemoteUrl(raw);
  const configured = gitConfig(cwd, FORGE_CONFIG_KEY, env);
  if (configured !== null) {
    const kind = configured.toLowerCase();
    if (kind !== "github" && kind !== "gitlab") {
      throw new ForgeKindError(
        `git の設定 ${FORGE_CONFIG_KEY} の値 ${JSON.stringify(configured)} は github か gitlab ではありません`,
      );
    }
    return { kind, source: `git の設定 ${FORGE_CONFIG_KEY}`, origin };
  }
  if (origin?.host === "gitlab.com") {
    return { kind: "gitlab", source: "origin のホストが gitlab.com", origin };
  }
  return {
    kind: "github",
    source:
      origin === null
        ? "origin の URL がわからないので GitHub"
        : `origin のホスト ${origin.host}（自前の GitLab なら git config ${FORGE_CONFIG_KEY} gitlab）`,
    origin,
  };
}

/** 置き場所の種類を決められない */
export class ForgeKindError extends ForgeError {
  constructor(message: string) {
    super(message);
    this.name = "ForgeKindError";
  }
}

/** 口を開く。文を書く操作は、すべて `outgoing.ts` の伏せる処理を通る（docs/decisions.md「#440」） */
export function openForge(options: ForgeOptions): Forge {
  return passOutgoing(openRaw(options), {
    cwd: options.kind === "local" ? options.repoRoot : options.cwd,
    env: options.kind === "local" ? undefined : options.env,
  });
}

function openRaw(options: ForgeOptions): RawForge {
  if (options.kind === "local") return new LocalForge(options);
  const env = options.env ?? process.env;
  const detection =
    options.kind === undefined
      ? detectForge(options.cwd, env)
      : { kind: options.kind, origin: null, source: "" };
  if (detection.kind === "gitlab") {
    const origin =
      detection.origin ??
      (() => {
        const raw = gitConfig(options.cwd, "remote.origin.url", env);
        return raw === null ? null : parseRemoteUrl(raw);
      })();
    return new GitLab({
      cwd: options.cwd,
      env,
      host: origin?.host,
      project: options.repo ?? origin?.path,
    });
  }
  return new GitHub(options);
}
