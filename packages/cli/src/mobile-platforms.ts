/**
 * スマホの E2E を、この機械で動かせる OS の判定（docs/decisions.md「M7 #235」）。
 *
 * iOS のシミュレーターは macOS と Xcode でだけ動く。Android のエミュレーターはハードウェアの仮想化が要る（Linux は
 * KVM、Windows はハイパーバイザー プラットフォーム、macOS はそのまま）。設定の `e2e.platforms` に書いた OS のうち、
 * ここで動かせないと判定したものは、検証ゲートが動かさずに「未確認」として記録し、合格しても人に回す
 * （approval.ts の `mobile_platform_unverified`）。作業役のせいにはしない。
 *
 * 判定は道具の有無と状態だけで決める：
 * - ios：macOS で、`xcrun simctl list runtimes` が終了コード 0 で iOS のランタイムを 1 つ以上返す
 * - android：`adb version` が終了コード 0 で終わり、`emulator -accel-check` が終了コード 0 で終わる（仮想化が使える）
 *
 * 環境変数 `OKLOOM_MOBILE_PLATFORMS`（`android,ios` のようなカンマ区切り。`none` は何も動かさない）があれば、道具を
 * 確かめずにそれを動かせる OS とする。テストと、この機械で動かす OS を利用者が絞るときに使う。
 */
import { spawnSync } from "node:child_process";
import { posix } from "node:path";
import { MOBILE_PLATFORMS, type MobilePlatform, type OkloomConfig } from "./config.ts";

export const MOBILE_PLATFORMS_ENV = "OKLOOM_MOBILE_PLATFORMS";

/** 判定のために動かす道具 1 つの上限。止まったときに抜け出すための安全の上限 */
const PROBE_TIMEOUT_MS = 60_000;

/** 動かせない OS と、その理由 */
export type UnverifiedPlatform = {
  readonly platform: MobilePlatform;
  readonly reason: string;
};

export type PlatformAvailability = {
  /** 設定に書いてあり、この機械で動かせる OS（MOBILE_PLATFORMS の順） */
  readonly available: readonly MobilePlatform[];
  /** 設定に書いてあるが、この機械で動かせない OS */
  readonly unverified: readonly UnverifiedPlatform[];
};

/** 道具を 1 つ動かした結果。起動できなければ status は null */
export type ProbeRun = (
  command: string,
  args: readonly string[],
) => { readonly status: number | null; readonly stdout: string };

const runTool: ProbeRun = (command, args) => {
  const result = spawnSync(command, [...args], {
    encoding: "utf8",
    timeout: PROBE_TIMEOUT_MS,
    windowsHide: true,
    // Windows の adb.exe・emulator.exe も PATH から探す
    shell: false,
  });
  return {
    status: result.error === undefined ? result.status : null,
    stdout: typeof result.stdout === "string" ? result.stdout : "",
  };
};

/** 1 つの OS を、この機械で動かせるか。動かせれば null、動かせなければ理由 */
export function probePlatform(
  platform: MobilePlatform,
  options: { readonly os?: NodeJS.Platform; readonly run?: ProbeRun } = {},
): string | null {
  const os = options.os ?? process.platform;
  const run = options.run ?? runTool;
  if (platform === "ios") {
    if (os !== "darwin") return "iOS のシミュレーターは macOS でだけ動きます";
    const simctl = run("xcrun", ["simctl", "list", "runtimes"]);
    if (simctl.status === null) return "xcrun を起動できません（Xcode が入っていません）";
    if (simctl.status !== 0)
      return `xcrun simctl が終了コード ${simctl.status} で終わりました（Xcode の初回の設定が済んでいない、など）`;
    if (!/^iOS\s/m.test(simctl.stdout)) return "iOS のシミュレーターのランタイムが入っていません";
    return null;
  }
  const adb = run("adb", ["version"]);
  if (adb.status !== 0)
    return "adb を起動できません（Android SDK の platform-tools が PATH にありません）";
  const accel = run("emulator", ["-accel-check"]);
  if (accel.status === null)
    return "emulator を起動できません（Android SDK の emulator が PATH にありません）";
  if (accel.status !== 0)
    return os === "linux"
      ? "Android のエミュレーターの仮想化（KVM）を使えません（/dev/kvm の権限か、入れ子の仮想化）"
      : os === "win32"
        ? "Android のエミュレーターの仮想化を使えません（Windows ハイパーバイザー プラットフォームが有効でない、など）"
        : "Android のエミュレーターの仮想化を使えません";
  return null;
}

