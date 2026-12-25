import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import {
  readTokensNotice,
  readTokensOf,
  withheldTokensNote,
  withoutCloudCredentials,
  withoutReadAliases,
} from "./cloud-env.ts";
import { READ_TOKENS_ENV, readTokenRedactor } from "./config.ts";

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
    GLAB_CONFIG_DIR: join("sealed", "glab"),
    KUBECONFIG: join(sealedDir, "kube-config"),
    HELM_REGISTRY_CONFIG: join(sealedDir, "helm-registry.json"),
    ARGOCD_CONFIG_DIR: join(sealedDir, "argocd"),
    FLY_CONFIG_DIR: join(sealedDir, "fly"),
    AWS_EC2_METADATA_DISABLED: "true",
    NO_GCE_CHECK: "True",
    GIT_ASKPASS: "",
    GIT_TERMINAL_PROMPT: "0",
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

/** 別名を置いても渡さないもの：前から除くもの・公開だけに使うもの・ホスティング・クラスターの権限・OIDC */
const NEVER_PASSED = [
  "GITHUB_TOKEN",
  "GH_TOKEN",
  "GITLAB_TOKEN",
  "AWS_SECRET_ACCESS_KEY",
  "CLOUDFLARE_API_TOKEN",
  "TWINE_PASSWORD",
  "UV_PUBLISH_TOKEN",
  "PDM_PUBLISH_PASSWORD",
  "POETRY_PYPI_TOKEN_PYPI",
  "GEM_HOST_API_KEY",
  "GEM_HOST_OTP_CODE",
  "GRADLE_PUBLISH_KEY",
  "GRADLE_PUBLISH_SECRET",
  "HEX_OTP",
  "NPM_CONFIG_OTP",
  "HATCH_INDEX_AUTH",
  "FLIT_PASSWORD",
  "COCOAPODS_TRUNK_TOKEN",
  "DOCKER_AUTH_CONFIG",
  "HEROKU_API_KEY",
  "VERCEL_TOKEN",
  "NETLIFY_AUTH_TOKEN",
  "FLY_API_TOKEN",
  "FLY_ACCESS_TOKEN",
  "RAILWAY_TOKEN",
  "RAILWAY_API_TOKEN",
  "DIGITALOCEAN_ACCESS_TOKEN",
  "SUPABASE_ACCESS_TOKEN",
  "SUPABASE_DB_PASSWORD",
  "ARGOCD_AUTH_TOKEN",
  "HELM_KUBETOKEN",
  "ANSIBLE_VAULT_PASSWORD_FILE",
  "ANSIBLE_BECOME_PASSWORD_FILE",
  "ANSIBLE_CONNECTION_PASSWORD_FILE",
  "KUBERNETES_SERVICE_HOST",
  "KUBERNETES_SERVICE_PORT",
  "ACTIONS_ID_TOKEN_REQUEST_TOKEN",
  "ACTIONS_ID_TOKEN_REQUEST_URL",
];

/** 読み取り専用の別名が効くもの */
const READABLE = [
  "NPM_TOKEN",
  "NODE_AUTH_TOKEN",
  "NPM_CONFIG_TOKEN",
  "npm_config_//registry.example.com/:_authToken",
  "NPM_CONFIG__AUTH",
  "npm_config__authToken",
  "npm_config__password",
  "pnpm_config__auth",
  "PNPM_CONFIG_//registry.example.com/:_authToken",
  "YARN__AUTHTOKEN",
  "BUN_CONFIG_TOKEN",
  "ORG_GRADLE_PROJECT_mavenPassword",
  "YARN_NPM_AUTH_TOKEN",
  "YARN_NPM_AUTH_IDENT",
  "CARGO_REGISTRY_TOKEN",
  "CARGO_REGISTRIES_PRIVATE_TOKEN",
  "POETRY_HTTP_BASIC_PRIVATE_PASSWORD",
  "HEX_API_KEY",
];

