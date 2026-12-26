/**
 * コマンドに渡す環境から、クラウドの認証情報を取り除く（docs/decisions.md「M7 #233」）。
 *
 * 本番に触れる操作の守りの 2 層目。1 層目（production-commands.ts。hook とゲートの字句の判定）は、スクリプトの
 * ファイルや npm の scripts の中、コードの中の SDK の呼び出しを見られない。ここでは、作業役・評価役（claude と、
 * その hook とツール）・検証ゲート・`okloom init --commands --run`・`--baseline --run` のコマンドに渡す環境から
 * クラウドの認証情報の環境変数を除き、認証情報の設定ファイルを読む場所を、ない場所に向ける。コードの中の SDK が
 * 本番を呼んでも認証できない。エミュレーターは偽の認証情報で動くので、プロジェクトの E2E が自分で偽の値を入れる。
 *
 * 外す設定はない。例外は claude 自身の認証だけ：claude を Amazon Bedrock・Google Vertex AI・Microsoft Foundry で
 * 動かすとき（`CLAUDE_CODE_USE_BEDROCK` など）は、claude に渡す環境だけそのクラウドの分を残す（残さないと claude が
 * 起動できない）。その場合も、hook とゲートの字句の判定は効き、検証ゲートのコマンドからは取り除く。
 *
 * スマホのアプリのストアへの提出と配布の認証情報（Expo・fastlane・App Store Connect・Google Play・App Center）も
 * 同じく除く（M7 #235）。
 *
 * デスクトップアプリの配布物の公開に使う認証情報（GitHub のトークン・公開先のトークン・Apple の公証）も除き、gh の
 * 設定の置き場所も、ない場所に向ける（#309。GitLab の glab も同じ。#440）。electron-builder は GitHub のトークンがあると、設定ファイルや CI のタグを
 * 見て `--publish` なしでも公開するので、字句では守りきれない。作業役は前から gh を使えず（hook）、Okloom 自身の
 * Issue・PR の操作はランナーの環境で動くので、ここで除いても困らない。署名の鍵（`CSC_LINK`・`TAURI_SIGNING_PRIVATE_KEY`
 * など）は手元で閉じた操作に使うので残す。限り：`.npmrc` で `GITHUB_TOKEN` を使って GitHub Packages の非公開の依存を
 * 入れるプロジェクトは、setup が落ちる。
 *
 * ステージングの認証情報の別名（`OKLOOM_STAGING_` で始まる環境変数。#311）も、どこでも除く。ステージングへの
 * デプロイの段だけが、この封じをかけた環境に、設定で決めた名前で写して足す（staging.ts）。
 *
 * 配置と公開の道具（#418）のトークン・クラスターの権限・CI の OIDC の要求の権限も除き、kubectl・helm・argocd・fly の
 * 設定の置き場所をない場所に向ける。パッケージのレジストリのトークンは、公開にも使えるので渡さない。非公開の依存を読むのに
 * 要るときは、人が読み取り専用のトークンを `OKLOOM_READ_<名前>` でランナーの環境に置く。その値だけを元の名前に写して渡し、
 * 別名そのものはどこにも渡さない。別名が効くのは REGISTRY_READ_ENV の名前だけ。トークンの権限は Okloom には確かめられない。
 *
 * git の設定用の環境変数（`GIT_CONFIG_COUNT` の組・`GIT_CONFIG_PARAMETERS`。#447）は、認証情報に当たる項目だけを除く
 * （git-env.ts）。パスワードを答えるプログラム（`GIT_ASKPASS`・`core.askPass`・`SSH_ASKPASS`）は git に使わせず、端末でも
 * 聞かせない。SSH のエージェントと鍵は、依存を取るのに使うプロジェクトがあるので残す。
 *
 * LLM の API の鍵（#460）は、claude には認証に要るものだけを渡し、プロジェクトのコマンドには渡さない。人が
 * `OKLOOM_TEST_<名前>` に置いた値だけを、元の名前でプロジェクトのコマンドと作業役に渡す（llm-keys.ts。Stop hook も使う）。
 *
 * 限り：docker のログインと、`~/.npmrc`・`~/.cargo`・`~/.m2`・`~/.nuget`・`~/.pypirc`・`~/.gem`・`~/.netrc` は、依存の
 * 取得や道具の動きを変えずには動かせないので、ここでは守れない（1 層目で止める。docs/decisions.md「#418」）。
 * Cloudflare の wrangler がログインで手元に保存する認証情報は、置き場所を OS をまたいで環境変数で動かせない
 * ので、ここでは守れない（`CLOUDFLARE_API_TOKEN` などの環境変数だけを除く）。wrangler の本番の操作は 1 層目で止める。
 */
