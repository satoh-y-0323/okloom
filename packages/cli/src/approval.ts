/**
 * 承認判定：検証に合格した変更を、自動でマージしてよいか、人に回すかを決める（docs/decisions.md「M2 #56」）。
 *
 * 判定はエージェントではなく、このファイルの決定論の規則（エスカレーション規則）で行う。
 * `judgeApproval` は入力（設定の規則・差分・Issue のラベル・E2E の結果）だけから決める純粋な関数で、
 * git を読むのは呼ぶ側（run.ts）。実際のマージは #57 で行う。
 *
 * 次のどれかに当たったら人に回す。当たったものはすべて返す（最初の 1 つで止めない）。
 * - 規則に関係なく：E2E の証拠がない、検証の段か hook が enforce でない（M2 #59）、プロファイルが waterfall（M5 #166）、
 *   重大度が high の障害・セキュリティの事案のラベル（M6 #199）、Issue の okloom:no-auto-merge（#288）、
 *   設定に規則（approval）がない、見えない文字を足した（#481）、プロジェクトの外を変えた、
 *   依存の定義ファイルを変えた（依存の脆弱性を直す更新は、設定の approval.vulnerabilityUpdates の条件と lock ファイルの
 *   確かめに合えば当たらない。#298）、取り込んだ後に Issue の題名か本文が変わった（M2 #58）
 * - 設定の規則：触ったら人に回すパス、ファイル数・行数の上限、Issue のラベル
 */
import {
  type ApprovalRules,
  type IncidentSeverity,
  matchesAnyProtectedPattern,
  normalizeRelativePath,
  type ProcessProfile,
  relaxedModeTargets,
  type VerificationModes,
} from "./config.ts";
import { LABEL_NEEDS_REVIEW, LABEL_NO_AUTO_MERGE } from "./forge.ts";
import { HIDDEN_CHARACTERS_ADVICE, showHidden } from "./hidden-characters.ts";
import { isDependencyFile } from "./project-markers.ts";
import {
  type VulnerabilityRecord,
  type VulnerabilityUpdate,
  vulnerabilityUpdateProblems,
} from "./vulnerability.ts";

/**
 * 依存の定義ファイル。変わっていれば人に回し、PR の「追加した依存」に挙げる。名前は言語ごとの出典付きのデータ
 * （project-markers.json の dependencyFiles）にある（#418）
 */
export function dependencyFiles(paths: readonly string[]): string[] {
  return paths.filter((path) => isDependencyFile(path.slice(path.lastIndexOf("/") + 1)));
}