/** 環境変数で決めた、動かせる OS。書いていなければ null */
function fromEnv(env: NodeJS.ProcessEnv): readonly MobilePlatform[] | null {
  const value = env[MOBILE_PLATFORMS_ENV];
  if (value === undefined || value.trim() === "") return null;
  if (value.trim() === "none") return [];
  return MOBILE_PLATFORMS.filter((p) =>
    value
      .split(",")
      .map((w) => w.trim().toLowerCase())
      .includes(p),
  );
}

/** 設定の e2e.platforms に書いた OS を、この機械で動かせるものと動かせないものに分ける */
export function platformAvailability(
  config: Pick<OkloomConfig, "e2e">,
  options: {
    readonly env?: NodeJS.ProcessEnv;
    readonly os?: NodeJS.Platform;
    readonly run?: ProbeRun;
  } = {},
): PlatformAvailability {
  const declared = MOBILE_PLATFORMS.filter((p) => config.e2e.platforms[p] !== undefined);
  if (declared.length === 0) return { available: [], unverified: [] };
  const forced = fromEnv(options.env ?? process.env);
  const available: MobilePlatform[] = [];
  const unverified: UnverifiedPlatform[] = [];
  for (const platform of declared) {
    const reason =
      forced === null
        ? probePlatform(platform, options)
        : forced.includes(platform)
          ? null
          : `環境変数 ${MOBILE_PLATFORMS_ENV} で動かさないとしています`;
    if (reason === null) available.push(platform);
    else unverified.push({ platform, reason });
  }
  return { available, unverified };
}

/** 動かせる OS の E2E のコマンド（設定の e2e.commands の後に、OS の順に並べる） */
export function platformCommands(
  config: Pick<OkloomConfig, "e2e">,
  available: readonly MobilePlatform[],
): string[] {
  return available.flatMap((p) => config.e2e.platforms[p]?.commands ?? []);
}

/** すべての OS のコマンド（本番に触れるコマンドの確かめなど、動かすかによらず見るもの） */
export function allPlatformCommands(config: Pick<OkloomConfig, "e2e">): string[] {
  return MOBILE_PLATFORMS.flatMap((p) => config.e2e.platforms[p]?.commands ?? []);
}

export const PLATFORM_LABELS: Readonly<Record<MobilePlatform, string>> = {
  android: "Android",
  ios: "iOS",
};

/**
 * 作業役に見せる E2E のコマンド。OS ごとのコマンドには、OS と「この機械で動かせるときだけ動く」ことを添える
 */
export function describedE2eCommands(config: Pick<OkloomConfig, "e2e">): string[] {
  return [
    ...config.e2e.commands,
    ...MOBILE_PLATFORMS.flatMap((p) =>
      (config.e2e.platforms[p]?.commands ?? []).map(
        (c) =>
          `${c}（${PLATFORM_LABELS[p]} の E2E。検証ゲートは、この機械で ${PLATFORM_LABELS[p]} を動かせるときだけ動かす）`,
      ),
    ),
  ];
}

/**
 * コマンドの引数のどれかが、path（プロジェクトからの相対、`/` 区切り）のファイルそのものか、上のディレクトリを指しているか。
 * プロジェクトの直下（`.` など）だけを指すものは、指していると数えない
 */
export function commandNames(command: string, path: string): boolean {
  const words = command.match(/"[^"]*"|'[^']*'|[^\s"';&|()<>=]+/g) ?? [];
  return words.some((word) => {
    const named = posix
      .normalize(word.replace(/^(["'])(.*)\1$/, "$2").replaceAll("\\", "/"))
      .replace(/\/+$/, "");
    return named !== "" && named !== "." && (path === named || path.startsWith(`${named}/`));
  });
}

/**
 * E2E の置き場所の中の再現テストのうち、動かせない OS の E2E だけのもの（docs/decisions.md「#469」）。E2E のコマンドを
 * 1 つも動かしていなければ、すべて。動かしたものがあれば、動かせない OS のコマンドだけが名指ししているもの
 */
export function testsOnlyOnUnverified(
  config: Pick<OkloomConfig, "e2e">,
  unverified: readonly UnverifiedPlatform[],
  ran: readonly string[],
  tests: readonly string[],
): string[] {
  if (unverified.length === 0) return [];
  if (ran.length === 0) return [...tests];
  const missed = platformCommands(
    config,
    unverified.map(({ platform }) => platform),
  );
  const named = (commands: readonly string[], path: string): boolean =>
    commands.some((command) => commandNames(command, path));
  return tests.filter((path) => named(missed, path) && !named(ran, path));
}
