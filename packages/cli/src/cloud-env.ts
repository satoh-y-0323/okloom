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
 * 設定の置き場所も、ない場所に向ける（#309）。electron-builder は GitHub のトークンがあると、設定ファイルや CI のタグを
 * 見て `--publish` なしでも公開するので、字句では守りきれない。作業役は前から gh を使えず（hook）、Okloom 自身の
 * Issue・PR の操作はランナーの環境で動くので、ここで除いても困らない。署名の鍵（`CSC_LINK`・`TAURI_SIGNING_PRIVATE_KEY`
 * など）は手元で閉じた操作に使うので残す。限り：`.npmrc` で `GITHUB_TOKEN` を使って GitHub Packages の非公開の依存を
 * 入れるプロジェクトは、setup が落ちる。
 *
 * ステージングの認証情報の別名（`OKLOOM_STAGING_` で始まる環境変数。#311）も、どこでも除く。ステージングへの
 * デプロイの段だけが、この封じをかけた環境に、設定で決めた名前で写して足す（staging.ts）。
 *
 * 限り：Cloudflare の wrangler がログインで手元に保存する認証情報は、置き場所を OS をまたいで環境変数で動かせない
 * ので、ここでは守れない（`CLOUDFLARE_API_TOKEN` などの環境変数だけを除く）。wrangler の本番の操作は 1 層目で止める。
 */
import { tmpdir } from "node:os";
import { join } from "node:path";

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
};

/**
 * 名前の頭で取り除く環境変数。Terraform のホストごとのトークンと、ステージングの認証情報の別名
 * （`OKLOOM_STAGING_`。docs/decisions.md「#311」）。別名はステージングへのデプロイの段（staging.ts）にだけ、
 * 設定の `staging.credentials` の名前に写して渡す
 */
const CLOUD_CREDENTIAL_PREFIXES: readonly (readonly [string, Cloud])[] = [
  ["TF_TOKEN_", "other"],
  ["OKLOOM_STAGING_", "other"],
];

/** 設定ファイルの置き場所を、ない場所に向ける環境変数（中身は SEALED_DIR の下の名前） */
export const CLOUD_CONFIG_ENV: Readonly<Record<string, readonly [Cloud, string]>> = {
  AWS_CONFIG_FILE: ["aws", "aws-config"],
  AWS_SHARED_CREDENTIALS_FILE: ["aws", "aws-credentials"],
  CLOUDSDK_CONFIG: ["google", "gcloud"],
  AZURE_CONFIG_DIR: ["azure", "azure"],
  // gh のログイン（#309）。空の置き場所なので gh はログインしていない
  GH_CONFIG_DIR: ["other", "gh"],
};

/** 決めた値にする環境変数（インスタンスのメタデータからの認証も使わせない） */
const CLOUD_FIXED_ENV: Readonly<Record<string, readonly [Cloud, string]>> = {
  AWS_EC2_METADATA_DISABLED: ["aws", "true"],
  NO_GCE_CHECK: ["google", "True"],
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

/** 環境変数の名前を比べる形。Windows の環境変数の名前は大文字小文字を区別しない */
function keyOf(name: string, platform: NodeJS.Platform): string {
  return platform === "win32" ? name.toUpperCase() : name;
}

export type CloudEnvOptions = {
  /** claude に渡す環境か。claude をクラウドの Claude で動かすなら、そのクラウドの分を残す */
  readonly forClaude?: boolean;
  readonly platform?: NodeJS.Platform;
  /** 設定ファイルの置き場所を向ける先（テスト用）。既定は SEALED_DIR */
  readonly sealedDir?: string;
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

  const result: NodeJS.ProcessEnv = {};
  for (const [name, value] of Object.entries(env)) {
    const key = keyOf(name, platform);
    const cloud =
      drop.get(key) ??
      CLOUD_CREDENTIAL_PREFIXES.find(([prefix]) => key.startsWith(keyOf(prefix, platform)))?.[1] ??
      override.get(key)?.cloud;
    if (cloud !== undefined && !kept.has(cloud)) continue;
    result[name] = value;
  }
  for (const { name, cloud, value } of override.values())
    if (!kept.has(cloud)) result[name] = value;
  return result;
}
