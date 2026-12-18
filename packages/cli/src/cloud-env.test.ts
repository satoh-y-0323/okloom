import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import { withoutCloudCredentials } from "./cloud-env.ts";

const sealedDir = join("sealed");

test("クラウドの認証情報を除き、設定ファイルの置き場所をない場所に向ける。ほかは残す", () => {
  const env = withoutCloudCredentials(
    {
      PATH: "/bin",
      AWS_ACCESS_KEY_ID: "a",
      AWS_SECRET_ACCESS_KEY: "b",
      AWS_PROFILE: "prod",
      AWS_REGION: "ap-northeast-1",
      AWS_ENDPOINT_URL: "http://127.0.0.1:5000",
      AWS_CONFIG_FILE: "/home/u/.aws/config",
      GOOGLE_APPLICATION_CREDENTIALS: "/k.json",
      FIRESTORE_EMULATOR_HOST: "127.0.0.1:8080",
      CLOUDFLARE_API_TOKEN: "c",
      TF_TOKEN_app_terraform_io: "t",
    },
    { platform: "linux", sealedDir },
  );
  assert.deepEqual(env, {
    PATH: "/bin",
    AWS_REGION: "ap-northeast-1",
    AWS_ENDPOINT_URL: "http://127.0.0.1:5000",
    FIRESTORE_EMULATOR_HOST: "127.0.0.1:8080",
    AWS_CONFIG_FILE: join(sealedDir, "aws-config"),
    AWS_SHARED_CREDENTIALS_FILE: join(sealedDir, "aws-credentials"),
    CLOUDSDK_CONFIG: join(sealedDir, "gcloud"),
    AZURE_CONFIG_DIR: join(sealedDir, "azure"),
    GH_CONFIG_DIR: join(sealedDir, "gh"),
    AWS_EC2_METADATA_DISABLED: "true",
    NO_GCE_CHECK: "True",
  });
});

test("Windows では環境変数の名前の大文字小文字を問わない", () => {
  const env = withoutCloudCredentials(
    { Aws_Access_Key_Id: "a", aws_config_file: "x", Path: "C:\\bin" },
    { platform: "win32", sealedDir },
  );
  assert.equal(env.Aws_Access_Key_Id, undefined);
  assert.equal(env.aws_config_file, undefined);
  assert.equal(env.AWS_CONFIG_FILE, join(sealedDir, "aws-config"));
  assert.equal(env.Path, "C:\\bin");
});

test("claude を Bedrock で動かすときは、claude に渡す環境だけ AWS の分を残す", () => {
  const source = {
    CLAUDE_CODE_USE_BEDROCK: "1",
    AWS_PROFILE: "bedrock",
    AWS_CONFIG_FILE: "/home/u/.aws/config",
    GOOGLE_APPLICATION_CREDENTIALS: "/k.json",
  };
  const claude = withoutCloudCredentials(source, { forClaude: true, platform: "linux", sealedDir });
  assert.equal(claude.AWS_PROFILE, "bedrock");
  assert.equal(claude.AWS_CONFIG_FILE, "/home/u/.aws/config");
  assert.equal(claude.AWS_EC2_METADATA_DISABLED, undefined);
  assert.equal(claude.GOOGLE_APPLICATION_CREDENTIALS, undefined);
  // claude 以外（検証ゲートのコマンド）には残さない
  const command = withoutCloudCredentials(source, { platform: "linux", sealedDir });
  assert.equal(command.AWS_PROFILE, undefined);
  assert.equal(command.AWS_CONFIG_FILE, join(sealedDir, "aws-config"));
});

test("スマホのストアへの提出と配布の認証情報も除き、Android の SDK などの置き場所は残す（M7 #235）", () => {
  const env = withoutCloudCredentials(
    {
      EXPO_TOKEN: "e",
      APP_STORE_CONNECT_API_KEY_PATH: "/k.p8",
      SUPPLY_JSON_KEY_DATA: "{}",
      MATCH_PASSWORD: "m",
      ANDROID_HOME: "/sdk",
      JAVA_HOME: "/jdk",
    },
    { platform: "linux", sealedDir },
  );
  for (const name of [
    "EXPO_TOKEN",
    "APP_STORE_CONNECT_API_KEY_PATH",
    "SUPPLY_JSON_KEY_DATA",
    "MATCH_PASSWORD",
  ])
    assert.equal(env[name], undefined, name);
  assert.equal(env.ANDROID_HOME, "/sdk");
  assert.equal(env.JAVA_HOME, "/jdk");
});

test("デスクトップの配布物の公開に使う認証情報と GitHub のトークンを除き、gh の設定をない場所に向け、署名の鍵は残す（#309）", () => {
  const env = withoutCloudCredentials(
    {
      GH_TOKEN: "g",
      GITHUB_TOKEN: "g",
      GH_ENTERPRISE_TOKEN: "g",
      GITLAB_TOKEN: "l",
      DO_SECRET_KEY: "d",
      SNAPCRAFT_STORE_CREDENTIALS: "s",
      APPLE_APP_SPECIFIC_PASSWORD: "a",
      APPLE_API_KEY: "/k.p8",
      GH_CONFIG_DIR: "/home/u/.config/gh",
      CSC_LINK: "/cert.p12",
      CSC_KEY_PASSWORD: "p",
      TAURI_SIGNING_PRIVATE_KEY: "t",
      APPLE_TEAM_ID: "TEAM",
    },
    { platform: "linux", sealedDir, forClaude: true },
  );
  for (const name of [
    "GH_TOKEN",
    "GITHUB_TOKEN",
    "GH_ENTERPRISE_TOKEN",
    "GITLAB_TOKEN",
    "DO_SECRET_KEY",
    "SNAPCRAFT_STORE_CREDENTIALS",
    "APPLE_APP_SPECIFIC_PASSWORD",
    "APPLE_API_KEY",
  ])
    assert.equal(env[name], undefined, name);
  assert.equal(env.GH_CONFIG_DIR, join(sealedDir, "gh"));
  assert.equal(env.CSC_LINK, "/cert.p12");
  assert.equal(env.CSC_KEY_PASSWORD, "p");
  assert.equal(env.TAURI_SIGNING_PRIVATE_KEY, "t");
  assert.equal(env.APPLE_TEAM_ID, "TEAM");
  // Windows では大文字小文字を問わない
  assert.equal(
    withoutCloudCredentials({ Github_Token: "g" }, { platform: "win32", sealedDir }).Github_Token,
    undefined,
  );
});
