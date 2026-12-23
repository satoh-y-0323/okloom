/**
 * サンドボックスで動かすコマンドの、依存のキャッシュと道具の置き場所（docs/decisions.md「#407」）。
 *
 * 利用者の家のキャッシュは書かせず、置き場所を決める環境変数で、実行ごとの場所（作業役の worktree の隣の
 * `<worktree>-cache/`）に移す。中は次のように分ける。
 * - `base-new/`：作業役の起動の前の setup（ベースのコミットのコードだけが動く）が書く
 * - `base/`：その setup の後の「元」。新しいファイルに写し直して作り、その後はどの段からも書かせない
 * - `use-<n>/`：段に渡す場所。元からの写しで始め、使い終わったら消す。作業役が書いたものは、検証ゲートにも評価役にも届かない
 *
 * どの環境変数を移すかは、スタックパックの `sandbox`（出典付き）と、設定の `sandbox.cacheEnv` で決める。ここは言語に依らない
 */
import {
  chmodSync,
  constants,
  copyFileSync,
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readlinkSync,
  renameSync,
  rmSync,
  symlinkSync,
  utimesSync,
} from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, sep } from "node:path";
import type { CacheShare } from "./stack-pack.ts";

/** 移す環境変数 1 つ */
export type CacheVar = {
  readonly env: string;
  /**
   * copy：元を写して渡す。link：元と利用者の置き場所の中の項目へのリンクを並べて渡す（大きく、書き換えずに使うもの。
   * リンクの先は書けないので読むだけになる）
   */
  readonly share: CacheShare;
  /** 利用者の置き場所（link で中の項目を見せる）。わからなければ null */
  readonly userDir: string | null;
};

/** 作業役の worktree の隣の、キャッシュの置き場所 */
export function cacheRootOf(worktree: string): string {
  return `${worktree}-cache`;
}

/** 利用者の置き場所。環境変数に絶対パスが入っていればそこ、なければパックの既定（Linux は XDG の変数に従う） */
export function userCacheDir(
  name: string,
  fallback: string | null,
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
): string | null {
  const own = env[name];
  if (own !== undefined && own !== "") return isAbsolute(own) ? own : null;
  if (fallback === null) return null;
  if (platform === "linux") {
    for (const [variable, prefix] of [
      ["XDG_CACHE_HOME", "~/.cache/"],
      ["XDG_DATA_HOME", "~/.local/share/"],
    ] as const) {
      const base = env[variable];
      if (base !== undefined && isAbsolute(base) && fallback.startsWith(prefix)) {
        return join(base, fallback.slice(prefix.length));
      }
    }
  }
  return fallback.startsWith("~/") ? join(homedir(), fallback.slice(2)) : fallback;
}

/**
 * ディレクトリを写す。同じファイルシステムで使えればクローン（reflink・APFS）、使えなければ普通の写しになる。
 * 写しと元はファイルの実体を分け合わないので、写しを書き換えても元は変わらない。元の中で実体を分け合うファイル
 * （ハードリンク。uv のキャッシュに多い）は、写しの中でも 1 つにする。写す場所の中を指す絶対パスのリンクは、写した先を
 * 指すように直す。通常のファイル・ディレクトリ・リンク以外は写さない
 */
export function copyTree(
  from: string,
  to: string,
  root: { readonly from: string; readonly to: string },
  copied: Map<string, string> = new Map(),
): void {
  const stat = lstatSync(from);
  if (stat.isSymbolicLink()) {
    const target = readlinkSync(from);
    const inside = target === root.from || target.startsWith(`${root.from}${sep}`);
    symlinkSync(inside ? `${root.to}${target.slice(root.from.length)}` : target, to);
    return;
  }
  if (stat.isDirectory()) {
    mkdirSync(to, { recursive: true, mode: 0o700 });
    for (const name of readdirSync(from)) copyTree(join(from, name), join(to, name), root, copied);
    // 読むだけのディレクトリ（Go のモジュールなど）もあるので、中を書いてから権限を合わせる
    chmodSync(to, stat.mode);
    utimesSync(to, stat.atime, stat.mtime);
    return;
  }
  if (!stat.isFile()) return;
  const id = `${stat.dev}:${stat.ino}`;
  const same = stat.nlink > 1 ? copied.get(id) : undefined;
  if (same !== undefined) {
    linkSync(same, to);
    return;
  }
  copyFileSync(from, to, constants.COPYFILE_FICLONE);
  utimesSync(to, stat.atime, stat.mtime);
  if (stat.nlink > 1) copied.set(id, to);
}

/** ディレクトリを消す。書き込みを許さないディレクトリが中にあって消せなければ、書けるようにしてから消す */
export function removeTree(dir: string): void {
  try {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  } catch {
    makeWritable(dir);
    rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  }
}

/** 置き場所の中に作るものの名前。ほかの名前があれば、Okloom の置き場所ではない */
const ENTRY = /^(base|base-new|base-next|(use|tool)-\d+)$/;

/**
 * 途中で止まった実行の置き場所を、`okloom clean` のために見つける。実行記録に書かれたパスだけでは消さず、中身が
 * ここで作った名前だけのふつうのディレクトリのときに返す。ほかは null
 */