/** 当たった規則の種類。並びは PR に載せる順 */
export const APPROVAL_RULES = [
  /** E2E のコマンドが合格していないか、証拠が 1 つもない。規則に関係なく人に回す */
  "e2e_evidence_missing",
  /**
   * スマホの E2E の OS（設定の e2e.platforms）のうち、この機械で動かせず確かめていないものがある。規則に関係なく
   * 人に回す（M7 #235）
   */
  "mobile_platform_unverified",
  /**
   * ステージングへのデプロイの段（設定の staging）で、一時環境の片付けが落ちた。規則に関係なく人に回す（#311）
   */
  "staging_cleanup_failed",
  /**
   * テストの品質の硬いルール（modes.testQuality が enforce）を、道具がない・動かない・時間切れで確かめられなかった。
   * 規則に関係なく人に回す（#347）
   */
  "test_quality_unverified",
  /**
   * サンドボックス（modes.sandbox が enforce）の外で動かしたコマンドがある（設定の sandbox.outside の段・スマホの OS ごとの
   * E2E）。規則に関係なく人に回す（#348）
   */
  "sandbox_outside",
  /**
   * サンドボックス（modes.sandbox が enforce）で使おうとした srt の版が、Okloom の確かめた版と違うか読み取れない（効いたかは
   * 問わない。#382）か、サンドボックスの中で現在の動作を記録し直す間に接続を止めた（#383）。規則に関係なく人に回す
   */
  "sandbox_unverified",
  /**
   * 検証の段が、この変更に含まれるファイルか、ベースのコミットの setup と check では変わらないファイルを書き換えた。規則に関係なく
   * 人に回す（#446）
   */
  "files_rewritten",
  /**
   * 増えた行かファイルの名前に、画面に表示されない文字の並びか、文字の向きを変える文字がある。規則に関係なく人に回す（#481）
   */
  "hidden_characters",
  /** 検証の段か hook のモード（設定の modes）が enforce でない。規則に関係なく人に回す（M2 #59） */
  "verification_relaxed",
  /** プロセスプロファイル（設定の profile）が waterfall。規則に関係なく人に回す（M5 #166） */
  "waterfall_profile",
  /** 重大度が high の障害の修正。規則に関係なく人に回す（M6 #199） */
  "incident_high_severity",
  /** セキュリティの事案のラベル（設定の incident.securityLabels）が付いている。規則に関係なく人に回す（M6 #199） */
  "security_issue",
  /**
   * 人が Issue に okloom:no-auto-merge（forge.ts の LABEL_NO_AUTO_MERGE）を付けた。規則に関係なく、設定の approval が
   * なくても人に回す（#288）
   */
  "no_auto_merge_label",
  /** 実行中に Issue が閉じられた。規則に関係なく人に回す（#467） */
  "issue_closed",
  /** 設定に approval がない。何も書かなければ、すべて人に回す */
  "not_configured",
  /** プロジェクトのディレクトリの外のファイルを変えた */
  "outside_project",
  /** 依存の定義ファイル（package.json・lock ファイルなど）を変えた */
  "dependency_files",
  /**
   * 依存の脆弱性を直す更新（#298）が、設定の approval.vulnerabilityUpdates の条件か lock ファイルの確かめに合わない
   * （設定に条件がないときも当たる）
   */
  "vulnerability_update",
  /** 設定の approval.escalatePaths に当たるファイルを変えた */
  "escalate_path",
  /** 変わったファイルの数が approval.maxChangedFiles を超えた */
  "too_many_files",
  /** 変わった行の数が approval.maxChangedLines を超えた */
  "too_many_lines",
  /** Issue に approval.escalateLabels のラベルが付いている */
  "issue_label",
  /** 取り込んだ後に Issue の題名か本文が変わった。規則に関係なく人に回す（M2 #58） */
  "issue_edited",
] as const;
export type ApprovalRule = (typeof APPROVAL_RULES)[number];

/** 規則の短い名前（人が読む画面用。ダッシュボードの「人に回った理由」。#349） */
export const APPROVAL_RULE_LABELS: Readonly<Record<ApprovalRule, string>> = {
  e2e_evidence_missing: "E2E の合格か証拠がない",
  mobile_platform_unverified: "確かめていないスマホの OS がある",
  staging_cleanup_failed: "ステージングの一時環境の片付けが落ちた",
  test_quality_unverified: "テストの品質を確かめられなかった",
  sandbox_outside: "サンドボックスの外で動かしたコマンドがある",
  sandbox_unverified: "サンドボックスの版か働きを確かめられなかった",
  files_rewritten: "検証のコマンドが、判定するファイルを書き換えた",
  hidden_characters: "見えない文字か、文字の向きを変える文字を足した",
  verification_relaxed: "検証の段か hook のモードを緩めている",
  waterfall_profile: "プロファイルが waterfall",
  incident_high_severity: "重大度が high の障害",
  security_issue: "セキュリティの事案のラベルがある",
  no_auto_merge_label: "自動マージをさせないラベルがある",
  issue_closed: "実行中に Issue が閉じられた",
  not_configured: "設定に承認の規則（approval）がない",
  outside_project: "プロジェクトの外のファイルを変えた",
  dependency_files: "依存の定義ファイルを変えた",
  vulnerability_update: "依存の脆弱性の更新が条件に合わない",
  escalate_path: "人が見ると決めたファイルを変えた",
  too_many_files: "変えたファイルの数が上限を超えた",
  too_many_lines: "変えた行の数が上限を超えた",
  issue_label: "人が見ると決めたラベルがある",
  issue_edited: "取り込んだ後に Issue が変わった",
};

