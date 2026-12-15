// 本番に触れるコマンドの見分け（docs/decisions.md「M7 #233」）。
//
// クラウドのデプロイと、本番のリソースの書き換え（AWS・Google Cloud・Firebase・Azure・Cloudflare・Terraform・
// Pulumi など）を、コマンドの名前と引数の字句だけで見分ける。手元のエミュレーターの操作（`sam local`・
// `firebase emulators:*`・`wrangler dev`・`--endpoint-url` が手元の `aws` など）は通す。
// スマホのアプリのストアへの提出と、利用者の端末に届く配布（OTA の更新・テスターへの配布）、Apple の開発者
// アカウントと実機に触れる操作（xtool）も同じ扱いにする（docs/decisions.md「M7 #235」）。エミュレーターと
// シミュレーターの操作は通す。
// 使う場所：PreToolUse hook（作業役の Bash・PowerShell。plugin/lib/pre-tool-use-hook.ts）、検証ゲート（設定の
// setup・check・e2e のコマンド。packages/cli/src/gate.ts）、コマンドの発見（候補から外す。command-discovery.ts）。
// 字句だけで判定するので、スクリプトのファイルや npm の scripts の中のコマンドは見えない。その分は、コマンドに
// 渡す環境からクラウドの認証情報を取り除くこと（packages/cli/src/cloud-env.ts）で守る。
//
// プラグインと CLI はコードを共有できないので、packages/cli/src/production-commands.ts に同じ内容の写しを置く
// （食い違いは scripts/shared-files.test.ts が検出する。正本はこのファイル）。

/** 1 つのコマンド（名前と引数。シェルの読み解きの後のもの） */
export type CommandWords = {
  readonly name: string;
  readonly args: readonly string[];
};

/** 本番に触れるとして止めたコマンド */
export type ProductionHit = {
  /** 見せるためのコマンド（例：`wrangler deploy`） */
  readonly command: string;
  /** 止めた理由 */
  readonly rule: string;
};

/**
 * ほかのコマンドを起動するだけのコマンドと、その語。先頭から外して、起動されるコマンドを見る
 * （`npx wrangler deploy`・`uv run cdk deploy`・`env FOO=1 aws s3 ls` など）
 */
const LAUNCHERS = new Set([
  "npx",
  "bunx",
  "pnpx",
  "uvx",
  "pipx",
  "npm",
  "pnpm",
  "yarn",
  "bun",
  "uv",
  "poetry",
  "pdm",
  "hatch",
  "pipenv",
  "env",
  "sudo",
  "time",
  "nohup",
  "command",
  "bundle",
]);
const LAUNCHER_WORDS = new Set(["exec", "x", "dlx", "run", "--"]);

/** 名前を比べる形にする（パスと Windows の拡張子を外し、小文字にする） */
export function commandName(word: string): string {
  const base = word.replaceAll("\\", "/").split("/").pop() ?? word;
  return base.toLowerCase().replace(/\.(exe|cmd|bat|ps1)$/, "");
}

/** 起動するだけのコマンドを外す。外した後に何も残らなければ null */
function unwrap(words: readonly string[]): string[] | null {
  let index = 0;
  while (index < words.length) {
    const word = words[index] ?? "";
    const name = commandName(word);
    if (
      LAUNCHERS.has(name) ||
      LAUNCHER_WORDS.has(word.toLowerCase()) ||
      word.startsWith("-") ||
      /^[A-Za-z_][A-Za-z0-9_]*=/.test(word)
    ) {
      index++;
      continue;
    }
    break;
  }
  return index < words.length ? words.slice(index) : null;
}

/** オプションでない引数（小文字） */
function positionals(args: readonly string[]): string[] {
  return args.filter((a) => !a.startsWith("-")).map((a) => a.toLowerCase());
}

function hasOption(args: readonly string[], name: string): boolean {
  return args.some((a) => a === name || a.startsWith(`${name}=`));
}