import { tmpdir } from "node:os";
import { join } from "node:path";
import { passedReadTokens, READ_TOKENS_ENV } from "./config.ts";
import { dropsGitSettings, withoutGitCredentials } from "./git-env.ts";
import {
  isClaudeAuthOnly,
  isLlmKeyName,
  TEST_ALIAS_PREFIX,
  testKeysOf,
  withoutLlmKeys,
} from "./llm-keys.ts";
import { isSecretEnvName } from "./redact.ts";

/** クラウドの種類（claude の認証のために残す単位） */
export type Cloud = "aws" | "google" | "azure" | "cloudflare" | "other";

/** 取り除く環境変数（名前は大文字。Windows では大文字小文字を問わずに比べる） */
export const CLOUD_CREDENTIAL_ENV: Readonly<Record<string, Cloud>> = {
  AWS_ACCESS_KEY_ID: "aws",
  AWS_SECRET_ACCESS_KEY: "aws",
  AWS_SESSION_TOKEN: "aws",
  AWS_SECURITY_TOKEN: "aws",
  AWS_PROFILE: "aws",
  AWS_DEFAULT_PROFILE: "aws",
  AWS_ROLE_ARN: "aws",
  AWS_ROLE_SESSION_NAME: "aws",
  AWS_WEB_IDENTITY_TOKEN_FILE: "aws",
  AWS_CONTAINER_CREDENTIALS_FULL_URI: "aws",
  AWS_CONTAINER_CREDENTIALS_RELATIVE_URI: "aws",
  AWS_CONTAINER_AUTHORIZATION_TOKEN: "aws",
  AWS_CONTAINER_AUTHORIZATION_TOKEN_FILE: "aws",
  AWS_BEARER_TOKEN_BEDROCK: "aws",
  GOOGLE_APPLICATION_CREDENTIALS: "google",
  GOOGLE_CREDENTIALS: "google",
  GOOGLE_CLOUD_KEYFILE_JSON: "google",
  GOOGLE_GHA_CREDS_PATH: "google",
  GOOGLE_OAUTH_ACCESS_TOKEN: "google",
  CLOUDSDK_AUTH_ACCESS_TOKEN_FILE: "google",
  CLOUDSDK_AUTH_CREDENTIAL_FILE_OVERRIDE: "google",
  FIREBASE_TOKEN: "google",
  AZURE_CLIENT_SECRET: "azure",
  AZURE_CLIENT_CERTIFICATE_PATH: "azure",
  AZURE_CLIENT_CERTIFICATE_PASSWORD: "azure",
  AZURE_USERNAME: "azure",
  AZURE_PASSWORD: "azure",
  AZURE_FEDERATED_TOKEN_FILE: "azure",
  ARM_CLIENT_SECRET: "azure",
  ARM_CLIENT_CERTIFICATE_PASSWORD: "azure",
  ARM_ACCESS_KEY: "azure",
  ARM_SAS_TOKEN: "azure",
  CLOUDFLARE_API_TOKEN: "cloudflare",
  CLOUDFLARE_API_KEY: "cloudflare",
  CF_API_TOKEN: "cloudflare",
  CF_API_KEY: "cloudflare",
  PULUMI_ACCESS_TOKEN: "other",
  // スマホのアプリのストアと配布（M7 #235）。fastlane の名前付きのレーンや npm の scripts の中の提出は字句で
  // 見えないので、提出と署名に要る認証情報を渡さない
  EXPO_TOKEN: "other",
  FASTLANE_PASSWORD: "other",
  FASTLANE_SESSION: "other",
  FASTLANE_APPLE_APPLICATION_SPECIFIC_PASSWORD: "other",
  APP_STORE_CONNECT_API_KEY: "other",
  APP_STORE_CONNECT_API_KEY_PATH: "other",
  APP_STORE_CONNECT_API_KEY_CONTENT: "other",
  APP_STORE_CONNECT_API_KEY_KEY: "other",
  SPACESHIP_CONNECT_API_KEY_PATH: "other",
  MATCH_PASSWORD: "other",
  MATCH_GIT_BASIC_AUTHORIZATION: "other",
  SUPPLY_JSON_KEY: "other",
  SUPPLY_JSON_KEY_DATA: "other",
  GOOGLE_PLAY_JSON_KEY: "other",
  APPCENTER_ACCESS_TOKEN: "other",
  // デスクトップアプリの配布物の公開（#309）。GitHub のリリース（electron-builder・electron-forge・gh release）・
  // ほかの公開先・Snap Store・Apple の公証（ビルドの途中で Apple に送る）
  GH_TOKEN: "other",
  GITHUB_TOKEN: "other",
  GH_ENTERPRISE_TOKEN: "other",
  GITHUB_ENTERPRISE_TOKEN: "other",
  GITHUB_RELEASE_TOKEN: "other",
  GITLAB_TOKEN: "other",
  // glab が GITLAB_TOKEN の次に読む名前と、CI のジョブのトークンで自動でログインする指定（#440）
  GITLAB_ACCESS_TOKEN: "other",
  OAUTH_TOKEN: "other",
  GLAB_ENABLE_CI_AUTOLOGIN: "other",
  BITBUCKET_TOKEN: "other",
  BITBUCKET_APP_PASSWORD: "other",
  DO_KEY_ID: "other",
  DO_SECRET_KEY: "other",
  KEYGEN_TOKEN: "other",
  SNAPCRAFT_STORE_CREDENTIALS: "other",
  APPLE_ID: "other",
  APPLE_ID_PASSWORD: "other",
  APPLE_APP_SPECIFIC_PASSWORD: "other",
  APPLE_API_KEY: "other",
  APPLE_API_KEY_ID: "other",
  APPLE_API_ISSUER: "other",
  // パッケージの公開だけに使うもの（#418）。読み取りの別名は効かない
  GEM_HOST_API_KEY: "other",
  GEM_HOST_OTP_CODE: "other",
  GRADLE_PUBLISH_KEY: "other",
  GRADLE_PUBLISH_SECRET: "other",
  HEX_OTP: "other",
  NPM_CONFIG_OTP: "other",
  HATCH_INDEX_AUTH: "other",
  FLIT_PASSWORD: "other",
  COCOAPODS_TRUNK_TOKEN: "other",
  DOCKER_AUTH_CONFIG: "other",
  // ホスティングと配置（#418）
  HEROKU_API_KEY: "other",
  VERCEL_TOKEN: "other",
  NETLIFY_AUTH_TOKEN: "other",
  FLY_API_TOKEN: "other",
  FLY_ACCESS_TOKEN: "other",
  RAILWAY_TOKEN: "other",
  RAILWAY_API_TOKEN: "other",
  DIGITALOCEAN_ACCESS_TOKEN: "other",
  SUPABASE_ACCESS_TOKEN: "other",
  SUPABASE_DB_PASSWORD: "other",
  ARGOCD_AUTH_TOKEN: "other",
  HELM_KUBETOKEN: "other",
  ANSIBLE_VAULT_PASSWORD_FILE: "other",
  ANSIBLE_BECOME_PASSWORD_FILE: "other",
  ANSIBLE_CONNECTION_PASSWORD_FILE: "other",
  // クラスターの中の権限と、CI で公開先の権限に換えられる OIDC の要求
  KUBERNETES_SERVICE_HOST: "other",
  KUBERNETES_SERVICE_PORT: "other",
  ACTIONS_ID_TOKEN_REQUEST_TOKEN: "other",
  ACTIONS_ID_TOKEN_REQUEST_URL: "other",
};

