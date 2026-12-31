/**
 * スタックパック：検出したスタックに対する、リンター・フォーマッターの推奨設定と、版ごとの注意点
 * （docs/decisions.md「M3 #93」、docs/architecture.md 1 章「スタックパック」）。
 *
 * パックは CLI のパッケージに同梱した JSON（`packages/cli/packs/<id>.json`）で、項目ごとに対象の版の範囲と、
 * 公式のページの出典（URL・取得日）を持つ。この処理は、パックの形の検証・スタックに合うパックの選択・
 * 項目ごとの当てはまり（版が範囲に入るか）・古さ（取得日からの日数）の判定と、作業役に渡す注意点の文章を受け持つ。
 * 推奨設定を利用者のリポジトリにどう入れるかの案は pack-settings.ts。
 */
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { ECOSYSTEMS, type Ecosystem, parseStackFile, type Stack, type Value } from "./stack.ts";
import { exactVersion, parseNodeRange, parsePythonSpecifier } from "./version-range.ts";
import { mustRunGit } from "./worktree-guard.ts";

/** パックの形の版。形を変えたら上げる */
export const STACK_PACK_VERSION = 1;

/** 同梱のパックの置き場所（src からも dist からも `packages/cli/packs`） */
export const BUNDLED_PACKS_DIR = join(dirname(fileURLToPath(import.meta.url)), "..", "packs");

/** 出典：公式のページの URL・題名・取得日（YYYY-MM-DD） */
export type Source = {
  readonly url: string;
  readonly title: string;
  readonly retrievedAt: string;
};

export const TARGET_KINDS = ["runtime", "language", "packageManager", "framework", "tool"] as const;
export type TargetKind = (typeof TARGET_KINDS)[number];

/**
 * 項目が対象にするもの。name は stack.json の名前（実行環境 `node`・言語 `typescript`・道具 `biome` など）。
 * range は対象の版の範囲で、Node.js のパックは npm の semver、Python のパックは PEP 440 の書き方
 */
export type Target = {
  readonly kind: TargetKind;
  readonly name: string;
  readonly range: string;
};

export type JsonValue =
  | string
  | number
  | boolean
  | null
  | readonly JsonValue[]
  | { readonly [key: string]: JsonValue };

export const SETTING_FORMATS = ["json", "toml"] as const;
export type SettingFormat = (typeof SETTING_FORMATS)[number];

/**
 * 推奨設定の 1 つのキー。files はプロジェクトのディレクトリからの設定ファイルの候補（最初にあるものを使い、
 * どれもなければ先頭のものを作る案にする）、key はファイルの中の場所（JSON のキー・TOML の表とキーの並び）。
 * condition があれば、その条件のときだけ勧める（人が読んで決める）
 */
export type Setting = {
  readonly id: string;
  readonly target: Target;
  readonly condition: string | null;
  readonly files: readonly string[];
  readonly format: SettingFormat;
  readonly key: readonly string[];
  readonly value: JsonValue;
  readonly description: string;
  readonly sources: readonly Source[];
};

/** 版ごとの注意点（非推奨の API・新しい推奨の書き方など）。作業役に渡す */
export type Note = {
  readonly id: string;
  readonly target: Target;
  readonly text: string;
  readonly sources: readonly Source[];
};

/**
 * テストの品質の硬いルール（docs/decisions.md「#347」）で使う道具の種類。complexity：関数ごとの循環的複雑度（CCN）と
 * 引数の数を測る。mutation：コードを少しずつ変えた変異を作り、テストが見つけるかを確かめる（ミューテーションテスト）
 */
export const QUALITY_TOOL_KINDS = ["complexity", "mutation"] as const;
export type QualityToolKind = (typeof QUALITY_TOOL_KINDS)[number];

/**
 * ミューテーションの道具の結果の形（Okloom が読み方を持つもの）。
 * mutation-testing-report-schema：Stryker などが出す、言語をまたいで使われる JSON（変異ごとの状態・通ったテスト・
 * 見つけたテスト）。mutmut-3：mutmut 3 が置き場所に残す、ファイルごとの `.meta`（JSON）
 */
export const MUTATION_REPORT_FORMATS = ["mutation-testing-report-schema", "mutmut-3"] as const;
export type MutationReportFormat = (typeof MUTATION_REPORT_FORMATS)[number];

/** テストの単位。file：テストのファイルごと、test：テスト 1 つごと */
export const MUTATION_TEST_UNITS = ["file", "test"] as const;
export type MutationTestUnit = (typeof MUTATION_TEST_UNITS)[number];

/**
 * ミューテーションの道具の起動と結果の読み方（kind が mutation の道具だけが持つ）。言語と道具ごとの知識はここ（データ）に
 * 置き、コードは置き換えの印と結果の形だけを知る（docs/decisions.md「#347」）。
 *
 * 文字列の中の置き換えの印：`{configFile}`（configFile を書いたファイルの絶対パス）・`{reportFile}`（結果を書かせる
 * ファイルの絶対パス）・`{tempDir}`（道具の作業用の一時ディレクトリの絶対パス）。configFile の中で、値がちょうど
 * `{mutate}` の配列の要素は、作業役が足した行の範囲（mutateRange の形）の並びに、`{exclude}` の要素は、写させない
 * パス（exclude の形）の並びに置き換える
 */
export type MutationToolSpec = {
  /** command の後ろに足す引数 */
  readonly arguments: readonly string[];
  /** 一時ディレクトリに書く道具の設定（JSON）。書かなければ null */
  readonly configFile: { readonly name: string; readonly content: JsonValue } | null;
  /**
   * 変異を作る範囲の書き方（`{path}`・`{start}`・`{end}` を置き換える。path はプロジェクトのディレクトリからの相対）。
   * null なら範囲を絞れない道具で、全体に変異を作り、結果を作業役が足した行で絞る
   */
  readonly mutateRange: string | null;
  /**
   * プロジェクトを写して動かす道具に、写させないものの渡し方（docs/decisions.md「#486」）。何を写させないかは git の
   * 管理外の一覧から決め、ここには書かない。null なら、写すものを自分で絞る道具
   */
  readonly exclude: MutationExcludeSpec | null;
  /**
   * mutateRange のパスをパターンとして読む道具で、文字どおりに読まれないパスの書き方。when（正規表現）に当たるパスは、
   * characters の文字を「どの 1 文字にも当たる」印（any）に替え、行の範囲を付けずに渡す。余分に作られた変異は、結果を
   * 作業役が足した行に絞るときに外れる。null なら、いつも mutateRange のとおりに書く
   */
  readonly mutateSpecial: {
    readonly when: string;
    readonly characters: string;
    readonly any: string;
  } | null;
  /** テストが落ちたときに道具が出す文。この後ろの出力はテストのもので、道具自身のエラーとは読まない */
  readonly testFailures: readonly string[];
  /** 結果の形と置き場所（プロジェクトのディレクトリからの相対か `{reportFile}`） */
  readonly report: { readonly format: MutationReportFormat; readonly path: string };
  /** 道具ができること。killers：変異ごとに見つけたテストを出すか。testUnit：テストの単位 */
  readonly capabilities: { readonly killers: boolean; readonly testUnit: MutationTestUnit };
  /** 道具がプロジェクトのディレクトリに書くもの（プロジェクトのディレクトリからの相対）。動かした後に消す */
  readonly outputs: readonly string[];
  /** プロジェクトごとの道具の設定をどこに書くか（道具が落ちたときに、足りないものとして示す） */
  readonly projectSettings: string;
};

/**
 * - pattern：1 つのパスの書き方（`{path}` を、動かすディレクトリからの相対のパスに置き換える）
 * - escape：パスの中で、前に \ を付けて文字どおりに読ませる文字
 * - neverCopied：渡さなくても道具が写さない名前。大きさにも、外したものの数にも入れない
 * - trialPassed：変異を入れる前の試し実行に合格したときに、道具が出す文。これが出ないまま落ちれば、外したせいかもしれない
 */
export type MutationExcludeSpec = {
  readonly pattern: string;
  readonly escape: string;
  readonly neverCopied: readonly string[];
  readonly trialPassed: string;
};