/** 手元のアドレスか（localhost・127.0.0.1・[::1]・*.localhost） */
function isLocalUrl(value: string): boolean {
  try {
    const host = new URL(value).hostname.toLowerCase();
    return (
      host === "localhost" ||
      host.endsWith(".localhost") ||
      host === "[::1]" ||
      /^127(\.\d{1,3}){3}$/.test(host)
    );
  } catch {
    return false;
  }
}

function endpointOf(args: readonly string[]): string | null {
  for (const [index, arg] of args.entries()) {
    if (arg === "--endpoint-url") return args[index + 1] ?? null;
    if (arg.startsWith("--endpoint-url=")) return arg.slice("--endpoint-url=".length);
  }
  return null;
}

const DEPLOY =
  "本番のクラウドへのデプロイとリソースの書き換えは Okloom の外（人か利用者の CI/CD）で行います";
const LOCAL_ONLY = "手元のエミュレーターだけを使ってください";
const STORE =
  "スマホのアプリのストアへの提出と、利用者やテスターの端末に届く配布は Okloom の外（人か利用者の CI/CD）で行います";
const SIMULATOR_ONLY = "エミュレーターとシミュレーターだけを使ってください";

type Rule = (args: readonly string[]) => string | null;

/** ツールごとの判定。止めるなら理由、通すなら null */
const RULES: Readonly<Record<string, Rule>> = {
  aws: (args) => {
    const sub = positionals(args);
    if (sub[0] === "help" || hasOption(args, "--version")) return null;
    const endpoint = endpointOf(args);
    if (endpoint !== null && isLocalUrl(endpoint)) return null;
    return `aws は本番の AWS を操作しえます。${LOCAL_ONLY}（--endpoint-url を手元のエミュレーターに向ける、awslocal を使うなど）`;
  },
  sam: (args) =>
    ["deploy", "sync", "delete", "publish", "remote", "pipeline"].includes(
      positionals(args)[0] ?? "",
    )
      ? `${DEPLOY}。sam local を使ってください`
      : null,
  cdk: (args) =>
    [
      "deploy",
      "destroy",
      "bootstrap",
      "import",
      "watch",
      "migrate",
      "rollback",
      "gc",
      "refactor",
    ].includes(positionals(args)[0] ?? "")
      ? `${DEPLOY}。cdk synth までにしてください`
      : null,
  serverless: (args) => serverlessRule(args),
  sls: (args) => serverlessRule(args),
  gcloud: (args) => {
    const sub = positionals(args).filter((w) => w !== "alpha" && w !== "beta");
    if (
      ["emulators", "help", "version", "info"].includes(sub[0] ?? "") ||
      hasOption(args, "--version")
    )
      return null;
    return `gcloud は本番の Google Cloud を操作しえます。${LOCAL_ONLY}（gcloud emulators など）`;
  },
  firebase: (args) => {
    const sub = positionals(args)[0] ?? "";
    if (
      sub === "" ||
      sub.startsWith("emulators:") ||
      sub.startsWith("setup:emulators:") ||
      ["serve", "init", "help", "functions:shell"].includes(sub)
    )
      return null;
    return `firebase ${sub} は本番の Firebase を操作しえます。${LOCAL_ONLY}（firebase emulators:start・emulators:exec）`;
  },
  az: (args) => {
    const sub = positionals(args);
    if (["version", "help", "bicep"].includes(sub[0] ?? "") || hasOption(args, "--version"))
      return null;
    return `az は本番の Azure を操作しえます。${LOCAL_ONLY}（Azurite など）`;
  },
  azd: (args) =>
    ["up", "deploy", "provision", "down", "pipeline"].includes(positionals(args)[0] ?? "")
      ? DEPLOY
      : null,
  func: (args) =>
    ["azure", "deploy", "kubernetes"].includes(positionals(args)[0] ?? "")
      ? `${DEPLOY}。func start を使ってください`
      : null,
  wrangler: (args) => wranglerRule(args),
  terraform: (args) => terraformRule(args),
  tofu: (args) => terraformRule(args),
  terragrunt: (args) => terraformRule(args),
  fastlane: (args) => fastlaneRule(args),
  eas: (args) => easRule(args),
  expo: (args) =>
    ["publish", "publish:rollback", "publish:set"].includes(positionals(args)[0] ?? "")
      ? `expo ${positionals(args)[0]} は利用者の端末に更新を届けます。${STORE}`
      : null,
  appcenter: (args) => {
    const sub = positionals(args);
    if (sub[0] === "distribute" || (sub[0] === "codepush" && sub[1]?.startsWith("release")))
      return `appcenter ${sub.slice(0, 2).join(" ")} は利用者かテスターの端末に届きます。${STORE}`;
    return null;
  },
  "code-push": (args) =>
    (positionals(args)[0] ?? "").startsWith("release") || positionals(args)[0] === "promote"
      ? `code-push は利用者の端末に更新を届けます。${STORE}`
      : null,
  xcrun: (args) => {
    const sub = positionals(args)[0] ?? "";
    if (
      sub === "altool" &&
      args.some((a) => /^--(upload|validate)-(app|package)$/.test(a) || a === "--notarize-app")
    )
      return `xcrun altool の提出は App Store Connect に届きます。${STORE}`;
    if (
      sub === "notarytool" &&
      ["submit", "store-credentials"].includes(positionals(args)[1] ?? "")
    )
      return `xcrun notarytool は Apple の公証のサービスに届きます。${STORE}`;
    return null;
  },
  xtool: (args) => xtoolRule(args),
  gradle: (args) => gradleRule(args),
  gradlew: (args) => gradleRule(args),
  pulumi: (args) => {
    const sub = positionals(args);
    if (["up", "update", "destroy", "refresh", "import", "cancel"].includes(sub[0] ?? ""))
      return DEPLOY;
    if (sub[0] === "stack" && ["rm", "remove"].includes(sub[1] ?? "")) return DEPLOY;
    if (sub[0] === "state") return DEPLOY;
    return null;
  },
};