/** 読み取り専用のトークンの別名の頭。`OKLOOM_READ_NPM_TOKEN` の値を `NPM_TOKEN` に写して渡す */
export const READ_ALIAS_PREFIX = "OKLOOM_READ_";

/**
 * パッケージのレジストリの、依存を読むのにも公開にも使う環境変数（`*` は 1 文字以上）。ふだんは除き、読み取り専用の別名が
 * あるときだけ、その値を渡す（docs/decisions.md「#418」）
 */
const REGISTRY_READ_ENV: readonly string[] = [
  "NPM_TOKEN",
  "NODE_AUTH_TOKEN",
  // npm・pnpm・Yarn（v1）の設定を環境変数で上書きする形。`_auth`・`_authToken`・`_password` と、レジストリごとの形
  "NPM_CONFIG_TOKEN",
  "npm_config_//*",
  "npm_config__auth",
  "npm_config__auth*",
  "npm_config__password",
  "pnpm_config_//*",
  "pnpm_config__auth",
  "pnpm_config__auth*",
  "pnpm_config__password",
  "yarn_//*",
  "yarn__auth",
  "yarn__auth*",
  "yarn__password",
  "BUN_CONFIG_TOKEN",
  "YARN_NPM_AUTH_TOKEN",
  "YARN_NPM_AUTH_IDENT",
  "CARGO_REGISTRY_TOKEN",
  "CARGO_REGISTRIES_*_TOKEN",
  "POETRY_HTTP_BASIC_*",
  "HEX_API_KEY",
  // GitLab の CI のジョブのトークン。パッケージのレジストリを読むのにも使う
  "CI_JOB_TOKEN",
];

