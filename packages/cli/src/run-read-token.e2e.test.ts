/**
 * 公開にも使えるレジストリのトークンを、別名（`OKLOOM_READ_<名前>`）を置かずに渡さず、置き方を案内することを `okloom run` で
 * 確かめる（docs/decisions.md「#418」）。別名で置いたときの渡し方と伏せ方は run-test-key.e2e.test.ts。
 * 共通の準備は testing/run-e2e-fixture.ts、確かめの部品は testing/secret-e2e.ts にある。
 */
import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import { runsDirOf } from "./records.ts";
import { issueOf, runsOf, scenario, user } from "./testing/run-e2e-fixture.ts";
import { assertNotLeaked } from "./testing/secret-e2e.ts";

const PUBLISH_TOKEN = "fake-publish-0123456789abcdef";

test("別名を置かずに setup が落ちたら、渡さなかった名前と別名の置き方を案内し、作業役を起動しない", () => {
  const s = scenario(
    "read-token-withheld",
    [issueOf(419, "value を ok にする", ["okloom", "example:read-token"])],
    [],
    {},
    "read-token",
    { NPM_TOKEN: PUBLISH_TOKEN },
  );
  const result = s.run("--no-merge");
  assert.notEqual(result.status, 0, result.detail);
  assert.match(result.stderr, /NPM_TOKEN .*OKLOOM_READ_NPM_TOKEN に置いて/, result.detail);
  const run = runsOf(419)[0]?.run;
  assert.ok(run, result.detail);
  assert.match(run.environmentFailure?.reason ?? "", /OKLOOM_READ_NPM_TOKEN/, result.detail);
  assert.equal(run.readTokens, undefined, result.detail);
  assert.deepEqual(run.attempts, [], result.detail);
  const dir = join(runsDirOf(user), run.runId);
  assertNotLeaked([PUBLISH_TOKEN], { dir, state: s.state(), result });
  assert.deepEqual(s.calls(), [], result.detail);
});