function serverlessRule(args: readonly string[]): string | null {
  const sub = positionals(args);
  if (["deploy", "remove", "rollback"].includes(sub[0] ?? ""))
    return `${DEPLOY}。serverless offline を使ってください`;
  if (sub[0] === "invoke" && sub[1] !== "local")
    return `serverless invoke は本番の関数を起動します。serverless invoke local を使ってください`;
  return null;
}

function terraformRule(args: readonly string[]): string | null {
  const sub = positionals(args);
  if (
    ["apply", "destroy", "import", "taint", "untaint", "force-unlock", "refresh"].includes(
      sub[0] ?? "",
    )
  )
    return `${DEPLOY}。plan・validate までにしてください`;
  if (sub[0] === "state" && ["rm", "mv", "push", "replace-provider"].includes(sub[1] ?? ""))
    return DEPLOY;
  if (sub[0] === "workspace" && sub[1] === "delete") return DEPLOY;
  return null;
}

/** fastlane の、ストアへの提出・署名の資格情報の書き換え・テスターへの配布をするアクション */
const FASTLANE_ACTIONS = new Set([
  "deliver",
  "upload_to_app_store",
  "appstore",
  "pilot",
  "upload_to_testflight",
  "testflight",
  "supply",
  "upload_to_play_store",
  "upload_to_play_store_internal_app_sharing",
  "match",
  "sync_code_signing",
  "match_nuke",
  "cert",
  "get_certificates",
  "sigh",
  "get_provisioning_profile",
  "produce",
  "create_app_online",
  "pem",
  "precheck",
  "firebase_app_distribution",
  "appcenter_upload",
  "app_store_connect_api_key",
]);

/**
 * fastlane は、提出などのアクションを直接動かすもの（`fastlane deliver`・`fastlane run upload_to_app_store`）を
 * 止める。利用者が名前を付けたレーン（`fastlane release`）の中身は字句では見えないので、環境から認証情報を
 * 取り除くこと（cloud-env.ts）で守る
 */