/**
 * 道具を起動ごとの一時的な場所に入れる用意（docs/decisions.md「#486」）。files は、版を固定した一覧と lock ファイルを
 * 置いた、packs/ からのディレクトリ。その中のファイルを写した場所で command を動かす。道具の command の `{toolDir}` は、
 * その場所の絶対パスに置き換える。installedMiB は、入れた後の大きさの目安（起動の前の空きの確かめに使う）
 */
export type ToolPrepare = {
  readonly files: string;
  readonly command: readonly string[];
  readonly installedMiB: number;
};

/** この道具を選ぶ、テストの道具。dependencies のどれかを宣言し、入っている版が range に入るときに使う */
export type ToolTestTool = { readonly dependencies: readonly string[]; readonly range: string };

/**
 * プロジェクトが使うテストの道具の見分け方（docs/decisions.md「#486」）
 * - manifest：依存を宣言するファイル（JSON）と、依存の名前をキーに持つ項目
 * - installed：入っている依存の版を書いた JSON の場所（`{name}` を依存の名前に置き換える）
 * - unreadable：依存を installed の場所に置かない形の印のファイルと、その名前
 * - undeclared：依存に宣言しないテストの道具と、それを使うテストのファイルに出る文字
 * - unsupported：対応するミューテーションの道具がないテストの道具
 */
export type PackTestTools = {
  readonly manifest: { readonly file: string; readonly keys: readonly string[] };
  readonly installed: string;
  readonly unreadable: readonly { readonly file: string; readonly name: string }[];
  readonly undeclared: { readonly name: string; readonly text: string };
  readonly unsupported: readonly {
    readonly name: string;
    readonly dependencies: readonly string[];
  }[];
  readonly sources: readonly Source[];
};

/**
 * テストの品質を測る道具 1 つ。command は版を固定した起動のしかた（シェルを通さない引数の並び。Okloom が出力の形と
 * ファイルを後ろに足す）。extensions は測れるファイルの拡張子（`.ts` の形）で、作業役が変えたファイルの拡張子で選ぶ。
 * 版と使い方は公式のページで確かめ、出典と取得日を残す
 */
export type QualityTool = {
  readonly id: string;
  readonly kind: QualityToolKind;
  readonly name: string;
  readonly version: string;
  readonly command: readonly string[];
  readonly extensions: readonly string[];
  readonly description: string;
  readonly sources: readonly Source[];
  /** kind が mutation の道具だけが持つ。complexity なら null */
  readonly mutation: MutationToolSpec | null;
  /** サンドボックスの中で動かすときの知識。書かなければ null（設定の sandbox の許可だけで動かす） */
  readonly sandbox: PackToolSandbox | null;
  /** 道具を入れる用意。書かなければ null（command だけで取ってきて動く） */
  readonly prepare: ToolPrepare | null;
  /** この道具を選ぶテストの道具。null なら、テストの道具を宣言していないプロジェクトで使う */
  readonly testTool: ToolTestTool | null;
  /** 道具に測らせないコメントの字句。書かなければ null */
  readonly suppressions: ToolSuppressions | null;
};

/**
 * 道具の抑制のコメント（docs/decisions.md「#441」）。作業役が足した行に texts のどれかがあれば、その変更は道具では
 * 確かめられないものとする。大文字小文字は区別しない
 */
export type ToolSuppressions = {
  readonly texts: readonly string[];
  readonly sources: readonly Source[];
};

/**
 * テストの品質の道具をサンドボックスの中で動かすときの知識（docs/decisions.md「#372」）。
 * - registries：道具を取ってくるレジストリ（プロジェクトの lock ファイルからは決まらない）
 * - cacheEnv：道具を取ってきて置く場所を決める環境変数の名前。Okloom が起動ごとの一時ディレクトリを入れる（利用者の
 *   キャッシュは書かせない。作業役のコードが書き換えたものが、後でサンドボックスの外で動かないように）
 */
export type PackToolSandbox = {
  readonly registries: readonly string[];
  readonly cacheEnv: readonly string[];
  readonly sources: readonly Source[];
};

/**
 * テストの宣言の見分け方 1 つ（docs/decisions.md「#347」）。言語ごとの知識はコードに書かず、出典付きのデータとして
 * パックに置く。pattern は JavaScript の正規表現の文字列で、Okloom が g と m の印を付けて当て、当たった数をテストの数とする。
 * extensions は対象の拡張子（`.ts` の形）
 */
export type TestDeclaration = {
  readonly id: string;
  readonly name: string;
  readonly extensions: readonly string[];
  readonly pattern: string;
  readonly description: string;
  readonly sources: readonly Source[];
  /** 同じ形のテストを見分けるための字句の知識。なければ、その言語のパラメータ化の候補は「未確認」にする */
  readonly shape: TestShape | null;
};

/** テストの本文の終わりの見つけ方（docs/decisions.md「#347 の 3 つ目」） */
export const TEST_BLOCK_STYLES = ["closing-line", "dedent"] as const;
export type TestBlockStyle = (typeof TEST_BLOCK_STYLES)[number];

/**
 * 同じ形のテスト（定数だけが違う）を見分けるための、言語の字句の知識（docs/decisions.md「#347 の 3 つ目」）。
 * - block：本文は宣言の行から、宣言より深く字下げした行が続くあいだ。続かなくなった最初の行（宣言と同じか浅い字下げ）を、
 *   closing-line なら閉じの行として本文に含め、dedent なら含めない
 * - comments：コメントの正規表現。本文から消す
 * - literals：定数（文字列と数）の正規表現。本文の中で印に置き換え、値はケースの違いとして示す
 * - parameterize：その言語でのまとめ方の説明（PR に添える）
 */
export type TestShape = {
  readonly block: TestBlockStyle;
  readonly comments: readonly string[];
  readonly literals: readonly string[];
  readonly parameterize: string;
};

/** どのスタックに使うか。書いたものがすべて合えば選ぶ */
export type PackMatch = {
  readonly ecosystem: Ecosystem;
  readonly language: string | null;
  readonly packageManager: string | null;
};

/** Okloom が持つ lock ファイルの読み方の名前（scaffold.ts の lockedDependencies） */
export const LOCK_READERS = ["npm", "uv"] as const;
export type LockReader = (typeof LOCK_READERS)[number];

/** 出典の付いたコマンド */
export type SourcedCommand = { readonly command: string; readonly sources: readonly Source[] };

/**
 * 新規アプリの骨組み（`okloom init --scaffold`。docs/decisions.md「#346」）に使う、言語ごとの知識。仕組み（ゲート・評価役・
 * hook）はこれをデータとして受け取り、言語に依らない。packageManager がスタックのパッケージマネージャと同じときだけ使う。
 * パックにない言語も断らず、作業役が公式のページで調べ、決定論で確かめられない部分は「未確認」として人に回す
 */
export type PackScaffold = {
  readonly packageManager: string;
  /** プロジェクトにすでにあれば、既存アプリとして骨組みを作らないファイル */
  readonly appFiles: readonly string[];
  /** 直接の依存と解決した版を読む、Okloom の lock ファイルの読み方 */
  readonly lockReader: LockReader;
  /** 版のページの URL の形（`{name}`・`{version}` を置き換える） */
  readonly registryUrl: string;
  /** 公開からの日数で版を絞る環境変数。値は絞る時刻（ISO 8601 の UTC） */
  readonly resolutionEnv: {
    readonly names: readonly string[];
    readonly sources: readonly Source[];
  };
  /** 依存の監査のコマンド。既知の脆弱性があれば 0 以外で終わるもの */
  readonly audit: SourcedCommand;
  /** check と E2E を 1 コマンドずつにまとめる書き方（作業役に渡す） */
  readonly guidance: { readonly text: readonly string[]; readonly sources: readonly Source[] };
};

/**
 * 作業役のサンドボックス（docs/decisions.md「#348」）に使う、エコシステムごとの知識。プロジェクトに lockFiles のどれかが
 * あれば、registries（公式の文書の既定のレジストリ）と、その lock ファイルの取得先の項目（lockFetch）から読んだホストを、
 * setup と作業役の段で許す。仕組み（sandbox.ts）はこれをデータとして受け取り、言語に依らない
 */
