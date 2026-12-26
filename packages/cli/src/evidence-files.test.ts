import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { listEvidenceFiles } from "./evidence-files.ts";
import { snapshotEvidence } from "./trace-inspection.ts";

const root = mkdtempSync(join(tmpdir(), "okloom-evidence-"));
after(() => rmSync(root, { recursive: true, force: true }));

function project(name: string): string {
  const dir = join(root, name);
  mkdirSync(join(dir, "ev", "sub"), { recursive: true });
  writeFileSync(join(dir, "ev", "a.txt"), "a");
  writeFileSync(join(dir, "ev", "sub", "b.txt"), "b");
  writeFileSync(join(dir, "report.xml"), "x");
  return dir;
}

test("証拠の一覧は、リンクをたどらずに終わり、数えなかったリンクを返す（#469）", () => {
  const dir = project("links");
  // 親を指すリンクが 2 つあると、たどれば段ごとに倍に増える
  symlinkSync(join(dir, "ev"), join(dir, "ev", "loop-1"), "junction");
  symlinkSync(join(dir, "ev"), join(dir, "ev", "loop-2"), "junction");
  symlinkSync(root, join(dir, "linked"), "junction");
  assert.deepEqual(listEvidenceFiles(dir, ["ev/", "ev/sub", "report.xml", "none/", "linked/"]), {
    files: ["ev/a.txt", "ev/sub/b.txt", "report.xml"],
    skipped: [
      { path: "ev/loop-1", reason: "link" },
      { path: "ev/loop-2", reason: "link" },
      { path: "linked", reason: "link" },
    ],
  });
  assert.deepEqual([...snapshotEvidence(dir, ["ev/"]).keys()], ["ev/a.txt", "ev/sub/b.txt"]);
});

test("証拠の一覧は、読めないディレクトリを飛ばし、数えなかったと返す（#469）", {
  skip:
    process.platform === "win32" || process.getuid?.() === 0
      ? "権限で読めないディレクトリを作れない"
      : false,
}, () => {
  const dir = project("unreadable");
  chmodSync(join(dir, "ev", "sub"), 0o000);
  try {
    assert.deepEqual(listEvidenceFiles(dir, ["ev/"]), {
      files: ["ev/a.txt"],
      skipped: [{ path: "ev/sub", reason: "unreadable" }],
    });
  } finally {
    chmodSync(join(dir, "ev", "sub"), 0o755);
  }
});