/**
 * 除く代わりに空にするもの。`.npmrc` の `${NPM_TOKEN}` は、変数がないと npm が文字のまま送り、Yarn は設定の誤りで止まる。
 * 空なら、公開の依存は認証なしで入る
 */
const BLANKED_ENV: readonly string[] = ["NPM_TOKEN", "NODE_AUTH_TOKEN"];

/**
 * 名前の頭で取り除く環境変数。Terraform のホストごとのトークンと、ステージングの認証情報の別名
 * （`OKLOOM_STAGING_`。docs/decisions.md「#311」）。別名はステージングへのデプロイの段（staging.ts）にだけ、
 * 設定の `staging.credentials` の名前に写して渡す
 */
const CLOUD_CREDENTIAL_PREFIXES: readonly (readonly [string, Cloud])[] = [
  ["TF_TOKEN_", "other"],
  ["OKLOOM_STAGING_", "other"],
  // 読み取りの別名は、元の名前に写して渡し、別名では渡さない（#418）
  [READ_ALIAS_PREFIX, "other"],
  // パッケージの公開だけに使うもの（#418）
  ["TWINE_", "other"],
  ["UV_PUBLISH_", "other"],
  ["PDM_PUBLISH_", "other"],
  // エディターが GIT_ASKPASS のプログラムに渡す、ログインの窓口（#447）
  ["VSCODE_GIT_", "other"],
  ["POETRY_PYPI_TOKEN_", "other"],
];

