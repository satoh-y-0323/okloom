/**
 * `okloom init --commands --run` で、setup・check・E2E を observe のサンドボックス（sandbox.ts）でも動かし、許していない
 * 接続先を設定の `sandbox.allow` の案にする（docs/decisions.md「#374」）。
 *
 * srt は、どのコマンドの接続かを尋ねる関数に渡さない。init はコマンドを 1 つずつ動かすので、動かしているコマンドに
 * 紐づける。通る・落ちるの判定はサンドボックスの外で動かした結果で決め（readiness.ts の runProject）、ここは判定を変えない。
 */
import { spawnSync } from "node:child_process";
import { isIP } from "node:net";
import { resolve } from "node:path";
import type { Stage } from "./command-discovery.ts";
import { type SandboxSettings, sandboxHostProblem } from "./config.ts";
import type { Attempt, CommandResult, Executor } from "./readiness.ts";
import {
  broadAllowed,
  type openSandbox,
  type SandboxSession,
  srtVersionProblem,
} from "./sandbox.ts";
import { loadPacks } from "./stack-pack.ts";
import { worktreeGit } from "./worktree-guard.ts";

/** 接続先につなごうとしたコマンド */
export type HostSource = { readonly stage: Stage; readonly command: string };

/** 1 つのプロジェクトの、observe で動かした記録（readiness.json の projects[].sandbox） */
export type SandboxObservation = {
  readonly platform: string;
  /** 設定の案の sandbox.allow に足した接続先と根拠 */
  readonly added: readonly { readonly host: string; readonly seen: readonly HostSource[] }[];
  /** 案に入れずに示すだけの接続先と、その理由 */
  readonly notAdded: readonly {
    readonly host: string;
    readonly reason: string;
    readonly seen: readonly HostSource[];
  }[];
  /** 設定の sandbox.outside にあるので observe で動かさなかった段 */
  readonly outside: readonly Stage[];
};

/** 案が 0 件のときも添える、observe で見えないもの */
export const OBSERVE_LIMITS =
  "observe で見えない接続先がある：マシンにあるキャッシュで済んだ取得と、環境変数のプロキシを使わない道具の接続（Linux では中で失敗し、記録に残らない）。作業役と評価役だけが使う接続先も、ここには出ない";

/**
 * 名前で届く、クラウドのメタデータの窓口（認証情報を返す）。出典：Google Cloud「View and query VM metadata」
 * （https://docs.cloud.google.com/compute/docs/metadata/querying-metadata 。取得日 2026-12-22）。
 * ほかのクラウドの窓口は IP アドレス（169.254.169.254 など）なので、IP アドレスとして外れる
 */
const METADATA_HOSTS = ["metadata.google.internal", "metadata.goog"];

/** `ホスト[:ポート]` を分ける。コロンが 2 つ以上なら IPv6 */
function splitHost(entry: string): { host: string; port: string | null } {
  const bracketed = /^\[([^\]]+)\](?::(\d+))?$/.exec(entry);
  if (bracketed !== null) return { host: bracketed[1] ?? "", port: bracketed[2] ?? null };
  const match = /^([^:]+):(\d+)$/.exec(entry);
  return match === null
    ? { host: entry, port: null }
    : { host: match[1] ?? "", port: match[2] ?? null };
}

/** 案に入れない理由。入れてよければ null */
export function notAddedReason(entry: string): string | null {
  const host = splitHost(entry).host.toLowerCase().replace(/\.$/, "");
  if (isIP(host) !== 0 || host.includes(":")) {
    return "IP アドレス（クラウドのメタデータの窓口や、サンドボックスの外のネットワークに届きうる）";
  }
  if (host === "localhost" || host.endsWith(".localhost")) {
    return "localhost（許すと、サンドボックスの外のこのマシンのサービスに届く）";
  }
  if (METADATA_HOSTS.includes(host)) return "クラウドのメタデータの窓口（認証情報を返す）";
  if (!host.includes(".")) {
    return "点のない 1 語のホスト名（動かすネットワークによって違う相手に届く）";
  }
  if (broadAllowed([entry]).length > 0) {
    return "誰でも中身を置けるホスト（許すと、作業役が中身を外に出せる）";
  }
  return sandboxHostProblem(entry) ?? null;
}

/** 人が設定に書いた接続先（ワイルドカード・ポート付きを含む）が、observe で見えた接続先を許しているか */
export function coveredBy(allow: readonly string[], entry: string): boolean {
  const seen = splitHost(entry.toLowerCase());
  return allow.some((pattern) => {
    const allowed = splitHost(pattern.toLowerCase());
    const host = allowed.host.startsWith("*.")
      ? seen.host.endsWith(allowed.host.slice(1))
      : seen.host === allowed.host;
    // sandbox.ts は 443 と 80 のポートを省いて記録する
    const port =
      allowed.port === null ||
      (seen.port === null ? ["443", "80"].includes(allowed.port) : seen.port === allowed.port);
    return host && port;
  });
}

/** 見えた接続先を、案に足すもの・示すだけのものに分ける。existing（人が書いた allow）で足りるものは出さない */
export function classifyHosts(
  seen: ReadonlyMap<string, readonly HostSource[]>,
  existing: readonly string[],
): Pick<SandboxObservation, "added" | "notAdded"> {
  const added: { host: string; seen: readonly HostSource[] }[] = [];
  const notAdded: { host: string; reason: string; seen: readonly HostSource[] }[] = [];
  for (const [host, sources] of [...seen].sort(([a], [b]) => (a < b ? -1 : 1))) {
    if (coveredBy(existing, host)) continue;
    const reason = notAddedReason(host);
    if (reason === null) added.push({ host, seen: sources });
    else notAdded.push({ host, reason, seen: sources });
  }
  return { added, notAdded };
}

