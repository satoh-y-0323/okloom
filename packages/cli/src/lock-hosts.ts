/**
 * lock ファイルの取得先の項目から、サンドボックスで許す接続先を決める（docs/decisions.md「#421」）。
 *
 * どの lock ファイルの、どの項目が取得先かは、スタックパックの `sandbox.lockFetch`（出典付き）に書く。ここが知っているのは
 * ファイルの形（json・toml）と道筋のたどり方だけで、言語や道具に依らない。
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { coveredBy, insideHostReason, notSingleHostReason } from "./hosts.ts";
import type { LockPath, PackCachedEnv, PackLockFetch, StackPack } from "./stack-pack.ts";
import { parseToml } from "./toml.ts";

/** プロジェクトにある、パックの lock ファイル（名前 → 中身。あるのに中身を読めなければ null） */
export type LockFiles = ReadonlyMap<string, string | null>;

/** lock ファイルの中身を返す口。なければ undefined、あるのに読めなければ null */
export type LockReader = (file: string) => string | null | undefined;

/** パックの lock ファイルを読む */
export function readLockFiles(packs: readonly StackPack[], read: LockReader): LockFiles {
  const locks = new Map<string, string | null>();
  for (const file of new Set(packs.flatMap((pack) => pack.sandbox?.lockFiles ?? []))) {
    const text = read(file);
    if (text !== undefined) locks.set(file, text);
  }
  return locks;
}

/** ディスクの上のプロジェクトのディレクトリから読む口 */
export function lockReaderOf(projectAbs: string): LockReader {
  return (file) => {
    try {
      return readFileSync(join(projectAbs, file), "utf8");
    } catch (error) {
      return (error as NodeJS.ErrnoException).code === "ENOENT" ? undefined : null;
    }
  };
}

/** 道筋に当たる値。文字列はキー（`*` はすべての要素）、入れ子の配列は 1 回以上の繰り返し */
function* valuesAt(node: unknown, path: LockPath): Generator<unknown> {
  const [segment, ...rest] = path;
  if (segment === undefined) {
    yield node;
    return;
  }
  if (typeof segment !== "string") {
    for (const child of valuesAt(node, segment)) {
      yield* valuesAt(child, rest);
      yield* valuesAt(child, path);
    }
    return;
  }
  if (typeof node !== "object" || node === null) return;
  if (segment === "*") {
    for (const child of Object.values(node)) yield* valuesAt(child, rest);
  } else if (Object.hasOwn(node, segment)) {
    yield* valuesAt((node as Record<string, unknown>)[segment], rest);
  }
}

/** URL（`git+ssh://` なども）の接続先。URL でないか、ホストのないもの（`file:` など）は null */
export function fetchHost(value: unknown): string | null {
  if (typeof value !== "string" || !URL.canParse(value)) return null;
  const url = new URL(value);
  const host = url.hostname.toLowerCase().replace(/\.$/, "");
  if (host === "") return null;
  return url.port === "" ? host : `${host}:${url.port}`;
}

/** lock ファイルの取得先のホスト。形を読めなければ null */
export function lockFetchHosts(text: string, fetch: PackLockFetch): string[] | null {
  let root: unknown;
  try {
    root = fetch.format === "json" ? JSON.parse(text) : parseToml(text);
  } catch {
    return null;
  }
  const hosts = new Set<string>();
  for (const path of fetch.paths) {
    for (const value of valuesAt(root, path)) {
      const host = fetchHost(value);
      if (host !== null) hosts.add(host);
    }
  }
  return [...hosts].sort();
}

/** lock ファイルから決めたこと（run.json の sandbox.lock） */
export type LockRecord = {
  /** 誰でも中身を置けるので、作業役の起動の前の setup にだけ許した取得先 */
  readonly baseSetupOnly: readonly string[];
  /** 許さなかった取得先と理由 */
  readonly notAllowed: readonly { readonly host: string; readonly reason: string }[];
  /** 取得先を読めなかった lock ファイル */
  readonly unreadable: readonly string[];
};