export type PackSandbox = {
  readonly lockFiles: readonly string[];
  readonly registries: readonly string[];
  /** lock ファイルのどこを取得先として読むか（#421）。書かなければ空（lock ファイルからは何も許さない） */
  readonly lockFetch: readonly PackLockFetch[];
  /** 依存のキャッシュの置き場所（#407）。書かなければ空 */
  readonly caches: readonly PackCache[];
  /**
   * 決まった値で渡す環境変数（#407）。外で動かす段にも渡す。入れた依存とキャッシュがファイルの実体を分け合わないようにする
   * 設定など。書かなければ空
   */
  readonly env: Readonly<Record<string, string>>;
  /** サンドボックスの中で動かすときだけ渡す環境変数（#407）。書かなければ空 */
  readonly insideEnv: readonly PackInsideEnv[];
  /** プロジェクトの依存が、レジストリのほかから取ってくるもの（ブラウザなど。#407）。書かなければ空 */
  readonly downloads: readonly PackDownload[];
  /** 中で動かすと落ちると分かっているもの（#407）。書かなければ空 */
  readonly knownFailures: readonly PackKnownFailure[];
  readonly sources: readonly Source[];
};

/**
 * 中で動かすと落ちると分かっているものの扱い。unsupported は中では動かないので、作業役に直させずに人に回す。
 * transient はときどき落ちるだけなので、結末は変えずに案内を添える
 */
export const KNOWN_FAILURE_EFFECTS = ["unsupported", "transient"] as const;

/** サンドボックスの中で落ちたコマンドの出力の印と、人と作業役に示す案内（docs/decisions.md「#407」） */
export type PackKnownFailure = {
  /**
   * 端末の色などの制御を除いた出力に当てる正規表現（`^`・`$` は行の始めと終わり）。1 行で見分けられなければ、
   * `\n` で続く行までを書く
   */
  readonly pattern: string;
  readonly platform: "linux" | "darwin";
  readonly effect: (typeof KNOWN_FAILURE_EFFECTS)[number];
  readonly message: string;
  /** 作業役の起動のときに前もって伝える文（unsupported だけ。作業役もサンドボックスの中で動くため） */
  readonly workerNote?: string;
  /** 確かめた srt の版。sandbox.ts の SRT_VERSION を上げるときに確かめ直し、直っていれば項目を消す */
  readonly srtVersion: string;
  readonly sources: readonly Source[];
};

/** 段に、元のキャッシュをどう渡すか（sandbox-cache.ts） */
export const CACHE_SHARES = ["copy", "link"] as const;
export type CacheShare = (typeof CACHE_SHARES)[number];

/** 置き場所を決める環境変数 1 つ（docs/decisions.md「#407」） */
export type PackCache = {
  readonly env: string;
  readonly share: CacheShare;
  /** 利用者の既定の置き場所（`~/` で始まる）。設定の sandbox.allowWrite がここを許していれば移さない */
  readonly userDir: { readonly linux: string; readonly darwin: string };
};

/**
 * サンドボックスの中で動かない道具の動きを、環境変数で変えるもの。プロジェクトの依存に関係なく渡す（テストの品質の道具も
 * 同じ道具を使うため）
 */
export type PackInsideEnv = {
  readonly name: string;
  readonly value: string;
  /** 渡す OS */
  readonly platforms: readonly ("linux" | "darwin")[];
  /** 利用者の環境にこのどれかがあれば、利用者の指定を優先して渡さない */
  readonly unless: readonly string[];
  readonly reason: string;
  readonly sources: readonly Source[];
};

/** lock ファイルの形 */
export const LOCK_FORMATS = ["json", "toml"] as const;

/** 値までの道筋。文字列はキー（`*` は表か配列のすべての要素）、入れ子の配列は 1 回以上の繰り返し */
export type LockPath = readonly (string | readonly string[])[];

/** 1 つの lock ファイルの、取得先の読み方（docs/decisions.md「#421」） */
export type PackLockFetch = {
  readonly file: string;
  readonly format: (typeof LOCK_FORMATS)[number];
  /** 取得先の URL が入る項目 */
  readonly paths: readonly LockPath[];
  /** 取得先のホストが、lock ファイルに書かれないほかのホストから中身を返すもの。host と同じ段で許す */
  readonly redirects: readonly {
    readonly host: string;
    readonly to: readonly string[];
    readonly sources: readonly Source[];
  }[];
  /** 作業役の起動の前の setup にだけ許した取得先があるとき、後の段がキャッシュで動くように中に渡す環境変数 */
  readonly cachedEnv: readonly PackCachedEnv[];
  readonly sources: readonly Source[];
};

export type PackCachedEnv = {
  readonly name: string;
  readonly value: string;
  /** 利用者の環境にこのどれかか name があれば、利用者の指定を優先して渡さない */
  readonly unless: readonly string[];
  readonly reason: string;
  readonly sources: readonly Source[];
};

/** 依存の道具が、レジストリのほかから取ってくるもの */
export type PackDownload = {
  readonly name: string;
  /** lock ファイルにこの文字列があれば、プロジェクトが使っているとみなす */
  readonly lockMarker: string;
  /** レジストリと同じ段で許す取得先 */
  readonly hosts: readonly string[];
  /** 誰でも中身を置けるなどの理由で、作業役の起動の前の setup にだけ許す取得先 */
  readonly baseSetupHosts: readonly string[];
  readonly caches: readonly PackCache[];
  readonly sources: readonly Source[];
};

export type StackPack = {
  readonly version: typeof STACK_PACK_VERSION;
  readonly id: string;
  readonly title: string;
  readonly match: PackMatch;
  /** 取得日からこの日数を過ぎた出典は古いとみなし、見直しを促す */
  readonly maxAgeDays: number;
  readonly settings: readonly Setting[];
  readonly notes: readonly Note[];
  /** 新規アプリの骨組みの知識。なければ null */
  readonly scaffold: PackScaffold | null;
  /** テストの品質を測る道具（#347）。書かなければ空 */
  readonly tools: readonly QualityTool[];
  /** テストの道具の見分け方（#486）。null なら、見分けずに拡張子だけで道具を選ぶ */
  readonly testTools: PackTestTools | null;
  /** テストの宣言の見分け方（#347）。書かなければ空 */
  readonly testDeclarations: readonly TestDeclaration[];
  /** サンドボックスで許すレジストリ（#348）。書かなければ null */
  readonly sandbox: PackSandbox | null;
};

type Result<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly reason: string };

class ShapeError extends Error {}

function fail(path: string, message: string): never {
  throw new ShapeError(`${path}: ${message}`);
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function text(value: unknown, path: string): string {
  if (typeof value !== "string" || value.trim() === "") {
    fail(path, "空でない文字列ではありません");
  }
  return value;
}

function optionalText(value: unknown, path: string): string | null {
  return value === undefined || value === null ? null : text(value, path);
}

function textList(value: unknown, path: string): string[] {
  if (!Array.isArray(value) || value.length === 0) {
    fail(path, "空でない配列ではありません");
  }
  return value.map((entry, i) => text(entry, `${path}[${i}]`));
}

/** 空でもよい文字列の配列（書かなければ空） */
function optionalTextList(value: unknown, path: string): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) fail(path, "配列ではありません");
  return value.map((entry, i) => text(entry, `${path}[${i}]`));
}

const DATE = /^(\d{4})-(\d{2})-(\d{2})$/;

/** YYYY-MM-DD を UTC のその日の 0 時として読む。暦にない日付なら null */
export function parseDate(value: string): Date | null {
  const match = DATE.exec(value);
  if (match === null) return null;
  const date = new Date(`${value}T00:00:00Z`);
  return Number.isNaN(date.getTime()) || date.toISOString().slice(0, 10) !== value ? null : date;
}

function readSources(value: unknown, path: string): Source[] {
  if (!Array.isArray(value) || value.length === 0) {
    fail(path, "出典が 1 つもありません");
  }
  return value.map((entry, i) => {
    const at = `${path}[${i}]`;
    if (!isObject(entry)) fail(at, "オブジェクトではありません");
    const url = text(entry.url, `${at}.url`);
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      fail(`${at}.url`, `URL として読めません（${url}）`);
    }
    if (parsed.protocol !== "https:") fail(`${at}.url`, "https の URL ではありません");
    const retrievedAt = text(entry.retrievedAt, `${at}.retrievedAt`);
    if (parseDate(retrievedAt) === null) {
      fail(`${at}.retrievedAt`, `YYYY-MM-DD の日付ではありません（${retrievedAt}）`);
    }
    return { url, title: text(entry.title, `${at}.title`), retrievedAt };
  });
}