/** 設定ファイルの置き場所を、ない場所に向ける環境変数（中身は SEALED_DIR の下の名前） */
export const CLOUD_CONFIG_ENV: Readonly<Record<string, readonly [Cloud, string]>> = {
  AWS_CONFIG_FILE: ["aws", "aws-config"],
  AWS_SHARED_CREDENTIALS_FILE: ["aws", "aws-credentials"],
  CLOUDSDK_CONFIG: ["google", "gcloud"],
  AZURE_CONFIG_DIR: ["azure", "azure"],
  // gh のログイン（#309）。空の置き場所なので gh はログインしていない
  GH_CONFIG_DIR: ["other", "gh"],
  // glab のログイン（#440）。GLAB_CONFIG_DIR があれば、glab はほかの置き場所を見ない
  GLAB_CONFIG_DIR: ["other", "glab"],
  // クラスターと配置の道具のログイン（#418）
  KUBECONFIG: ["other", "kube-config"],
  HELM_REGISTRY_CONFIG: ["other", "helm-registry.json"],
  ARGOCD_CONFIG_DIR: ["other", "argocd"],
  FLY_CONFIG_DIR: ["other", "fly"],
};

/** 決めた値にする環境変数（インスタンスのメタデータからの認証も使わせない） */
const CLOUD_FIXED_ENV: Readonly<Record<string, readonly [Cloud, string]>> = {
  AWS_EC2_METADATA_DISABLED: ["aws", "true"],
  NO_GCE_CHECK: ["google", "True"],
  // 空なら、git は core.askPass と SSH_ASKPASS も使わない（https://git-scm.com/docs/gitcredentials）。#447
  GIT_ASKPASS: ["other", ""],
  GIT_TERMINAL_PROMPT: ["other", "0"],
};

/** 設定ファイルの置き場所を向ける、ない場所 */
export const SEALED_DIR = join(tmpdir(), "okloom-no-cloud-credentials");

/** claude をクラウドの Claude で動かすときに、claude に残すクラウド */
const CLAUDE_PROVIDERS: readonly (readonly [string, Cloud])[] = [
  ["CLAUDE_CODE_USE_BEDROCK", "aws"],
  ["CLAUDE_CODE_USE_VERTEX", "google"],
  ["CLAUDE_CODE_USE_FOUNDRY", "azure"],
];

const truthy = (value: string | undefined): boolean =>
  value !== undefined && value !== "" && value !== "0" && value.toLowerCase() !== "false";

/** どの OS でも、読む道具が大文字小文字を区別しない環境変数の頭（npm・pnpm・Yarn の設定。docs/decisions.md「#460」） */
const CASELESS_PREFIX = /^(?:p?npm_config_|yarn_)/i;

/** 環境変数の名前を比べる形。Windows の環境変数の名前は大文字小文字を区別しない */
function keyOf(name: string, platform: NodeJS.Platform): string {
  return platform === "win32" || CASELESS_PREFIX.test(name) ? name.toUpperCase() : name;
}

function matchesName(
  patterns: readonly string[],
  name: string,
  platform: NodeJS.Platform,
): boolean {
  const key = keyOf(name, platform);
  return patterns.some((pattern) => {
    const [head = "", tail] = keyOf(pattern, platform).split("*");
    return tail === undefined
      ? key === head
      : key.length > head.length + tail.length && key.startsWith(head) && key.endsWith(tail);
  });
}

/** 名前の頭の後ろが利用者の決めた名前のもの（Gradle のプロジェクトのプロパティ）。秘密らしい名前だけを除く */
const NAMED_REGISTRY_PREFIX = "ORG_GRADLE_PROJECT_";

/** パッケージのレジストリの、依存を読むのにも公開にも使う環境変数か */
function isRegistryName(name: string, platform: NodeJS.Platform): boolean {
  return (
    matchesName(REGISTRY_READ_ENV, name, platform) ||
    (keyOf(name, platform).startsWith(NAMED_REGISTRY_PREFIX) &&
      isSecretEnvName(name.slice(NAMED_REGISTRY_PREFIX.length)))
  );
}

export type ReadTokens = {
  /** 別名の値を渡す環境変数（元の名前） */
  readonly passed: readonly string[];
  /** 環境にあったが、別名がないので渡さない環境変数（読み取りにも使うレジストリのものだけ） */
  readonly withheld: readonly string[];
  /** 効かない別名（読み取りの別名を使えない名前） */
  readonly ignored: readonly string[];
};

