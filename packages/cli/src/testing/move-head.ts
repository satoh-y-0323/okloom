/** 検証のコマンドの中で、HEAD を 1 回だけ別のコミットに動かすコード（CommonJS）。中身は変えず、メッセージだけを変える */
export const MOVE_HEAD = `const run = require("node:child_process").execFileSync;
const subject = run("git", ["log", "-1", "--format=%s"], { encoding: "utf8" }).trim();
if (subject !== "動かしたコミット") run("git", ["commit", "--quiet", "--amend", "-m", "動かしたコミット"]);
`;