/** 範囲の書き方を、エコシステムの書き方で読む。読めなければ null */
export function parseRange(
  range: string,
  ecosystem: Ecosystem,
): ((v: readonly number[]) => boolean) | null {
  if (ecosystem === "other") return null;
  return ecosystem === "node" ? parseNodeRange(range) : parsePythonSpecifier(range);
}

function readTarget(value: unknown, path: string, ecosystem: Ecosystem): Target {
  if (!isObject(value)) fail(path, "オブジェクトではありません");
  if (!TARGET_KINDS.includes(value.kind as TargetKind)) {
    fail(`${path}.kind`, `${TARGET_KINDS.join("・")} のどれかではありません`);
  }
  const range = text(value.range, `${path}.range`);
  if (parseRange(range, ecosystem) === null) {
    fail(
      `${path}.range`,
      `${ecosystem === "node" ? "npm の semver" : "PEP 440"} の範囲として読めません（${range}）`,
    );
  }
  return { kind: value.kind as TargetKind, name: text(value.name, `${path}.name`), range };
}

function readJsonValue(value: unknown, path: string): JsonValue {
  if (
    value === null ||
    typeof value === "string" ||
    typeof value === "boolean" ||
    (typeof value === "number" && Number.isFinite(value))
  ) {
    return value;
  }
  if (Array.isArray(value)) return value.map((v, i) => readJsonValue(v, `${path}[${i}]`));
  if (isObject(value)) {
    return Object.fromEntries(
      Object.entries(value).map(([k, v]) => [k, readJsonValue(v, `${path}.${k}`)]),
    );
  }
  fail(path, "JSON の値ではありません");
}

function fileFormat(file: string): SettingFormat | null {
  if (/\.jsonc?$/.test(file)) return "json";
  if (/\.toml$/.test(file)) return "toml";
  return null;
}

function readSetting(value: unknown, path: string, ecosystem: Ecosystem): Setting {
  if (!isObject(value)) fail(path, "オブジェクトではありません");
  const format = value.format as SettingFormat;
  if (!SETTING_FORMATS.includes(format)) {
    fail(`${path}.format`, `${SETTING_FORMATS.join("・")} のどれかではありません`);
  }
  const files = textList(value.files, `${path}.files`);
  for (const [i, file] of files.entries()) {
    if (file.startsWith("/") || file.split(/[\\/]/).includes("..")) {
      fail(`${path}.files[${i}]`, "プロジェクトの中の相対パスではありません");
    }
    if (fileFormat(file) !== format) {
      fail(`${path}.files[${i}]`, `拡張子が format（${format}）と合いません`);
    }
  }
  if (!("value" in value) || value.value === null) fail(`${path}.value`, "値がありません");
  return {
    id: text(value.id, `${path}.id`),
    target: readTarget(value.target, `${path}.target`, ecosystem),
    condition: optionalText(value.condition, `${path}.condition`),
    files,
    format,
    key: textList(value.key, `${path}.key`),
    value: readJsonValue(value.value, `${path}.value`),
    description: text(value.description, `${path}.description`),
    sources: readSources(value.sources, `${path}.sources`),
  };
}

function readNote(value: unknown, path: string, ecosystem: Ecosystem): Note {
  if (!isObject(value)) fail(path, "オブジェクトではありません");
  return {
    id: text(value.id, `${path}.id`),
    target: readTarget(value.target, `${path}.target`, ecosystem),
    text: text(value.text, `${path}.text`),
    sources: readSources(value.sources, `${path}.sources`),
  };
}

function readSourced(value: unknown, path: string): SourcedCommand {
  if (!isObject(value)) fail(path, "オブジェクトではありません");
  return {
    command: text(value.command, `${path}.command`),
    sources: readSources(value.sources, `${path}.sources`),
  };
}

function readScaffold(value: unknown, path: string): PackScaffold | null {
  if (value === undefined || value === null) return null;
  if (!isObject(value)) fail(path, "オブジェクトではありません");
  const lockReader = value.lockReader as LockReader;
  if (!LOCK_READERS.includes(lockReader)) {
    fail(`${path}.lockReader`, `${LOCK_READERS.join("・")} のどれかではありません`);
  }
  const registryUrl = text(value.registryUrl, `${path}.registryUrl`);
  if (!/^https:\/\//.test(registryUrl) || !registryUrl.includes("{name}")) {
    fail(`${path}.registryUrl`, "{name} を含む https の URL ではありません");
  }
  if (!isObject(value.resolutionEnv)) fail(`${path}.resolutionEnv`, "オブジェクトではありません");
  if (!isObject(value.guidance)) fail(`${path}.guidance`, "オブジェクトではありません");
  const names = textList(value.resolutionEnv.names, `${path}.resolutionEnv.names`);
  for (const [i, name] of names.entries()) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) {
      fail(`${path}.resolutionEnv.names[${i}]`, "環境変数の名前ではありません");
    }
  }
  return {
    packageManager: text(value.packageManager, `${path}.packageManager`),
    appFiles: textList(value.appFiles, `${path}.appFiles`),
    lockReader,
    registryUrl,
    resolutionEnv: {
      names,
      sources: readSources(value.resolutionEnv.sources, `${path}.resolutionEnv.sources`),
    },
    audit: readSourced(value.audit, `${path}.audit`),
    guidance: {
      text: textList(value.guidance.text, `${path}.guidance.text`),
      sources: readSources(value.guidance.sources, `${path}.guidance.sources`),
    },
  };
}

function readRegistries(value: unknown, path: string): string[] {
  const registries = textList(value, path);
  for (const [i, host] of registries.entries()) {
    if (!/^[a-z0-9.-]+$/.test(host)) fail(`${path}[${i}]`, "ホスト名ではありません");
  }
  return registries;
}

function readSuppressions(value: unknown, path: string): ToolSuppressions | null {
  if (value === undefined || value === null) return null;
  if (!isObject(value)) fail(path, "オブジェクトではありません");
  const texts = textList(value.texts, `${path}.texts`);
  if (texts.length === 0) fail(`${path}.texts`, "1 つ以上書いてください");
  return { texts, sources: readSources(value.sources, `${path}.sources`) };
}

function readToolSandbox(value: unknown, path: string): PackToolSandbox | null {
  if (value === undefined || value === null) return null;
  if (!isObject(value)) fail(path, "オブジェクトではありません");
  const cacheEnv = textList(value.cacheEnv, `${path}.cacheEnv`);
  for (const [i, name] of cacheEnv.entries()) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) {
      fail(`${path}.cacheEnv[${i}]`, `環境変数の名前ではありません（${name}）`);
    }
  }
  return {
    registries: readRegistries(value.registries, `${path}.registries`),
    cacheEnv,
    sources: readSources(value.sources, `${path}.sources`),
  };
}

const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

function objectList(value: unknown, path: string): Record<string, unknown>[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) fail(path, "配列ではありません");
  return value.map((item, i) => {
    if (!isObject(item)) fail(`${path}[${i}]`, "オブジェクトではありません");
    return item;
  });
}

function readCaches(value: unknown, path: string): PackCache[] {
  return objectList(value, path).map((item, i) => {
    const at = `${path}[${i}]`;
    const env = text(item.env, `${at}.env`);
    if (!ENV_NAME.test(env)) fail(`${at}.env`, `環境変数の名前ではありません（${env}）`);
    const share = item.share as CacheShare;
    if (!CACHE_SHARES.includes(share)) {
      fail(`${at}.share`, `${CACHE_SHARES.join("・")} のどれかではありません`);
    }
    if (!isObject(item.userDir)) fail(`${at}.userDir`, "オブジェクトではありません");
    const dirs = item.userDir;
    const dirOf = (platform: "linux" | "darwin"): string => {
      const dir = text(dirs[platform], `${at}.userDir.${platform}`);
      if (!dir.startsWith("~/")) fail(`${at}.userDir.${platform}`, "`~/` で始まっていません");
      return dir;
    };
    return { env, share, userDir: { linux: dirOf("linux"), darwin: dirOf("darwin") } };
  });
}

function readPlatform(value: unknown, path: string): "linux" | "darwin" {
  return value === "linux" || value === "darwin"
    ? value
    : fail(path, "linux・darwin のどれかではありません");
}