export type LockHosts = {
  /** レジストリと同じ段で許す取得先 */
  readonly hosts: readonly string[];
  /** 作業役の起動の前の setup にだけ許した取得先があるとき、中に渡す環境変数 */
  readonly cachedEnv: readonly PackCachedEnv[];
  readonly record: LockRecord;
};

/**
 * lock ファイルの取得先を、許す段ごとに分ける。broad は「誰でも中身を置けるホストか」、settings は人が書いた設定
 * （allow が許しているものは、設定のとおりどの段にも許すので分けない。deny が拒むものは数えない）
 */
export function lockHosts(options: {
  readonly locks: LockFiles;
  readonly packs: readonly StackPack[];
  readonly broad: (host: string) => boolean;
  readonly settings: { readonly allow: readonly string[]; readonly deny: readonly string[] };
}): LockHosts {
  const { locks, packs, broad, settings } = options;
  const hosts = new Set<string>();
  const baseSetupOnly = new Set<string>();
  const notAllowed = new Map<string, string>();
  const unreadable = new Set<string>();
  const cachedEnv: PackCachedEnv[] = [];
  for (const pack of packs) {
    const registries = pack.sandbox?.registries ?? [];
    for (const fetch of pack.sandbox?.lockFetch ?? []) {
      const text = locks.get(fetch.file);
      if (text === undefined) continue;
      const found = text === null ? null : lockFetchHosts(text, fetch);
      if (found === null) {
        unreadable.add(fetch.file);
        continue;
      }
      // 誰でも中身を置けるホストの転送先は、lock ファイルに直に書かれていても同じに扱う
      const redirects = fetch.redirects.filter((item) => broad(item.host));
      let limited = false;
      for (const host of found) {
        if (registries.includes(host)) continue;
        if (coveredBy(settings.deny, host) || coveredBy(settings.allow, host)) continue;
        const reason = insideHostReason(host) ?? notSingleHostReason(host);
        if (reason !== null) notAllowed.set(host, reason);
        else if (broad(host) || redirects.some((item) => item.to.includes(host))) {
          baseSetupOnly.add(host);
          limited = true;
          for (const item of redirects) {
            if (coveredBy([item.host], host)) for (const to of item.to) baseSetupOnly.add(to);
          }
        } else hosts.add(host);
      }
      if (limited) cachedEnv.push(...fetch.cachedEnv);
    }
  }
  return {
    hosts: [...hosts].sort(),
    cachedEnv,
    record: {
      baseSetupOnly: [...baseSetupOnly].sort(),
      notAllowed: [...notAllowed].map(([host, reason]) => ({ host, reason })),
      unreadable: [...unreadable].sort(),
    },
  };
}

/** 利用者に見せる文（端末・PR の本文・落ちたときの案内で同じ）。lock ファイルに書かれたホストの名前は公開してよい */
export function lockNotes(record: LockRecord | undefined): string[] {
  if (record === undefined) return [];
  const list = (items: readonly string[]): string => items.map((i) => `\`${i}\``).join("、");
  return [
    ...(record.baseSetupOnly.length === 0
      ? []
      : [
          `lock ファイルの取得先のうち ${list(record.baseSetupOnly)} は誰でも中身を置ける場所なので、作業役の起動の前の setup にだけ許します。後の段は、そのとき取った依存のキャッシュで動かします。作業役にここから取る依存を変えさせるなら、人が依存の変更を先にベースのブランチに入れるか、設定の sandbox.allow に足してください（足すと、作業役が中身を外に出せます）`,
        ]),
    ...record.notAllowed.map(
      ({ host, reason }) =>
        `lock ファイルの取得先の \`${host}\` は許していません：${reason}。要るなら、1 つのホストを指す名前（FQDN）で届くレジストリにするか、そのホストを人が設定の sandbox.allow に足してください`,
    ),
    ...(record.unreadable.length === 0
      ? []
      : [
          `lock ファイル（${list(record.unreadable)}）の取得先を読めなかったので、公式のレジストリだけを許します。ほかのレジストリを使っているなら、lock ファイルを作り直すか、そのホストを人が設定の sandbox.allow に足してください`,
        ]),
  ];
}