/** 読み取り専用のトークンの別名の使われ方。名前だけを返し、値は返さない */
export function readTokensOf(
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform = process.platform,
): ReadTokens {
  const aliases = readAliases(env, platform);
  const passed = [...aliases.values()].map(({ name }) => name).sort();
  const already = new Set(passedReadTokens(env).map((name) => keyOf(name, platform)));
  const set = Object.entries(env).filter(([, value]) => value !== undefined && value !== "");
  return {
    passed,
    withheld: set
      .map(([name]) => name)
      .filter(
        (name) =>
          isRegistryName(name, platform) &&
          !aliases.has(keyOf(name, platform)) &&
          !already.has(keyOf(name, platform)),
      )
      .sort(),
    ignored: set
      .map(([name]) => name)
      .filter(
        (name) =>
          keyOf(name, platform).startsWith(READ_ALIAS_PREFIX) &&
          !isRegistryName(name.slice(READ_ALIAS_PREFIX.length), platform),
      )
      .sort(),
  };
}

/** 効く別名（キーは元の名前の比べる形） */
function readAliases(
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
): Map<string, { readonly name: string; readonly value: string }> {
  const aliases = new Map<string, { name: string; value: string }>();
  for (const [alias, value] of Object.entries(env)) {
    if (value === undefined || value === "") continue;
    if (!keyOf(alias, platform).startsWith(READ_ALIAS_PREFIX)) continue;
    const name = alias.slice(READ_ALIAS_PREFIX.length);
    if (isRegistryName(name, platform)) aliases.set(keyOf(name, platform), { name, value });
  }
  return aliases;
}

/**
 * 調査キットの情報源のコマンドに渡す環境。クラウドの封じをかけずに起動するので、読み取りの別名と LLM の鍵だけを除く。
 * 設定の credentials に書かれた名前（credentials）は、利用者が渡すと決めたものなので残す
 */
export function sourceCommandEnv(
  env: NodeJS.ProcessEnv,
  credentials: readonly string[],
  platform: NodeJS.Platform = process.platform,
): NodeJS.ProcessEnv {
  const declared = new Set(credentials.map((name) => keyOf(name, platform)));
  const rest = withoutLlmKeys(env, { testKeys: false });
  return Object.fromEntries(
    Object.entries(env).filter(
      ([name]) =>
        !keyOf(name, platform).startsWith(READ_ALIAS_PREFIX) &&
        ((name in rest && !isUnusedTestAlias(name)) || declared.has(keyOf(name, platform))),
    ),
  );
}

/** LLM の鍵ではないものに付いた、鍵らしい名前の別名（使わず、どこにも渡さない） */
const isUnusedTestAlias = (name: string): boolean => {
  if (!name.toUpperCase().startsWith(TEST_ALIAS_PREFIX)) return false;
  const target = name.slice(TEST_ALIAS_PREFIX.length);
  return !isLlmKeyName(target) && isSecretEnvName(target);
};

/** 案内に並べる名前の数。残りは件数だけにする */
const SHOWN_KEYS = 5;

const shownNames = (names: readonly string[]): string =>
  `${names.slice(0, SHOWN_KEYS).join("・")}${names.length > SHOWN_KEYS ? ` ほか ${names.length - SHOWN_KEYS} 件` : ""}`;

/**
 * プロジェクトのコマンドが落ちたときの案内。環境にあったのに渡さなかった LLM の鍵があるときだけ返す（名前だけ）。
 * 利用者の環境の様子なので端末にだけ出し、Issue・PR と作業役への差し戻しには入れない（docs/decisions.md「#460」）
 */