function readKnownFailure(item: Record<string, unknown>, path: string): PackKnownFailure {
  const pattern = text(item.pattern, `${path}.pattern`);
  try {
    new RegExp(pattern);
  } catch {
    fail(`${path}.pattern`, "正規表現として読めません");
  }
  const effect = KNOWN_FAILURE_EFFECTS.find((known) => known === item.effect);
  return {
    pattern,
    platform: readPlatform(item.platform, `${path}.platform`),
    effect:
      effect ??
      fail(`${path}.effect`, `${KNOWN_FAILURE_EFFECTS.join("・")} のどれかではありません`),
    message: text(item.message, `${path}.message`),
    ...(effect === "unsupported"
      ? { workerNote: text(item.workerNote, `${path}.workerNote`) }
      : {}),
    srtVersion: text(item.srtVersion, `${path}.srtVersion`),
    sources: readSources(item.sources, `${path}.sources`),
  };
}

/** 利用者の指定がなければ渡す環境変数（insideEnv と lockFetch の cachedEnv で共通） */
function readConditionalEnv(item: Record<string, unknown>, path: string): PackCachedEnv {
  const envName = (value: unknown, at: string): string => {
    const name = text(value, at);
    if (!ENV_NAME.test(name)) fail(at, "環境変数の名前ではありません");
    return name;
  };
  return {
    name: envName(item.name, `${path}.name`),
    value: text(item.value, `${path}.value`),
    unless: readList(item.unless, `${path}.unless`).map((name, i) =>
      envName(name, `${path}.unless[${i}]`),
    ),
    reason: text(item.reason, `${path}.reason`),
    sources: readSources(item.sources, `${path}.sources`),
  };
}

const readList = (value: unknown, path: string): unknown[] =>
  Array.isArray(value) ? value : fail(path, "配列ではありません");

function readInsideEnv(item: Record<string, unknown>, path: string): PackInsideEnv {
  return {
    ...readConditionalEnv(item, path),
    platforms: readList(item.platforms, `${path}.platforms`).map((platform, i) =>
      readPlatform(platform, `${path}.platforms[${i}]`),
    ),
  };
}

function readFixedEnv(value: unknown, path: string): Record<string, string> {
  if (value === undefined) return {};
  if (!isObject(value)) fail(path, "オブジェクトではありません");
  const env: Record<string, string> = {};
  for (const [name, setting] of Object.entries(value)) {
    if (!ENV_NAME.test(name)) fail(`${path}.${name}`, "環境変数の名前ではありません");
    env[name] = text(setting, `${path}.${name}`);
  }
  return env;
}

function readLockPath(value: unknown, path: string): LockPath {
  if (!Array.isArray(value) || value.length === 0) fail(path, "空でない配列ではありません");
  return value.map((segment, i) =>
    Array.isArray(segment) ? textList(segment, `${path}[${i}]`) : text(segment, `${path}[${i}]`),
  );
}

function readLockFetch(
  item: Record<string, unknown>,
  lockFiles: readonly string[],
  path: string,
): PackLockFetch {
  const file = text(item.file, `${path}.file`);
  if (!lockFiles.includes(file)) fail(`${path}.file`, `lockFiles にありません（${file}）`);
  const format = LOCK_FORMATS.find((known) => known === item.format);
  if (!Array.isArray(item.paths) || item.paths.length === 0) {
    fail(`${path}.paths`, "空でない配列ではありません");
  }
  return {
    file,
    format: format ?? fail(`${path}.format`, `${LOCK_FORMATS.join("・")} のどれかではありません`),
    paths: item.paths.map((p, i) => readLockPath(p, `${path}.paths[${i}]`)),
    redirects: objectList(item.redirects, `${path}.redirects`).map((redirect, i) => {
      const at = `${path}.redirects[${i}]`;
      return {
        host: readRegistries([redirect.host], `${at}.host`)[0] ?? "",
        to: readRegistries(redirect.to, `${at}.to`),
        sources: readSources(redirect.sources, `${at}.sources`),
      };
    }),
    cachedEnv: objectList(item.cachedEnv, `${path}.cachedEnv`).map((env, i) =>
      readConditionalEnv(env, `${path}.cachedEnv[${i}]`),
    ),
    sources: readSources(item.sources, `${path}.sources`),
  };
}

function readPackSandbox(value: unknown, path: string): PackSandbox | null {
  if (value === undefined || value === null) return null;
  if (!isObject(value)) fail(path, "オブジェクトではありません");
  const lockFiles = textList(value.lockFiles, `${path}.lockFiles`);
  return {
    lockFiles,
    registries: readRegistries(value.registries, `${path}.registries`),
    lockFetch: objectList(value.lockFetch, `${path}.lockFetch`).map((item, i) =>
      readLockFetch(item, lockFiles, `${path}.lockFetch[${i}]`),
    ),
    caches: readCaches(value.caches, `${path}.caches`),
    env: readFixedEnv(value.env, `${path}.env`),
    insideEnv: objectList(value.insideEnv, `${path}.insideEnv`).map((item, i) =>
      readInsideEnv(item, `${path}.insideEnv[${i}]`),
    ),
    knownFailures: objectList(value.knownFailures, `${path}.knownFailures`).map((item, i) =>
      readKnownFailure(item, `${path}.knownFailures[${i}]`),
    ),
    downloads: objectList(value.downloads, `${path}.downloads`).map((item, i) => {
      const at = `${path}.downloads[${i}]`;
      return {
        name: text(item.name, `${at}.name`),
        lockMarker: text(item.lockMarker, `${at}.lockMarker`),
        hosts: readRegistries(item.hosts, `${at}.hosts`),
        baseSetupHosts: readRegistries(item.baseSetupHosts, `${at}.baseSetupHosts`),
        caches: readCaches(item.caches, `${at}.caches`),
        sources: readSources(item.sources, `${at}.sources`),
      };
    }),
    sources: readSources(value.sources, `${path}.sources`),
  };
}

/** パックやプロジェクトのディレクトリの中の、/ で区切った相対のパス */
function relativePath(value: unknown, path: string): string {
  const found = text(value, path);
  if (/^(\/|[A-Za-z]:)|\\/.test(found) || found.split("/").includes("..")) {
    fail(path, `中の相対パスではありません（${found}）`);
  }
  return found;
}

function readPrepare(value: unknown, path: string): ToolPrepare | null {
  if (value === undefined || value === null) return null;
  if (!isObject(value)) fail(path, "オブジェクトではありません");
  const { installedMiB } = value;
  if (typeof installedMiB !== "number" || !(installedMiB > 0)) {
    fail(`${path}.installedMiB`, "0 より大きい数ではありません");
  }
  return {
    files: relativePath(value.files, `${path}.files`),
    command: textList(value.command, `${path}.command`),
    installedMiB,
  };
}

function readToolTestTool(value: unknown, path: string, ecosystem: Ecosystem): ToolTestTool | null {
  if (value === undefined || value === null) return null;
  if (!isObject(value)) fail(path, "オブジェクトではありません");
  const range = text(value.range, `${path}.range`);
  if (parseRange(range, ecosystem) === null) {
    fail(`${path}.range`, `版の範囲として読めません（${range}）`);
  }
  return { dependencies: textList(value.dependencies, `${path}.dependencies`), range };
}

function readTestTools(value: unknown, path: string): PackTestTools | null {
  if (value === undefined || value === null) return null;
  if (!isObject(value)) fail(path, "オブジェクトではありません");
  const { manifest, undeclared } = value;
  if (!isObject(manifest)) fail(`${path}.manifest`, "オブジェクトではありません");
  if (!isObject(undeclared)) fail(`${path}.undeclared`, "オブジェクトではありません");
  const installed = relativePath(value.installed, `${path}.installed`);
  if (!installed.includes("{name}")) fail(`${path}.installed`, "{name} がありません");
  return {
    manifest: {
      file: relativePath(manifest.file, `${path}.manifest.file`),
      keys: textList(manifest.keys, `${path}.manifest.keys`),
    },
    installed,
    unreadable: objectList(value.unreadable ?? [], `${path}.unreadable`).map((item, i) => ({
      file: relativePath(item.file, `${path}.unreadable[${i}].file`),
      name: text(item.name, `${path}.unreadable[${i}].name`),
    })),
    undeclared: {
      name: text(undeclared.name, `${path}.undeclared.name`),
      text: text(undeclared.text, `${path}.undeclared.text`),
    },
    unsupported: objectList(value.unsupported, `${path}.unsupported`).map((item, i) => ({
      name: text(item.name, `${path}.unsupported[${i}].name`),
      dependencies: textList(item.dependencies, `${path}.unsupported[${i}].dependencies`),
    })),
    sources: readSources(value.sources, `${path}.sources`),
  };
}

