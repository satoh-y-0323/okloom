/**
 * スタックパックのない言語の、いくつもの部品のあるプロジェクトを、まとめて確かめる 1 つの単位として `okloom run --local` まで
 * 通す E2E（docs/decisions.md「#409」）。設定の案に証拠の場所と E2E のテストの置き場所の両方が入る場合で、`run` まで通す。ほかの場面は any-language.e2e.test.ts
 */
import { test } from "node:test";
import { flow, ZZ } from "./testing/any-language-e2e-fixture.ts";

test("パックのない言語：いくつもの部品を、まとめて確かめる 1 つの単位として扱い、できた設定で okloom run まで進める", () => {
  flow({
    name: "parts",
    files: {
      ".gitignore": "out-zz/\nzz-wrapper\nzz-native/\nresults/\n.okloom/inbox/\n.okloom/outbox/\n",
      "tools/zz.mjs": ZZ,
      "go.work": "",
      "parts/app/go.mod": "",
      "parts/app/greeting.zz": "hello\n",
      "parts/app/e2e.zz": "e2e\n",
      "parts/core/go.mod": "",
      Makefile: "test:\n\tnode tools/zz.mjs test parts/app\n",
    },
    commands: [
      { command: "make test", stage: "skip" },
      { command: "node tools/zz.mjs fetch", stage: "setup" },
      { command: "node tools/zz.mjs test parts/app", stage: "check" },
      { command: "node tools/zz.mjs e2e parts/app", stage: "e2e" },
    ],
    shows: [/make test/],
    hides: [/プロジェクト parts/],
    projects: ["."],
    draft: {
      setup: ["node tools/zz.mjs fetch"],
      check: { commands: ["node tools/zz.mjs test parts/app"] },
      e2e: {
        commands: ["node tools/zz.mjs e2e parts/app"],
        evidence: ["parts/app/results/"],
        tests: ["parts/app/e2e.zz"],
      },
    },
    protects: ["go.work", "parts/app/go.mod", "parts/app/e2e.zz", "parts/core/go.mod"],
    change: ["parts/app/greeting.zz", "hi\n"],
  });
});
