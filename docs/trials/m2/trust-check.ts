/**
 * M2 の通し試験（#62）の「権限のない人が書いた Issue を取り込まない」の代わりの確かめ。
 * 書き込み権限のない別のアカウントがないので、本物の GitHub から Issue の書き手と権限を読み、
 * 書き手だけを外の人に差し替えたときに、Okloom の判定（trust.ts）が受け付けないことを確かめる。
 * GitHub は読むだけで、何も書き換えない。
 *
 * 使い方: node docs/trials/m2/trust-check.ts <Issue の番号> <外の人のログイン名>
 */
import { GitHub } from "../../../packages/cli/src/github.ts";
import { issueWriters, judgeIssue, readPermissions } from "../../../packages/cli/src/trust.ts";

const [number, outsider] = process.argv.slice(2);
if (number === undefined || outsider === undefined) {
  process.stderr.write(
    "使い方: node docs/trials/m2/trust-check.ts <Issue の番号> <外の人のログイン名>\n",
  );
  process.exit(2);
}
const github = new GitHub({ cwd: process.cwd() });
const issue = github.issueContent(Number(number));

const report = (label: string, content: typeof issue) => {
  const permissions = readPermissions(github, issueWriters(content));
  const decision = judgeIssue(content, permissions);
  process.stdout.write(
    `${JSON.stringify({
      label,
      author: content.author?.login ?? null,
      bodyEditors: content.bodyEditors.map((w) => w.login),
      permissions: Object.fromEntries(permissions),
      accepted: decision.accepted,
      rejected: decision.rejected,
    })}\n`,
  );
};

report("本物の Issue", issue);
report("書いた人を外の人に差し替え", {
  ...issue,
  author: { login: outsider, type: "User", role: "author" },
});
report("本文を外の人が書き換えたことにする", {
  ...issue,
  bodyEditors: [...issue.bodyEditors, { login: outsider, type: "User", role: "editor" }],
});