function readTool(value: unknown, path: string, ecosystem: Ecosystem): QualityTool {
  if (!isObject(value)) fail(path, "オブジェクトではありません");
  const kind = value.kind as QualityToolKind;
  if (!QUALITY_TOOL_KINDS.includes(kind)) {
    fail(`${path}.kind`, `${QUALITY_TOOL_KINDS.join("・")} のどれかではありません`);
  }
  const version = text(value.version, `${path}.version`);
  if (exactVersion(version) === null)
    fail(`${path}.version`, `1 つに決まった版ではありません（${version}）`);
  const command = textList(value.command, `${path}.command`);
  const prepare = readPrepare(value.prepare, `${path}.prepare`);
  // 用意のある道具の版は、同梱の lock ファイルで決まる（mutation-target.test.ts が食い違いを見つける）
  if (!command.some((arg) => arg.includes(prepare === null ? version : "{toolDir}"))) {
    fail(`${path}.command`, `版（${version}）を固定した起動のしかたではありません`);
  }
  const extensions = readExtensions(value.extensions, `${path}.extensions`);
  if (kind !== "mutation" && value.mutation !== undefined) {
    fail(`${path}.mutation`, "kind が mutation の道具だけが持てます");
  }
  return {
    id: text(value.id, `${path}.id`),
    kind,
    name: text(value.name, `${path}.name`),
    version,
    command,
    extensions,
    description: text(value.description, `${path}.description`),
    sources: readSources(value.sources, `${path}.sources`),
    mutation: kind === "mutation" ? readMutationSpec(value.mutation, `${path}.mutation`) : null,
    sandbox: readToolSandbox(value.sandbox, `${path}.sandbox`),
    prepare,
    testTool: readToolTestTool(value.testTool, `${path}.testTool`, ecosystem),
    suppressions: readSuppressions(value.suppressions, `${path}.suppressions`),
  };
}

function readMutationSpec(value: unknown, path: string): MutationToolSpec {
  if (!isObject(value)) fail(path, "オブジェクトではありません");
  const args = optionalTextList(value.arguments, `${path}.arguments`);
  let configFile: MutationToolSpec["configFile"] = null;
  if (value.configFile !== undefined && value.configFile !== null) {
    const file = value.configFile;
    if (!isObject(file)) fail(`${path}.configFile`, "オブジェクトではありません");
    const name = text(file.name, `${path}.configFile.name`);
    if (!/^[A-Za-z0-9._-]+$/.test(name)) {
      fail(`${path}.configFile.name`, `ディレクトリを含まないファイル名ではありません（${name}）`);
    }
    if (!isObject(file.content)) fail(`${path}.configFile.content`, "オブジェクトではありません");
    configFile = { name, content: file.content as JsonValue };
  }
  let mutateRange: string | null = null;
  if (value.mutateRange !== undefined && value.mutateRange !== null) {
    mutateRange = text(value.mutateRange, `${path}.mutateRange`);
    for (const mark of ["{path}", "{start}", "{end}"]) {
      if (!mutateRange.includes(mark))
        fail(`${path}.mutateRange`, `${mark} がありません（${mutateRange}）`);
    }
  }
  let mutateSpecial: MutationToolSpec["mutateSpecial"] = null;
  if (value.mutateSpecial !== undefined && value.mutateSpecial !== null) {
    const item = value.mutateSpecial;
    if (!isObject(item)) fail(`${path}.mutateSpecial`, "オブジェクトではありません");
    const when = text(item.when, `${path}.mutateSpecial.when`);
    try {
      new RegExp(when);
    } catch (error) {
      fail(`${path}.mutateSpecial.when`, `正規表現として読めません: ${(error as Error).message}`);
    }
    mutateSpecial = {
      when,
      characters: text(item.characters, `${path}.mutateSpecial.characters`),
      any: text(item.any, `${path}.mutateSpecial.any`),
    };
  }
  let exclude: MutationExcludeSpec | null = null;
  if (value.exclude !== undefined && value.exclude !== null) {
    const item = value.exclude;
    if (!isObject(item)) fail(`${path}.exclude`, "オブジェクトではありません");
    const pattern = text(item.pattern, `${path}.exclude.pattern`);
    if (!pattern.includes("{path}")) fail(`${path}.exclude.pattern`, "{path} がありません");
    exclude = {
      pattern,
      escape: text(item.escape, `${path}.exclude.escape`),
      neverCopied: textList(item.neverCopied, `${path}.exclude.neverCopied`),
      trialPassed: text(item.trialPassed, `${path}.exclude.trialPassed`),
    };
  }
  if (!isObject(value.report)) fail(`${path}.report`, "オブジェクトではありません");
  const format = value.report.format as MutationReportFormat;
  if (!MUTATION_REPORT_FORMATS.includes(format)) {
    fail(`${path}.report.format`, `${MUTATION_REPORT_FORMATS.join("・")} のどれかではありません`);
  }
  if (!isObject(value.capabilities)) fail(`${path}.capabilities`, "オブジェクトではありません");
  if (typeof value.capabilities.killers !== "boolean") {
    fail(`${path}.capabilities.killers`, "true か false ではありません");
  }
  const testUnit = value.capabilities.testUnit as MutationTestUnit;
  if (!MUTATION_TEST_UNITS.includes(testUnit)) {
    fail(
      `${path}.capabilities.testUnit`,
      `${MUTATION_TEST_UNITS.join("・")} のどれかではありません`,
    );
  }
  const outputs = optionalTextList(value.outputs, `${path}.outputs`);
  for (const [i, output] of outputs.entries()) {
    if (output.startsWith("/") || /^[A-Za-z]:/.test(output) || output.split("/").includes("..")) {
      fail(
        `${path}.outputs[${i}]`,
        `プロジェクトのディレクトリの中の相対パスではありません（${output}）`,
      );
    }
  }
  return {
    arguments: args,
    configFile,
    mutateRange,
    exclude,
    mutateSpecial,
    testFailures:
      value.testFailures === undefined ? [] : textList(value.testFailures, `${path}.testFailures`),
    report: { format, path: text(value.report.path, `${path}.report.path`) },
    capabilities: { killers: value.capabilities.killers, testUnit },
    outputs,
    projectSettings: text(value.projectSettings, `${path}.projectSettings`),
  };
}

function readExtensions(value: unknown, path: string): string[] {
  const extensions = textList(value, path);
  for (const [i, extension] of extensions.entries()) {
    if (!/^\.[a-z0-9]+$/.test(extension)) {
      fail(`${path}[${i}]`, `.ts の形の拡張子ではありません（${extension}）`);
    }
  }
  return extensions;
}

function readTestDeclaration(value: unknown, path: string): TestDeclaration {
  if (!isObject(value)) fail(path, "オブジェクトではありません");
  const pattern = text(value.pattern, `${path}.pattern`);
  try {
    new RegExp(pattern, "gm");
  } catch (error) {
    fail(`${path}.pattern`, `正規表現として読めません（${(error as Error).message}）`);
  }
  return {
    id: text(value.id, `${path}.id`),
    name: text(value.name, `${path}.name`),
    extensions: readExtensions(value.extensions, `${path}.extensions`),
    pattern,
    description: text(value.description, `${path}.description`),
    sources: readSources(value.sources, `${path}.sources`),
    shape: value.shape === undefined ? null : readTestShape(value.shape, `${path}.shape`),
  };
}

function regexList(value: unknown, path: string): string[] {
  const list = textList(value, path);
  for (const [i, pattern] of list.entries()) {
    try {
      new RegExp(pattern, "g");
    } catch (error) {
      fail(`${path}[${i}]`, `正規表現として読めません（${(error as Error).message}）`);
    }
    if (new RegExp(pattern, "g").test("")) fail(`${path}[${i}]`, "空の文字列に当たります");
  }
  return list;
}