export function withheldKeysNote(env: NodeJS.ProcessEnv): string | null {
  const withheld = testKeysOf(env).withheld.filter((name) => !isClaudeAuthOnly(name));
  const [first] = withheld;
  if (first === undefined) return null;
  return `環境変数 ${shownNames(withheld)} は、LLM の API の鍵なのでプロジェクトのコマンドに渡していません。テストが LLM の API を呼ぶなら、上限額の低い専用の鍵を ${TEST_ALIAS_PREFIX}<元の名前>（例: ${TEST_ALIAS_PREFIX}${first}）に置いてください（使い方ガイド 3.15）`;
}

/**
 * 現在の動作の記録が落ちたときの案内。記録のコマンドには、別名で置いた LLM の鍵も渡さない（端末にだけ出す）
 */
export function baselineKeysNote(env: NodeJS.ProcessEnv): string | null {
  const { passed, withheld } = testKeysOf(env);
  const names = [...passed, ...withheld].filter((name) => !isClaudeAuthOnly(name)).sort();
  if (names.length === 0) return null;
  return `現在の動作の記録と差分テストのコマンドには、LLM の API の鍵（${shownNames(names)}）を、${TEST_ALIAS_PREFIX} の別名で置いても渡しません。LLM の API を呼ばない入力だけを記録してください（使い方ガイド 3.15）`;
}

/** 別名を使う実行の始めに知らせる文（名前だけ）。使わなければ空 */
export function aliasNotice(env: NodeJS.ProcessEnv): string {
  const { passed, ignored } = readTokensOf(env);
  const testKeys = testKeysOf(env).passed;
  const unused = Object.keys(env)
    .filter((name) => isUnusedTestAlias(name))
    .sort();
  return [
    ...(passed.length === 0
      ? []
      : [
          `読み取り専用として置かれたトークンを、作業役・評価役・検証のコマンドに渡します: ${passed.join("・")}（権限は Okloom には確かめられません）\n`,
        ]),
    ...(ignored.length === 0
      ? []
      : [
          `次の別名は、パッケージのレジストリのトークンではないので使いません: ${ignored.join("・")}\n`,
        ]),
    ...(testKeys.length === 0
      ? []
      : [
          `テスト用として置かれた LLM の API の鍵を、作業役と検証のコマンドに渡します: ${testKeys.join("・")}（使った分の料金がかかります）\n`,
        ]),
    ...(unused.length === 0
      ? []
      : [`次の別名は、LLM の API の鍵ではないので使いません: ${unused.join("・")}\n`]),
  ].join("");
}

/**
 * setup が落ちたときの案内。環境にあったのに渡さなかったレジストリのトークンがあるときだけ、名前と別名の置き方を返す
 */
export function withheldTokensNote(env: NodeJS.ProcessEnv): string | null {
  const { withheld } = readTokensOf(env);
  const git = dropsGitSettings(env)
    ? `環境変数（GIT_CONFIG_COUNT など）で渡された git の設定のうち、認証情報に当たるものと読めない形のものは、コマンドに渡していません。非公開の git の依存を読むのに要るなら、読むだけの SSH の鍵（SSH のエージェントも使えます）を使うか、レジストリから取れるものは読み取り専用のトークンを ${READ_ALIAS_PREFIX}<元の名前> に置いてください（使い方ガイド 3.15）`
    : null;
  if (withheld.length === 0) return git;
  const aliases = withheld.map((name) => `${READ_ALIAS_PREFIX}${name}`).join("・");
  const tokens = `環境変数 ${withheld.join("・")} は、公開にも使えるトークンなのでコマンドに渡していません。非公開の依存を読むのに要るなら、読み取り専用のトークンを ${aliases} に置いてください（使い方ガイド 3.15）`;
  return git === null ? tokens : `${tokens}\n${git}`;
}

