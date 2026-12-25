import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { withheldTokensNote, withoutCloudCredentials } from "./cloud-env.ts";
import { executeCommand } from "./gate.ts";
import { spawnGit } from "./git.ts";
import { createOutputRedactor } from "./redact.ts";

const dir = mkdtempSync(join(tmpdir(), "okloom-git-env-"));
after(() => rmSync(dir, { recursive: true, force: true }));

const TOKEN = ["Zq7x", "K2mP", "9vLd", "R4tW", "b8Nc", "T3yH"].join("");
const BASIC = Buffer.from(`x-access-token:${TOKEN}`).toString("base64");
const HEADER = "http.https://git.example.test/.extraheader";

const config = (...entries: (readonly [string, string])[]): Record<string, string> => ({
  GIT_CONFIG_COUNT: String(entries.length),
  ...Object.fromEntries(
    entries.flatMap(([key, value], i) => [
      [`GIT_CONFIG_KEY_${i}`, key],
      [`GIT_CONFIG_VALUE_${i}`, value],
    ]),
  ),
});
const gitConfigOf = (env: NodeJS.ProcessEnv): Record<string, string | undefined> =>
  Object.fromEntries(Object.entries(env).filter(([name]) => name.startsWith("GIT_CONFIG_")));
const seal = (env: NodeJS.ProcessEnv) => withoutCloudCredentials(env, { platform: "linux" });

test("環境変数で渡された git の設定から、認証情報に当たる項目だけを除いて番号を詰め直す", () => {
  const plain: (readonly [string, string])[] = [
    ["safe.directory", "/work/app"],
    // 空の値は、前の設定を消す。security --fix の封じもこの形
    ["credential.helper", ""],
    [HEADER, ""],
    ["credential.interactive", "false"],
    ["url.git@example.test:.insteadOf", "https://example.test/"],
    ["url.ssh://git@example.test/.insteadOf", "https://example.test/"],
    ["remote.origin.pushurl", "okloom-no-push://"],
    ["http.proxy", "http://proxy.example.test:8080"],
    ["http.sslCertPasswordProtected", "true"],
    // 利用者の名前だけのものと、前の設定を消すもの
    ["url.https://git@github.com/.insteadOf", "git@github.com:"],
    ["credential.https://bot@git.example.test.helper", ""],
    ["remote.origin.url", "https://sample-user-0323@github.com/o/r.git"],
    ["http.proxy", "bot@proxy.example.test:8080"],
    ...[
      "my-company-release-bot-2",
      "svc-terraform-prod-eu-west-1",
      "contosoengineering2024",
      "renovate-acme-corp-2024-bot",
      "41898282+github-actions[bot]",
      "a-very-long-organization-name",
    ].map((name) => ["remote.up.url", `https://${name}@git.example.test/a.git`] as const),
    ["user.signingkey", `key::ssh-ed25519 ${TOKEN}`],
    ["user.email", "a@example.test"],
    ["gc.auto", "0"],
  ];
  const credentials: (readonly [string, string])[] = [
    [HEADER, `AUTHORIZATION: basic ${BASIC}`],
    ["http.extraHeader", `Authorization: Bearer ${TOKEN}`],
    ["credential.helper", "store"],
    ["credential.https://git.example.test.username", "bot"],
    ["core.askPass", "/opt/ask"],
    [`url.https://bot:${TOKEN}@git.example.test/.insteadOf`, "https://git.example.test/"],
    [`url.https://${TOKEN}@git.example.test/.insteadOf`, "https://git.example.test/"],
    ["remote.origin.url", `https://${TOKEN}@git.example.test/a.git`],
    ["http.proxy", `bot:${TOKEN}@proxy.example.test:8080`],
    ["github.token", TOKEN],
    ["remote.up.url", `https://${TOKEN.slice(0, 16)}@git.example.test/a.git`],
    ["remote.up.url", `https://ghp_${"aB3x".repeat(9)}@git.example.test/a.git`],
    ["include.path", "/run/secrets/git"],
    ["includeIf.gitdir:/work/.path", "/run/secrets/git"],
    ["service.apikey", TOKEN],
    ["service.accessKey", TOKEN],
    ["service.pat", TOKEN],
    [`credential.https://bot:${TOKEN}@git.example.test.helper`, ""],
    ["url.https://git.example.test/?private_token=short.insteadOf", "https://a.test/"],
    ["alias.up", `!curl -H 'PRIVATE-TOKEN: glpat-${TOKEN}' https://a.test`],
  ];
  const longest = Math.max(plain.length, credentials.length);
  const mixed = Array.from({ length: longest }, (_, i) => [credentials[i], plain[i]])
    .flat()
    .filter((entry) => entry !== undefined);
  assert.equal(mixed.length, plain.length + credentials.length);
  const sealed = seal({ PATH: "/bin", ...config(...mixed) });
  assert.deepEqual(gitConfigOf(sealed), config(...plain));
  // もう一度かけても変わらない
  assert.deepEqual(seal(sealed), sealed);
  assert.deepEqual(gitConfigOf(seal(config(...credentials))), {});
});