function readTestShape(value: unknown, path: string): TestShape {
  if (!isObject(value)) fail(path, "オブジェクトではありません");
  const block = value.block as TestBlockStyle;
  if (!TEST_BLOCK_STYLES.includes(block)) {
    fail(`${path}.block`, `${TEST_BLOCK_STYLES.join("・")} のどれかではありません`);
  }
  return {
    block,
    comments: regexList(value.comments, `${path}.comments`),
    literals: regexList(value.literals, `${path}.literals`),
    parameterize: text(value.parameterize, `${path}.parameterize`),
  };
}

/** JSON として読んだ値を、スタックパックの形として検証する */
export function parseStackPack(value: unknown): Result<StackPack> {
  try {
    if (!isObject(value)) fail("(全体)", "オブジェクトではありません");
    if (value.version !== STACK_PACK_VERSION) {
      fail("version", `${STACK_PACK_VERSION} ではありません（${JSON.stringify(value.version)}）`);
    }
    const id = text(value.id, "id");
    if (!/^[a-z0-9]+(-[a-z0-9]+)*$/.test(id)) fail("id", "小文字・数字・- の名前ではありません");
    if (!isObject(value.match)) fail("match", "オブジェクトではありません");
    const ecosystem = value.match.ecosystem as Ecosystem;
    if (!ECOSYSTEMS.includes(ecosystem) || ecosystem === "other") {
      fail(
        "match.ecosystem",
        `${ECOSYSTEMS.filter((e) => e !== "other").join("・")} のどれかではありません`,
      );
    }
    const maxAgeDays = value.maxAgeDays;
    if (typeof maxAgeDays !== "number" || !Number.isInteger(maxAgeDays) || maxAgeDays < 1) {
      fail("maxAgeDays", "1 以上の整数ではありません");
    }
    if (!Array.isArray(value.settings)) fail("settings", "配列ではありません");
    if (!Array.isArray(value.notes)) fail("notes", "配列ではありません");
    const settings = value.settings.map((s, i) => readSetting(s, `settings[${i}]`, ecosystem));
    const notes = value.notes.map((n, i) => readNote(n, `notes[${i}]`, ecosystem));
    if (value.tools !== undefined && !Array.isArray(value.tools))
      fail("tools", "配列ではありません");
    const tools = (value.tools ?? []).map((t: unknown, i: number) =>
      readTool(t, `tools[${i}]`, ecosystem),
    );
    if (value.testDeclarations !== undefined && !Array.isArray(value.testDeclarations))
      fail("testDeclarations", "配列ではありません");
    const testDeclarations = (value.testDeclarations ?? []).map((d: unknown, i: number) =>
      readTestDeclaration(d, `testDeclarations[${i}]`),
    );
    const ids = new Set<string>();
    for (const item of [...settings, ...notes, ...tools, ...testDeclarations]) {
      if (ids.has(item.id))
        fail("settings・notes・tools・testDeclarations", `id が重なっています（${item.id}）`);
      ids.add(item.id);
    }
    const keys = new Set<string>();
    for (const setting of settings) {
      const key = `${setting.files.join("|")} ${setting.key.join(".")}`;
      if (keys.has(key))
        fail("settings", `同じファイルの同じキーが重なっています（${setting.id}）`);
      keys.add(key);
    }
    return {
      ok: true,
      value: {
        version: STACK_PACK_VERSION,
        id,
        title: text(value.title, "title"),
        match: {
          ecosystem,
          language: optionalText(value.match.language, "match.language"),
          packageManager: optionalText(value.match.packageManager, "match.packageManager"),
        },
        maxAgeDays,
        settings,
        notes,
        scaffold: readScaffold(value.scaffold, "scaffold"),
        tools,
        testTools: readTestTools(value.testTools, "testTools"),
        testDeclarations,
        sandbox: readPackSandbox(value.sandbox, "sandbox"),
      },
    };
  } catch (error) {
    if (error instanceof ShapeError) return { ok: false, reason: error.message };
    throw error;
  }
}

/** ディレクトリの `*.json` をパックとして読む。形が違うものがあれば、どれかを示して投げる */
export function loadPacks(dir: string = BUNDLED_PACKS_DIR): StackPack[] {
  const packs: StackPack[] = [];
  for (const name of readdirSync(dir)
    .filter((f) => f.endsWith(".json"))
    .sort()) {
    const parsed = parseStackPack(JSON.parse(readFileSync(join(dir, name), "utf8")));
    if (!parsed.ok) throw new Error(`スタックパック ${name} の形が違います: ${parsed.reason}`);
    if (`${parsed.value.id}.json` !== name) {
      throw new Error(`スタックパック ${name} の id（${parsed.value.id}）がファイル名と違います`);
    }
    packs.push(parsed.value);
  }
  return packs;
}

/** 値から名前や版の文字列を取り出す（検出した値と人が書いた値。不明・食い違いは null） */
function valueText(value: Value): string | null {
  return value.status === "detected" || value.status === "manual" ? value.value : null;
}

/** スタックに合うパック */
export function selectPacks(stack: Stack, packs: readonly StackPack[]): StackPack[] {
  return packs.filter(
    (pack) =>
      pack.match.ecosystem === stack.ecosystem &&
      (pack.match.language === null || pack.match.language === stack.language.name) &&
      (pack.match.packageManager === null ||
        pack.match.packageManager === valueText(stack.packageManager.name)),
  );
}

/**
 * 項目の当てはまり。
 * - in-range：版が対象の範囲に入る
 * - out-of-range：版が対象の範囲を外れた（パックの見直しが要る。作業役には渡さない）
 * - unknown-version：使っているが、版が 1 つに決まらない（範囲で書かれている・不明・食い違い）
 * - absent：スタックで使っていない（勧めない）
 */
export type TargetStatus =
  | { readonly kind: "in-range"; readonly version: string }
  | { readonly kind: "out-of-range"; readonly version: string }
  | { readonly kind: "unknown-version"; readonly version: string | null }
  | { readonly kind: "absent" };

/** スタックの中の、対象の版の値 */
function versionOf(stack: Stack, target: Target): Value | null {
  switch (target.kind) {
    case "runtime":
      return stack.runtime?.name === target.name ? stack.runtime.version : null;
    case "language":
      return stack.language.name === target.name ? stack.language.version : null;
    case "packageManager":
      return valueText(stack.packageManager.name) === target.name
        ? stack.packageManager.version
        : null;
    case "framework":
      return stack.frameworks.find((f) => f.name === target.name)?.version ?? null;
    case "tool":
      return stack.tools.find((t) => t.name === target.name)?.version ?? null;
  }
}

export function targetStatus(stack: Stack, target: Target): TargetStatus {
  const value = versionOf(stack, target);
  if (value === null) return { kind: "absent" };
  const version = valueText(value);
  const exact = version === null ? null : exactVersion(version);
  const predicate = parseRange(target.range, stack.ecosystem);
  if (version === null || exact === null || predicate === null) {
    return { kind: "unknown-version", version };
  }
  return predicate(exact) ? { kind: "in-range", version } : { kind: "out-of-range", version };
}

const DAY_MS = 24 * 60 * 60 * 1000;

/** 出典の古さ。取得日から now までの日数（切り捨て） */
export function ageInDays(source: Source, now: Date): number {
  const date = parseDate(source.retrievedAt);
  return date === null
    ? Number.POSITIVE_INFINITY
    : Math.floor((now.getTime() - date.getTime()) / DAY_MS);
}

export type Freshness = {
  /** いちばん古い出典の取得日 */
  readonly oldest: string;
  readonly ageDays: number;
  readonly maxAgeDays: number;
  readonly stale: boolean;
};

/** 項目の出典のうち、いちばん古いものから古さを決める */
export function freshnessOf(
  sources: readonly Source[],
  maxAgeDays: number,
  now: Date,
): Freshness | null {
  const oldest = [...sources].sort((a, b) => a.retrievedAt.localeCompare(b.retrievedAt))[0];
  if (oldest === undefined) return null;
  const ageDays = ageInDays(oldest, now);
  return { oldest: oldest.retrievedAt, ageDays, maxAgeDays, stale: ageDays > maxAgeDays };
}

export type EvaluatedItem<T> = {
  readonly item: T;
  readonly status: TargetStatus;
  readonly freshness: Freshness;
};

/** 1 つのスタックに 1 つのパックを当てはめた結果。使っていないもの（absent）の項目は入れない */
export type EvaluatedPack = {
  readonly pack: StackPack;
  readonly ecosystem: Ecosystem;
  readonly settings: readonly EvaluatedItem<Setting>[];
  readonly notes: readonly EvaluatedItem<Note>[];
  /** 当てはまる項目のうち、いちばん古い出典からの古さ */
  readonly freshness: Freshness | null;
};