/** 変わったファイル 1 つ。行数は git が数えられない（バイナリ）とき null */
export type FileChange = {
  /** リポジトリのルートからのパス（`/` 区切り） */
  readonly path: string;
  readonly added: number | null;
  readonly deleted: number | null;
};

export type ApprovalInput = {
  /** 設定の approval。null なら設定に書いていない */
  readonly rules: ApprovalRules | null;
  /** リポジトリのルートから見たプロジェクトのディレクトリ。ルートなら `.` */
  readonly projectDir: string;
  /** ベースから判定したコミットまでに変わったファイル */
  readonly changes: readonly FileChange[];
  /** Issue のラベル */
  readonly issueLabels: readonly string[];
  /**
   * 取り込んだ後に Issue の題名か本文か、答えに使ったコメント（障害の Issue の返事待ち）が変わったか
   * （trust.ts の readIssueNow）。変わっていなければ null。untrusted は書き込み権限のない書き手、answers は
   * 書き換えられたか消された答えのコメントの数
   */
  readonly issueEdit: { readonly untrusted: readonly string[]; readonly answers?: number } | null;
  /** 実行中に Issue が閉じられたか（trust.ts の readIssueNow。#467）。省略時は閉じられていない */
  readonly issueClosed?: boolean;
  /** 検証ゲート ② の結果 */
  readonly e2e: {
    /** 終了コード 0 で終わった E2E のコマンドの数 */
    readonly passedCommands: number;
    /** 集めた証拠のファイルの数 */
    readonly evidenceFiles: number;
  };
  /**
   * スマホの E2E で、この機械で動かせず確かめていない OS と理由（検証ゲートの結果の mobilePlatforms.unverified）。
   * 省略時は空
   */
  readonly unverifiedPlatforms?: readonly { readonly platform: string; readonly reason: string }[];
  /**
   * ステージングへのデプロイの段（#311）で片付けが落ちたなら、一時環境の名前と落ちたコマンド。落ちていない・段を
   * 動かしていなければ null。省略時は null
   */
  readonly stagingCleanupFailed?: {
    readonly name: string;
    readonly commands: readonly string[];
  } | null;
  /**
   * テストの品質の硬いルールを enforce で確かめられなかったなら、その理由（#347）。確かめた・enforce でないなら null。
   * 省略時は null
   */
  readonly testQualityUnverified?: string | null;
  /**
   * サンドボックスが enforce で効いているのに、サンドボックスの外で動かしたコマンド（段・コマンド・理由の 1 行ずつ。#348）。省略時は空
   */
  readonly sandboxOutside?: readonly string[];
  /**
   * サンドボックスが enforce で、使おうとした srt の版が確かめた版と同じだと言えないなら、その説明（#382）。省略時は空
   */
  readonly sandboxUnverified?: readonly string[];
  /** 人が見るべき、検証の段の書き換え（rewrites.ts の rewritesToReview。段とパスの 1 行ずつ。#446）。省略時は空 */
  readonly filesRewritten?: readonly string[];
  /** 差分で増えた、見えない文字（hidden-changes.ts の hiddenItems。場所と文字の番号の 1 行ずつ。#481）。省略時は空 */
  readonly hiddenCharacters?: readonly string[];
  /** 検証の段と hook のモード（設定の modes） */
  readonly modes: VerificationModes;
  /** プロセスプロファイル（設定の profile） */
  readonly profile: ProcessProfile;
  /**
   * 障害の Issue なら、重大度とそれを決めたラベル（incident.ts の incidentSeverityOf）。障害でなければ null。
   * 省略時は null
   */
  readonly incident?: {
    readonly severity: IncidentSeverity;
    readonly labels: readonly string[];
  } | null;
  /** Issue のラベルのうち、セキュリティの事案を示すもの（incident.ts の securityLabelsOf）。省略時は空 */
  readonly securityLabels?: readonly string[];
  /**
   * 依存の脆弱性の対応の実行（#298）なら、アラートの印と lock ファイルで確かめた結果（vulnerability.ts）。
   * ほかの実行は null。省略時は null
   */
  readonly vulnerability?: {
    readonly record: VulnerabilityRecord;
    readonly update: VulnerabilityUpdate;
  } | null;
};

