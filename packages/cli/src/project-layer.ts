/**
 * プロジェクト層（リポジトリの地図の CLAUDE.md・verify スキル）と `.okloom/config.json` を、`okloom init` の
 * 材料（検出の結果・コマンドの報告・スタックパック・現在の動作の記録）から作る（docs/decisions.md「M3 #94」）。
 *
 * - 決定論で作るもの：設定（コマンドの報告の案。承認判定の規則の既定値は M3 #107）、スタック・アプリの起動方法・コマンド・E2E の動かし方の節
 * - claude が書くもの：概要・地図（場所と中身）・E2E で確かめる観点。claude には決まった形の JSON
 *   （LAYER_SCHEMA）だけを返させ、形と中身（地図の場所が実在するかなど）を parseLayerDraft で確かめてから、
 *   ファイルの文章は Okloom が組み立てる。組み立てたスキルの書式は checkSkillFile で確かめる
 *
 * ファイルを書く・コミットする・PR を作るのは init-project-layer.ts。ここは純粋な処理だけを置く。
 */
import { posix } from "node:path";
import { type Target as AppTarget, BASELINE_COMMAND, type BaselineFile } from "./baseline.ts";
import { sourceText } from "./command-discovery.ts";
import { CONFIG_FILE, DEFAULT_MAX_FAILURES, DEFAULT_PROFILE, validateConfig } from "./config.ts";
import { DEFAULT_INCIDENT_DRAFT, INCIDENT_FIELDS, INCIDENT_TEMPLATE_FILE } from "./incident.ts";
import type { ProjectPacks } from "./init-packs.ts";
import type { DraftConfig, Outcome, ProjectReport, ReadinessFile } from "./readiness.ts";
import { DEFAULT_APPROVAL, verdictLabel } from "./readiness.ts";
import { cell, clip, fence, PR_BODY_MAX_CHARS } from "./report.ts";
import {
  type Evidence,
  flatten,
  type Item,
  type Project,
  type StackFile,
  showValue,
  type Value,
} from "./stack.ts";

/** リポジトリの地図。プロジェクトのディレクトリに置く */
export const CLAUDE_MD = "CLAUDE.md";
/** verify スキルの名前と置き場所（プロジェクトのディレクトリから） */
export const VERIFY_SKILL_NAME = "verify";
export const VERIFY_SKILL_FILE = `.claude/skills/${VERIFY_SKILL_NAME}/SKILL.md`;
/** 既存のファイルがあるときに、生成した案を置くディレクトリ（init をかけたディレクトリから） */
export const PROPOSALS_DIR = ".okloom/proposals";

/** E2E の種類（architecture.md 9 章「E2E の種類ごとの観点」） */
export const E2E_KINDS = ["web", "cli", "batch", "api", "desktop", "mobile", "cloud"] as const;
export type E2eKind = (typeof E2E_KINDS)[number];
const E2E_KIND_LABELS: Readonly<Record<E2eKind, string>> = {
  web: "Web",
  cli: "CLI",
  batch: "バッチ",
  api: "API",
  desktop: "デスクトップ",
  mobile: "スマホ",
  cloud: "クラウドのジョブ・サービス",
};

/**
 * API の E2E の汎用の観点（architecture.md 9 章「E2E の種類ごとの観点」。M7 #232）。
 * verify の種類に API が入るとき、SKILL.md に決定論で書く。アプリに固有の観点は claude の下書き
 */
export const API_PERSPECTIVES: readonly Perspective[] = [
  {
    target: "起動",
    check:
      "本物のサーバーを別のプロセスで、空いているポートで起動し、起動の印（ログの行かヘルスチェックの応答）を待ってから送る。終わったら止める",
  },
  {
    target: "状態コード",
    check:
      "成功（取得・作成・削除）と、入力の誤り・認証・ない・衝突などのエラーで、決まった状態コードを返す",
  },
  {
    target: "応答の形",
    check:
      "項目の名前と型・余計な項目がないこと・Content-Type を確かめる。スキーマや API の定義があれば照らす",
  },
  {
    target: "エラーの形",
    check:
      "どのエラーも決まった形（コードと文など）で返し、内部の詳細やスタックトレースを出さない。想定外の入力（形の違う本文・大きすぎる本文）も 500 にしない",
  },
  {
    target: "認証",
    check: "認証が要る操作を、認証なし・誤った認証で拒み、そのとき状態を変えない",
  },
  {
    target: "冪等性",
    check:
      "同じリクエストを送り直したとき（PUT・DELETE・冪等キー付きの POST）、結果と状態が 1 回分になる",
  },
  {
    target: "DB の状態",
    check:
      "書き換えの後に、応答だけでなく DB（保存先）の中身を確かめる。テストごとに一時的な DB を使い、再起動の後も残るかを確かめる",
  },
  {
    target: "証拠",
    check:
      "送ったリクエストと受けた応答を HAR（`.har`）で証拠の置き場所に残す。認証の値などの秘密は伏せる",
  },
];

/**
 * クラウドのジョブ・サービスの E2E の汎用の観点（architecture.md 9 章「E2E の種類ごとの観点」。M7 #233）。
 * verify の種類に cloud が入るとき、SKILL.md に決定論で書く。アプリに固有の観点は claude の下書き
 */
export const CLOUD_PERSPECTIVES: readonly Perspective[] = [
  {
    target: "エミュレーター",
    check:
      "クラウドの資源（ストレージ・DB・キューなど）は手元のエミュレーター（moto・LocalStack・Firebase のエミュレーター・Azurite・wrangler dev など）を別のプロセスで起動し、応答を待ってから使う。テストごとに空にして資源を作る。終わったら止める",
  },
  {
    target: "本番に触れない",
    check:
      "本物のクラウドの認証情報を使わない（Okloom は渡す環境から取り除く）。接続先はエミュレーターに向け、偽の認証情報を E2E が自分で入れる。デプロイと本番の資源の書き換え（deploy・apply・--remote など）は動かさない",
  },
  {
    target: "ジョブの手動起動",
    check:
      "定期実行のジョブは、スケジュールを待たずに、スケジュールが渡すのと同じ形のイベント（日時を固定する）で手動で起動する。対象の日の決め方（前の日など）も確かめる",
  },
  {
    target: "処理後の資源の状態",
    check:
      "戻り値やログだけでなく、処理の後のエミュレーターの資源（ストレージのキー・DB の行・キューのメッセージ）の中身を確かめる。入力を書き換えないことも確かめる",
  },
  {
    target: "再実行と冪等性",
    check: "同じイベントでもう一度起動しても、結果と資源の状態が 1 回分になる（重複して書かない）",
  },
  {
    target: "途中の失敗",
    check:
      "入力の誤りや依存の失敗で、途中まで書いた状態を残さずに失敗し、直してからの再実行で正しく終わる",
  },
  {
    target: "サービス",
    check:
      "HTTP で呼ばれるサービスは、API と同じく状態コード・応答の形・エラーの形・認証を確かめる。関数のイベント（関数 URL・API Gateway など）の形でも呼べるようにする",
  },
  {
    target: "証拠",
    check:
      "テストの結果（JUnit XML など）と、処理の後のエミュレーターの資源の状態（JSON など）を証拠の置き場所に残す。秘密の値は残さない",
  },
];

/**
 * デスクトップアプリの E2E の汎用の観点（architecture.md 9 章「E2E の種類ごとの観点」。M7 #234）。
 * verify の種類に desktop が入るとき、SKILL.md に決定論で書く。アプリに固有の観点は claude の下書き
 */
