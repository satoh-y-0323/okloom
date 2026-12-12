import assert from "node:assert/strict";
import { test } from "node:test";
import { formatSecurityDeprecation, parseSecurityDeprecation } from "./deprecation.ts";

const advisory = "https://github.com/satoh-y-0323/okloom/security/advisories/GHSA-2c8m-9qx4-wh3f";

test("組み立てた文から ID・直した版・URL を読み戻せる", () => {
  const input = { id: "GHSA-2c8m-9qx4-wh3f", fixed: "0.1.3", advisory };
  const message = formatSecurityDeprecation(input);
  assert.deepEqual(parseSecurityDeprecation(message), input);
  assert.deepEqual(parseSecurityDeprecation(`  ${message}\n`), input);
});

test("形の違う文は読み取らない", () => {
  const message = formatSecurityDeprecation({
    id: "GHSA-2c8m-9qx4-wh3f",
    fixed: "0.1.3",
    advisory,
  });
  assert.equal(parseSecurityDeprecation("Use okloom 0.2.0 instead"), null);
  assert.equal(parseSecurityDeprecation(message.replace("0.1.3", "0.1")), null);
  assert.equal(
    parseSecurityDeprecation(message.replace(advisory, "https://example.com/advisory")),
    null,
  );
  // URL の ID と文の ID が違う
  assert.equal(
    parseSecurityDeprecation(
      formatSecurityDeprecation({ id: "GHSA-2c8m-9qx4-wh3g", fixed: "0.1.3", advisory }),
    ),
    null,
  );
});