test("配置と公開の道具のトークンを除き、ログインの場所をない場所に向け、読むだけの設定は残す（#418）", () => {
  const source: NodeJS.ProcessEnv = {
    KUBECONFIG: "/home/u/.kube/config",
    UV_INDEX_PRIVATE_PASSWORD: "read",
    BUNDLE_GEMS__EXAMPLE__COM: "read",
    CARGO_REGISTRIES_PRIVATE_INDEX: "sparse+https://example.com/",
    KUBERNETES_SERVICE_NAME: "app",
  };
  for (const name of [...NEVER_PASSED, ...READABLE]) source[name] = `value-of-${name}`;
  for (const forClaude of [false, true]) {
    const env = withoutCloudCredentials(source, { platform: "linux", sealedDir, forClaude });
    for (const name of NEVER_PASSED) assert.equal(env[name], undefined, name);
    // 変数がないと落ちる設定（.npmrc の ${NPM_TOKEN}）のために、この 2 つだけは空で残す
    for (const name of READABLE)
      assert.equal(
        env[name],
        ["NPM_TOKEN", "NODE_AUTH_TOKEN"].includes(name) ? "" : undefined,
        name,
      );
    assert.equal(env.KUBECONFIG, join(sealedDir, "kube-config"));
    assert.equal(env.UV_INDEX_PRIVATE_PASSWORD, "read");
    assert.equal(env.BUNDLE_GEMS__EXAMPLE__COM, "read");
    assert.equal(env.CARGO_REGISTRIES_PRIVATE_INDEX, "sparse+https://example.com/");
    assert.equal(env.KUBERNETES_SERVICE_NAME, "app");
    assert.equal(env[READ_TOKENS_ENV], undefined);
  }
  // 置いていない変数は足さない
  assert.equal("NPM_TOKEN" in withoutCloudCredentials({}, { platform: "linux", sealedDir }), false);
});

test("読み取り専用の別名は、レジストリの名前にだけ写し、別名そのものは渡さない（#418）", () => {
  const source: NodeJS.ProcessEnv = { NPM_TOKEN: "publish-token" };
  for (const name of [...NEVER_PASSED, ...READABLE]) source[`OKLOOM_READ_${name}`] = `read-${name}`;
  const env = withoutCloudCredentials(source, { platform: "linux", sealedDir, forClaude: true });
  for (const name of READABLE) assert.equal(env[name], `read-${name}`, name);
  for (const name of NEVER_PASSED) assert.equal(env[name], undefined, name);
  assert.deepEqual(
    Object.keys(env).filter((name) => name.startsWith("OKLOOM_READ_")),
    [],
  );
  assert.ok(!Object.values(env).includes("publish-token"));
  assert.equal(env[READ_TOKENS_ENV], [...READABLE].sort().join(","));
  // 中で動く Okloom がもう一度封じても、写した値は残る
  assert.deepEqual(withoutCloudCredentials(env, { platform: "linux", sealedDir }), env);
  // 依存を取らないコマンドには渡さない
  const none = withoutCloudCredentials(source, { platform: "linux", sealedDir, readTokens: false });
  assert.ok(!Object.values(none).some((value) => value?.startsWith("read-")));
  assert.equal(none[READ_TOKENS_ENV], undefined);
  // 封じをかけないコマンドにも別名は見せない
  assert.deepEqual(withoutReadAliases({ PATH: "/bin", OKLOOM_READ_NPM_TOKEN: "x" }, "linux"), {
    PATH: "/bin",
  });
  // Windows では大文字小文字を問わず、同じ名前を 2 つにしない
  const windows = withoutCloudCredentials(
    { npm_token: "publish-token", okloom_read_NPM_TOKEN: "read" },
    { platform: "win32", sealedDir },
  );
  assert.equal(windows.NPM_TOKEN, "read");
  assert.equal(windows.npm_token, undefined);
});