export const DESKTOP_PERSPECTIVES: readonly Perspective[] = [
  {
    target: "起動",
    check:
      "ビルドした本物のアプリを、テストの道具（Electron なら Playwright の _electron.launch、Tauri なら WebDriver など）で起動し、最初のウィンドウが表示されて最初の描画が済むまで（Electron なら ready-to-show の後の表示と、描画のフレーム）、時間ではなく出来事で待ってから操作する。描画の前のスクリーンショットは、画面のない環境で撮れない。テストが落ちてもアプリは必ず閉じる",
  },
  {
    target: "データの置き場所",
    check:
      "アプリのデータ・設定・キャッシュの置き場所（Electron の userData など）を、テストごとの一時ディレクトリに向ける。利用者のデータや設定、ほかのアプリには触れない",
  },
  {
    target: "画面の操作",
    check:
      "利用者と同じように、ボタン・入力欄・一覧・メニューを操作し、表示と状態（保存先のファイルの中身など）を確かめる。キーボードのショートカットも押して確かめる。誤った入力ではエラーが出て、状態が変わらない",
  },
  {
    target: "ファイルの入出力",
    check:
      "書き出したファイルの中身（文字コード・改行・バイト列）と、読み込んだ結果を確かめる。読めないファイル（文字コードの違い・大きすぎる・壊れた形）は断る。OS のファイルのダイアログは画面の操作では動かせないので、テストで差し替えて選んだパスを返し、ダイアログに渡したもの（既定のファイル名など）も確かめる",
  },
  {
    target: "OS ごとの違い",
    check:
      "Windows・Linux・macOS で動かす。ショートカットの修飾キー（macOS は Command、ほかは Ctrl）・メニューの形（macOS はアプリの名前のメニューが先頭）・パスの区切りとファイル名に使えない文字・改行を、OS に頼らず決まった結果になるように確かめる",
  },
  {
    target: "終了と再起動",
    check:
      "終了して同じデータで起動し直しても、保存した状態が残る。終了の後にアプリのプロセスが残らない",
  },
  {
    target: "画面のない環境",
    check:
      "CI などの画面のない Linux では、仮想の画面（xvfb-run）の中で動かす。画面を隠す特別なオプションは使わず、本物と同じ見え方で動かす",
  },
  {
    target: "証拠",
    check:
      "操作の区切りごとのスクリーンショット（PNG）と、操作と画面の記録（Playwright のトレースなど）と、テストの結果（JUnit XML など）を証拠の置き場所に残す。秘密の値は写さない",
  },
];

/**
 * スマホのアプリの汎用の観点（docs/decisions.md「M7 #235」）。verify の種類に mobile が入るとき、SKILL.md に
 * 決定論で書く。アプリに固有の観点は claude の下書き
 */
export const MOBILE_PERSPECTIVES: readonly Perspective[] = [
  {
    target: "起動と最初の画面",
    check:
      "ビルドした本物のアプリをエミュレーター（Android）・シミュレーター（iOS）に入れて起動し、最初の画面が出て操作できるようになるのを、時間ではなく画面の要素が現れることで待ってから操作する。毎回まっさらなアプリのデータで始める（入れ直すか、データを消す）",
  },
  {
    target: "エミュレーター・シミュレーターの起動と片付け",
    check:
      "E2E のコマンドが、エミュレーター・シミュレーターの起動から起動の完了を状態（Android は sys.boot_completed、iOS は simctl bootstatus）で待つところ、終わった後の停止までを受け持つ。落ちても止め、プロセスと作った端末を残さない",
  },
  {
    target: "画面の操作",
    check:
      "利用者と同じように、タップ・入力・スクロール・戻る操作で画面を動かし、表示と状態（保存したデータ・送ったリクエスト）を確かめる。要素は表示の文言ではなく、変わりにくい識別子（アクセシビリティの ID など）で探す",
  },
  {
    target: "権限の許可と拒否",
    check:
      "通知・位置・カメラなどの権限を、許可したときと拒否したときの両方で確かめる。拒否されても落ちず、理由と次にできることを示す。権限は E2E の道具でアプリの起動のときに決め（Maestro の launchApp の permissions など）、OS のダイアログの文言に頼らない",
  },
  {
    target: "回転",
    check:
      "縦向きと横向きを切り替えても、入力中の値と選んだものが消えず、横向きの配置（2 列の表示など）に変わる。切り替えた後も操作できる",
  },
  {
    target: "通信が切れたとき",
    check:
      "相手のサーバーに届かない・遅い・エラーを返すときに、落ちずにオフラインであることを示し、手元のデータを失わない。つながり直したら、送れなかったものを 1 回だけ送り直す。通信の切断は、E2E が手元のサーバーを止めるか、エラーを返すようにして作る",
  },
  {
    target: "バックグラウンドと復帰",
    check:
      "ホームに戻して再び開いても、状態が残る。アプリを終了して起動し直しても、保存したデータが残る",
  },
  {
    target: "OS ごとの違いと動かせない OS",
    check:
      "Android と iOS の両方で同じ流れを確かめる。iOS のシミュレーターは macOS でだけ、Android のエミュレーターはハードウェアの仮想化があるときだけ動く。動かせない OS は Okloom が未確認として人に回すので、E2E の中で黙って飛ばさない",
  },
  {
    target: "証拠",
    check:
      "操作の区切りごとのスクリーンショット（PNG）と、操作の記録（E2E の道具の出力）と、テストの結果（JUnit XML など）を OS ごとに証拠の置き場所に残す。秘密の値は写さない",
  },
  {
    target: "ストアと実機に触れない",
    check:
      "ストアへの提出・テスターへの配布・OTA の更新・実機への署名とインストールはしない（Okloom の hook とゲートが止める）。E2E はエミュレーター・シミュレーターだけで動かす",
  },
];

/** API のフレームワーク（依存の名前は stack-detect.ts の表の名前） */
const API_FRAMEWORKS = new Set([
  "express",
  "fastify",
  "koa",
  "hono",
  "nestjs",
  "fastapi",
  "starlette",
  "litestar",
  "flask",
  "aiohttp",
  "sanic",
  "tornado",
]);
/** 画面を作るフレームワーク。あれば API だけのアプリとはみなさない */
const UI_FRAMEWORKS = new Set([
  "next",
  "react",
  "vue",
  "nuxt",
  "svelte",
  "sveltekit",
  "angular",
  "solid",
  "astro",
  "remix",
  "gatsby",
  "streamlit",
  "electron",
  "react-native",
  "expo",
]);

/**
 * API の印（M7 #232）。API のフレームワークがあり、画面のフレームワークがなければ、そのフレームワークを返す。
 * 種類を決めるのは claude の下書きで、これはその材料
 */
export function apiSigns(project: Project): Item[] {
  const frameworks = project.stacks.flatMap((s) => s.frameworks);
  if (frameworks.some((f) => UI_FRAMEWORKS.has(f.name))) return [];
  return frameworks.filter((f) => API_FRAMEWORKS.has(f.name));
}

/** 1 つのプロジェクトの材料 */
export type ProjectMaterials = {
  readonly project: Project;
  /** `.okloom/readiness.json` のこのプロジェクトの報告。報告になければ null */
  readonly report: ProjectReport | null;
  /** `<プロジェクト>/.okloom/baseline.json`。なければ null */
  readonly baseline: BaselineFile | null;
  /** 起動の方法（baseline.ts の detectTarget。決定論）。見つからなければ null と理由 */
  readonly app: AppTarget | null;
  readonly appReason: string | null;
  /** スタックパックを当てはめた結果と、推奨設定の案 */
  readonly packs: ProjectPacks | null;
};

export type LayerMaterials = {
  readonly stack: StackFile;
  readonly readiness: ReadinessFile;
  readonly projects: readonly ProjectMaterials[];
};

/** claude が書く、地図の 1 行 */
export type MapEntry = { readonly path: string; readonly description: string };
/** claude が書く、E2E で確かめる観点の 1 つ */
export type Perspective = { readonly target: string; readonly check: string };