/** 当たった規則 1 つと、その根拠 */
export type ApprovalHit = {
  readonly rule: ApprovalRule;
  /** 人が読む根拠の 1 文 */
  readonly detail: string;
  /** 当たったファイルやラベル（なければ空） */
  readonly items: readonly string[];
};

export type ApprovalDecision = {
  /** true なら自動マージしてよい。false なら人に回す */
  readonly autoMerge: boolean;
  /** 当たった規則。autoMerge が true なら空 */
  readonly hits: readonly ApprovalHit[];
  readonly changedFiles: number;
  readonly changedLines: number;
};

/** プロジェクトのディレクトリからのパス。外なら null */
function pathInProject(projectDir: string, path: string): string | null {
  if (projectDir === ".") return path;
  const project = normalizeRelativePath(projectDir) ?? "";
  const normalized = normalizeRelativePath(path) ?? "";
  if (!normalized.startsWith(`${project}/`)) return null;
  return path.split("/").slice(project.split("/").length).join("/");
}

/** 承認判定。入力だけから決める */
export function judgeApproval(input: ApprovalInput): ApprovalDecision {
  const { rules, changes } = input;
  const hits: ApprovalHit[] = [];
  const paths = changes.map((change) => change.path);
  const changedLines = changes.reduce(
    (sum, change) => sum + (change.added ?? 0) + (change.deleted ?? 0),
    0,
  );

  if (input.e2e.passedCommands === 0 || input.e2e.evidenceFiles === 0) {
    hits.push({
      rule: "e2e_evidence_missing",
      detail: `E2E の証拠がありません（合格した E2E のコマンド ${input.e2e.passedCommands} 個、証拠 ${input.e2e.evidenceFiles} 件）`,
      items: [],
    });
  }
  const unverified = input.unverifiedPlatforms ?? [];
  if (unverified.length > 0) {
    hits.push({
      rule: "mobile_platform_unverified",
      detail:
        "スマホの E2E のうち、この機械で動かせず確かめていない OS があるので、人に回します（設定の e2e.platforms）",
      items: unverified.map((u) => `${u.platform}: ${u.reason}`),
    });
  }
  const cleanupFailed = input.stagingCleanupFailed ?? null;
  if (cleanupFailed !== null) {
    hits.push({
      rule: "staging_cleanup_failed",
      detail: `ステージングの一時環境（${cleanupFailed.name}）の片付けが落ちたので、人に回します。残った資源を片付けてください`,
      items: [...cleanupFailed.commands],
    });
  }
  const qualityUnverified = input.testQualityUnverified ?? null;
  if (qualityUnverified !== null) {
    hits.push({
      rule: "test_quality_unverified",
      detail:
        "テストの品質の硬いルール（modes.testQuality が enforce）を確かめられなかったので、人に回します",
      items: [qualityUnverified],
    });
  }
  const sandboxOutside = input.sandboxOutside ?? [];
  if (sandboxOutside.length > 0) {
    hits.push({
      rule: "sandbox_outside",
      detail:
        "サンドボックス（modes.sandbox が enforce）の外で動かしたコマンドがあるので、人に回します（外のファイルとネットワークに触れられた）",
      items: [...sandboxOutside],
    });
  }
  const sandboxUnverified = input.sandboxUnverified ?? [];
  if (sandboxUnverified.length > 0) {
    hits.push({
      rule: "sandbox_unverified",
      detail:
        "サンドボックスの版か、サンドボックスの中で記録し直した現在の動作が正しいかを確かめられなかったので、人に回します",
      items: [...sandboxUnverified],
    });
  }
  const rewritten = input.filesRewritten ?? [];
  if (rewritten.length > 0) {
    hits.push({
      rule: "files_rewritten",
      detail:
        "検証の段が、管理しているファイルを書き換えました。書き換えはこの変更に入らないので、検証で通ったのが書き換えのおかげでないかを人が確かめます。要る書き換えなら、コミットに入れてください",
      items: [...rewritten],
    });
  }
  const hidden = input.hiddenCharacters ?? [];
  if (hidden.length > 0) {
    hits.push({
      rule: "hidden_characters",
      detail: `差分かコミットのメッセージに、画面に表示されない文字の並びか、文字の向きを変える文字が足されています。${HIDDEN_CHARACTERS_ADVICE}`,
      items: [...hidden],
    });
  }
  const relaxed = relaxedModeTargets(input.modes);
  if (relaxed.length > 0) {
    hits.push({
      rule: "verification_relaxed",
      detail:
        "検証の段か hook が enforce ではありません（設定の modes）。止めずに通した検証があるので、自動マージしません",
      items: relaxed.map((target) => `${target}=${input.modes[target]}`),
    });
  }
  if (input.profile === "waterfall") {
    hits.push({
      rule: "waterfall_profile",
      detail:
        "プロファイルがウォーターフォール（設定の profile が waterfall）なので、合格した PR も自動マージせず人に回します",
      items: [],
    });
  }
  if (input.incident?.severity === "high") {
    hits.push({
      rule: "incident_high_severity",
      detail:
        "重大度が high の障害の修正なので、規則に関係なく人に回します（設定の incident.severityLabels・defaultSeverity）",
      items: [...input.incident.labels],
    });
  }
  const security = input.securityLabels ?? [];
  if (security.length > 0) {
    hits.push({
      rule: "security_issue",
      detail:
        "Issue にセキュリティの事案のラベル（設定の incident.securityLabels）が付いているので、規則に関係なく人に回します",
      items: [...security],
    });
  }
  if (input.issueLabels.includes(LABEL_NO_AUTO_MERGE)) {
    hits.push({
      rule: "no_auto_merge_label",
      detail: `Issue に ${LABEL_NO_AUTO_MERGE} が付いているので、規則に関係なく自動マージせず、${LABEL_NEEDS_REVIEW} を付けて人に回します`,
      items: [LABEL_NO_AUTO_MERGE],
    });
  }
  if (input.issueClosed === true) {
    hits.push({
      rule: "issue_closed",
      detail:
        "実行中に Issue が閉じられたので、規則に関係なく自動マージしません。変更を入れるなら PR を見てマージし、取りやめるなら PR を閉じてください",
      items: [],
    });
  }
  if (rules === null) {
    hits.push({
      rule: "not_configured",
      detail:
        "設定（.okloom/config.json）にエスカレーション規則（approval）がないので、すべて人に回します",
      items: [],
    });
  }
  const outside = paths.filter((path) => pathInProject(input.projectDir, path) === null);
  if (outside.length > 0) {
    hits.push({
      rule: "outside_project",
      detail: `プロジェクトのディレクトリ（${input.projectDir}）の外のファイルを変えています`,
      items: outside,
    });
  }
  const deps = dependencyFiles(paths);
  // 依存の脆弱性を直す更新（#298）は、条件と確かめに合えば依存の定義ファイルの規則に当てない
  const vulnerability = input.vulnerability ?? null;
  const vulnerabilityProblems =
    vulnerability === null
      ? []
      : vulnerabilityUpdateProblems({
          rules: rules?.vulnerabilityUpdates ?? null,
          vulnerability: vulnerability.record,
          update: vulnerability.update,
          changedPaths: paths.filter((path) => pathInProject(input.projectDir, path) !== null),
          isDependencyFile: (path) => dependencyFiles([path]).length > 0,
        });
  if (deps.length > 0 && (vulnerability === null || vulnerabilityProblems.length > 0)) {
    hits.push({
      rule: "dependency_files",
      detail:
        "依存の定義ファイルを変えています（何を足したか・なぜかは Okloom には判定できません）",
      items: deps,
    });
  }
  if (vulnerabilityProblems.length > 0) {
    hits.push({
      rule: "vulnerability_update",
      detail:
        "依存の脆弱性を直す更新を、自動マージしてよい条件（approval.vulnerabilityUpdates）か lock ファイルの確かめに当てられませんでした",
      items: vulnerabilityProblems,
    });
  }
  if (rules !== null) {
    const escalated = paths.filter((path) => {
      const inProject = pathInProject(input.projectDir, path);
      return inProject !== null && matchesAnyProtectedPattern(rules.escalatePaths, inProject);
    });
    if (escalated.length > 0) {
      hits.push({
        rule: "escalate_path",
        detail: "人に回すパス（approval.escalatePaths）のファイルを変えています",
        items: escalated,
      });
    }
    if (changes.length > rules.maxChangedFiles) {
      hits.push({
        rule: "too_many_files",
        detail: `変わったファイルが ${changes.length} 個で、上限（approval.maxChangedFiles）の ${rules.maxChangedFiles} 個を超えています`,
        items: [],
      });
    }
    if (changedLines > rules.maxChangedLines) {
      hits.push({
        rule: "too_many_lines",
        detail: `変わった行が ${changedLines} 行で、上限（approval.maxChangedLines）の ${rules.maxChangedLines} 行を超えています`,
        items: [],
      });
    }
    const labels = input.issueLabels.filter((label) => rules.escalateLabels.includes(label));
    if (labels.length > 0) {
      hits.push({
        rule: "issue_label",
        detail: "Issue に人に回すラベル（approval.escalateLabels）が付いています",
        items: labels,
      });
    }
  }
  if (input.issueEdit !== null) {
    const answers = input.issueEdit.answers ?? 0;
    const what =
      answers > 0
        ? `Issue の題名か本文、または答えに使ったコメント（${answers} 件が書き換えられたか消された）`
        : "Issue の題名か本文";
    hits.push({
      rule: "issue_edited",
      detail:
        input.issueEdit.untrusted.length > 0
          ? `取り込んだ後に、書き込み権限のない人が ${what}を書き換えました（作業役と評価役に渡したのは、取り込んだときの内容です）`
          : `取り込んだ後に ${what}が変わりました（作業役と評価役に渡したのは、取り込んだときの内容です）`,
      items: input.issueEdit.untrusted,
    });
  }
  // ほかの規則が挙げるファイルの名前にも、見えない文字を残さない
  const shown = hits.map((hit) => ({ ...hit, items: hit.items.map(showHidden) }));
  return { autoMerge: hits.length === 0, hits: shown, changedFiles: changes.length, changedLines };
}

