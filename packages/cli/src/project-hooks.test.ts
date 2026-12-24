import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { projectHooksNotice, skippedHooks } from "./project-hooks.ts";

const dir = mkdtempSync(join(tmpdir(), "okloom-hooks-"));
after(() => rmSync(dir, { recursive: true, force: true }));

let count = 0;
function setup(place: string, names: Readonly<Record<string, string>>, hooksPath?: string): string {
  const repo = join(dir, String(++count));
  mkdirSync(join(repo, ...place.split("/")), { recursive: true });
  const git = (...args: string[]) =>
    assert.equal(spawnSync("git", args, { cwd: repo }).status, 0, args.join(" "));
  git("init", "--quiet");
  mkdirSync(join(repo, ...place.split("/")), { recursive: true });
  for (const [name, text] of Object.entries(names)) {
    writeFileSync(join(repo, ...place.split("/"), name), text);
  }
  if (hooksPath !== undefined) git("config", "core.hooksPath", hooksPath);
  return repo;
}

const HOOK = "#!/bin/sh\nnpm test\n";

test("ランナーの git では動かない hook だけを、置き場所の設定に従って見つける", () => {
  assert.deepEqual(
    skippedHooks(
      setup(".git/hooks", {
        "pre-push": HOOK,
        "pre-commit": HOOK,
        "post-merge": HOOK,
        "post-checkout.sample": HOOK,
      }),
    ),
    ["post-merge", "pre-push"],
  );
  assert.deepEqual(skippedHooks(setup("tools/hooks", { "pre-push": HOOK }, "tools/hooks")), [
    "pre-push",
  ]);
  // husky：入り口は _/ に全部あり、プロジェクトの hook は 1 つ上にある
  const husky = setup(".husky/_", { "pre-push": HOOK, "post-merge": HOOK }, ".husky/_");
  assert.equal(projectHooksNotice(husky), null);
  writeFileSync(join(husky, ".husky", "pre-push"), "npm test\n");
  assert.deepEqual(skippedHooks(husky), ["pre-push"]);
});

test("hook がないときと、Git LFS の hook だけのときは、何も知らせない", () => {
  assert.equal(projectHooksNotice(setup(".git/hooks", { "pre-commit": HOOK })), null);
  const lfs = `#!/bin/sh
command -v git-lfs >/dev/null 2>&1 || { printf >&2 "\\n%s\\n\\n" "This repository is configured for Git LFS but 'git-lfs' was not found on your path."; exit 2; }
git lfs pre-push "$@"
`;
  assert.equal(projectHooksNotice(setup(".git/hooks", { "pre-push": lfs })), null);
  const both = setup(".git/hooks", { "pre-push": `${lfs}npm test\n` });
  assert.match(projectHooksNotice(both) ?? "", /（pre-push）は、Okloom が自分で動かす git/);
});