export type ProjectDraft = {
  readonly path: string;
  readonly overview: string;
  readonly map: readonly MapEntry[];
  readonly verify: {
    readonly kinds: readonly E2eKind[];
    readonly perspectives: readonly Perspective[];
  };
};

export type LayerDraft = { readonly projects: readonly ProjectDraft[] };

const OVERVIEW_MAX = 800;
const DESCRIPTION_MAX = 200;
const MAP_MAX = 60;
const TARGET_MAX = 120;
const CHECK_MAX = 400;
const PERSPECTIVES_MAX = 30;
const SKILL_DESCRIPTION_MAX = 1024;

/** claude の最後の応答の形（`--json-schema`） */
export const LAYER_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["projects"],
  properties: {
    projects: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["path", "overview", "map", "verify"],
        properties: {
          path: { type: "string" },
          overview: { type: "string", maxLength: OVERVIEW_MAX },
          map: {
            type: "array",
            minItems: 1,
            maxItems: MAP_MAX,
            items: {
              type: "object",
              additionalProperties: false,
              required: ["path", "description"],
              properties: {
                path: { type: "string" },
                description: { type: "string", maxLength: DESCRIPTION_MAX },
              },
            },
          },
          verify: {
            type: "object",
            additionalProperties: false,
            required: ["kinds", "perspectives"],
            properties: {
              kinds: {
                type: "array",
                minItems: 1,
                items: { type: "string", enum: [...E2E_KINDS] },
              },
              perspectives: {
                type: "array",
                minItems: 1,
                maxItems: PERSPECTIVES_MAX,
                items: {
                  type: "object",
                  additionalProperties: false,
                  required: ["target", "check"],
                  properties: {
                    target: { type: "string", maxLength: TARGET_MAX },
                    check: { type: "string", maxLength: CHECK_MAX },
                  },
                },
              },
            },
          },
        },
      },
    },
  },
} as const;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function unknownKeys(
  value: Record<string, unknown>,
  known: readonly string[],
  at: string,
): string[] {
  return Object.keys(value)
    .filter((key) => !known.includes(key))
    .map((key) => `${at}: 知らない項目 ${key}`);
}

/** 1 行の文。空・改行・上限を超えるものは問題を返す */
function lineProblems(value: unknown, at: string, max: number): string[] {
  if (typeof value !== "string" || value.trim() === "")
    return [`${at}: 空でない文字列にしてください`];
  if (/[\r\n]/.test(value)) return [`${at}: 1 行にしてください`];
  if (value.length > max) return [`${at}: ${max} 文字以内にしてください（${value.length} 文字）`];
  return [];
}

/**
 * 地図の場所を、プロジェクトのディレクトリからの `/` 区切りのパスにそろえる。外を指す・絶対パスなら null。
 * ディレクトリは末尾の `/` を残す
 */
export function normalizeMapPath(path: string): string | null {
  const slashed = path.trim().replaceAll("\\", "/");
  if (slashed === "" || slashed.startsWith("/") || /^[A-Za-z]:/.test(slashed)) return null;
  const dir = slashed.endsWith("/");
  const parts = slashed.split("/").filter((p) => p !== "" && p !== ".");
  if (parts.length === 0 || parts.includes("..")) return null;
  return `${parts.join("/")}${dir ? "/" : ""}`;
}

/**
 * claude が返した下書きの形と中身を確かめる。プロジェクトは材料と同じものがちょうど 1 回ずつ、地図の場所は
 * プロジェクトの中に実在する（exists で確かめる）こと、文は決まった長さの 1 行であること
 */
export function parseLayerDraft(
  value: unknown,
  projectPaths: readonly string[],
  exists: (projectPath: string, entryPath: string) => boolean,
): { ok: true; value: LayerDraft } | { ok: false; problems: string[] } {
  const problems: string[] = [];
  if (!isRecord(value) || !Array.isArray(value.projects)) {
    return { ok: false, problems: ["応答に projects の配列がありません"] };
  }
  problems.push(...unknownKeys(value, ["projects"], "応答"));
  const drafts: ProjectDraft[] = [];
  const seen = new Set<string>();
  value.projects.forEach((raw: unknown, index: number) => {
    const at = `projects[${index}]`;
    if (!isRecord(raw)) {
      problems.push(`${at}: オブジェクトにしてください`);
      return;
    }
    problems.push(...unknownKeys(raw, ["path", "overview", "map", "verify"], at));
    const path = typeof raw.path === "string" ? raw.path : "";
    if (!projectPaths.includes(path)) {
      problems.push(`${at}: path ${JSON.stringify(raw.path)} は材料のプロジェクトにありません`);
      return;
    }
    if (seen.has(path)) {
      problems.push(`${at}: プロジェクト ${path} が 2 回あります`);
      return;
    }
    seen.add(path);
    const where = `プロジェクト ${path}`;
    const overview = typeof raw.overview === "string" ? raw.overview.trim() : "";
    if (overview === "") problems.push(`${where} の overview: 空にしないでください`);
    else if (overview.length > OVERVIEW_MAX) {
      problems.push(`${where} の overview: ${OVERVIEW_MAX} 文字以内にしてください`);
    } else if (/^\s*#/m.test(overview)) {
      problems.push(`${where} の overview: 見出し（#）を使わないでください`);
    }
    const map: MapEntry[] = [];
    const mapSeen = new Set<string>();
    if (!Array.isArray(raw.map) || raw.map.length === 0 || raw.map.length > MAP_MAX) {
      problems.push(`${where} の map: 1〜${MAP_MAX} 件の配列にしてください`);
    } else {
      raw.map.forEach((entry: unknown, i: number) => {
        const entryAt = `${where} の map[${i}]`;
        if (!isRecord(entry)) {
          problems.push(`${entryAt}: オブジェクトにしてください`);
          return;
        }
        problems.push(...unknownKeys(entry, ["path", "description"], entryAt));
        const normalized = typeof entry.path === "string" ? normalizeMapPath(entry.path) : null;
        if (normalized === null) {
          problems.push(`${entryAt}: path はプロジェクトの中の相対パスにしてください`);
        } else if (!exists(path, normalized)) {
          problems.push(`${entryAt}: ${normalized} はありません`);
        } else if (mapSeen.has(normalized)) {
          problems.push(`${entryAt}: ${normalized} が 2 回あります`);
        } else {
          mapSeen.add(normalized);
        }
        const descriptionProblems = lineProblems(
          entry.description,
          `${entryAt} の description`,
          DESCRIPTION_MAX,
        );
        problems.push(...descriptionProblems);
        if (normalized !== null && descriptionProblems.length === 0) {
          map.push({ path: normalized, description: (entry.description as string).trim() });
        }
      });
    }
    const verify = raw.verify;
    const kinds: E2eKind[] = [];
    const perspectives: Perspective[] = [];
    if (!isRecord(verify)) {
      problems.push(`${where} の verify: オブジェクトにしてください`);
    } else {
      problems.push(...unknownKeys(verify, ["kinds", "perspectives"], `${where} の verify`));
      if (!Array.isArray(verify.kinds) || verify.kinds.length === 0) {
        problems.push(`${where} の verify.kinds: 1 つ以上にしてください`);
      } else {
        for (const kind of verify.kinds) {
          if (!(E2E_KINDS as readonly unknown[]).includes(kind)) {
            problems.push(
              `${where} の verify.kinds: ${JSON.stringify(kind)} は ${E2E_KINDS.join("・")} のどれでもありません`,
            );
          } else if (!kinds.includes(kind as E2eKind)) {
            kinds.push(kind as E2eKind);
          }
        }
      }
      if (
        !Array.isArray(verify.perspectives) ||
        verify.perspectives.length === 0 ||
        verify.perspectives.length > PERSPECTIVES_MAX
      ) {
        problems.push(
          `${where} の verify.perspectives: 1〜${PERSPECTIVES_MAX} 件の配列にしてください`,
        );
      } else {
        verify.perspectives.forEach((p: unknown, i: number) => {
          const pAt = `${where} の verify.perspectives[${i}]`;
          if (!isRecord(p)) {
            problems.push(`${pAt}: オブジェクトにしてください`);
            return;
          }
          problems.push(...unknownKeys(p, ["target", "check"], pAt));
          const own = [
            ...lineProblems(p.target, `${pAt} の target`, TARGET_MAX),
            ...lineProblems(p.check, `${pAt} の check`, CHECK_MAX),
          ];
          problems.push(...own);
          if (own.length === 0) {
            perspectives.push({
              target: (p.target as string).trim(),
              check: (p.check as string).trim(),
            });
          }
        });
      }
    }
    drafts.push({ path, overview, map, verify: { kinds, perspectives } });
  });
  for (const path of projectPaths) {
    if (!seen.has(path)) problems.push(`プロジェクト ${path} がありません`);
  }
  if (problems.length > 0) return { ok: false, problems };
  return {
    ok: true,
    value: { projects: projectPaths.map((p) => drafts.find((d) => d.path === p) as ProjectDraft) },
  };
}