/**
 * `git diff --numstat -z --no-renames` の出力を読む。1 ファイルにつき `<足した行>\t<消した行>\t<パス>\0`。
 * バイナリは行数が `-`。名前の変更は、消したファイルと足したファイルの 2 つとして数える（--no-renames）
 */
export function parseNumstat(output: string): FileChange[] {
  const changes: FileChange[] = [];
  for (const entry of output.split("\0")) {
    if (entry.trim() === "") continue;
    const match = /^(-|\d+)\t(-|\d+)\t(.+)$/s.exec(entry.replace(/^\n/, ""));
    if (match === null) {
      throw new Error(`git diff --numstat の出力を読めません: ${JSON.stringify(entry)}`);
    }
    const count = (value: string | undefined): number | null =>
      value === undefined || value === "-" ? null : Number(value);
    changes.push({ path: match[3] ?? "", added: count(match[1]), deleted: count(match[2]) });
  }
  return changes;
}

const ITEMS_SHOWN = 20;

/** PR の本文に載せる、判定とその根拠 */
export function formatApprovalReport(decision: ApprovalDecision): string {
  const lines = [
    "### 承認判定",
    "",
    decision.autoMerge
      ? "判定：**自動マージしてよい**（エスカレーション規則のどれにも当たりませんでした）"
      : "判定：**人に回す**（次のエスカレーション規則に当たりました）",
    "",
  ];
  for (const hit of decision.hits) {
    lines.push(`- \`${hit.rule}\`：${hit.detail}`);
    for (const item of hit.items.slice(0, ITEMS_SHOWN)) {
      lines.push(`  - \`${item}\``);
    }
    if (hit.items.length > ITEMS_SHOWN) {
      lines.push(`  - ほか ${hit.items.length - ITEMS_SHOWN} 件`);
    }
  }
  if (decision.hits.length > 0) lines.push("");
  lines.push(
    `差分の大きさ：${decision.changedFiles} ファイル、${decision.changedLines} 行（足した行と消した行の合計）`,
  );
  return lines.join("\n");
}