test("レジストリの認証の環境変数は、大文字小文字の書き方に関係なく、どの OS でも除く（#460）", () => {
  const names = [
    ...["npm_config__auth", "npm_config__authToken", "npm_config__password", "npm_config_otp"],
    ...["npm_config_//r.example.com/:_authToken", "pnpm_config__auth", "yarn__authtoken"],
  ];
  const source: NodeJS.ProcessEnv = {
    npm_config_registry: "https://r.example.com/",
    ORG_GRADLE_PROJECT_version: "1.0",
  };
  for (const name of names)
    for (const written of [name, name.toLowerCase(), name.toUpperCase()]) source[written] = "x";
  for (const platform of ["linux", "darwin", "win32"] as const) {
    const env = withoutCloudCredentials(source, { platform, sealedDir });
    assert.ok(!Object.values(env).includes("x"), platform);
    assert.equal(env.npm_config_registry, "https://r.example.com/");
    assert.equal(env.ORG_GRADLE_PROJECT_version, "1.0");
  }
  // 別名と元の名前の書き方が違っても、読み取り専用の値だけが届く
  const read = withoutCloudCredentials(
    { NPM_CONFIG__AUTH: "publish", OKLOOM_READ_npm_config__auth: "read" },
    { platform: "linux", sealedDir },
  );
  assert.equal(read.npm_config__auth, "read");
  assert.equal(read.NPM_CONFIG__AUTH, undefined);
});

test("別名の使われ方は名前だけで示し、値は伏せる（#418）", () => {
  const source = {
    NPM_TOKEN: "secret-publish",
    CARGO_REGISTRY_TOKEN: "secret-publish",
    TWINE_PASSWORD: "secret-publish",
    GITHUB_TOKEN: "secret-publish",
    HEX_API_KEY: "",
    OKLOOM_READ_CARGO_REGISTRY_TOKEN: "secret-read",
    OKLOOM_READ_GITHUB_TOKEN: "secret-read",
  };
  assert.deepEqual(readTokensOf(source, "linux"), {
    passed: ["CARGO_REGISTRY_TOKEN"],
    withheld: ["NPM_TOKEN"],
    ignored: ["OKLOOM_READ_GITHUB_TOKEN"],
  });
  const notice = readTokensNotice(source);
  assert.match(notice, /渡します: CARGO_REGISTRY_TOKEN（/);
  assert.match(notice, /使いません: OKLOOM_READ_GITHUB_TOKEN/);
  const note = withheldTokensNote(source) ?? "";
  assert.match(note, /NPM_TOKEN .*OKLOOM_READ_NPM_TOKEN に置いて/);
  assert.doesNotMatch(notice + note, /secret-/);
  // 環境になければ、何も言わない
  assert.equal(readTokensNotice({ PATH: "/bin" }), "");
  assert.equal(withheldTokensNote({ PATH: "/bin", GITHUB_TOKEN: "g" }), null);

  const redact = readTokenRedactor(withoutCloudCredentials(source, { platform: "linux" }));
  assert.equal(redact?.("token=secret-read end"), "token=[REDACTED:CARGO_REGISTRY_TOKEN] end");
  assert.equal(readTokenRedactor(withoutCloudCredentials({ NPM_TOKEN: "secret-publish" })), null);
});

test("GitLab のログインも除き、glab の設定をない場所に向ける。CI のジョブのトークンは読み取りの別名のときだけ渡す（#440）", () => {
  const names = ["GITLAB_TOKEN", "GITLAB_ACCESS_TOKEN", "OAUTH_TOKEN", "GLAB_ENABLE_CI_AUTOLOGIN"];
  const env = {
    ...Object.fromEntries(names.map((name) => [name, "x"])),
    CI_JOB_TOKEN: "job",
    GLAB_CONFIG_DIR: "/somewhere/glab",
    GITLAB_HOST: "gitlab.example.test",
  };
  const sealed = withoutCloudCredentials(env, { platform: "linux", sealedDir: "/none" });
  for (const name of [...names, "CI_JOB_TOKEN"]) assert.equal(sealed[name], undefined, name);
  assert.equal(sealed.GLAB_CONFIG_DIR?.replaceAll("\\", "/"), "/none/glab");
  assert.equal(sealed.GITLAB_HOST, "gitlab.example.test");
  const passed = withoutCloudCredentials(
    { ...env, OKLOOM_READ_CI_JOB_TOKEN: "read-only" },
    { platform: "linux" },
  );
  assert.equal(passed.CI_JOB_TOKEN, "read-only");
});