/**
 * スキルのファイル（SKILL.md）の書式を確かめる。先頭の `---` で囲んだ frontmatter に、name（英小文字・数字・
 * `-` の 64 文字以内で、期待する名前と同じ）と description（1 行・1024 文字以内）があり、本文が空でないこと
 */
export function checkSkillFile(text: string, expectedName: string): string[] {
  const match = /^---\n([\s\S]*?)\n---\n([\s\S]*)$/.exec(text);
  if (match === null) return ["先頭に --- で囲んだ frontmatter がありません"];
  const fields = new Map<string, string>();
  const problems: string[] = [];
  for (const line of (match[1] ?? "").split("\n")) {
    const field = /^([a-z-]+):\s*(.*)$/.exec(line);
    if (field === null) {
      problems.push(`frontmatter の行が読めません: ${line}`);
      continue;
    }
    fields.set(field[1] ?? "", field[2] ?? "");
  }
  const name = fields.get("name");
  if (name === undefined) problems.push("frontmatter に name がありません");
  else if (!/^[a-z0-9-]{1,64}$/.test(name))
    problems.push(`name が英小文字・数字・- の 64 文字以内ではありません: ${name}`);
  else if (name !== expectedName) problems.push(`name が ${expectedName} ではありません: ${name}`);
  const description = fields.get("description");
  if (description === undefined || description.trim() === "")
    problems.push("frontmatter に description がありません");
  else if (description.length > SKILL_DESCRIPTION_MAX) {
    problems.push(`description が ${SKILL_DESCRIPTION_MAX} 文字を超えています`);
  } else if (/: |^["'&*!|>%@`{[]/.test(description)) {
    problems.push("description に YAML の書き方（「: 」や先頭の記号）が入っています");
  }
  if ((match[2] ?? "").trim() === "") problems.push("本文が空です");
  return problems;
}

function evidenceText(evidence: readonly Evidence[]): string {
  return evidence.map((e) => `${e.file}: ${e.detail}`).join(" / ");
}

function itemText(item: Item): string {
  const version =
    item.version.status === "unknown" ? "（版は不明）" : ` ${showValue(item.version)}`;
  return `${item.name}${version}`;
}

function valueText(value: Value): string {
  return showValue(value);
}

function projectTitle(path: string): string {
  return path === "." ? "このリポジトリ" : path;
}

/** スタックの要約（決定論） */
export function stackLines(project: Project): string[] {
  const lines: string[] = [];
  for (const stack of project.stacks) {
    const parts = [
      ...(stack.runtime === null ? [] : [`実行環境 ${itemText(stack.runtime)}`]),
      `言語 ${itemText(stack.language)}`,
      `パッケージマネージャ ${valueText(stack.packageManager.name)}${
        stack.packageManager.version.status === "unknown"
          ? ""
          : ` ${valueText(stack.packageManager.version)}`
      }`,
    ];
    if (stack.frameworks.length > 0)
      parts.push(`フレームワーク ${stack.frameworks.map(itemText).join("・")}`);
    if (stack.tools.length > 0) parts.push(`道具 ${stack.tools.map(itemText).join("・")}`);
    lines.push(`- ${stack.ecosystem}: ${parts.join(" / ")}`);
  }
  if (project.databases.length > 0)
    lines.push(`- DB: ${project.databases.map(itemText).join("・")}`);
  if (project.workspaces.length > 0) lines.push(`- workspaces: ${project.workspaces.join("・")}`);
  if (project.unsupported.length > 0) {
    lines.push(`- Okloom が対応していないスタックの印: ${project.unsupported.join("・")}`);
  }
  if (lines.length === 0) lines.push("- スタックは検出できなかった");
  return lines;
}

/** アプリの起動方法（決定論） */
export function startLines(materials: ProjectMaterials): string[] {
  const { app } = materials;
  if (app === null) {
    return [
      `起動の方法は見つからなかった（${materials.appReason ?? "理由は不明"}）。人が書き足す。`,
    ];
  }
  if (app.kind === "web") {
    return [
      `Web のサーバー: \`${app.start}\` で起動する。ポートは環境変数 \`${app.portEnv}\` で渡す。`,
      `根拠: ${evidenceText(app.evidence)}`,
    ];
  }
  return [
    `CLI: \`${app.command} <引数>\` で動かす（使い方は \`${app.command} --help\`）。`,
    `根拠: ${evidenceText(app.evidence)}`,
  ];
}

function bullets(items: readonly string[], empty: string): string[] {
  return items.length === 0 ? [`- ${empty}`] : items.map((c) => `- \`${c}\``);
}

/** コマンドの節（決定論。設定の案と同じもの） */
export function commandLines(materials: ProjectMaterials): string[] {
  const { report } = materials;
  if (report === null) {
    return [
      "コマンドの報告（`.okloom/readiness.json`）にこのプロジェクトがない。`okloom init --commands --run` で作る。",
    ];
  }
  const { config } = report;
  return [
    "動かして通ったコマンドだけを書いている（`okloom init --commands --run`）。検証ゲートは `.okloom/config.json` のものを動かす。",
    "",
    "準備（依存のインストールなど）:",
    ...bullets(config.setup, "なし"),
    "",
    "チェック（型・lint・テスト）:",
    ...bullets(config.check.commands, "通るものがない"),
    "",
    "E2E:",
    ...bullets(config.e2e.commands, "通るものがない"),
    ...(config.e2e.evidence.length === 0
      ? []
      : ["", `E2E の証拠の置き場所: ${config.e2e.evidence.map((e) => `\`${e}\``).join("・")}`]),
    ...(config.tests === undefined || config.tests.length === 0
      ? []
      : [
          "",
          `単体テストなどの置き場所（障害の Issue の再現テストを書ける）: ${config.tests.map((t) => `\`${t}\``).join("・")}`,
        ]),
  ];
}

const GENERATED_NOTE = (date: string) =>
  `<!-- okloom init --project-layer が ${date} に生成した。人が PR で確かめて採用する。直してよい -->`;

/** リポジトリの地図（CLAUDE.md）。概要と地図は claude、ほかは決定論 */
export function renderClaudeMd(
  materials: ProjectMaterials,
  draft: ProjectDraft,
  date: string,
): string {
  const lines = [
    GENERATED_NOTE(date),
    "",
    `# ${projectTitle(materials.project.path)}：リポジトリの地図`,
    "",
    draft.overview,
    "",
    "## スタック",
    "",
    ...stackLines(materials.project),
    "",
    "## アプリの起動方法",
    "",
    ...startLines(materials),
    "",
    "## コマンド",
    "",
    ...commandLines(materials),
    "",
    "## 地図",
    "",
    "| 場所 | 中身 |",
    "|---|---|",
    ...draft.map.map((e) => `| \`${cell(e.path)}\` | ${cell(e.description)} |`),
    "",
    "## 検証",
    "",
    `E2E で何をどう確かめるかは \`${VERIFY_SKILL_FILE}\`（スキル ${VERIFY_SKILL_NAME}）にある。`,
    "",
  ];
  return lines.join("\n");
}

/** verify スキル（SKILL.md）。観点は claude、ほかは決定論 */
export function renderVerifySkill(
  materials: ProjectMaterials,
  draft: ProjectDraft,
  date: string,
): string {
  const kinds = draft.verify.kinds.map((k) => E2E_KIND_LABELS[k]).join("・");
  const owner =
    materials.project.path === "." ? "このリポジトリの" : `${materials.project.path} の`;
  const description = `${owner} E2E（${kinds}）で、何をどう確かめるか。変更を確かめるときと、E2E のテストを書くときに使う。`;
  const report = materials.report;
  const e2e = report?.config.e2e;
  const baseline = materials.baseline;
  const lines = [
    "---",
    `name: ${VERIFY_SKILL_NAME}`,
    `description: ${description}`,
    "---",
    "",
    GENERATED_NOTE(date),
    "",
    `# ${VERIFY_SKILL_NAME}（${projectTitle(materials.project.path)}）`,
    "",
    "このアプリに固有のことだけを書く。E2E の種類ごとの汎用の観点（Web・CLI など）は、Okloom のコアパックが持つ。",
    "",
    "## 種類",
    "",
    ...draft.verify.kinds.map((k) => `- ${E2E_KIND_LABELS[k]}`),
    "",
    "## 動かし方",
    "",
    ...startLines(materials),
    "",
    "E2E のコマンド:",
    ...bullets(e2e?.commands ?? [], "通るものがない（足りないもの）"),
    ...(e2e === undefined || e2e.evidence.length === 0
      ? []
      : [
          "",
          `証拠（スクリーンショット・結果のファイル）の置き場所: ${e2e.evidence.map((e) => `\`${e}\``).join("・")}`,
        ]),
    ...(baseline === null
      ? []
      : [
          "",
          `差分テスト: \`${BASELINE_COMMAND}\` が、記録した現在の動作（\`.okloom/baseline.json\` の ${baseline.cases.length} 件の入力）といまの動作を比べる。意図して振る舞いを変えたときは、人が記録し直す。`,
        ]),
    "",
    "## 観点",
    "",
    ...draft.verify.perspectives.map((p) => `- **${p.target}**：${p.check}`),
    "",
    ...(draft.verify.kinds.includes("api")
      ? [
          "## API で確かめること",
          "",
          "どの API にも当てはまる観点（Okloom が決まった文で書く）。上の観点と重なるものは、上を優先する。",
          "",
          ...API_PERSPECTIVES.map((p) => `- **${p.target}**：${p.check}`),
          "",
        ]
      : []),
    ...(draft.verify.kinds.includes("cloud")
      ? [
          "## クラウドのジョブ・サービスで確かめること",
          "",
          "どのクラウドのジョブ・サービスにも当てはまる観点（Okloom が決まった文で書く）。上の観点と重なるものは、上を優先する。",
          "",
          ...CLOUD_PERSPECTIVES.map((p) => `- **${p.target}**：${p.check}`),
          "",
        ]
      : []),
    ...(draft.verify.kinds.includes("desktop")
      ? [
          "## デスクトップアプリで確かめること",
          "",
          "どのデスクトップアプリにも当てはまる観点（Okloom が決まった文で書く）。上の観点と重なるものは、上を優先する。",
          "",
          ...DESKTOP_PERSPECTIVES.map((p) => `- **${p.target}**：${p.check}`),
          "",
        ]
      : []),
    ...(draft.verify.kinds.includes("mobile")
      ? [
          "## スマホのアプリで確かめること",
          "",
          "どのスマホのアプリにも当てはまる観点（Okloom が決まった文で書く）。上の観点と重なるものは、上を優先する。",
          "",
          ...MOBILE_PERSPECTIVES.map((p) => `- **${p.target}**：${p.check}`),
          "",
        ]
      : []),
  ];
  return lines.join("\n");
}

