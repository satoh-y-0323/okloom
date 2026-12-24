import assert from "node:assert/strict";
import { test } from "node:test";
import { gitVersionProblem, installedGitProblem } from "./git-version.ts";

test("git の版：2.31 以上なら動かす。OS ごとの添え字は見ない", () => {
  for (const text of [
    "git version 2.31.0",
    "git version 2.53.0.windows.2",
    "git version 2.50.1 (Apple Git-155)\n",
    "git version 3.0.0",
  ]) {
    assert.equal(gitVersionProblem(text), null, text);
  }
  assert.equal(installedGitProblem(), null);
});

test("git の版：古い版と読み取れない版は、理由と直し方を返す", () => {
  assert.match(gitVersionProblem("git version 2.30.9") ?? "", /^git 2\.30 では.*git 2\.31 以上/);
  assert.match(gitVersionProblem("git version 1.99.0") ?? "", /^git 1\.99 では/);
  assert.match(gitVersionProblem("") ?? "", /出力なし.*読み取れません/);
});