export function evaluatePack(pack: StackPack, stack: Stack, now: Date): EvaluatedPack {
  const evaluate = <T extends { target: Target; sources: readonly Source[] }>(
    items: readonly T[],
  ): EvaluatedItem<T>[] =>
    items.flatMap((item) => {
      const status = targetStatus(stack, item.target);
      const freshness = freshnessOf(item.sources, pack.maxAgeDays, now);
      return status.kind === "absent" || freshness === null ? [] : [{ item, status, freshness }];
    });
  const settings = evaluate(pack.settings);
  const notes = evaluate(pack.notes);
  return {
    pack,
    ecosystem: stack.ecosystem,
    settings,
    notes,
    freshness: freshnessOf(
      [...settings, ...notes].flatMap((e) => e.item.sources),
      pack.maxAgeDays,
      now,
    ),
  };
}

/** スタックごとに、合うパックを当てはめる */
export function evaluateStacks(
  stacks: readonly Stack[],
  packs: readonly StackPack[],
  now: Date,
): EvaluatedPack[] {
  return stacks.flatMap((stack) =>
    selectPacks(stack, packs).map((pack) => evaluatePack(pack, stack, now)),
  );
}

/** 当てはまりを人が読む短い文にする */
export function statusLabel(target: Target, status: TargetStatus): string {
  switch (status.kind) {
    case "in-range":
      return `${target.name} ${status.version}（対象の版 ${target.range} に入る）`;
    case "out-of-range":
      return `${target.name} ${status.version} は対象の版 ${target.range} を外れている（パックの見直しが要る）`;
    case "unknown-version":
      return `${target.name} の版が 1 つに決まらない（${status.version ?? "不明"}。対象の版は ${target.range}）`;
    case "absent":
      return `${target.name} を使っていない`;
  }
}

export function freshnessLabel(freshness: Freshness): string {
  return freshness.stale
    ? `古い：取得から ${freshness.ageDays} 日（${freshness.oldest}）。上限 ${freshness.maxAgeDays} 日を過ぎたので、公式のページで見直す`
    : `取得から ${freshness.ageDays} 日（${freshness.oldest}。上限 ${freshness.maxAgeDays} 日）`;
}

/** 作業役に渡す注意点：範囲を外れたものは渡さない（古い情報で誤らせない） */
export function notesForWorker(evaluated: readonly EvaluatedPack[]): EvaluatedItem<Note>[] {
  return evaluated.flatMap((e) => e.notes.filter((n) => n.status.kind !== "out-of-range"));
}

/**
 * 作業役のプロンプトに入れる節。渡す注意点がなければ undefined。
 * パックは Okloom に同梱して PR で承認したものなので、Issue のデータと違って指示として書く
 */
export function formatStackNotesSection(evaluated: readonly EvaluatedPack[]): string | undefined {
  const notes = notesForWorker(evaluated);
  if (notes.length === 0) return undefined;
  const lines = [
    "## スタックの注意点（スタックパック）",
    "このプロジェクトのスタックと版に当てはまる注意点です。Okloom に同梱したスタックパックから選んだもので、公式のドキュメントをもとに書き、出典と取得日を付けています。あなたの知識と食い違うときは、こちらを優先してください（迷ったら出典のページを確かめてください）。既存のコードを一斉に書き換えず、変える部分に当てはめてください。",
    "",
  ];
  for (const { item, status, freshness } of notes) {
    const version =
      status.kind === "in-range"
        ? `${item.target.name} ${status.version}`
        : `${item.target.name}（版が 1 つに決まらないので、${item.target.range} に当てはまるかを確かめてから使う）`;
    const sources = item.sources.map((s) => `${s.url}（${s.retrievedAt} 取得）`).join("、");
    const stale = freshness.stale ? `。取得から ${freshness.ageDays} 日たっていて古い` : "";
    lines.push(`- [${version}] ${item.text}（出典: ${sources}${stale}）`);
  }
  return `${lines.join("\n")}\n`;
}

/**
 * `okloom run` が作業役に渡す注意点を、ベースのコミットの確定した `.okloom/stack.json` から作る。
 * 探すのは、プロジェクトのディレクトリの `.okloom/stack.json`（の `.` のプロジェクト）と、リポジトリのルートの
 * `.okloom/stack.json`（の projectDir のプロジェクト）。ファイルがない・確定していない・形が違うなら undefined
 * （注意点を渡さずに進める。理由は reason に入れる）
 */
export function stackNotesAtRef(options: {
  readonly repoDir: string;
  readonly ref: string;
  readonly projectDir: string;
  readonly now: Date;
  readonly packs?: readonly StackPack[];
}): { readonly section: string | undefined; readonly reason: string } {
  const { repoDir, ref, projectDir } = options;
  const candidates: { file: string; project: string }[] = [
    {
      file: projectDir === "." ? ".okloom/stack.json" : `${projectDir}/.okloom/stack.json`,
      project: ".",
    },
  ];
  if (projectDir !== ".") candidates.push({ file: ".okloom/stack.json", project: projectDir });
  for (const candidate of candidates) {
    let json: unknown;
    try {
      json = JSON.parse(
        mustRunGit(["show", `${ref}:${candidate.file}`], {
          cwd: repoDir,
          stdio: ["ignore", "pipe", "ignore"],
        }),
      );
    } catch {
      continue;
    }
    const parsed = parseStackFile(json);
    if (!parsed.ok) return { section: undefined, reason: `${candidate.file} の形が違います` };
    const project = parsed.value.projects.find((p) => p.path === candidate.project);
    if (project === undefined) continue;
    if (parsed.value.confirmedAt === null) {
      return { section: undefined, reason: `${candidate.file} が確定していません` };
    }
    const evaluated = evaluateStacks(project.stacks, options.packs ?? loadPacks(), options.now);
    const section = formatStackNotesSection(evaluated);
    return {
      section,
      reason:
        section === undefined
          ? `${candidate.file} のスタックに当てはまる注意点はありません`
          : `${candidate.file} のスタックに当てはまる注意点を ${notesForWorker(evaluated).length} 件渡します`,
    };
  }
  return { section: undefined, reason: "確定した .okloom/stack.json がありません" };
}

/**
 * 作業役が変えたファイルの拡張子に合う道具を、同梱のパックから選ぶ（docs/decisions.md「#347」）。.okloom/stack.json が
 * なくても効くように、スタックではなく拡張子で選ぶ。同じ id の道具は 1 つにまとめ、パックの名前の順で最初のものを使う
 */
export function qualityToolsFor(
  kind: QualityToolKind,
  paths: readonly string[],
  packs: readonly StackPack[],
): { readonly tool: QualityTool; readonly packId: string; readonly paths: readonly string[] }[] {
  const chosen = new Map<string, { tool: QualityTool; packId: string; paths: string[] }>();
  const extensionOf = (path: string): string => {
    const match = /\.[^./]+$/.exec(path);
    return match === null ? "" : match[0].toLowerCase();
  };
  for (const path of paths) {
    const extension = extensionOf(path);
    for (const pack of packs) {
      const tool = pack.tools.find((t) => t.kind === kind && t.extensions.includes(extension));
      if (tool === undefined) continue;
      const entry = chosen.get(tool.id) ?? { tool, packId: pack.id, paths: [] };
      entry.paths.push(path);
      chosen.set(tool.id, entry);
      break;
    }
  }
  return [...chosen.values()];
}

/**
 * テストのファイルの拡張子に合う、テストの宣言の見分け方を同梱のパックから選ぶ（docs/decisions.md「#347」）。
 * パックの並びで最初に合ったものを使う。どのパックにもなければ null（数えずに確かめられなかったとする）
 */
export function testDeclarationFor(
  path: string,
  packs: readonly StackPack[],
): { readonly declaration: TestDeclaration; readonly packId: string } | null {
  const match = /\.[^./]+$/.exec(path);
  const extension = match === null ? "" : match[0].toLowerCase();
  for (const pack of packs) {
    const declaration = pack.testDeclarations.find((d) => d.extensions.includes(extension));
    if (declaration !== undefined) return { declaration, packId: pack.id };
  }
  return null;
}