/**
 * 書く設定。コマンドの報告の案をそのまま使う。不合格の上限と承認判定の規則（M3 #107）・プロファイル（M5 #166）がない、
 * それより前の報告には既定値を足す
 */
export function draftConfigOf(report: ProjectReport): DraftConfig {
  const config: Partial<DraftConfig> = report.config;
  return {
    ...report.config,
    maxFailures: config.maxFailures ?? DEFAULT_MAX_FAILURES,
    approval: config.approval ?? { ...DEFAULT_APPROVAL },
    profile: config.profile ?? DEFAULT_PROFILE,
    incident: config.incident ?? DEFAULT_INCIDENT_DRAFT,
  };
}

/** 設定（`.okloom/config.json`）。コマンドの報告の案を使い、設定の検証にかける */
export function renderConfig(report: ProjectReport | null): {
  text: string | null;
  problems: string[];
} {
  if (report === null) return { text: null, problems: ["コマンドの報告にこのプロジェクトがない"] };
  if (report.configProblems.length > 0) return { text: null, problems: [...report.configProblems] };
  const config = draftConfigOf(report);
  const checked = validateConfig(config);
  if (!checked.ok) return { text: null, problems: [...checked.problems] };
  return { text: `${JSON.stringify(config, null, 2)}\n`, problems: [] };
}

/** プロンプトに入れる、1 つのプロジェクトの材料の要約 */
function materialsSummary(materials: ProjectMaterials): string {
  const lines = [
    `### プロジェクト ${materials.project.path}`,
    "",
    "スタック:",
    ...stackLines(materials.project),
    "",
  ];
  lines.push("起動:", ...startLines(materials), "");
  const api = apiSigns(materials.project);
  if (api.length > 0) {
    lines.push(
      `API の印: API のフレームワーク ${api.map((f) => f.name).join("・")} があり、画面のフレームワークはない（verify.kinds に api を入れるかは、実装を読んで決める）`,
      "",
    );
  }
  // クラウドの印（M7 #233）。種類を決めるのは claude の下書きで、これはその材料
  const cloud = materials.project.cloud;
  if (cloud.length > 0) {
    lines.push(
      `クラウドの印: ${cloud.map((c) => `${c.name}（${c.evidence.map((e) => e.file).join("・")}）`).join("、")}（verify.kinds に cloud を入れるかは、実装を読んで決める。E2E は手元のエミュレーターで動かし、本番には触れない）`,
      "",
    );
  }
  // デスクトップの印（M7 #234）。種類を決めるのは claude の下書きで、これはその材料
  const desktop = materials.project.desktop;
  if (desktop.length > 0) {
    lines.push(
      `デスクトップの印: ${desktop.map((d) => `${d.name}（${[...new Set(d.evidence.map((e) => e.file))].join("・")}）`).join("、")}（verify.kinds に desktop を入れるかは、実装を読んで決める。画面のない Linux では xvfb-run の中で動かす）`,
      "",
    );
  }
  // スマホの印（M7 #235）。種類を決めるのは claude の下書きで、これはその材料
  const mobile = materials.project.mobile;
  if (mobile.length > 0) {
    lines.push(
      `スマホの印: ${mobile.map((m) => `${m.name}（${[...new Set(m.evidence.map((e) => e.file))].join("・")}）`).join("、")}（verify.kinds に mobile を入れるかは、実装を読んで決める。iOS のシミュレーターは macOS でだけ動き、E2E は OS ごとに設定の e2e.platforms に書く）`,
      "",
    );
  }
  lines.push(...commandLines(materials), "");
  if (materials.report !== null) {
    const failing = materials.report.commands.filter((c) => c.verdict !== "pass");
    if (failing.length > 0) {
      lines.push(
        "通らなかったコマンド:",
        ...failing.map((c) => `- \`${c.command}\`：${verdictLabel(c.verdict)}`),
        "",
      );
    }
    const e2eDirs = materials.report.config.protectedPaths.filter((p) => /e2e/i.test(p));
    if (e2eDirs.length > 0) lines.push(`E2E のテストの場所: ${e2eDirs.join("・")}`, "");
  }
  if (materials.baseline !== null) {
    lines.push(
      "記録した現在の動作の入力（理由）:",
      ...materials.baseline.cases.slice(0, 20).map((c) => `- ${c.id}：${c.reason}`),
      "",
    );
  }
  return lines.join("\n");
}

