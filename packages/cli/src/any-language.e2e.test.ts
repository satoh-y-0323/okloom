/**
 * スタックパックのない言語のプロジェクトで、`okloom init` から `okloom run --local` までが通ることの E2E（docs/decisions.md
 * 「#409」）。言語は架空のもので、道具は Node で書いた `tools/zz.mjs`。CI の定義があるものと、CI がなく人が書くもの。
 * いくつもの部品をまとめるものは any-language-parts.e2e.test.ts、本物の道具は any-language.samples.e2e.test.ts
 */
import { test } from "node:test";
import { ci, flow, ZZ } from "./testing/any-language-e2e-fixture.ts";

test("パックのない言語：CI の定義があれば、決められないコマンドの種類を人が決めるだけで okloom run まで進める", () => {
  flow({
    name: "with-ci",
    files: {
      ".gitignore": "out-zz/\nzz-wrapper\nzz-native/\nresults/\n.okloom/inbox/\n.okloom/outbox/\n",
      "tools/zz.mjs": ZZ,
      "greeting.zz": "hello\n",
      ".github/workflows/ci.yml": ci(
        "set -eu",
        'log="$(mktemp)"',
        "node tools/zz.mjs fetch",
        "node tools/zz.mjs layout",
        "node tools/zz.mjs test",
        "node tools/zz.mjs e2e",
        'node tools/zz.mjs report "$log"',
        'echo "done"',
      ),
    },
    commands: [
      { command: "node tools/zz.mjs fetch", stage: "setup" },
      { command: "node tools/zz.mjs layout", stage: "check" },
      { command: 'node tools/zz.mjs report "$log"', stage: "skip" },
    ],
    shows: [
      /check {2}node tools\/zz\.mjs test/,
      /e2e {4}node tools\/zz\.mjs e2e/,
      /3 個は、決めるまで準備完了にならない/,
      /"command": "node tools\/zz\.mjs layout", "stage": ""/,
      /変数 log の値が手元では決まらない/,
    ],
    hides: [/mktemp/, /echo "done"/],
    projects: ["."],
    draft: {
      setup: ["node tools/zz.mjs fetch"],
      check: { commands: ["node tools/zz.mjs test", "node tools/zz.mjs layout"] },
      e2e: { commands: ["node tools/zz.mjs e2e"], evidence: ["results/"] },
    },
    protects: [],
    change: ["greeting.zz", "hi\n"],
  });
});

test("パックのない言語：CI がなくても、人がコマンドを書けば okloom run まで進める", () => {
  flow({
    name: "without-ci",
    files: {
      ".gitignore": "out-zz/\nzz-wrapper\nzz-native/\nresults/\n.okloom/inbox/\n.okloom/outbox/\n",
      "tools/zz.mjs": ZZ,
      "greeting.zz": "hello\n",
      "e2e.zz": "e2e\n",
    },
    commands: [
      { command: "node tools/zz.mjs fetch", stage: "setup" },
      { command: "node tools/zz.mjs test", stage: "check" },
      { command: "node tools/zz.mjs e2e", stage: "e2e", evidence: ["results/"] },
    ],
    shows: [
      /動かすコマンドが見つからない/,
      /準備完了までに要るもの: check と E2E/,
      /"stage": "e2e"/,
    ],
    hides: [],
    projects: ["."],
    draft: {
      setup: ["node tools/zz.mjs fetch"],
      check: { commands: ["node tools/zz.mjs test"] },
      e2e: { commands: ["node tools/zz.mjs e2e"], evidence: ["results/"], tests: ["e2e.zz"] },
    },
    protects: ["e2e.zz"],
    change: ["greeting.zz", "hi\n"],
  });
});