function fastlaneRule(args: readonly string[]): string | null {
  const sub = positionals(args);
  const action = sub[0] === "run" ? (sub[1] ?? "") : (sub[0] ?? "");
  return FASTLANE_ACTIONS.has(action) ? `fastlane ${action} は ${STORE}` : null;
}

function easRule(args: readonly string[]): string | null {
  const sub = positionals(args)[0] ?? "";
  if (sub === "submit" || sub.startsWith("update") || sub === "deploy")
    return `eas ${sub} は利用者の端末かストアに届きます。${STORE}`;
  if (sub === "build" && hasOption(args, "--auto-submit"))
    return `eas build --auto-submit はストアに提出します。${STORE}`;
  if (
    /^(channel|branch):(create|edit|delete|rollout|rename|pause|resume|insert)/.test(sub) ||
    /^(secret|env):(create|update|delete|push)/.test(sub)
  )
    return `eas ${sub} は利用者に届く配布の設定か秘密を書き換えます。${STORE}`;
  return null;
}

/**
 * xtool（SwiftPM のアプリを iOS の実機向けに作って入れる道具）は、Apple の開発者アカウントの認証と、
 * 証明書・プロファイルの作成（署名）と、実機への出し入れを止める。署名しないビルドと Xcode の
 * プロジェクトの生成、端末の一覧は通す
 */
function xtoolRule(args: readonly string[]): string | null {
  const sub = positionals(args);
  const first = sub[0] ?? "";
  if (["auth", "ds", "install", "uninstall", "launch"].includes(first))
    return `xtool ${first} は Apple の開発者アカウントか実機に触れます。${SIMULATOR_ONLY}`;
  if (first === "dev") {
    const second = sub[1] ?? "run";
    if (
      second === "run" ||
      (second === "build" && (hasOption(args, "--sign") || args.includes("-s")))
    )
      return `xtool dev ${second} は開発者アカウントで署名して実機に入れます。${SIMULATOR_ONLY}`;
  }
  return null;
}

/**
 * Gradle は、成果物を公開するタスク（Gradle Play Publisher の publish・promote と、Maven への publish）を止める。
 * 手元に置くだけの publishToMavenLocal は通す
 */
function gradleRule(args: readonly string[]): string | null {
  const task = positionals(args)
    .map((w) => w.split(":").pop() ?? w)
    .find((w) => /^(publish|promote)/.test(w) && !w.startsWith("publishtomavenlocal"));
  return task === undefined
    ? null
    : `gradle の ${task} は成果物をストアかリポジトリに公開します。${STORE}`;
}

/** wrangler の、手元にも本番にも向けられる資源（--local のときだけ書き換えを通す） */
const WRANGLER_STORAGE = new Set([
  "d1",
  "kv",
  "kv:namespace",
  "kv:key",
  "kv:bulk",
  "r2",
  "queues",
  "vectorize",
  "hyperdrive",
  "workflows",
]);
const WRANGLER_WRITES = new Set([
  "put",
  "delete",
  "execute",
  "apply",
  "import",
  "bulk",
  "restore",
  "create",
  "update",
  "rename",
  "send",
  "purge",
  "upload",
]);

function wranglerRule(args: readonly string[]): string | null {
  const sub = positionals(args);
  const first = sub[0] ?? "";
  if (["deploy", "publish", "rollback", "delete"].includes(first))
    return `${DEPLOY}。wrangler dev を使ってください`;
  if (
    ["versions", "pages", "triggers", "deployments"].includes(first) &&
    sub
      .slice(1)
      .some((w) =>
        ["deploy", "publish", "upload", "delete", "create", "rollback", "secret"].includes(w),
      )
  )
    return `${DEPLOY}。wrangler dev を使ってください`;
  if ((first === "secret" || first === "secrets-store") && sub.length > 1)
    return first === "secret" && sub[1] === "list"
      ? null
      : `wrangler ${first} は本番の秘密を書き換えます`;
  if (WRANGLER_STORAGE.has(first) && sub.slice(1).some((w) => WRANGLER_WRITES.has(w))) {
    if (hasOption(args, "--local") && !hasOption(args, "--remote")) return null;
    return `wrangler ${first} の書き換えは本番の資源に届きえます。--local を付けて手元の資源だけを書き換えてください`;
  }
  return null;
}