/** claude に渡すプロンプト。ゴール・理由・完了条件と材料を渡し、手順は固定しない */
export function buildLayerPrompt(materials: LayerMaterials): string {
  const paths = materials.projects.map((p) => p.project.path);
  return [
    "# プロジェクト層の下書き",
    "",
    "## ゴール",
    "このリポジトリのプロジェクトごとに、作業役（無人で Issue を処理する Claude Code）がリポジトリを理解する入口になる文章の下書きを、決まった形の JSON で返す。",
    "- overview：このプロジェクトが何をするものか（3〜6 文。見出しは使わない）",
    "- map：主要な場所（ディレクトリかファイル。プロジェクトのディレクトリからの相対パス。ディレクトリは末尾に /）と、その中身を 1 行で。作業役が最初に開くべき場所を優先し、生成物・依存・キャッシュは入れない",
    `- verify：E2E の種類（${E2E_KINDS.join("・")} から）と、このアプリの E2E で確かめるべき観点（target は画面・コマンド・API などの対象、check は何をどう確かめるか。1 行ずつ）`,
    "",
    "## 理由",
    "スタック・コマンド・起動方法・設定は Okloom が決定論で書く。あなたが書くのは、ファイルを読まないとわからない部分（役割・地図・観点）だけ。下書きは人が PR で確かめてから採用する。",
    "",
    "## 完了条件",
    `- projects は ${paths.map((p) => JSON.stringify(p)).join("・")} をちょうど 1 回ずつ含む`,
    "- map の場所はすべて実在する（Okloom が確かめ、ないものがあれば下書き全体を採らない）",
    "- 観点は、既存の E2E のテスト・README・画面やコマンドの実装から読み取れるものにする。推測で機能を足さない",
    "- ファイルは書かない（読むだけ）",
    "",
    "## 材料（Okloom が決定論で集めたもの）",
    "",
    ...materials.projects.map(materialsSummary),
  ].join("\n");
}

/** 生成したファイル 1 つ。path は init をかけたディレクトリからのパス */
export type GeneratedFile = {
  readonly path: string;
  /** 決定論・claude の下書きを含む・材料（init が書いたもの） */
  readonly origin: "deterministic" | "claude" | "material";
  /**
   * - create：新しく置いた
   * - proposal：既存のファイルがあるので書き換えず、案を proposalPath に置いた
   * - unchanged：既存と同じなので何もしない
   * - updated：材料（init が書いたもの）を手元のもので置き換えた
   */
  readonly placement: "create" | "proposal" | "unchanged" | "updated";
  readonly proposalPath: string | null;
  /** 既存との差分（proposal のとき） */
  readonly diff: string | null;
};

export type LayerPullRequestInput = {
  readonly materials: LayerMaterials;
  readonly files: readonly GeneratedFile[];
  /** 設定を作れなかったプロジェクトと理由 */
  readonly configProblems: readonly {
    readonly path: string;
    readonly problems: readonly string[];
  }[];
  readonly base: { readonly branch: string; readonly commit: string };
  readonly claudeCostUsd: number;
  /** PR の中身で setup・整形・check を動かした結果（プロジェクトごと） */
  readonly checks: readonly LayerCheck[];
};

/** PR の中身に対して動かしたコマンド 1 つの結果 */
export type LayerStep = {
  readonly command: string;
  readonly outcome: Outcome;
  /** 出力の末尾 */
  readonly outputTail: string;
};

/**
 * プロジェクトごとに、`--run` の一時的な worktree で PR の中身に対して setup・整形・check を動かした結果
 * （docs/decisions.md「M3 #104」）。マージした後にプロジェクトの check が通るかを、PR を作る前に確かめる
 */
export type LayerCheck = {
  readonly path: string;
  /**
   * - passed：check がすべて通った
   * - failed：setup か check のどれかが通らなかった
   * - skipped：設定がない・読めないので動かしていない（理由は reason）
   */
  readonly status: "passed" | "failed" | "skipped";
  readonly reason: string | null;
  readonly setup: readonly LayerStep[];
  /** 整形のコマンドと、それで変わった Okloom のファイル（init をかけたディレクトリからのパス） */
  readonly formatters: readonly (LayerStep & { readonly formatted: readonly string[] })[];
  readonly check: readonly LayerStep[];
};

/** setup・整形・check の結果から、プロジェクトの結果をまとめる */
export function summarizeLayerCheck(
  path: string,
  steps: Pick<LayerCheck, "setup" | "formatters" | "check">,
): LayerCheck {
  const failedSetup = steps.setup.find((s) => s.outcome !== "pass");
  if (failedSetup !== undefined) {
    return {
      path,
      ...steps,
      status: "failed",
      reason: `setup の \`${failedSetup.command}\` が通らないので、整形と check を動かしていない`,
    };
  }
  const failedCheck = steps.check.filter((s) => s.outcome !== "pass");
  return {
    path,
    ...steps,
    status: failedCheck.length === 0 ? "passed" : "failed",
    reason:
      failedCheck.length === 0
        ? null
        : `check の ${failedCheck.map((s) => `\`${s.command}\``).join("・")} が通らない`,
  };
}

/** 動かしていないときの結果 */
export function skippedLayerCheck(path: string, reason: string): LayerCheck {
  return { path, status: "skipped", reason, setup: [], formatters: [], check: [] };
}

const ORIGIN_LABELS = {
  deterministic: "決定論",
  claude: "claude の下書き＋決定論",
  material: "init の材料",
};
const PLACEMENT_LABELS = {
  create: "新しく置いた",
  proposal: "既存があるので書き換えず、案を置いた",
  unchanged: "既存と同じ（変えない）",
  updated: "手元の内容で更新した",
};
const DIFF_MAX = 8_000;
const OUTPUT_TAIL_MAX = 3_000;

const LAYER_CHECK_LABELS = {
  passed: "通る",
  failed: "**通らない**",
  skipped: "動かしていない",
};

function layerCheckSection(checks: readonly LayerCheck[]): string[] {
  const lines = [
    "マージした後にプロジェクトの check が通るかを、一時的な worktree で、この PR の中身に対して確かめた（設定の setup → 整形 → 設定の check）。整形には、コマンドの発見で「ファイルを書き換えるので check に入れない」とした整形・自動修正のコマンドを使い、Okloom が書いたファイルの変更だけを残した（ほかのファイルへの変更は戻した）。",
    "",
  ];
  if (checks.length === 0)
    return [...lines, "設定を作ったプロジェクトがないので、動かしていない。"];
  for (const c of checks) {
    lines.push(
      `#### プロジェクト \`${c.path}\`：${LAYER_CHECK_LABELS[c.status]}${c.reason === null ? "" : `（${c.reason}）`}`,
      "",
    );
    const steps = [
      ...c.setup.map((s) => ({ stage: "setup", step: s, note: "" })),
      ...c.formatters.map((s) => ({
        stage: "整形",
        step: s,
        note:
          s.formatted.length === 0
            ? "Okloom のファイルは変わらなかった"
            : `整形した: ${s.formatted.map((f) => `\`${cell(f)}\``).join("・")}`,
      })),
      ...c.check.map((s) => ({ stage: "check", step: s, note: "" })),
    ];
    if (steps.length > 0) {
      lines.push("| 段 | コマンド | 結果 | 備考 |", "|---|---|---|---|");
      for (const { stage, step, note } of steps) {
        lines.push(
          `| ${stage} | \`${cell(step.command)}\` | ${verdictLabel(step.outcome)} | ${note} |`,
        );
      }
      lines.push("");
    }
    if (c.status !== "skipped" && c.formatters.length === 0) {
      lines.push("整形のコマンドが見つからなかったので、整形していない。", "");
    }
    for (const { stage, step } of steps.filter((s) => s.step.outcome !== "pass")) {
      lines.push(
        `<details><summary>${stage}: ${step.command} の出力の末尾</summary>`,
        "",
        fence(clip(step.outputTail, OUTPUT_TAIL_MAX)),
        "",
        "</details>",
        "",
      );
    }
  }
  if (checks.some((c) => c.status === "failed")) {
    lines.push(
      "check が通らないままマージすると、どの Issue も検証ゲートの ① で落ちる。Okloom が書いた `.okloom/` のファイルが原因なら、プロジェクトのフォーマッターで整形してこのブランチにコミットするか、`.okloom/` をフォーマッターの対象から外してからマージする。",
    );
  }
  return lines;
}

