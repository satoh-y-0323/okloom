import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import {
  aliasNotice,
  baselineKeysNote,
  CLOUD_CREDENTIAL_ENV,
  readTokensOf,
  sourceCommandEnv,
  withheldKeysNote,
  withoutCloudCredentials,
} from "./cloud-env.ts";
import { readTokenRedactor, TEST_KEYS_ENV } from "./config.ts";
import { isClaudeAuthOnly, LLM_KEY_NAMES, testKeysOf, withoutLlmKeys } from "./llm-keys.ts";
import { createRedactor, isSecretEnvName } from "./redact.ts";

const linux = { platform: "linux" } as const;

/** 印と、値に secret を含む環境変数だけを取り出す */
const keysIn = (env: NodeJS.ProcessEnv): NodeJS.ProcessEnv =>
  Object.fromEntries(
    Object.entries(env).filter(
      ([name, value]) => name === TEST_KEYS_ENV || value?.includes("secret"),
    ),
  );

test("一覧の名前は重ならず、ほかの決まりが扱う名前を含まず、どれも値を伏せる", () => {
  assert.equal(new Set(LLM_KEY_NAMES).size, LLM_KEY_NAMES.length);
  const all = Object.fromEntries(LLM_KEY_NAMES.map((name) => [name, "x"]));
  assert.deepEqual(readTokensOf(all, "linux").withheld, []);
  for (const name of LLM_KEY_NAMES) {
    assert.match(name, /^[A-Z0-9][A-Z0-9_]*$/);
    assert.equal(CLOUD_CREDENTIAL_ENV[name], undefined, name);
    assert.ok(isSecretEnvName(name), name);
    assert.ok(isSecretEnvName(`OKLOOM_TEST_${name}`), name);
  }
  assert.equal(isSecretEnvName(TEST_KEYS_ENV), false);
  // 出典と取得日のない名前を足さない
  const data = JSON.parse(readFileSync(new URL("./llm-keys.json", import.meta.url), "utf8"));
  for (const source of [...data.claude.sources, ...data.keys, ...data.endpoints.sources]) {
    assert.match(source.url, /^https:\/\//);
    assert.match(source.retrievedAt, /^\d{4}-\d{2}-\d{2}$/);
  }
});

test("鍵はプロジェクトのコマンドに渡さず、別名の値だけを元の名前で渡す。もう一度当てても残る", () => {
  const all = Object.fromEntries(LLM_KEY_NAMES.map((name) => [name, "own-secret"]));
  assert.deepEqual(keysIn(withoutCloudCredentials(all, linux)), {});
  const source = {
    ...all,
    OKLOOM_TEST_OPENAI_API_KEY: "test-secret",
    OKLOOM_TEST_ANTHROPIC_API_KEY: "test-secret-2",
    OKLOOM_TEST_GEMINI_API_KEY: "",
  };
  const command = withoutCloudCredentials(source, linux);
  assert.deepEqual(keysIn(command), {
    OPENAI_API_KEY: "test-secret",
    ANTHROPIC_API_KEY: "test-secret-2",
    [TEST_KEYS_ENV]: "ANTHROPIC_API_KEY,OPENAI_API_KEY",
  });
  assert.deepEqual(withoutCloudCredentials(command, linux), command);
  assert.equal(
    readTokenRedactor(command)?.("a test-secret b test-secret-2"),
    "a [REDACTED:OPENAI_API_KEY] b [REDACTED:ANTHROPIC_API_KEY]",
  );
  // 現在の動作の記録とランナーの git には、置いた鍵も、前に渡した鍵も渡さない
  for (const env of [source, command])
    assert.deepEqual(keysIn(withoutCloudCredentials(env, { ...linux, testKeys: false })), {});
  // どの OS でも大文字小文字を問わず、別名に書かれたままの名前で、1 つだけ渡す
  const lower = { openai_api_key: "own-secret", Gemini_Api_Key: "own-secret" };
  assert.deepEqual(keysIn(withoutLlmKeys(lower)), {});
  const mixed = withoutLlmKeys({
    ...lower,
    OPENAI_API_KEY: "own-secret",
    okloom_test_openai_api_key: "test-secret",
  });
  const passed = { openai_api_key: "test-secret", [TEST_KEYS_ENV]: "openai_api_key" };
  assert.deepEqual(keysIn(mixed), passed);
  assert.deepEqual(keysIn(withoutLlmKeys(mixed)), passed);
  assert.deepEqual(testKeysOf({ ...lower, okloom_test_openai_api_key: "test-secret" }), {
    passed: ["OPENAI_API_KEY"],
    withheld: ["GEMINI_API_KEY"],
  });
});

test("claude には認証に要る鍵だけを渡し、別名の値は作業役にだけ渡す。認証に使う名前は別名のまま渡す", () => {
  const source = {
    ANTHROPIC_API_KEY: "own-secret",
    CLAUDE_CODE_OAUTH_REFRESH_TOKEN: "own-secret",
    ANTHROPIC_FOUNDRY_API_KEY: "own-secret",
    OPENAI_API_KEY: "own-secret",
    OKLOOM_TEST_OPENAI_API_KEY: "test-secret",
    OKLOOM_TEST_ANTHROPIC_API_KEY: "test-secret-2",
  };
  const others = withoutCloudCredentials(source, { ...linux, forClaude: true });
  assert.deepEqual(keysIn(others), { ANTHROPIC_API_KEY: "own-secret" });
  const worker = withoutCloudCredentials(source, { ...linux, forClaude: true, testKeys: true });
  assert.deepEqual(keysIn(worker), {
    ANTHROPIC_API_KEY: "own-secret",
    OPENAI_API_KEY: "test-secret",
    OKLOOM_TEST_ANTHROPIC_API_KEY: "test-secret-2",
    [TEST_KEYS_ENV]: "OKLOOM_TEST_ANTHROPIC_API_KEY,OPENAI_API_KEY",
  });
  assert.doesNotMatch(
    readTokenRedactor(worker)?.("test-secret test-secret-2") ?? "secret",
    /secret/,
  );
  // 作業役の中の Stop hook が check に渡すものは、検証ゲートと同じ
  assert.deepEqual(keysIn(withoutLlmKeys(worker)), keysIn(withoutLlmKeys(source)));
  // 提供元を選んだときだけ、その鍵を残す
  for (const [on, kept] of [
    ["1", "own-secret"],
    ["0", undefined],
  ] as const) {
    const env = withoutCloudCredentials(
      { ...source, CLAUDE_CODE_USE_FOUNDRY: on },
      { ...linux, forClaude: true },
    );
    assert.equal(env.ANTHROPIC_FOUNDRY_API_KEY, kept, on);
  }
});

test("接続先の URL は残し、プロジェクトのコマンドには利用者名とパスワードを除いて渡す", () => {
  const source = {
    ANTHROPIC_BASE_URL: "https://user:pa%40ss@gw.example.test/v1?x=a@b",
    OPENAI_BASE_URL: "http://127.0.0.1:8080/v1/@me",
    OPENAI_API_BASE: "https://user:pass@gw.example.test/v1",
    OLLAMA_HOST: "user:pass@host.example.test:11434",
    HTTPS_PROXY: "http://user:pass@proxy.example.test:3128",
  };
  const command = withoutCloudCredentials(source, linux);
  assert.equal(command.ANTHROPIC_BASE_URL, "https://gw.example.test/v1?x=a@b");
  assert.equal(command.OPENAI_BASE_URL, source.OPENAI_BASE_URL);
  assert.equal(command.OPENAI_API_BASE, "https://gw.example.test/v1");
  assert.equal(command.OLLAMA_HOST, "host.example.test:11434");
  // LLM の接続先ではないもの（プロキシ）は変えない
  assert.equal(command.HTTPS_PROXY, source.HTTPS_PROXY);
  for (const [url, expected] of [
    ["https://user:pa/ss@gw.example.test/v1", "https://gw.example.test/v1"],
    ["//user:pass@gw.example.test/", "//gw.example.test/"],
    ["user:pa/ss@gw.example.test:443", "gw.example.test:443"],
    // ポート番号のある、名前だけのホスト（コンテナなど）の URL は変えない
    ["http://ollama:8080/v1/@me", "http://ollama:8080/v1/@me"],
    ["http://[::1]:8080/@me", "http://[::1]:8080/@me"],
    ["gw.example.test:8080/@me", "gw.example.test:8080/@me"],
    ["https://gw.example.test/v1?x=a@b", "https://gw.example.test/v1?x=a@b"],
  ])
    assert.equal(withoutLlmKeys({ OPENAI_BASE_URL: url }).OPENAI_BASE_URL, expected);
  const claude = withoutCloudCredentials(source, { ...linux, forClaude: true });
  assert.equal(claude.ANTHROPIC_BASE_URL, source.ANTHROPIC_BASE_URL);
  assert.doesNotMatch(createRedactor({})(`url=${source.ANTHROPIC_BASE_URL}`), /pa%40ss/);
});

test("調査キットの情報源には鍵を渡さず、credentials に書いた名前だけを渡す", () => {
  const source = {
    PATH: "/bin",
    OPENAI_API_KEY: "own-secret",
    ANTHROPIC_API_KEY: "own-secret",
    OKLOOM_TEST_OPENAI_API_KEY: "test-secret",
    OKLOOM_TEST_GITHUB_TOKEN: "test-secret",
    OKLOOM_TEST_LOG_TOKEN: "log-secret",
    OKLOOM_READ_NPM_TOKEN: "read-secret",
    AWS_PROFILE: "logs",
  };
  assert.deepEqual(sourceCommandEnv(source, ["OPENAI_API_KEY", "OKLOOM_TEST_LOG_TOKEN"], "linux"), {
    PATH: "/bin",
    OPENAI_API_KEY: "own-secret",
    OKLOOM_TEST_LOG_TOKEN: "log-secret",
    AWS_PROFILE: "logs",
  });
});

test("鍵の別名の使われ方は名前だけで示し、渡さなかった名前が多ければ件数にまとめる", () => {
  const source = {
    OPENAI_API_KEY: "own-secret",
    GEMINI_API_KEY: "own-secret",
    GROQ_API_KEY: "",
    OKLOOM_TEST_OPENAI_API_KEY: "test-secret",
    OKLOOM_TEST_GITHUB_TOKEN: "test-secret",
    OKLOOM_TEST_CACHE: "dir",
  };
  assert.deepEqual(testKeysOf(source), {
    passed: ["OPENAI_API_KEY"],
    withheld: ["GEMINI_API_KEY"],
  });
  const notice = aliasNotice(source);
  assert.match(notice, /検証のコマンドに渡します: OPENAI_API_KEY（/);
  // 鍵らしくない名前（利用者の別の設定）は、別名とみなさず、そのまま残す
  assert.match(notice, /使いません: OKLOOM_TEST_GITHUB_TOKEN\n/);
  const env = withoutCloudCredentials(source, linux);
  assert.equal(env.OKLOOM_TEST_GITHUB_TOKEN, undefined);
  assert.equal(env.OKLOOM_TEST_CACHE, "dir");

  const note = withheldKeysNote(source) ?? "";
  assert.match(note, /^環境変数 GEMINI_API_KEY は、.*例: OKLOOM_TEST_GEMINI_API_KEY）/);
  const baseline = baselineKeysNote(source) ?? "";
  assert.match(baseline, /（GEMINI_API_KEY・OPENAI_API_KEY）を、.*置いても渡しません/);
  assert.doesNotMatch(notice + note + baseline, /secret/);
  assert.equal(withheldKeysNote({ PATH: "/bin" }), null);
  assert.equal(baselineKeysNote({ PATH: "/bin" }), null);

  // claude の認証にだけ使う名前は、記録には残し、案内には出さない
  const auth = { CLAUDE_CODE_OAUTH_TOKEN: "own-secret", ANTHROPIC_CUSTOM_HEADERS: "own-secret" };
  assert.deepEqual(testKeysOf(auth).withheld, Object.keys(auth).sort());
  assert.equal(withheldKeysNote(auth), null);
  assert.equal(baselineKeysNote(auth), null);

  const many = Object.fromEntries(
    LLM_KEY_NAMES.filter((name) => !isClaudeAuthOnly(name))
      .slice(0, 12)
      .map((name) => [name, "own-secret"]),
  );
  assert.match(withheldKeysNote(many) ?? "", / ほか 7 件 は、/);
});

test("別名で渡した鍵は、短くても、符号化した形でも伏せる", () => {
  const command = withoutCloudCredentials({ OKLOOM_TEST_OPENAI_API_KEY: "k9/+" }, linux);
  const long = withoutCloudCredentials({ OKLOOM_TEST_OPENAI_API_KEY: "ab/cd+ef=gh/12" }, linux);
  for (const make of [createRedactor, readTokenRedactor]) {
    assert.doesNotMatch(make(command)?.("a k9/+ b") ?? "k9", /k9/, make.name);
    const text = `url=${encodeURIComponent("ab/cd+ef=gh/12")} b64=${Buffer.from("x:ab/cd+ef=gh/12").toString("base64")}`;
    const out = make(long)?.(text) ?? text;
    assert.doesNotMatch(out, /ab%2Fcd|YWIvY2|FiL2Nk|hYi9jZ/, `${make.name}: ${out}`);
  }
  // 封じる前の環境でも、別名の短い値を伏せる
  assert.equal(
    createRedactor({ OKLOOM_TEST_OPENAI_API_KEY: "k9/+" })("k9/+").includes("k9"),
    false,
  );
});