/** 設定の `production.deny` の 1 つ（空白で区切った語の並び）が、コマンドの頭に当たるか */
function matchesDeny(words: readonly string[], deny: string): boolean {
  const pattern = deny
    .trim()
    .split(/\s+/)
    .filter((w) => w !== "");
  if (pattern.length === 0) return false;
  const lowered = words.map((w, i) => (i === 0 ? commandName(w) : w.toLowerCase()));
  return pattern.every((p, i) => lowered[i] === (i === 0 ? commandName(p) : p.toLowerCase()));
}

/**
 * 1 つのコマンドが本番に触れるなら、止める理由を返す。deny は設定の `production.deny`（足すコマンドの頭）
 */
export function productionCommand(
  use: CommandWords,
  deny: readonly string[] = [],
): ProductionHit | null {
  const words = unwrap([use.name, ...use.args]);
  if (words === null) return null;
  const [head = "", ...args] = words;
  const name = commandName(head);
  const shown = [name, ...positionals(args).slice(0, 2)].join(" ");
  const rule = RULES[name];
  const reason = rule === undefined ? null : rule(args);
  if (reason !== null) return { command: shown, rule: reason };
  const extra = deny.find((d) => matchesDeny(words, d));
  if (extra !== undefined)
    return {
      command: extra.trim(),
      rule: `設定の production.deny で止めるコマンドです。${DEPLOY}`,
    };
  return null;
}

/** いくつかのコマンドのうち、本番に触れるもの（同じものは 1 つにまとめる） */
export function productionCommands(
  uses: readonly CommandWords[],
  deny: readonly string[] = [],
): ProductionHit[] {
  const hits: ProductionHit[] = [];
  for (const use of uses) {
    const hit = productionCommand(use, deny);
    if (hit !== null && !hits.some((h) => h.command === hit.command && h.rule === hit.rule))
      hits.push(hit);
  }
  return hits;
}

/**
 * 1 行のコマンドの文字列を、コマンドごとの語に分ける（`&&`・`||`・`;`・`|`・改行で区切り、引用符を外す）。
 * 設定のコマンドやスクリプトの本文を見るためのもので、hook は shell-writes.ts の読み解きを使う
 */
export function splitCommandLine(text: string): CommandWords[] {
  const commands: CommandWords[] = [];
  let words: string[] = [];
  let word = "";
  let inWord = false;
  let quote: '"' | "'" | null = null;
  const endWord = (): void => {
    if (inWord) words.push(word);
    word = "";
    inWord = false;
  };
  const endCommand = (): void => {
    endWord();
    const [name, ...args] = words;
    if (name !== undefined) commands.push({ name, args });
    words = [];
  };
  for (let i = 0; i < text.length; i++) {
    const c = text[i] ?? "";
    if (quote !== null) {
      if (c === quote) quote = null;
      else word += c;
      continue;
    }
    if (c === '"' || c === "'") {
      quote = c;
      inWord = true;
    } else if (c === "&" || c === "|" || c === ";" || c === "\n" || c === "(" || c === ")") {
      endCommand();
    } else if (/\s/.test(c)) {
      endWord();
    } else {
      word += c;
      inWord = true;
    }
  }
  endCommand();
  return commands;
}

/** コマンドの文字列のうち、本番に触れるもの */
export function productionCommandsIn(text: string, deny: readonly string[] = []): ProductionHit[] {
  return productionCommands(splitCommandLine(text), deny);
}