function evidenceSection(materials: LayerMaterials): string[] {
  const lines = [
    `材料: \`.okloom/stack.json\`（${materials.stack.confirmedAt} に確定）`,
    "",
    "| 項目 | 値 | 根拠 |",
    "|---|---|---|",
  ];
  for (const fact of flatten(materials.stack.projects)) {
    const value = fact.value;
    const evidence =
      value.status === "detected"
        ? evidenceText(value.evidence)
        : value.status === "conflict"
          ? value.candidates.map((c) => `${c.value}: ${evidenceText(c.evidence)}`).join(" / ")
          : fact.manual
            ? "人が指定"
            : "—";
    lines.push(`| ${cell(fact.label)} | ${cell(showValue(value))} | ${cell(evidence)} |`);
  }
  for (const project of materials.projects) {
    if (project.app !== null) {
      lines.push(
        `| ${cell(`${project.project.path} の起動`)} | ${cell(project.app.kind === "web" ? project.app.start : project.app.command)} | ${cell(evidenceText(project.app.evidence))} |`,
      );
    }
  }
  return lines;
}

function commandsSection(materials: LayerMaterials): string[] {
  const { readiness } = materials;
  const lines = [
    `材料: \`.okloom/readiness.json\`（コミット ${readiness.location.commit.slice(0, 12)} を一時的な worktree で ${readiness.runs} 回ずつ動かした。${readiness.generatedAt}）`,
    "",
  ];
  for (const project of materials.projects) {
    lines.push(`**${project.project.path}**`, "");
    if (project.report === null) {
      lines.push("報告にない（動かしていない）", "");
      continue;
    }
    lines.push("| 段 | コマンド | 判定 | 回ごと | 根拠 |", "|---|---|---|---|---|");
    for (const c of project.report.commands) {
      lines.push(
        `| ${c.stage} | \`${cell(c.command)}\` | ${verdictLabel(c.verdict)} | ${c.outcomes.join(" ")} | ${cell(sourceText(c.sources))} |`,
      );
    }
    lines.push("");
  }
  return lines;
}

function gapsSection(input: LayerPullRequestInput): string[] {
  const lines: string[] = [];
  for (const project of input.materials.projects) {
    for (const gap of project.report?.gaps ?? []) {
      lines.push(`- ${project.project.path}：${gap.message}（${gap.kind}）`);
    }
    if (project.report === null) lines.push(`- ${project.project.path}：コマンドの報告がない`);
    if (project.app === null)
      lines.push(
        `- ${project.project.path}：起動の方法が見つからない（${project.appReason ?? ""}）`,
      );
    if (project.baseline === null)
      lines.push(
        `- ${project.project.path}：現在の動作の記録（\`okloom init --baseline --run\`）がない`,
      );
  }
  for (const { path, problems } of input.configProblems) {
    lines.push(`- ${path}：設定を作れなかった（${problems.join("。")}）`);
  }
  return lines.length === 0 ? ["- なし"] : lines;
}

function baselineSection(materials: LayerMaterials): string[] {
  const lines: string[] = [];
  for (const project of materials.projects) {
    const b = project.baseline;
    if (b === null) {
      lines.push(`- ${project.project.path}：記録なし`);
      continue;
    }
    lines.push(
      `- ${project.project.path}：コミット ${b.commit.slice(0, 12)} で ${b.cases.length} 件の入力を記録（${b.runs} 回ずつ。外した入力 ${b.excluded.length} 件）。check に \`${BASELINE_COMMAND}\` が入る`,
    );
  }
  return lines;
}

function packsSection(materials: LayerMaterials): string[] {
  const lines: string[] = [];
  for (const project of materials.projects) {
    const packs = project.packs;
    if (packs === null || packs.packs.length === 0) {
      lines.push(`- ${project.project.path}：合うパックがない`);
      continue;
    }
    const notes = packs.packs.reduce(
      (n, p) => n + p.notes.filter((e) => e.status.kind !== "out-of-range").length,
      0,
    );
    lines.push(
      `- ${project.project.path}：${packs.packs.map((p) => p.pack.id).join("・")}（版ごとの注意点 ${notes} 件は、\`okloom run\` が作業役のプロンプトに入れる）`,
    );
    for (const plan of packs.settings) {
      for (const { setting, state } of plan.keys) {
        const key = setting.item.key.join(".");
        if (state.kind === "missing") {
          lines.push(
            `  - ${plan.file}：\`${key}\` がない（推奨 \`${JSON.stringify(setting.item.value)}\`）`,
          );
        } else if (state.kind === "different") {
          lines.push(
            `  - ${plan.file}：\`${key}\` はいま \`${JSON.stringify(state.current)}\`、推奨は \`${JSON.stringify(setting.item.value)}\``,
          );
        }
      }
    }
  }
  lines.push(
    "",
    "推奨設定は、既存のコードがチェックに落ちることがあるので、この PR では設定ファイルを変えない（`okloom init --packs` で案を確かめ、入れるかは人が決める）。",
  );
  return lines;
}

/** 設定に入れた承認判定の規則と、それで何が自動マージされるか（M3 #107） */
function approvalSection(input: LayerPullRequestInput): string[] {
  const lines: string[] = [];
  for (const project of input.materials.projects) {
    const path = project.project.path;
    const configPath = path === "." ? CONFIG_FILE : posix.join(path, CONFIG_FILE);
    const file = input.files.find((f) => f.path === configPath);
    if (project.report === null || file === undefined) {
      lines.push(`- ${path}：設定を作っていない`);
      continue;
    }
    const { approval, profile } = draftConfigOf(project.report);
    const rule = `変わったファイル ${approval.maxChangedFiles} 個以下、かつ足した行と消した行の合計 ${approval.maxChangedLines} 行以下（\`approval.maxChangedFiles\`・\`approval.maxChangedLines\`）。プロファイルは \`${profile ?? DEFAULT_PROFILE}\`（\`profile\`）`;
    lines.push(
      file.placement === "proposal"
        ? `- ${path}：既存の \`${configPath}\` は書き換えていない。案（\`${file.proposalPath ?? ""}\`）の規則は、${rule}`
        : `- ${path}：${rule}`,
    );
  }
  lines.push(
    "",
    "設定に `approval` があると、検証（check・E2E と証拠・評価役）に合格した PR のうち、規則に当たらないものは `okloom run` が人を待たずに自動マージします。評価役が Issue の求める変化と認めて現在の動作の記録（`.okloom/baseline.json`）を記録し直した PR も、同じ規則で決まります。",
    "",
    "規則に関係なく人に回るもの：E2E の証拠がない・依存の定義ファイルを変えた・プロジェクトの外を変えた・取り込んだ後に Issue が書き換えられた・検証の段か hook が enforce でない。",
    "",
    "プロファイル（`profile`）は、コマンドを動かしても決まらないので既定の `agile` にしています。`waterfall` にすると、規則に当たらない PR も自動マージせずにすべて人に回し（承認判定の理由は「プロファイルがウォーターフォール」）、Issue 単位の並列もしません。",
    "",
    '変えるには `.okloom/config.json` の `approval` を書き換えます。触ったら人に回すパスは `escalatePaths`（例：`["CLAUDE.md", ".okloom/baseline.json"]`）、Issue に付いていたら人に回すラベルは `escalateLabels` に書きます。`approval` を消すと、すべての PR が人に回ります。',
  );
  return lines;
}