export function leftCacheOf(worktree: string): string | null {
  const root = cacheRootOf(worktree);
  if (lstatSync(root, { throwIfNoEntry: false })?.isDirectory() !== true) return null;
  return readdirSync(root).every((name) => ENTRY.test(name)) ? root : null;
}

function makeWritable(dir: string): void {
  if (!existsSync(dir) || !lstatSync(dir).isDirectory()) return;
  chmodSync(dir, 0o700);
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) makeWritable(join(dir, entry.name));
  }
}

/** 段に渡す置き場所。dir の中だけを書ける場所に足し、env をコマンドの環境に足す */
export type CacheUse = {
  readonly dir: string;
  readonly env: Readonly<Record<string, string>>;
  /** 使い終わったら 1 回。base なら「元」にし、それ以外は消す（消せなければ、片付けの remove と okloom clean に任せる） */
  release(): void;
};

export type CacheStore = {
  readonly root: string;
  /** どの段からも書かせない「元」の場所 */
  readonly base: string;
  /** 段に渡す場所を作る。base は作業役の起動の前の setup だけが使う */
  open(kind: "base" | "use"): CacheUse;
  /** 道具を起動ごとに空の場所で動かすときの場所（テストの品質の道具） */
  empty(names: readonly string[]): CacheUse;
  remove(): void;
};

/**
 * 置き場所を開く。reuse なら、前のセッションが残した「元」を使う（`okloom eval` の採点）。それ以外は、残っていたものを
 * 消して始める。ディレクトリは最初に使うときに作る
 */
export function openCacheStore(options: {
  readonly root: string;
  readonly vars: readonly CacheVar[];
  readonly fixedEnv: Readonly<Record<string, string>>;
  readonly reuse: boolean;
}): CacheStore {
  const { root, vars, fixedEnv } = options;
  const base = join(root, "base");
  if (!options.reuse) removeTree(root);
  let count = 0;
  const create = (name: string, names: readonly string[]): string => {
    const dir = join(root, name);
    mkdirSync(root, { recursive: true, mode: 0o700 });
    removeTree(dir);
    mkdirSync(dir, { mode: 0o700 });
    for (const variable of names) mkdirSync(join(dir, variable));
    return dir;
  };
  const envOf = (dir: string, names: readonly string[]): Record<string, string> => ({
    ...fixedEnv,
    ...Object.fromEntries(names.map((name) => [name, join(dir, name)])),
  });
  const once = (action: () => void): (() => void) => {
    let done = false;
    return () => {
      if (done) return;
      done = true;
      action();
    };
  };
  const discard = (dir: string): (() => void) =>
    once(() => {
      try {
        removeTree(dir);
      } catch {
        // 中に残ったプロセスがまだ書いているなど。結末は変えない
      }
    });
  const names = vars.map((v) => v.env);
  /** 置き場所の中の項目を、リンクで並べる。同じ名前は先に置いたものを残す */
  const linkEntries = (from: string, to: string): void => {
    if (!existsSync(from)) return;
    for (const name of readdirSync(from)) {
      // 使う側が書く印（Playwright の .links など）は見せない
      if (name.startsWith(".")) continue;
      const target = join(to, name);
      if (lstatSync(target, { throwIfNoEntry: false }) === undefined) {
        symlinkSync(join(from, name), target);
      }
    }
  };
  /** setup が書いた場所を、新しいファイルに写し直して「元」にする。setup が作った依存とファイルの実体を分け合わない */
  const seal = (written: string): void => {
    const next = join(root, "base-next");
    removeTree(next);
    mkdirSync(next, { mode: 0o700 });
    for (const { env, share } of vars) {
      const from = join(written, env);
      if (!existsSync(from)) continue;
      if (share === "link") renameSync(from, join(next, env));
      else copyTree(from, join(next, env), { from: written, to: base });
    }
    removeTree(base);
    renameSync(next, base);
    removeTree(written);
  };
  return {
    root,
    base,
    open(kind) {
      if (kind === "base") {
        const dir = create("base-new", names);
        for (const { env, share, userDir } of vars) {
          if (share === "link" && userDir !== null) linkEntries(userDir, join(dir, env));
        }
        return { dir, env: envOf(dir, names), release: once(() => seal(dir)) };
      }
      count += 1;
      const dir = create(`use-${count}`, []);
      for (const { env, share, userDir } of vars) {
        const from = join(base, env);
        const to = join(dir, env);
        if (share === "copy" && existsSync(from)) copyTree(from, to, { from: base, to: dir });
        else mkdirSync(to);
        if (share === "link") {
          linkEntries(from, to);
          if (userDir !== null) linkEntries(userDir, to);
        }
      }
      return { dir, env: envOf(dir, names), release: discard(dir) };
    },
    empty(toolNames) {
      count += 1;
      const dir = create(`tool-${count}`, toolNames);
      return { dir, env: envOf(dir, toolNames), release: discard(dir) };
    },
    remove: () => removeTree(root),
  };
}