export type CloudEnvOptions = {
  /** claude に渡す環境か。claude をクラウドの Claude で動かすなら、そのクラウドの分を残す */
  readonly forClaude?: boolean;
  readonly platform?: NodeJS.Platform;
  /** 設定ファイルの置き場所を向ける先（テスト用）。既定は SEALED_DIR */
  readonly sealedDir?: string;
  /** false なら、読み取り専用の別名の値も渡さない（アプリの動作の記録など、依存を取らないコマンド） */
  readonly readTokens?: boolean;
  /**
   * LLM の鍵の別名の値を渡すか（#460）。省略時は、プロジェクトのコマンドなら渡し、claude なら渡さない。claude では
   * 作業役だけが true にする
   */
  readonly testKeys?: boolean;
};

/** claude に残すクラウド（claude をクラウドの Claude で動かすときだけ） */
export function keptClouds(env: NodeJS.ProcessEnv, platform: NodeJS.Platform): Set<Cloud> {
  const kept = new Set<Cloud>();
  const lookup = new Map(Object.entries(env).map(([k, v]) => [keyOf(k, platform), v]));
  for (const [name, cloud] of CLAUDE_PROVIDERS)
    if (truthy(lookup.get(keyOf(name, platform)))) kept.add(cloud);
  return kept;
}

/** クラウドの認証情報を取り除き、設定ファイルの置き場所を、ない場所に向けた環境を返す */
export function withoutCloudCredentials(
  env: NodeJS.ProcessEnv,
  options: CloudEnvOptions = {},
): NodeJS.ProcessEnv {
  const platform = options.platform ?? process.platform;
  const sealedDir = options.sealedDir ?? SEALED_DIR;
  const kept = options.forClaude === true ? keptClouds(env, platform) : new Set<Cloud>();
  const drop = new Map<string, Cloud>();
  for (const [name, cloud] of Object.entries(CLOUD_CREDENTIAL_ENV))
    drop.set(keyOf(name, platform), cloud);
  // 決めた値にするもの。キーは比べる形の名前
  const override = new Map<string, { name: string; cloud: Cloud; value: string }>();
  for (const [name, [cloud, file]] of Object.entries(CLOUD_CONFIG_ENV))
    override.set(keyOf(name, platform), { name, cloud, value: join(sealedDir, file) });
  for (const [name, [cloud, value]] of Object.entries(CLOUD_FIXED_ENV))
    override.set(keyOf(name, platform), { name, cloud, value });

  // 読み取り専用のトークン（#418）。もう封じた環境では、前に写した名前の値をそのまま残す
  const passing = options.readTokens !== false;
  const aliases = passing ? readAliases(env, platform) : new Map<string, never>();
  const already = new Set(
    (passing ? passedReadTokens(env) : [])
      .filter((name) => isRegistryName(name, platform))
      .map((name) => keyOf(name, platform)),
  );
  const passed: string[] = [];

  const allowed = withoutLlmKeys(withoutGitCredentials(env, platform), {
    forClaude: options.forClaude === true,
    ...(options.testKeys === undefined ? {} : { testKeys: options.testKeys }),
  });
  const result: NodeJS.ProcessEnv = {};
  for (const [name, value] of Object.entries(allowed)) {
    const key = keyOf(name, platform);
    if (key === READ_TOKENS_ENV || aliases.has(key) || isUnusedTestAlias(name)) continue;
    if (isRegistryName(name, platform)) {
      if (already.has(key)) {
        result[name] = value;
        passed.push(name);
      } else if (matchesName(BLANKED_ENV, name, platform)) result[name] = "";
      continue;
    }
    const cloud =
      drop.get(key) ??
      CLOUD_CREDENTIAL_PREFIXES.find(([prefix]) => key.startsWith(keyOf(prefix, platform)))?.[1] ??
      override.get(key)?.cloud;
    if (cloud !== undefined && !kept.has(cloud)) continue;
    result[name] = value;
  }
  for (const { name, cloud, value } of override.values())
    if (!kept.has(cloud)) result[name] = value;
  for (const { name, value } of aliases.values()) {
    result[name] = value;
    passed.push(name);
  }
  if (passed.length > 0) result[READ_TOKENS_ENV] = passed.sort().join(",");
  return result;
}