test("Windows では、git の設定の環境変数も名前の大文字小文字を問わない", () => {
  const env = {
    git_config_count: "2",
    Git_Config_Key_0: "core.askpass",
    git_config_value_0: "x",
    GIT_CONFIG_KEY_1: "gc.auto",
    GIT_CONFIG_VALUE_1: "0",
  };
  const sealed = withoutCloudCredentials(env, { platform: "win32" });
  assert.deepEqual(
    Object.fromEntries(Object.entries(sealed).filter(([name]) => /^git_config/i.test(name))),
    config(["gc.auto", "0"]),
  );
});

test("git の読めない組は渡さず、読める組は残す", () => {
  const { GIT_CONFIG_VALUE_0: _, ...broken } = config([HEADER, "x"], ["gc.auto", "0"]);
  assert.deepEqual(gitConfigOf(seal(broken)), config(["gc.auto", "0"]));
  assert.deepEqual(gitConfigOf(seal({ ...config(["gc.auto", "0"]), GIT_CONFIG_COUNT: "x" })), {});
  assert.deepEqual(gitConfigOf(seal({ ...config(["gc.auto", "0"]), GIT_CONFIG_COUNT: "" })), {});
  // 数の外にある組は、git が読まない
  assert.deepEqual(gitConfigOf(seal({ ...config([HEADER, TOKEN]), GIT_CONFIG_COUNT: "0" })), {});
});

