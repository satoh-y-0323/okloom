/**
 * 準備の状況の報告（`okloom init --commands --run`。docs/decisions.md「M3 #91」）。
 *
 * コマンドの候補（command-discovery.ts）を一時的な git worktree で実際に動かし、通る・落ちる・時間切れ・
 * コマンドがない・不安定（同じコマンドを繰り返して結果が変わる）を判定する。結果から、準備完了の条件
 * （チェックが通る・E2E が 1 本以上通る・評価セットがある。評価セットは eval-set.ts）に照らして足りないものを挙げ、
 * `.okloom/config.json` の案（setup・check・e2e と evidence・単体テストなどの置き場所（tests。test-paths.ts）・protectedPaths・不合格の上限・承認判定の規則）を作って、設定の検証にかける。
 *
 * 報告は `.okloom/readiness.json`（版 2）に書き、後の段（#94 のプロジェクト層と設定の生成、`okloom ready` の準備完了の判定）が
 * `readReadinessFile` で読む。
 */
import {
  type Dirent,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { dependencyFiles } from "./approval.ts";
import type {
  Candidate,
  Category,
  Excluded,
  ProjectCommands,
  Stage,
  Undecided,
} from "./command-discovery.ts";
import { commandsHowTo, e2eDirs, FIRST_E2E_HINT } from "./command-discovery.ts";
import {
  DEFAULT_APPROVAL,
  DEFAULT_COMMAND_TIMEOUT_SECONDS,
  DEFAULT_MAX_FAILURES,
  DEFAULT_PROFILE,
  DEFAULT_SANDBOX,
  type IncidentSeverity,
  MOBILE_PLATFORMS,
  type MobilePlatform,
  type Mode,
  type ProcessProfile,
  type SandboxSettings,
  validateConfig,
} from "./config.ts";
import { type EvalSet, evalSetProblems } from "./eval-set.ts";
import { executeCommand } from "./gate.ts";
import { createPathHider } from "./local-paths.ts";
import { platformAvailability } from "./mobile-platforms.ts";
import { systemFallbackEncoding } from "./output-encoding.ts";
import {
  groupMarkerLanguageOf,
  hasUnknownLanguage,
  isProjectMarker,
  LANGUAGE_BUILD_OUTPUTS,
  nestedProjectDirs,
} from "./project-markers.ts";
import { createRedactor } from "./redact.ts";
import { writeJsonInside } from "./safe-write.ts";
import type { CommandWrapper } from "./sandbox.ts";
import type { SandboxEnforceCheck } from "./sandbox-enforce.ts";
import type { Observer, SandboxObservation } from "./sandbox-observe.ts";
import type { Project } from "./stack.ts";
import type { RepoView } from "./stack-detect.ts";
import { discoverTestPaths, type TestPathReport } from "./test-paths.ts";
import { guardWorktree, runGit } from "./worktree-guard.ts";
import { discardScratchWorktree } from "./worktree-removal.ts";

/** ファイルの形の版。形を変えたら上げる（2：評価セットを判定する。M3 #95） */
export const READINESS_FILE_VERSION = 2;

/** 報告の置き場所（init をかけたディレクトリからの相対パス） */
export const READINESS_FILE = ".okloom/readiness.json";

/** 同じコマンドを動かす回数の既定値。結果が 1 回でも違えば不安定とする */
export const DEFAULT_RUNS = 3;

/** 1 つのコマンドの時間の上限の既定値（秒）。設定の commandTimeoutSeconds の既定値と同じ */
export const DEFAULT_TIMEOUT_SECONDS = DEFAULT_COMMAND_TIMEOUT_SECONDS;

/** 1 回の実行の結果 */
export type Attempt = {
  readonly exitCode: number | null;
  readonly signal: string | null;
  readonly timedOut: boolean;
  /** 起動できなかった理由。起動できたら null */
  readonly spawnError: string | null;
  readonly durationMs: number;
  /** 出力の末尾 */
  readonly outputTail: string;
};

/** 1 回の結果の分類。missing はコマンド（道具）がない */
export type Outcome = "pass" | "fail" | "timeout" | "missing";

/** 繰り返した結果のまとめ。flaky は回によって結果が違う。skipped は setup が落ちたなどで動かしていない */
export type Verdict = Outcome | "flaky" | "skipped";

export type CommandResult = Candidate & {
  readonly verdict: Verdict;
  /** 回ごとの分類 */
  readonly outcomes: readonly Outcome[];
  readonly attempts: readonly Attempt[];
  /** E2E が作ったファイル（プロジェクトからの相対パス。ディレクトリは `/` で終わる）。E2E でなければ空 */
  readonly evidence: readonly string[];
  /**
   * E2E が作ったが、setup か check も書く場所か、1 回しか動かしていない中の場所なので、証拠と見分けられないもの。人が stack.json の commands の evidence で
   * 決める（#409）。なければ書かない
   */
  readonly evidenceCandidates?: readonly string[];
  /** 人が evidence に書いたが、E2E の後に新しいファイルがなかった場所（#409）。なければ書かない */
  readonly evidenceMissing?: readonly string[];
  /** 動かさなかった理由など。なければ null */
  readonly reason: string | null;
  /**
   * スマホの OS ごとの E2E で、この機械ではその OS を動かせないので動かさなかったときの理由（M7 #235）。
   * 動かしたか、OS ごとの E2E でなければ書かない
   */
  readonly unverifiedPlatform?: string;
  /**
   * observe のサンドボックスの中で 1 回動かした結果（#374）。判定（verdict）はサンドボックスの外で動かした結果で決める。中で動かして
   * いなければ書かない
   */
  readonly sandboxOutcome?: Outcome;
};

export const GAP_KINDS = [
  "commands-undecided",
  "install-missing",
  "setup-failed",
  "check-missing",
  "check-category-missing",
  "check-not-passing",
  "flaky",
  "e2e-missing",
  "e2e-not-passing",
  "e2e-no-evidence",
  "e2e-platform-unverified",
  "eval-set-missing",
  "eval-set-invalid",
  "tests-missing",
  "config-invalid",
] as const;
export type GapKind = (typeof GAP_KINDS)[number];

/** 足りないもの。commands は関係するコマンド */
export type Gap = {
  readonly kind: GapKind;
  readonly message: string;
  readonly commands: readonly string[];
};

/** 準備完了の条件ごとの状況。評価セットは、動かしたコミット（worktree）にある事例を数える */
export type Criteria = {
  readonly checkPasses: boolean;
  readonly e2ePasses: boolean;
  readonly evalSet: boolean;
};

/**
 * 設定の案に入れる承認判定の規則（docs/decisions.md「M3 #107」）。差分の大きさの上限だけで、
 * 人に回すパスとラベルは入れない。init の PR を人が承認してから効く。正本は config.ts（組織パックの重ね合わせも使う）
 */
export { DEFAULT_APPROVAL };

/** 設定の案。`.okloom/config.json` と同じ形で、ラベルは既定の `okloom` だけを入れる */
export type DraftConfig = {
  readonly version: 1;
  readonly setup: readonly string[];
  readonly check: { readonly commands: readonly string[] };
  readonly e2e: {
    readonly commands: readonly string[];
    readonly evidence: readonly string[];
    /**
     * E2E のテストの置き場所（protectedPaths に入れる E2E のテストのディレクトリと同じ）。作業役は Issue の求める
     * 仕様の変化に合わせてここを変えられ、評価役が判定する（decisions.md「M4 #88」）。M4 #88 より前の報告にはない
     */
    readonly tests?: readonly string[];
    /** スマホの OS ごとの E2E（M7 #235）。なければ書かない */
    readonly platforms?: Partial<Record<MobilePlatform, { readonly commands: readonly string[] }>>;
  };
  /**
   * 単体テストなどの置き場所（test-paths.ts で見つけたもの）。見つからなければ書かない（設定の既定値の空と同じ）。
   * 障害の Issue の再現テストをここで見分ける（decisions.md「M6 #200」「M6 #222」）。M6 #222 より前の報告にはない
   */
  readonly tests?: readonly string[];
  readonly protectedPaths: readonly string[];
  readonly issueLabels: readonly string[];
  readonly maxFailures: number;
  readonly approval: { readonly maxChangedFiles: number; readonly maxChangedLines: number };
  /**
   * プロセスプロファイル。コマンドを動かしても決まらないので既定の agile を書き、変えるかは人が決める
   * （decisions.md「M5 #166」）。M5 #166 より前の報告にはない
   */
  readonly profile?: ProcessProfile;
  /** コマンドを動かした時間の上限（`--timeout`）。既定と違うときだけ書く（decisions.md「#410」） */
  readonly commandTimeoutSeconds?: number;
  /**
   * 人が設定に書いた sandbox をそのまま残し（decisions.md「#420」）、allow に observe で足りなかった接続先を足す（「#374」）。
   * 空の項目は書かない
   */
  readonly sandbox?: Partial<SandboxSettings>;
  /**
   * 人が書いた modes.sandbox か、enforce で全部通ったときの enforce（decisions.md「#420」）。どちらでもなければ書かない
   * （既定の off）
   */
  readonly modes?: { readonly sandbox: Mode };
  /**
   * 障害の Issue の見分け方。`okloom init --project-layer` が既定のラベルを書き、障害用の Issue テンプレートと
   * そろえる（decisions.md「M6 #199」）。コマンドの報告（`--commands`）には入れない
   */
  readonly incident?: {
    readonly labels: readonly string[];
    readonly severityLabels?: { readonly [K in IncidentSeverity]?: readonly string[] };
    readonly defaultSeverity?: IncidentSeverity;
    readonly securityLabels?: readonly string[];
  };
};

export type ProjectReport = {
  readonly path: string;
  readonly commands: readonly CommandResult[];
  readonly excluded: readonly Excluded[];
  readonly notes: readonly string[];
  /** 種類を決めていないコマンド（#409）。なければ書かない。#409 より前の報告にはない */
  readonly undecided?: readonly Undecided[];
  /** Okloom が道具の知識を持たない言語を含むか（#409）。含まなければ書かない */
  readonly unknownLanguage?: true;
  readonly criteria: Criteria;
  readonly gaps: readonly Gap[];
  /**
   * 単体テストなどの置き場所を見つけた根拠と、入れなかったもの（decisions.md「M6 #222」）。M6 #222 より前の報告にはない
   */
  readonly tests?: TestPathReport;
  /** observe のサンドボックスで見えた接続先と根拠（#374）。サンドボックスが効かなければ書かない */
  readonly sandbox?: SandboxObservation;
  /** 設定の案を enforce のサンドボックスで動かして確かめた結果（#420）。#420 より前の報告と、確かめない骨組みにはない */
  readonly sandboxEnforce?: SandboxEnforceCheck;
  /** 設定の案。置き場所は `<path>/.okloom/config.json` */
  readonly config: DraftConfig;
  /** 案を設定の検証（config.ts の validateConfig）にかけて出た問題。通れば空 */
  readonly configProblems: readonly string[];
};

/** `.okloom/readiness.json` の中身 */
export type ReadinessFile = {
  readonly version: typeof READINESS_FILE_VERSION;
  readonly generatedAt: string;
  /** 材料にした `.okloom/stack.json` の確定の時刻 */
  readonly stackConfirmedAt: string;
  /** どこで動かしたか。commit は worktree に取り出したコミット */
  readonly location: {
    readonly kind: "worktree";
    readonly commit: string;
    /** 手元にコミットしていない変更があったか（あっても worktree には入らない） */
    readonly uncommittedChanges: boolean;
  };
  readonly runs: number;
  readonly timeoutSeconds: number;
  readonly projects: readonly ProjectReport[];
};

/**
 * 1 つのコマンドを動かす関数。テストで差し替える。sandbox を渡せば包んで動かす（#374）。log は出力のログを書くファイル
 * （省略時は決めた置き場所の連番）
 */
export type Executor = (
  command: string,
  cwd: string,
  timeoutMs: number,
  sandbox?: CommandWrapper,
  log?: string,
) => Promise<Attempt>;

/** 進み具合を伝える関数 */
export type Progress = (text: string) => void;

/** 1 回の結果を分類する。シェルが「コマンドがない」ときに返す終了コードは、sh が 127、cmd.exe が 9009 */
export function outcomeOf(attempt: Attempt): Outcome {
  if (attempt.timedOut) return "timeout";
  if (attempt.spawnError !== null) return "missing";
  if (attempt.exitCode === 0) return "pass";
  if (attempt.exitCode === 127 || attempt.exitCode === 9009) return "missing";
  return "fail";
}

/** 繰り返した結果をまとめる。どれか 1 回でも違えば不安定 */
export function verdictOf(outcomes: readonly Outcome[]): Verdict {
  const [first] = outcomes;
  if (first === undefined) return "skipped";
  return outcomes.every((o) => o === first) ? first : "flaky";
}

/** E2E が作ったファイルを見分けるときに、数えないもの（道具のキャッシュなど） */
const NOT_EVIDENCE = new Set([
  ".git",
  "node_modules",
  ".venv",
  "venv",
  "__pycache__",
  ".pytest_cache",
  ".mypy_cache",
  ".ruff_cache",
  ".cache",
  ".okloom",
]);

/** 作り直せるキャッシュのディレクトリに道具が置く、言語に依らない印のファイル（https://bford.info/cachedir/） */
const CACHE_TAG = "CACHEDIR.TAG";

/** ディレクトリの下のファイルの大きさと更新時刻（キャッシュなどは入らない）。キーは `/` 区切りの相対パス */
export function snapshot(dir: string): Map<string, string> {
  const out = new Map<string, string>();
  const walk = (abs: string, prefix: string): void => {
    let entries: Dirent[];
    try {
      entries = readdirSync(abs, { withFileTypes: true });
    } catch {
      return;
    }
    if (prefix !== "" && entries.some((e) => e.name === CACHE_TAG && e.isFile())) return;
    for (const entry of entries) {
      if (NOT_EVIDENCE.has(entry.name)) continue;
      const path = join(abs, entry.name);
      if (entry.isDirectory()) {
        walk(path, `${prefix}${entry.name}/`);
      } else if (entry.isFile()) {
        try {
          const stat = statSync(path);
          out.set(`${prefix}${entry.name}`, `${stat.size}:${stat.mtimeMs}`);
        } catch {
          // 消えた
        }
      }
    }
  };
  walk(dir, "");
  return out;
}

/**
 * ビルドの出力の置き場所（プロジェクトの直下）。E2E の前にビルドするもの（`npm run build && playwright test` など）が
 * 作るので、証拠には数えない（M7 #234）
 */
const BUILD_OUTPUTS = new Set([
  "dist",
  "build",
  ".next",
  ".nuxt",
  ".svelte-kit",
  ".turbo",
  ".parcel-cache",
  // Dart・Flutter と Gradle の作業の置き場所（M7 #235）
  ".dart_tool",
  ".gradle",
  ".kotlin",
]);

/**
 * コマンドの前後のファイルの違いから、コマンドが作ったもの（証拠の置き場所）を決める。
 * git が追跡しているファイルとビルドの出力は数えない。git が追跡しているファイルのある直下のディレクトリ
 * （スマホのアプリの `android/`・`ios/` など）に作られたものも、ビルドの道具が作るものとして数えない（M7 #235）。
 * プロジェクトの直下のディレクトリ（`test-results/`）か、直下のファイルにまとめる。
 */
export function evidenceOf(
  before: ReadonlyMap<string, string>,
  after: ReadonlyMap<string, string>,
  tracked: ReadonlySet<string>,
): string[] {
  const trackedDirs = new Set(
    [...tracked]
      .filter((path) => path.includes("/"))
      .map((path) => path.slice(0, path.indexOf("/"))),
  );
  const paths = new Set<string>();
  for (const [path, state] of after) {
    if (before.get(path) === state || tracked.has(path)) continue;
    if (path.endsWith(".tsbuildinfo")) continue;
    const slash = path.indexOf("/");
    if (slash !== -1 && BUILD_OUTPUTS.has(path.slice(0, slash))) continue;
    if (slash !== -1 && trackedDirs.has(path.slice(0, slash))) continue;
    paths.add(slash === -1 ? path : `${path.slice(0, slash + 1)}`);
  }
  return [...paths].sort();
}

/**
 * コマンドの前後で変わったものを、git の管理するファイルを含まない、いちばん上のディレクトリ（`crates/app/e2e-results/` など）
 * にまとめる。Okloom が道具の知識を持たない言語のプロジェクトで使う（#409）。evidenceOf は直下のディレクトリしか見ない
 */
export function untrackedUnitsOf(
  before: ReadonlyMap<string, string>,
  after: ReadonlyMap<string, string>,
  tracked: ReadonlySet<string>,
): string[] {
  const trackedDirs = new Set<string>();
  for (const path of tracked) {
    const segments = path.split("/");
    for (let i = 1; i < segments.length; i++) trackedDirs.add(segments.slice(0, i).join("/"));
  }
  const units = new Set<string>();
  for (const [path, state] of after) {
    if (before.get(path) === state || tracked.has(path)) continue;
    const segments = path.split("/");
    if (segments.slice(0, -1).some((s) => BUILD_OUTPUTS.has(s) || LANGUAGE_BUILD_OUTPUTS.has(s))) {
      continue;
    }
    let unit = path;
    for (let i = 1; i < segments.length; i++) {
      const dir = segments.slice(0, i).join("/");
      if (trackedDirs.has(dir)) continue;
      unit = `${dir}/`;
      break;
    }
    units.add(unit);
  }
  return [...units].sort();
}

/**
 * E2E の 1 回目が作ったものを、証拠かもしれない場所に分ける。Okloom が道具の知識を持たない言語のプロジェクトで使う（#409）。
 * - top：evidenceOf が見つけるもの（git が追跡しているファイルのない、直下のディレクトリと直下のファイル）
 * - nested：git が追跡しているファイルのあるディレクトリの中に、丸ごと新しくできたディレクトリ。追跡しているファイルの隣に
 *   できたファイルは、ビルドの道具が置くもの（ラッパーのスクリプトなど）と見分けられないので入れない
 * - shared：そのうち setup か check も書くもの。見分けられないので人が決める
 */
export function evidencePlaces(
  before: ReadonlyMap<string, string>,
  after: ReadonlyMap<string, string>,
  tracked: ReadonlySet<string>,
  writtenBefore: ReadonlySet<string> = new Set(),
): { readonly top: string[]; readonly nested: string[]; readonly shared: string[] } {
  const direct = new Set(evidenceOf(before, after, tracked));
  const units = untrackedUnitsOf(before, after, tracked).filter(
    (unit) => direct.has(unit) || unit.endsWith("/"),
  );
  const own = units.filter((unit) => !writtenBefore.has(unit));
  return {
    top: own.filter((unit) => direct.has(unit)),
    nested: own.filter((unit) => !direct.has(unit)),
    shared: units.filter((unit) => writtenBefore.has(unit)),
  };
}

/** 場所の中のファイル（プロジェクトからの相対パス）。キャッシュなどは入らない */
function filesIn(projectAbs: string, unit: string): string[] {
  if (!unit.endsWith("/")) return existsSync(join(projectAbs, unit)) ? [unit] : [];
  return [...snapshot(join(projectAbs, unit)).keys()].map((file) => `${unit}${file}`);
}

/**
 * 場所のファイルに「まだ書き直されていない」印を付け、その後に 1 つでも書かれた場所だけを選ぶ関数を返す。印は、更新時刻を
 * 1 年先にすること。書き直せば必ず今の時刻になるので、中身が同じでも、ファイルシステムの時刻が粗くても見分けられる。
 * 前もって消さないのは、消すとビルドの出力も作り直されて証拠と見分けられなくなるため。古い時刻にしないのは、ソースより
 * 古い出力と見なされて作り直されるため。印を付けられないファイルは、書かれたことに数えない
 */
export function markUnwritten(
  projectAbs: string,
  units: readonly string[],
  list: (projectAbs: string, unit: string) => string[] = filesIn,
): () => ReadonlySet<string> {
  const YEAR_MS = 365 * 24 * 60 * 60 * 1000;
  const stateOf = (file: string): number | null =>
    statSync(join(projectAbs, file), { throwIfNoEntry: false })?.mtimeMs ?? null;
  const marks = new Map<string, number | null>();
  for (const file of units.flatMap((unit) => list(projectAbs, unit))) {
    const original = stateOf(file);
    if (original === null) continue;
    try {
      const mark = new Date(original + YEAR_MS);
      utimesSync(join(projectAbs, file), mark, mark);
      // ファイルシステムが丸めた値を、印として覚える
      const marked = stateOf(file);
      marks.set(file, marked === original ? null : marked);
    } catch {
      marks.set(file, null);
    }
  }
  return () =>
    new Set(
      units.filter((unit) =>
        list(projectAbs, unit).some((file) => {
          const mark = marks.get(file);
          return mark === undefined || (mark !== null && stateOf(file) !== mark);
        }),
      ),
    );
}

/** 人が書いた証拠の置き場所の中のファイル。キャッシュの印やビルドの出力の名前では除かない */
function filesInPlace(projectAbs: string, place: string): string[] {
  const stat = statSync(join(projectAbs, place), { throwIfNoEntry: false });
  if (stat === undefined) return [];
  if (!stat.isDirectory()) return [place];
  return readdirSync(join(projectAbs, place), { withFileTypes: true, recursive: true })
    .filter((entry) => entry.isFile())
    .map((entry) => relative(projectAbs, join(entry.parentPath, entry.name)));
}

/** git が追跡しているファイル（dir からの相対パス） */
export function trackedFiles(dir: string): Set<string> {
  const result = runGit(["ls-files", "-z", "--", "."], {
    cwd: dir,
    maxBuffer: 256 * 1024 * 1024,
  });
  if (result.status !== 0) return new Set();
  return new Set(result.stdout.split("\0").filter((f) => f !== ""));
}

export type RunOptions = {
  readonly runs: number;
  readonly timeoutMs: number;
  readonly execute: Executor;
  readonly progress: Progress;
  /** 追跡しているファイル（証拠から除く）。既定は git ls-files */
  readonly tracked?: (dir: string) => ReadonlySet<string>;
  /**
   * スマホの OS を、この機械で動かせるか（動かせれば null、動かせなければ理由。M7 #235）。既定は
   * mobile-platforms.ts の判定（環境変数 OKLOOM_MOBILE_PLATFORMS があればそれ）
   */
  readonly platformReason?: (platform: MobilePlatform) => string | null;
  /** observe のサンドボックスで動かす口（#374）。省略時は外でだけ動かす */
  readonly observer?: Observer;
  /**
   * Okloom が道具の知識を持たない言語のプロジェクトか（#409）。true なら、証拠を中のディレクトリでも見分け、setup と check も
   * 書く場所を証拠に数えない
   */
  readonly unknownLanguage?: boolean;
};

/** 既定の、スマホの OS を動かせるかの判定 */
function defaultPlatformReason(platform: MobilePlatform): string | null {
  const { unverified } = platformAvailability({
    e2e: { commands: [], evidence: [], tests: [], platforms: { [platform]: { commands: ["-"] } } },
  });
  return unverified[0]?.reason ?? null;
}

function seconds(ms: number): string {
  return `${(ms / 1000).toFixed(1)} 秒`;
}

const OUTCOME_LABELS: Readonly<Record<Verdict, string>> = {
  pass: "通る",
  fail: "落ちる",
  timeout: "時間切れ",
  missing: "コマンドがない",
  flaky: "不安定",
  skipped: "動かしていない",
};

export function verdictLabel(verdict: Verdict): string {
  return OUTCOME_LABELS[verdict];
}

/**
 * 1 つのプロジェクトの候補を動かす。setup は 1 回ずつ順に動かし、落ちたらそこで止めて check と E2E を動かさない。
 * check と E2E は、全部を 1 巡ずつ runs 回繰り返す（前の回の結果が後の回に響くものも見つけるため）。
 * 1 回目に「コマンドがない」になったものは繰り返さない。E2E の 1 回目の前後で、作ったファイルを証拠として拾う。
 *
 * observer があれば（#374）、setup は先に observe で動かす（外で先に動かすと、取ってきた依存のキャッシュで接続先が見えなくなる）。
 * 落ちたときと、置き場所を中だけ移しているとき（中で入れたものが外の check と E2E から見えない。#420）は、続けて外で動かし直す。check と E2E は、外で全部通ったものだけを終わりに 1 回ずつ observe で動かす。
 */
export async function runProject(
  project: ProjectCommands,
  projectAbs: string,
  options: RunOptions,
): Promise<CommandResult[]> {
  const state = new Map<
    Candidate,
    {
      outcomes: Outcome[];
      attempts: Attempt[];
      evidence: string[];
      evidenceCandidates?: string[];
      evidenceMissing?: string[];
      reason: string | null;
      unverifiedPlatform?: string;
      sandboxOutcome?: Outcome;
    }
  >();
  const platformReason = options.platformReason ?? defaultPlatformReason;
  const reasons = new Map<MobilePlatform, string | null>();
  for (const candidate of project.candidates) {
    state.set(candidate, { outcomes: [], attempts: [], evidence: [], reason: null });
    if (candidate.platform === undefined) continue;
    if (!reasons.has(candidate.platform))
      reasons.set(candidate.platform, platformReason(candidate.platform));
    const unavailable = reasons.get(candidate.platform) ?? null;
    const entry = state.get(candidate);
    if (unavailable !== null && entry !== undefined) {
      entry.reason = `この機械では ${candidate.platform} の E2E を動かせない: ${unavailable}`;
      entry.unverifiedPlatform = unavailable;
    }
  }
  const once = async (candidate: Candidate, label: string): Promise<Outcome> => {
    options.progress(`  ${label} ${candidate.command} …`);
    const attempt = await options.execute(candidate.command, projectAbs, options.timeoutMs);
    const outcome = outcomeOf(attempt);
    const entry = state.get(candidate);
    entry?.attempts.push(attempt);
    entry?.outcomes.push(outcome);
    options.progress(` ${verdictLabel(outcome)}（${seconds(attempt.durationMs)}）\n`);
    return outcome;
  };

  /** observe のサンドボックスで 1 回動かす。動かさなければ null */
  const observe = async (candidate: Candidate): Promise<Attempt | null> => {
    if (options.observer === undefined) return null;
    options.progress(`  ${candidate.stage}（observe） ${candidate.command} …\n`);
    const attempt = await options.observer.run(
      { stage: candidate.stage, command: candidate.command },
      projectAbs,
      options.timeoutMs,
    );
    const entry = state.get(candidate);
    if (attempt === null || entry === undefined) return null;
    entry.sandboxOutcome = outcomeOf(attempt);
    options.progress(
      `    ${verdictLabel(entry.sandboxOutcome)}（${seconds(attempt.durationMs)}）\n`,
    );
    return attempt;
  };

  const loose = options.unknownLanguage === true;
  const tracked = (options.tracked ?? trackedFiles)(projectAbs);
  const beforeAll = loose ? snapshot(projectAbs) : null;
  /** E2E の 1 回目。前後のファイルの違いから、証拠を見分ける */
  const firstE2e = async (candidate: Candidate, label: string): Promise<void> => {
    const entry = state.get(candidate);
    if (entry === undefined) return;
    if (candidate.evidence !== undefined) {
      const rewritten = markUnwritten(projectAbs, candidate.evidence, filesInPlace);
      await once(candidate, label);
      const written = rewritten();
      const missing = candidate.evidence.filter((place) => !written.has(place));
      for (const place of candidate.evidence.filter((p) => written.has(p))) {
        const dir = statSync(join(projectAbs, place), { throwIfNoEntry: false })?.isDirectory();
        entry.evidence.push(dir === true ? `${place.replace(/[\\/]+$/, "")}/` : place);
      }
      if (missing.length > 0) entry.evidenceMissing = missing;
      return;
    }
    const before = snapshot(projectAbs);
    await once(candidate, label);
    const after = snapshot(projectAbs);
    if (beforeAll === null) {
      entry.evidence = evidenceOf(before, after, tracked);
      return;
    }
    const places = evidencePlaces(before, after, tracked, writtenBefore);
    found.set(candidate, places);
    // 1 回しか動かさないときは、毎回書くかを確かめられない。中の場所は案にせず、人に決めてもらう
    entry.evidence = places.top;
    const unsure = [...places.nested, ...places.shared].sort();
    if (places.top.length === 0 && unsure.length > 0) entry.evidenceCandidates = unsure;
  };
  /** 1 回目の E2E が作った場所（loose のときだけ） */
  const found = new Map<Candidate, ReturnType<typeof evidencePlaces>>();
  /**
   * E2E の 2 回目。1 回目が作った場所のうち、また書かれたものだけを証拠にする（検証ゲートは毎回、証拠を消してから E2E を
   * 動かすので、本物の証拠は必ず書き直される）。一度作って使い回すビルドの出力は外れる。直下が全部外れたら中の場所を見る
   */
  const secondE2e = async (candidate: Candidate, label: string): Promise<void> => {
    const entry = state.get(candidate);
    const places = found.get(candidate);
    if (entry === undefined || places === undefined) {
      await once(candidate, label);
      return;
    }
    const rewritten = markUnwritten(projectAbs, [...places.top, ...places.nested]);
    await once(candidate, label);
    const written = rewritten();
    const top = places.top.filter((unit) => written.has(unit));
    entry.evidence = top.length > 0 ? top : places.nested.filter((unit) => written.has(unit));
    if (entry.evidence.length === 0 && places.shared.length > 0)
      entry.evidenceCandidates = places.shared;
    else delete entry.evidenceCandidates;
  };
  /** setup と check が書いた場所（loose のときだけ） */
  const writtenBefore = new Set<string>();

  options.progress(`${project.path}（${projectAbs}）\n`);
  let setupFailed: Candidate | null = null;
  for (const candidate of project.candidates.filter((c) => c.stage === "setup")) {
    if (setupFailed !== null) {
      const entry = state.get(candidate);
      if (entry !== undefined) entry.reason = `setup の ${setupFailed.command} が通らなかった`;
      continue;
    }
    const observed = await observe(candidate);
    if (
      observed !== null &&
      outcomeOf(observed) === "pass" &&
      options.observer?.movesCaches !== true
    ) {
      const entry = state.get(candidate);
      entry?.attempts.push(observed);
      entry?.outcomes.push("pass");
      continue;
    }
    if ((await once(candidate, "setup")) !== "pass") setupFailed = candidate;
  }
  const repeated = project.candidates.filter((c) => c.stage !== "setup");
  if (setupFailed !== null) {
    for (const candidate of repeated) {
      const entry = state.get(candidate);
      if (entry !== undefined) entry.reason = `setup の ${setupFailed.command} が通らなかった`;
    }
  } else {
    let checksNoted = false;
    for (let round = 1; round <= options.runs; round++) {
      for (const candidate of repeated) {
        const entry = state.get(candidate);
        if (
          entry === undefined ||
          entry.outcomes[0] === "missing" ||
          entry.unverifiedPlatform !== undefined
        )
          continue;
        const label = `${candidate.stage}（${round}/${options.runs} 回目）`;
        if (candidate.stage === "e2e" && round === 1) {
          if (beforeAll !== null && !checksNoted) {
            for (const unit of untrackedUnitsOf(beforeAll, snapshot(projectAbs), tracked))
              writtenBefore.add(unit);
            checksNoted = true;
          }
          await firstE2e(candidate, label);
        } else if (candidate.stage === "e2e" && round === 2) {
          await secondE2e(candidate, label);
        } else {
          await once(candidate, label);
        }
      }
    }
    for (const candidate of repeated) {
      // スマホの OS ごとの E2E は、いつもサンドボックスの外で動かす（エミュレーターとシミュレーターは中で動かない。#348）
      if (candidate.platform !== undefined) continue;
      if (verdictOf(state.get(candidate)?.outcomes ?? []) === "pass") await observe(candidate);
    }
  }
  return project.candidates.map((candidate) => {
    const entry: NonNullable<ReturnType<typeof state.get>> = state.get(candidate) ?? {
      outcomes: [],
      attempts: [],
      evidence: [],
      reason: null,
    };
    return {
      ...candidate,
      verdict: verdictOf(entry.outcomes),
      outcomes: entry.outcomes,
      attempts: entry.attempts,
      evidence: entry.evidence,
      ...(entry.evidenceCandidates === undefined
        ? {}
        : { evidenceCandidates: entry.evidenceCandidates }),
      ...(entry.evidenceMissing === undefined ? {} : { evidenceMissing: entry.evidenceMissing }),
      reason: entry.reason,
      ...(entry.unverifiedPlatform === undefined
        ? {}
        : { unverifiedPlatform: entry.unverifiedPlatform }),
      ...(entry.sandboxOutcome === undefined ? {} : { sandboxOutcome: entry.sandboxOutcome }),
    };
  });
}

/** 作業役に書き換えさせないほうがよいファイル（プロジェクトの直下にあれば保護の案に入れる） */
const PROTECTED_FILES: readonly RegExp[] = [
  // 実行環境の版
  /^(\.nvmrc|\.node-version|\.python-version|\.tool-versions)$/,
  // チェックと E2E の道具の設定
  /^(tsconfig[\w.-]*\.json|biome\.jsonc?|\.eslintrc(\.[\w]+)?|eslint\.config\.[cm]?[jt]s|\.prettierrc(\.[\w]+)?|prettier\.config\.[cm]?[jt]s|playwright\.config\.[cm]?[jt]s|cypress\.config\.[cm]?[jt]s|vitest\.config\.[cm]?[jt]s|jest\.config\.[cm]?[jt]s|ruff\.toml|\.ruff\.toml|mypy\.ini|\.mypy\.ini|pytest\.ini|tox\.ini|noxfile\.py|\.flake8|Makefile|analysis_options\.yaml)$/,
];

/**
 * 保護されたパスの案：E2E のテストのディレクトリ（仕様テストは作業役に書き換えさせない。architecture.md 8 章）と、
 * 依存の定義・lock・実行環境の版・チェックと E2E の道具の設定。
 */
export function protectedPathsOf(
  view: RepoView,
  projectPath: string,
  project: Project | null = null,
): string[] {
  const prefix = projectPath === "." ? "" : `${projectPath}/`;
  const protect = (name: string): boolean =>
    PROTECTED_FILES.some((pattern) => pattern.test(name)) ||
    isProjectMarker(name) ||
    groupMarkerLanguageOf(name) !== null ||
    dependencyFiles([name]).length > 0;
  // まとめた部品（#409）の印と依存の定義も守る
  const nested = nestedProjectDirs(view.files, projectPath, project?.workspaces);
  const members = (project?.workspaces ?? []).filter(
    (dir) => project !== null && hasUnknownLanguage(project) && !nested.has(dir),
  );
  const files = view.files
    .filter((f) => f.startsWith(prefix))
    .filter((f) => {
      const rel = f.slice(prefix.length);
      const slash = f.lastIndexOf("/");
      return !rel.includes("/") || members.includes(f.slice(0, slash));
    })
    .filter((f) => protect(f.slice(f.lastIndexOf("/") + 1)))
    .map((f) => f.slice(prefix.length))
    .sort();
  return [...e2eTestDirsOf(view, projectPath, project), ...files];
}

/** 名前が E2E のテストのものか（`e2e.rs`・`login_e2e_test.go`・`E2eTests.cs`・`MyApp.E2ETests` など） */
function namedE2e(name: string): boolean {
  return (
    /(^|[^A-Za-z0-9])(e2e|end[-_]to[-_]end)([^A-Za-z0-9]|$)/i.test(name) ||
    /(^|[^A-Z])(E2[eE]|EndToEnd)([A-Z]|[^A-Za-z0-9]|$)/.test(name)
  );
}

/** E2E の結果や、テストでないファイルの名前 */
const NOT_E2E_TEST =
  /([-_.]?(results?|reports?|output|artifacts))$|\.(md|ya?ml|json|lock|toml|txt|html|xml)$/i;

/**
 * E2E のテストの置き場所（プロジェクトからのパス。ディレクトリは `/` で終わる。入れ子のものは外側だけ）。保護されたパスの案に
 * 入れ、e2e.tests の案にもする（作業役は仕様の変化に合わせて変えられ、評価役が判定する。decisions.md「M4 #88」）。
 * Okloom が道具の知識を持たない言語を含むプロジェクトでは、名前が E2E のファイルとディレクトリも入れる（#409）
 */
export function e2eTestDirsOf(
  view: RepoView,
  projectPath: string,
  project: Project | null = null,
): string[] {
  const dirs: string[] = [];
  for (const dir of e2eDirs(view, projectPath, project?.workspaces)) {
    if (!dirs.some((d) => dir.startsWith(`${d}/`))) dirs.push(dir);
  }
  const places = dirs.map((d) => `${d}/`);
  if (project === null || !hasUnknownLanguage(project)) return places;
  const prefix = projectPath === "." ? "" : `${projectPath}/`;
  const nested = nestedProjectDirs(view.files, projectPath, project.workspaces);
  const named = new Set<string>();
  for (const file of view.files) {
    if (!file.startsWith(prefix) || [...nested].some((d) => file.startsWith(`${d}/`))) continue;
    const segments = file.slice(prefix.length).split("/");
    if (segments.some((s) => s.startsWith("."))) continue;
    const index = segments.findIndex((s) => namedE2e(s) && !NOT_E2E_TEST.test(s));
    if (index === -1) continue;
    const path = segments.slice(0, index + 1).join("/");
    named.add(index === segments.length - 1 ? path : `${path}/`);
  }
  for (const path of [...named].sort()) {
    if (!places.some((p) => path === p || path.startsWith(p))) places.push(path);
  }
  return places;
}

const CHECK_CATEGORIES: readonly Category[] = ["type", "lint", "format", "test"];

const CATEGORY_LABELS: Readonly<Record<Category, string>> = {
  install: "依存のインストール",
  setup: "準備",
  check: "check",
  type: "型チェック",
  lint: "lint",
  format: "フォーマットの確認",
  test: "テスト",
  e2e: "E2E",
};

export function categoryLabel(category: Category): string {
  return CATEGORY_LABELS[category];
}

/** 通ったが証拠を決められない E2E の、理由と直し方 */
export function evidenceProblem(
  result: CommandResult,
  projectPath: string,
  unknownLanguage: boolean,
): string {
  if (result.evidenceMissing !== undefined) {
    return `E2E（${result.command}）は通ったが、commands の evidence に書いた場所（${result.evidenceMissing.join("・")}）に新しいファイルができていない`;
  }
  if (result.evidenceCandidates !== undefined) {
    return `E2E（${result.command}）は通ったが、証拠の場所が決まっていない（作ったファイルの場所 ${result.evidenceCandidates.join("・")} は、${result.outcomes.length < 2 ? "1 回しか動かしていないので毎回書くものか確かめられないか、" : ""}setup か check も書くので見分けられない。そのうち E2E の結果の場所だけを evidence に残す${result.outcomes.length < 2 ? "か、--runs を 2 以上にする" : ""}）。${commandsHowTo(projectPath, "e2e", result.command, result.evidenceCandidates)}`;
  }
  return `E2E が証拠（結果のファイル・スクリーンショットなど）を出力しない${unknownLanguage ? `。E2E の中で結果をファイルに書くようにする。ビルドの出力の中や、git が管理するファイルの隣に書いているなら、${commandsHowTo(projectPath, "e2e", result.command)}` : ""}`;
}

/** 結果と評価セットから、準備完了の条件の状況・足りないもの・設定の案を決める */
export function assessProject(
  project: Project,
  discovered: ProjectCommands,
  results: readonly CommandResult[],
  view: RepoView,
  evalSet: EvalSet,
  /** 人が設定に書いた sandbox と、observe の結果（#374） */
  sandbox: {
    readonly settings: SandboxSettings;
    readonly observation: SandboxObservation | null;
  } = { settings: DEFAULT_SANDBOX, observation: null },
  /** コマンドを動かした時間の上限（秒） */
  timeoutSeconds: number = DEFAULT_TIMEOUT_SECONDS,
): ProjectReport {
  const gaps: Gap[] = [];
  const of = (stage: Stage) => results.filter((r) => r.stage === stage);
  const passing = (stage: Stage) => of(stage).filter((r) => r.verdict === "pass");
  const setup = of("setup");
  const check = of("check");
  const e2e = of("e2e");

  const unknown = hasUnknownLanguage(project);
  const undecided = discovered.undecided.filter((u) => u.required);
  if (undecided.length > 0) {
    gaps.push({
      kind: "commands-undecided",
      message: `種類（setup・check・E2E）を決めていないコマンドが ${undecided.length} 個ある（${undecided.map((u) => u.command).join("、")}）。${commandsHowTo(project.path)}`,
      commands: undecided.map((u) => u.command),
    });
  }
  const humanSetup = setup.some((r) => r.sources.some((s) => s.kind === "manual"));
  if (
    project.stacks.length > 0 &&
    !humanSetup &&
    !setup.some((r) => r.categories.includes("install"))
  ) {
    gaps.push({
      kind: "install-missing",
      message: "依存のインストールのコマンドが見つからない",
      commands: [],
    });
  }
  const setupFailed = setup.filter((r) => r.verdict !== "pass" && r.verdict !== "skipped");
  if (setupFailed.length > 0) {
    gaps.push({
      kind: "setup-failed",
      message: `setup が通らないので、check と E2E を動かしていない（${setupFailed.map((r) => `${r.command}: ${verdictLabel(r.verdict)}`).join("、")}）`,
      commands: setupFailed.map((r) => r.command),
    });
  }
  if (check.length === 0) {
    gaps.push({
      kind: "check-missing",
      message: `check のコマンドが見つからない${unknown ? `。${commandsHowTo(project.path, "check")}` : ""}`,
      commands: [],
    });
  } else if (!check.some((r) => r.categories.includes("check"))) {
    const covered = new Set(check.flatMap((r) => r.categories));
    const typed = project.stacks.some((s) =>
      ["typescript", "python"].includes(s.language.name.toLowerCase()),
    );
    const missing = CHECK_CATEGORIES.filter((c) => !covered.has(c) && (c !== "type" || typed));
    if (missing.length > 0) {
      gaps.push({
        kind: "check-category-missing",
        message: `check に ${missing.map(categoryLabel).join("・")} が見つからない`,
        commands: [],
      });
    }
  }
  const failing = check.filter((r) => ["fail", "timeout", "missing"].includes(r.verdict));
  if (failing.length > 0) {
    gaps.push({
      kind: "check-not-passing",
      message: `通らない check がある（${failing.map((r) => `${r.command}: ${verdictLabel(r.verdict)}`).join("、")}）`,
      commands: failing.map((r) => r.command),
    });
  }
  const flaky = results.filter((r) => r.verdict === "flaky");
  if (flaky.length > 0) {
    gaps.push({
      kind: "flaky",
      message: `不安定なコマンドがある。ゲートに入れると無人運転が詰まるので、案に入れていない（${flaky.map((r) => `${r.command}: ${r.outcomes.map((o) => verdictLabel(o)).join("→")}`).join("、")}）`,
      commands: flaky.map((r) => r.command),
    });
  }
  const e2ePassing = passing("e2e");
  // この機械で動かせない OS の E2E（M7 #235）。設定の案の e2e.platforms には入れ、確かめていないことを示す
  const unverifiedE2e = e2e.filter((r) => r.unverifiedPlatform !== undefined);
  if (unverifiedE2e.length > 0) {
    gaps.push({
      kind: "e2e-platform-unverified",
      message: `この機械で動かせない OS の E2E を確かめていない（${unverifiedE2e.map((r) => `${r.command}: ${r.unverifiedPlatform}`).join("、")}）。設定の案の e2e.platforms には入れ、okloom run はその OS を未確認として人に回す`,
      commands: unverifiedE2e.map((r) => r.command),
    });
  }
  if (e2e.length === 0) {
    gaps.push({
      kind: "e2e-missing",
      message: `E2E のコマンドが見つからない。${FIRST_E2E_HINT}${unknown ? `。${commandsHowTo(project.path, "e2e")}` : ""}`,
      commands: [],
    });
  } else if (e2ePassing.length === 0) {
    gaps.push({
      kind: "e2e-not-passing",
      message: `通る E2E がない（${e2e.map((r) => `${r.command}: ${r.unverifiedPlatform === undefined ? verdictLabel(r.verdict) : "この機械で動かせない OS"}`).join("、")}）`,
      commands: e2e.map((r) => r.command),
    });
  }
  const evidence = [...new Set(e2ePassing.flatMap((r) => r.evidence))].sort();
  if (e2ePassing.length > 0 && evidence.length === 0) {
    gaps.push({
      kind: "e2e-no-evidence",
      message: e2ePassing.map((r) => evidenceProblem(r, project.path, unknown)).join("、"),
      commands: e2ePassing.map((r) => r.command),
    });
  }
  const evalProblems = evalSetProblems(evalSet);
  if (evalProblems.length > 0) {
    gaps.push({
      kind: evalSet.cases.length === 0 ? "eval-set-missing" : "eval-set-invalid",
      message:
        evalSet.cases.length === 0
          ? `評価セットがない（${evalProblems.join("、")}）`
          : `評価セットに使えない事例がある（${evalProblems.join("、")}）`,
      commands: [],
    });
  }

  const e2eTests = e2eTestDirsOf(view, project.path, project);
  const testPaths = discoverTestPaths(
    view,
    project.path,
    passing("check").map((r) => ({ command: r.command, file: r.sources[0]?.file ?? null })),
    e2eTests,
    project.workspaces,
  );
  if (testPaths.found.length === 0) {
    gaps.push({
      kind: "tests-missing",
      message: `単体テストなどの置き場所（tests）が見つからない。障害の Issue の再現テストは E2E のテストの置き場所にしか書けない${testPaths.excluded.length === 0 ? "" : `（使わなかったもの: ${testPaths.excluded.map((e) => `${e.path}: ${e.reason}`).join("、")}）`}`,
      commands: [],
    });
  }
  const sandboxDraft = draftSandbox({
    ...sandbox.settings,
    allow: [
      ...sandbox.settings.allow,
      ...(sandbox.observation?.added ?? []).map((added) => added.host),
    ],
  });
  const config: DraftConfig = {
    version: 1,
    setup: passing("setup").map((r) => r.command),
    check: { commands: passing("check").map((r) => r.command) },
    e2e: {
      commands: e2ePassing.filter((r) => r.platform === undefined).map((r) => r.command),
      evidence,
      ...platformsDraft([...e2ePassing, ...unverifiedE2e]),
      // E2E のテストのディレクトリがなければ書かない（設定の既定値の空と同じ）
      ...(e2eTests.length === 0 ? {} : { tests: e2eTests }),
    },
    ...(testPaths.found.length === 0 ? {} : { tests: testPaths.found.map((f) => f.path) }),
    protectedPaths: protectedPathsOf(view, project.path, project),
    issueLabels: ["okloom"],
    maxFailures: DEFAULT_MAX_FAILURES,
    approval: { ...DEFAULT_APPROVAL },
    profile: DEFAULT_PROFILE,
    ...(timeoutSeconds === DEFAULT_TIMEOUT_SECONDS
      ? {}
      : { commandTimeoutSeconds: timeoutSeconds }),
    ...(sandboxDraft === null ? {} : { sandbox: sandboxDraft }),
  };
  const validation = validateConfig(JSON.parse(JSON.stringify(config)));
  const configProblems = validation.ok ? [] : validation.problems;
  if (configProblems.length > 0) {
    gaps.push({
      kind: "config-invalid",
      message: `設定の案が設定の検証を通らない（${configProblems.join("、")}）`,
      commands: [],
    });
  }
  return {
    path: project.path,
    commands: results,
    excluded: discovered.excluded,
    notes: discovered.notes,
    ...(discovered.undecided.length === 0 ? {} : { undecided: discovered.undecided }),
    ...(unknown ? { unknownLanguage: true as const } : {}),
    criteria: {
      checkPasses:
        undecided.length === 0 && check.length > 0 && check.every((r) => r.verdict === "pass"),
      e2ePasses: e2ePassing.some((r) => r.evidence.length > 0),
      evalSet: evalProblems.length === 0,
    },
    gaps,
    tests: testPaths,
    ...(sandbox.observation === null ? {} : { sandbox: sandbox.observation }),
    config,
    configProblems,
  };
}

/** 設定の案の sandbox。空の項目は書かない。全部空なら null */
function draftSandbox(settings: SandboxSettings): Partial<SandboxSettings> | null {
  const filled = Object.entries(settings).filter(([, items]) => items.length > 0);
  return filled.length === 0 ? null : Object.fromEntries(filled);
}

/**
 * 設定の案の e2e.platforms（M7 #235）。通った OS ごとの E2E と、この機械で動かせず確かめていない OS の E2E を
 * OS ごとにまとめる。1 つもなければ書かない
 */
function platformsDraft(results: readonly CommandResult[]): {
  platforms?: Partial<Record<MobilePlatform, { commands: string[] }>>;
} {
  const platforms: Partial<Record<MobilePlatform, { commands: string[] }>> = {};
  for (const platform of MOBILE_PLATFORMS) {
    const commands = results.filter((r) => r.platform === platform).map((r) => r.command);
    if (commands.length > 0) platforms[platform] = { commands };
  }
  return Object.keys(platforms).length === 0 ? {} : { platforms };
}

/** 一時的な worktree。dir はリポジトリのルートに当たるディレクトリ、rootInRepo は init をかけたディレクトリの位置 */
export type TempWorktree = {
  readonly dir: string;
  readonly rootInRepo: string;
  readonly commit: string;
  readonly uncommittedChanges: boolean;
  /** ログなどを置くディレクトリ（worktree の外） */
  readonly scratch: string;
  readonly remove: () => void;
};

function git(args: readonly string[], cwd: string): { ok: boolean; out: string; err: string } {
  const result = runGit(args, {
    cwd,
  });
  return {
    ok: result.error === undefined && result.status === 0,
    out: (result.stdout ?? "").trim(),
    err: (result.stderr ?? "").trim() || (result.error?.message ?? ""),
  };
}

/** worktree を作る前に、どこに何を作るかを調べる。git のリポジトリでなければ理由を返す */
export function inspectRepository(
  root: string,
):
  | { ok: true; top: string; rootInRepo: string; commit: string; uncommittedChanges: boolean }
  | { ok: false; reason: string } {
  const top = git(["rev-parse", "--show-toplevel"], root);
  if (!top.ok) {
    return {
      ok: false,
      reason: `git のリポジトリではないので、一時的な worktree を作れません（${top.err}）`,
    };
  }
  const commit = git(["rev-parse", "--verify", "HEAD"], root);
  if (!commit.ok) {
    return { ok: false, reason: "コミットがないので、一時的な worktree を作れません" };
  }
  const status = git(["status", "--porcelain", "--untracked-files=no"], root);
  // パスの文字列どうしの相対パスは、Windows の短い名前（RUNNER~1）やシンボリックリンクで食い違うので、git に聞く
  const prefix = git(["rev-parse", "--show-prefix"], root);
  const rel = prefix.out.replace(/\/+$/, "");
  if (!prefix.ok || rel.split("/").includes("..")) {
    return { ok: false, reason: `リポジトリの中の位置がわかりません（${prefix.err}）` };
  }
  return {
    ok: true,
    top: top.out,
    rootInRepo: rel === "" ? "." : rel,
    commit: commit.out,
    uncommittedChanges: status.ok && status.out !== "",
  };
}

/** HEAD を一時的な worktree（parent の下。省略時は OS の一時ディレクトリ）に取り出す。remove で worktree ごと消す */
export function createTempWorktree(root: string, parent: string = tmpdir()): TempWorktree {
  const info = inspectRepository(root);
  if (!info.ok) throw new Error(info.reason);
  mkdirSync(parent, { recursive: true });
  const scratch = mkdtempSync(join(parent, "okloom-init-"));
  const dir = join(scratch, "worktree");
  const added = git(["worktree", "add", "--detach", "--quiet", dir, info.commit], info.top);
  if (!added.ok) {
    rmSync(scratch, { recursive: true, force: true });
    throw new Error(`一時的な worktree を作れません: ${added.err}`);
  }
  guardWorktree(dir);
  return {
    dir,
    rootInRepo: info.rootInRepo,
    commit: info.commit,
    uncommittedChanges: info.uncommittedChanges,
    scratch,
    remove: () => {
      discardScratchWorktree(info.top, dir, scratch);
    },
  };
}

/** シェルが自分で持っているコマンド（PATH を探さない） */
const SHELL_BUILTINS = new Set([
  ".",
  ":",
  "[",
  "cd",
  "echo",
  "exit",
  "export",
  "false",
  "set",
  "source",
  "test",
  "true",
  "type",
  "if",
  "for",
  "call",
  "dir",
  "copy",
  "del",
  "md",
  "mkdir",
  "rd",
  "rmdir",
]);

/**
 * コマンドの先頭のプログラムが見つかるか。cmd.exe は見つからなくても終了コード 1 を返すので、動かす前に PATH
 * （Windows は PATHEXT も）から探す。先頭の `NAME=value` は飛ばす。見つかれば null、なければプログラムの名前
 */
export function missingProgram(
  command: string,
  cwd: string,
  env: NodeJS.ProcessEnv,
): string | null {
  const tokens = command.trim().split(/\s+/);
  let index = 0;
  while (index < tokens.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[index] as string)) index++;
  const program = (tokens[index] ?? "").replace(/^["']|["']$/g, "");
  if (program === "" || SHELL_BUILTINS.has(program.toLowerCase()) || /[$%`(]/.test(program)) {
    return null;
  }
  const windows = process.platform === "win32";
  const extensions = windows
    ? [
        "",
        ...(env.PATHEXT ?? env.Pathext ?? ".COM;.EXE;.BAT;.CMD").split(";").filter((e) => e !== ""),
      ]
    : [""];
  const found = (base: string): boolean =>
    extensions.some((ext) => {
      try {
        return statSync(`${base}${ext}`).isFile();
      } catch {
        return false;
      }
    });
  if (/[\\/]/.test(program)) return found(join(cwd, program)) || found(program) ? null : program;
  const pathValue = env.PATH ?? env.Path ?? "";
  const dirs = pathValue.split(windows ? ";" : ":").filter((d) => d !== "");
  if (windows) dirs.unshift(cwd);
  return dirs.some((dir) => found(join(dir, program))) ? null : program;
}

/** 本物のコマンドを shell で動かす。ログは logDir に書く。base はコマンドに渡す環境（省略時はこのプロセスのもの） */
export function shellExecutor(logDir: string, base: NodeJS.ProcessEnv = process.env): Executor {
  mkdirSync(logDir, { recursive: true });
  const { NODE_TEST_CONTEXT: _, OKLOOM_RUN_ID: __, ...env } = base;
  const encoding = systemFallbackEncoding();
  let count = 0;
  return async (command, cwd, timeoutMs, sandbox, log) => {
    count++;
    const missing = missingProgram(command, cwd, env);
    if (missing !== null) {
      return {
        exitCode: null,
        signal: null,
        timedOut: false,
        spawnError: `${missing} が見つからない（PATH にない）`,
        durationMs: 0,
        outputTail: "",
      };
    }
    const begin = Date.now();
    const exit = await executeCommand(
      command,
      cwd,
      env,
      timeoutMs,
      log ?? join(logDir, `${count}.log`),
      encoding,
      { sandbox: sandbox ?? null },
    );
    return {
      exitCode: exit.exitCode,
      signal: exit.signal,
      timedOut: exit.timedOut,
      spawnError: exit.spawnError,
      durationMs: Date.now() - begin,
      outputTail: exit.outputTail,
    };
  };
}

export function readinessFilePath(root: string): string {
  return join(root, READINESS_FILE);
}

/** 報告の中の、コマンドの出力や OS のエラーから来た文の項目 */
const FREE_TEXT_KEYS = new Set([
  "outputTail",
  "spawnError",
  "reason",
  "reasons",
  "unverifiedPlatform",
  "note",
  "notes",
  "message",
  "configProblems",
]);

/**
 * コミットする前提の報告の文から、秘密を伏せ、手元のパスを直す（docs/decisions.md「#447」）。コマンドと設定の案は、動かすものなので
 * 変えない。cwd はコマンドを動かした worktree
 */
export function shareableReadiness(file: ReadinessFile, cwd: string): ReadinessFile {
  const redact = createRedactor(process.env);
  const hidePaths = createPathHider({ cwd, env: process.env });
  const walk = (value: unknown, free: boolean): unknown => {
    if (typeof value === "string") return free ? hidePaths(redact(value)) : value;
    if (Array.isArray(value)) return value.map((item) => walk(item, free));
    if (typeof value !== "object" || value === null) return value;
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [
        key,
        key === "config" ? item : walk(item, FREE_TEXT_KEYS.has(key)),
      ]),
    );
  };
  return walk(file, false) as ReadinessFile;
}

/** 前の版で書いた報告を読んで書き直すときも、文を直してから書く */
export function writeReadinessFile(root: string, file: ReadinessFile): void {
  writeJsonInside(root, READINESS_FILE, shareableReadiness(file, root));
}

type Result<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly reason: string };

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * 1 回の試行で検証のコマンドにかかる時間の目安（ミリ秒）。案に入れたコマンドの、いちばん長かった回を足す。check は、作業役の
 * 終わりの Stop hook と検証ゲートの 2 回動く。作業役と評価役が自分で動かす分は含まない
 */
export function attemptTimeOf(project: ProjectReport): number {
  const draft = project.config;
  const longest = (commands: readonly string[]): number =>
    project.commands
      .filter((r) => commands.includes(r.command))
      .reduce((sum, r) => sum + Math.max(0, ...r.attempts.map((a) => a.durationMs)), 0);
  return longest(draft.setup) + 2 * longest(draft.check.commands) + longest(draft.e2e.commands);
}

/**
 * JSON として読んだ値を、`.okloom/readiness.json` の形として確かめる。後の段が頼る項目
 * （版・場所・プロジェクトごとの path・commands・criteria・gaps・config・configProblems）を見る。
 */
export function parseReadinessFile(value: unknown): Result<ReadinessFile> {
  const fail = (reason: string): Result<ReadinessFile> => ({ ok: false, reason });
  if (!isObject(value)) return fail("(全体): オブジェクトではありません");
  if (value.version !== READINESS_FILE_VERSION) {
    return fail(
      `version: ${READINESS_FILE_VERSION} ではありません（${JSON.stringify(value.version)}）`,
    );
  }
  if (typeof value.generatedAt !== "string") return fail("generatedAt: 文字列ではありません");
  if (typeof value.stackConfirmedAt !== "string") {
    return fail("stackConfirmedAt: 文字列ではありません");
  }
  const location = value.location;
  if (!isObject(location) || location.kind !== "worktree" || typeof location.commit !== "string") {
    return fail("location: kind が worktree で commit（文字列）のあるオブジェクトではありません");
  }
  if (!Number.isInteger(value.runs) || !Number.isInteger(value.timeoutSeconds)) {
    return fail("runs・timeoutSeconds: 整数ではありません");
  }
  if (!Array.isArray(value.projects)) return fail("projects: 配列ではありません");
  for (const [i, project] of value.projects.entries()) {
    const at = `projects[${i}]`;
    if (!isObject(project) || typeof project.path !== "string") {
      return fail(`${at}: path（文字列）がありません`);
    }
    for (const key of ["commands", "excluded", "notes", "gaps", "configProblems"]) {
      if (!Array.isArray(project[key])) return fail(`${at}.${key}: 配列ではありません`);
    }
    const criteria = project.criteria;
    if (
      !isObject(criteria) ||
      typeof criteria.checkPasses !== "boolean" ||
      typeof criteria.e2ePasses !== "boolean" ||
      typeof criteria.evalSet !== "boolean"
    ) {
      return fail(`${at}.criteria: checkPasses・e2ePasses・evalSet（真偽値）がありません`);
    }
    for (const [j, gap] of (project.gaps as unknown[]).entries()) {
      if (!isObject(gap) || !GAP_KINDS.includes(gap.kind as GapKind)) {
        return fail(`${at}.gaps[${j}].kind: ${GAP_KINDS.join("・")} のどれでもありません`);
      }
    }
    const enforce = project.sandboxEnforce;
    if (
      enforce !== undefined &&
      (!isObject(enforce) ||
        typeof enforce.status !== "string" ||
        typeof enforce.platform !== "string" ||
        !Array.isArray(enforce.commands) ||
        !Array.isArray(enforce.reasons))
    ) {
      return fail(`${at}.sandboxEnforce: status・platform・commands・reasons がありません`);
    }
    if (!isObject(project.config)) return fail(`${at}.config: オブジェクトではありません`);
  }
  return { ok: true, value: value as ReadinessFile };
}

/** 後の段が読むための入り口 */
export function readReadinessFile(root: string): Result<ReadinessFile> {
  const path = readinessFilePath(root);
  if (!existsSync(path)) {
    return {
      ok: false,
      reason: `${READINESS_FILE} がありません（okloom init --commands --run で作る）`,
    };
  }
  let json: unknown;
  try {
    json = JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    return {
      ok: false,
      reason: `${READINESS_FILE} を JSON として読めません: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
  const parsed = parseReadinessFile(json);
  return parsed.ok
    ? parsed
    : { ok: false, reason: `${READINESS_FILE} の形が違います: ${parsed.reason}` };
}