/** 障害の Issue の節（docs/decisions.md「M6 #199」）。設定の案の incident とテンプレートの説明 */
function incidentSection(input: LayerPullRequestInput): string[] {
  const template = input.files.find((f) => f.path.endsWith(INCIDENT_TEMPLATE_FILE));
  const lines = [
    template === undefined
      ? "障害用の Issue テンプレートは置いていない。"
      : `障害用の Issue テンプレート \`${template.path}\`（${PLACEMENT_LABELS[template.placement]}${template.proposalPath === null ? "" : `：\`${template.proposalPath}\``}）は、必須項目（${INCIDENT_FIELDS.filter(
          (f) => f.required,
        )
          .map((f) => f.label)
          .join(
            "・",
          )}）を持つ Issue フォーム。足りない項目があれば、\`okloom run\` は作業役を起動せず、足りない項目をコメントして人に回す。`,
    "",
  ];
  for (const project of input.materials.projects) {
    if (project.report === null) continue;
    const { incident } = draftConfigOf(project.report);
    if (incident === undefined) continue;
    const severity = incident.severityLabels ?? {};
    lines.push(
      `プロジェクト \`${project.project.path}\` の \`.okloom/config.json\` の \`incident\`：`,
      "",
      `- 障害として扱うラベル（\`labels\`）：${incident.labels.map((l) => `\`${l}\``).join("・")}。テンプレートはこのラベルを自動で付ける。取り込みのラベル（\`issueLabels\`）は付けないので、書き込み権限のある人が付ける`,
      `- 重大度（\`severityLabels\`）：${(["high", "medium", "low"] as const)
        .map(
          (level) =>
            `${level} は ${(severity[level] ?? []).map((l) => `\`${l}\``).join("・") || "なし"}`,
        )
        .join(
          "、",
        )}。どれも付いていなければ \`${incident.defaultSeverity ?? "medium"}\`（\`defaultSeverity\`）。high の修正は、承認判定の規則に関係なく人に回る`,
      `- セキュリティの事案（\`securityLabels\`）：${(incident.securityLabels ?? []).map((l) => `\`${l}\``).join("・") || "なし"}。付いた Issue は作業役を起動せず、中身を引用しない決まったコメントで人に回し、非公開の報告（SECURITY.md）へ案内する`,
      "",
    );
  }
  lines.push(
    "GitHub は、リポジトリにないラベルを Issue フォームから付けない。上のラベルがなければ、リポジトリに作る（例：`gh label create incident`）。",
  );
  return lines;
}

/** プロジェクト層の PR の本文 */
export function formatLayerPullRequestBody(input: LayerPullRequestInput): string {
  const proposals = input.files.filter((f) => f.placement === "proposal");
  const sections = [
    "## Okloom の立ち上げ：プロジェクト層と設定",
    "",
    "`okloom init --project-layer --run` が作った PR です。承認判定に関係なく、**自動ではマージしません**。人が中身を確かめて、マージするかを決めてください。",
    "",
    `ベース: \`${input.base.branch}\`（${input.base.commit.slice(0, 12)}）。claude の費用: $${input.claudeCostUsd.toFixed(2)}`,
    "",
    ...(input.checks.some((c) => c.status === "failed")
      ? [
          "> [!WARNING]",
          "> **この PR の中身では、プロジェクトの check が通りません**（下の「この PR の中身で動かした check」）。直してからマージしてください。",
          "",
        ]
      : []),
    "### 生成したもの",
    "",
    "| ファイル | 作り方 | 置き方 |",
    "|---|---|---|",
    ...input.files.map(
      (f) =>
        `| \`${cell(f.path)}\` | ${ORIGIN_LABELS[f.origin]} | ${PLACEMENT_LABELS[f.placement]}${f.proposalPath === null ? "" : `：\`${cell(f.proposalPath)}\``} |`,
    ),
    "",
    "claude の下書きは、形（プロジェクト・地図の場所が実在するか・文の長さ）と、組み立てたスキルの書式（frontmatter の name・description）を Okloom が確かめてから使った。",
    "",
  ];
  if (proposals.length > 0) {
    sections.push(
      "### 既存のファイルとの差分（書き換えずに案を置いたもの）",
      "",
      `既存のファイルは変えていません。採用するところを手で反映し、\`${PROPOSALS_DIR}/\` を消してください。`,
      "",
    );
    for (const f of proposals) {
      sections.push(
        `<details><summary>${f.path}</summary>`,
        "",
        fence(clip(f.diff ?? "", DIFF_MAX), "diff"),
        "",
        "</details>",
        "",
      );
    }
  }
  sections.push(
    "### この PR の中身で動かした check",
    "",
    ...layerCheckSection(input.checks),
    "",
    "### 検出の根拠",
    "",
    ...evidenceSection(input.materials),
    "",
    "### 動かしたコマンドの結果",
    "",
    ...commandsSection(input.materials),
    "### 足りないもの",
    "",
    ...gapsSection(input),
    "",
    "### 現在の動作の記録",
    "",
    ...baselineSection(input.materials),
    "",
    "### スタックパック",
    "",
    ...packsSection(input.materials),
    "",
    "### 承認判定の規則（自動マージしてよい範囲）",
    "",
    ...approvalSection(input),
    "",
    "### 障害の Issue",
    "",
    ...incidentSection(input),
    "",
    "### 人が確かめるべき点",
    "",
    "- [ ] この PR の中身で、プロジェクトの check が通る（上の「この PR の中身で動かした check」）",
    "- [ ] スタックの検出結果と根拠が正しい（上の表）",
    "- [ ] `.okloom/config.json` の setup・check・E2E と証拠の置き場所が、無人運転で動かしてよいコマンドである",
    "- [ ] `.okloom/config.json` の `protectedPaths` に、作業役に変えさせたくない場所（E2E のテスト・依存・道具の設定）が入っている。`issueLabels` が運用に合っている",
    "- [ ] `.okloom/config.json` の `approval`（上の「承認判定の規則」）の範囲で、人を待たずに自動マージしてよい",
    "- [ ] CLAUDE.md の概要と地図（claude の下書き）が正しく、作業役の前提にしてよい",
    "- [ ] verify スキルの観点（claude の下書き）が、このアプリで確かめるべきことになっている",
    "- [ ] 障害用の Issue テンプレートと `.okloom/config.json` の `incident`（上の「障害の Issue」）が運用に合っている。使うラベルがリポジトリにある",
    "- [ ] 足りないもの（上）を、この PR の後にどう補うか",
    ...(proposals.length > 0 ? ["- [ ] 既存のファイルとの差分の案を、どこまで反映するか"] : []),
    "",
  );
  return clip(sections.join("\n"), PR_BODY_MAX_CHARS);
}