test("git -c が子に渡す設定も、本物の git の書いた形から、認証情報に当たる項目だけを除く", () => {
  const shown = spawnGit([
    "-c",
    "safe.directory=/it's a!",
    "-c",
    `${HEADER}=AUTHORIZATION: basic ${BASIC}`,
    "-c",
    "core.bare",
    "-c",
    "alias.okloom-env=!printenv GIT_CONFIG_PARAMETERS",
    "okloom-env",
  ]);
  assert.equal(shown.status, 0, shown.stderr);
  assert.ok(shown.stdout.includes(BASIC), shown.stdout);
  const { GIT_CONFIG_PARAMETERS } = seal({ GIT_CONFIG_PARAMETERS: shown.stdout.trim() });
  assert.ok(GIT_CONFIG_PARAMETERS !== undefined);
  const read = spawnGit(["config", "--list", "--show-origin"], {
    env: { ...process.env, GIT_CONFIG_PARAMETERS },
  });
  assert.equal(read.status, 0, read.stderr);
  assert.match(read.stdout, /command line:\tsafe\.directory=\/it's a!\n/);
  assert.match(read.stdout, /command line:\tcore\.bare\n/);
  assert.ok(!read.stdout.includes(BASIC), read.stdout);

  // 古い git の形と、読めない形
  const old = `'gc.auto=0' '${HEADER}=Authorization: Bearer ${TOKEN}'`;
  assert.equal(seal({ GIT_CONFIG_PARAMETERS: old }).GIT_CONFIG_PARAMETERS, "'gc.auto=0'");
  assert.equal("GIT_CONFIG_PARAMETERS" in seal({ GIT_CONFIG_PARAMETERS: `${old} x` }), false);
});

test("パスワードを答えるプログラムを git に使わせず、SSH のエージェントは残す", () => {
  const sealed = seal({
    GIT_ASKPASS: "/opt/ask",
    VSCODE_GIT_IPC_HANDLE: "/run/x.sock",
    SSH_AUTH_SOCK: "/run/agent",
  });
  assert.equal(sealed.GIT_ASKPASS, "");
  assert.equal(sealed.GIT_TERMINAL_PROMPT, "0");
  assert.equal(sealed.VSCODE_GIT_IPC_HANDLE, undefined);
  assert.equal(sealed.SSH_AUTH_SOCK, "/run/agent");
});

test("コマンドは除いた後の設定で動き、出力に出た値は、番号を詰め直した後も伏せる", async () => {
  const env = {
    ...process.env,
    ...config([HEADER, `AUTHORIZATION: basic ${BASIC}`], ["okloom.probe", "plain-value"]),
  };
  const log = join(dir, "command.log");
  const exit = await executeCommand(
    `git config --list && echo ${BASIC} ${TOKEN}`,
    dir,
    env,
    60_000,
    log,
    null,
  );
  assert.equal(exit.exitCode, 0, exit.outputTail);
  assert.match(exit.outputTail, /okloom\.probe=plain-value/);
  assert.doesNotMatch(exit.outputTail, /extraheader/i);
  assert.match(exit.outputTail, /\[REDACTED:GIT_CONFIG\] \[REDACTED:GIT_CONFIG\]/);
  for (const text of [exit.outputTail, readFileSync(log, "utf8")]) {
    assert.ok(!text.includes(TOKEN) && !text.includes(BASIC), text);
  }
});

test("git の認証情報の値は、どの渡し方でも伏せ、助けの名前などのふつうの語は伏せない", () => {
  const redact = createOutputRedactor(
    config(
      ["credential.helper", `!f() { echo password=${TOKEN}; }; f`],
      ["credential.helper", "osxkeychain"],
      ["http.extraheader", "X-Trace: on"],
      ["http.extraheader", "X-Env: production"],
    ),
    { GIT_CONFIG_PARAMETERS: `'url.https://bot:${TOKEN}b%21@h.test/.insteadof'='https://h.test/'` },
  );
  assert.equal(redact(`<${TOKEN}>`), "<[REDACTED:GIT_CONFIG]>");
  assert.equal(redact(`<${TOKEN}b!>`), "<[REDACTED:GIT_CONFIG]>");
  assert.equal(redact("osxkeychain on production"), "osxkeychain on production");
});

test("setup が落ちたときの案内に、git の認証情報を渡していないことを値なしで足す", () => {
  const env = config([HEADER, `AUTHORIZATION: basic ${BASIC}`]);
  assert.match(withheldTokensNote(env) ?? "", /git の設定のうち、認証情報に当たるもの/);
  // git が使わない組では案内せず、読めずに全部除いたときは案内する
  assert.equal(withheldTokensNote({ ...env, GIT_CONFIG_COUNT: "0" }), null);
  assert.ok(withheldTokensNote({ ...config(["gc.auto", "0"]), GIT_CONFIG_COUNT: "x" }));
  assert.ok(withheldTokensNote({ GIT_CONFIG_PARAMETERS: "'gc.auto=0' x" }));
  const both = withheldTokensNote({ ...env, NPM_TOKEN: "secret" }) ?? "";
  assert.match(both, /SSH のエージェント/);
  assert.match(both, /OKLOOM_READ_NPM_TOKEN[\s\S]*git の設定のうち/);
  assert.ok(!both.includes(BASIC));
  assert.equal(withheldTokensNote(config(["safe.directory", "*"])), null);
});

test("値の置き方が違っても、git の認証情報の値を伏せる", () => {
  const cases: readonly (readonly [string, string])[] = [
    [`url.https://${TOKEN}:x-oauth-basic@h.test/.insteadOf`, "https://h.test/"],
    [`url.https://${TOKEN}:@h.test/.insteadOf`, "https://h.test/"],
    [HEADER, `Authorization: Basic ${Buffer.from(`${TOKEN}:`).toString("base64")}`],
    [HEADER, `Cookie: session=${TOKEN}; theme=dark-mode`],
    ["credential.helper", `!f() { echo password="${TOKEN}"; }; f`],
    ["credential.helper", `!printf 'username=x\\npassword=${TOKEN}\\n'`],
    ["credential.helper", `!printf 'password=%s' ${TOKEN}`],
    ["credential.https://h.test.username", TOKEN],
    ["remote.up.url", `https://${TOKEN.slice(0, 16)}@h.test/a.git`],
    ["remote.origin.url", `https://h.test/a?access_token=${TOKEN}`],
  ];
  for (const [key, value] of cases) {
    const redact = createOutputRedactor(config([key, value]));
    assert.ok(!redact(`x ${TOKEN} x`).includes(TOKEN.slice(0, 16)), `${key}=${value}`);
    assert.equal(redact("theme=dark-mode username=x"), "theme=dark-mode username=x");
  }
  // 読めない形で丸ごと除いた値
  const broken = `'gc.auto=0' x '${HEADER}'='Authorization: Bearer ${TOKEN}'`;
  assert.ok(!createOutputRedactor({ GIT_CONFIG_PARAMETERS: broken })(TOKEN).includes(TOKEN));
});

test("URL の利用者の名前は伏せず、リンクを読めるままにする", () => {
  const link =
    "https://github.com/sample-user-0323/app/pull/1 production staging-1 my-company-release-bot-2 $GITHUB_TOKEN";
  const redact = createOutputRedactor(
    config(
      ["url.https://sample-user-0323@github.com/.insteadOf", "https://github.com/"],
      ["remote.origin.url", "https://sample-user-0323@github.com/sample-user-0323/app"],
      ["http.extraheader", "X-Env: staging-1"],
      ["remote.up.url", "https://my-company-release-bot-2@git.example.test/a.git"],
      ["credential.helper", '!f() { echo "password=$GITHUB_TOKEN"; }; f'],
      ["credential.helper", '!f() { echo "password=${GITHUB_TOKEN}"; }; f'],
    ),
  );
  assert.equal(redact(link), link);
});