/** 1 つのプロジェクトのコマンドを observe で動かす口 */
export type Observer = {
  /** 包んで 1 回動かす。包まない段か、包めなかったら null */
  run(source: HostSource, cwd: string, timeoutMs: number): Promise<Attempt | null>;
  /**
   * 依存のキャッシュなどの置き場所を、中では実行ごとの場所に移しているか（#407）。移していれば、中の setup が入れたもの
   * （Poetry の仮想環境・ブラウザなど）は、外で動かす check と E2E から見えない
   */
  readonly movesCaches: boolean;
  result(): SandboxObservation;
  close(): Promise<void>;
};

/** observe のサンドボックスを開く。効かなければ理由を返す */
export async function openObserver(options: {
  readonly open: typeof openSandbox;
  /** プロジェクトの設定の sandbox（なければ既定値） */
  readonly settings: SandboxSettings;
  readonly worktreeDir: string;
  readonly projectAbs: string;
  readonly execute: Executor;
  readonly say: (text: string) => void;
}): Promise<{ ok: true; observer: Observer } | { ok: false; reason: string }> {
  const { settings, worktreeDir, projectAbs, execute, say } = options;
  const common = spawnSync("git", worktreeGit(["rev-parse", "--git-common-dir"], worktreeDir), {
    cwd: worktreeDir,
    encoding: "utf8",
    windowsHide: true,
  });
  if (common.status !== 0) {
    return { ok: false, reason: `git の共通ディレクトリがわかりません（${common.stderr}）` };
  }
  const seen = new Map<string, HostSource[]>();
  let current: HostSource | null = null;
  const session: SandboxSession = await options.open({
    mode: "observe",
    // 人が書いた allow で足りる接続先も見るため、空にして観察する（足りるものは classifyHosts が除く）
    settings: { ...settings, allow: [] },
    worktreeDir,
    projectAbs,
    gitCommonDir: resolve(worktreeDir, common.stdout.trim()),
    packs: loadPacks(),
    env: process.env,
    onObservedHost: (host) => {
      if (current === null) return;
      const sources = seen.get(host) ?? [];
      if (!sources.includes(current)) sources.push(current);
      seen.set(host, sources);
    },
  });
  const version = srtVersionProblem(session.record().srt);
  if (version !== null) say(`サンドボックスの警告: ${version}\n`);
  if (session.status !== "active") {
    return { ok: false, reason: session.record().reason ?? "理由の記録なし" };
  }
  const outside = new Set<Stage>();
  // ベースのコードだけを動かすので、作業役の起動の前の setup と同じ置き場所を、setup・check・E2E で分け合う（#407）
  const scope = session.scope("base-setup");
  return {
    ok: true,
    observer: {
      movesCaches: (session.record().caches ?? []).some((cache) => cache.place === "moved"),
      async run(source, cwd, timeoutMs) {
        if ((settings.outside as readonly string[]).includes(source.stage)) {
          outside.add(source.stage);
          return null;
        }
        current = source;
        try {
          return await execute(
            source.command,
            cwd,
            timeoutMs,
            scope.wrapper(source.stage, cwd) ?? undefined,
          );
        } catch (error) {
          say(
            `  サンドボックスで包めません: ${error instanceof Error ? error.message : String(error)}\n`,
          );
          return null;
        } finally {
          current = null;
        }
      },
      result: () => ({
        platform: process.platform,
        ...classifyHosts(seen, settings.allow),
        outside: [...outside],
      }),
      close: () => session.close(),
    },
  };
}

const sourcesText = (sources: readonly HostSource[]): string =>
  sources.map((s) => `${s.stage} の \`${s.command}\``).join("、");

/** observe の結果の行（端末と PR の本文で同じ。字下げは呼ぶ側が付ける） */
export function observationLines(
  observation: SandboxObservation,
  commands: readonly CommandResult[],
): string[] {
  const lines = [
    observation.added.length === 0
      ? "- 設定の案の `sandbox.allow` に足す接続先は見つからなかった"
      : "- 設定の案の `sandbox.allow` に足した接続先（作業役・評価役を含むすべての段に効く）：",
    ...observation.added.map((a) => `  - \`${a.host}\`（根拠：${sourcesText(a.seen)}）`),
  ];
  if (observation.notAdded.length > 0) {
    lines.push(
      "- 案に入れていない接続先（要るかは人が決める）：",
      ...observation.notAdded.map(
        (n) => `  - \`${n.host}\`：${n.reason}（根拠：${sourcesText(n.seen)}）`,
      ),
    );
  }
  const failed = commands.filter(
    (c) => c.verdict === "pass" && c.sandboxOutcome !== undefined && c.sandboxOutcome !== "pass",
  );
  if (failed.length > 0) {
    lines.push(
      "- サンドボックスの外では通り、中では通らないコマンド（プロキシを使わない接続・外の localhost・中で動かない道具が考えられる。直せなければ、段を設定の `sandbox.outside` に書くとサンドボックスの外で動かす）：",
      ...failed.map((c) => `  - ${c.stage} の \`${c.command}\``),
    );
  }
  if (observation.outside.length > 0) {
    lines.push(
      `- 設定の \`sandbox.outside\` にあるので observe で動かしていない段：${observation.outside.join("・")}`,
    );
  }
  lines.push(`- ${OBSERVE_LIMITS}`);
  return lines;
}
