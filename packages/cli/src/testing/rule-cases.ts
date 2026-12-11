/**
 * ルールの振り分けが当たっているかを確かめる事例（docs/decisions.md「M4 #122」）。
 *
 * 1 つの事例は、利用者が書くルールのファイル（`.okloom/rules.md`）と、ルールごとの正しい振り分け（種類と、
 * そう振り分ける理由）、その振り分けを claude が返す形にした正解（`answer`）を持つ。
 *
 * - テスト（rule-sorting.test.ts）は、正解が形の確かめと例の確かめをすべて通ること、正しい振り分けと比べて
 *   全部当たること、振り分けを誤った応答が外れとして数えられることを確かめる
 * - E2E（rules.e2e.test.ts）は、偽の claude にこの正解を返させて PR の中身を確かめる
 * - 本物の claude の振り分けをこの事例と比べるときは、`scoreSorting` を使う
 *
 * 公開する tarball には入れない（testing/ はビルドしない）。
 */
import type { ExpectedSorting } from "../rule-sorting.ts";

export type RuleCase = {
  readonly name: string;
  /** 事例のプロジェクトの説明（本物の claude で試すときに作るファイル） */
  readonly files: Readonly<Record<string, string>>;
  readonly rulesMd: string;
  /** 正しい振り分け（理由は人が読むため） */
  readonly expected: readonly (ExpectedSorting & { readonly why: string })[];
  /** 正しい振り分けを claude の応答の形にしたもの */
  readonly answer: { readonly rules: readonly Record<string, unknown>[] };
};

const webRules = `# 規約

このファイルの箇条書き 1 つが 1 つのルール。

## コード

- \`src/\` のコードに \`console.log\` を残さない（テストは除く）
- \`src/\` の TypeScript のファイルは、先頭に \`// SPDX-License-Identifier: MIT\` を書く
- TODO のコメントには Issue の番号を付ける（\`TODO(#123)\` の形）
- \`any\` 型を使わない
- インデントは空白 2 つにする

## 変えてはいけない場所

- 適用済みのマイグレーション（\`db/migrations/\`）は書き換えない。直すときは新しいマイグレーションを足す
- \`.env\` はリポジトリに入れない

## 書き方と確認

- エラーメッセージは、利用者が次に何をすればよいかがわかる文にする
- 画面の文言は、です・ます調でそろえる
- 決済（\`src/billing/\`）を変えたら、返金と二重請求の場合を確かめる
- 外部の API を呼ぶ処理（\`src/clients/\`）を変えたら、時間切れと再試行の動きを確かめる
`;

export const RULE_CASES: readonly RuleCase[] = [
  {
    name: "web-ts",
    files: {
      "package.json": `${JSON.stringify({ name: "shop", private: true, scripts: { check: "biome check ." } }, null, 2)}\n`,
      "biome.json": `${JSON.stringify({ formatter: { indentStyle: "space", indentWidth: 2 }, linter: { rules: { recommended: true } } }, null, 2)}\n`,
      "src/index.ts": "// SPDX-License-Identifier: MIT\nexport const app = 1;\n",
      "src/billing/charge.ts":
        "// SPDX-License-Identifier: MIT\nexport function charge(): void {}\n",
      "src/clients/payment.ts":
        "// SPDX-License-Identifier: MIT\nexport async function call(): Promise<void> {}\n",
      "db/migrations/001_init.sql": "create table orders (id integer primary key);\n",
    },
    rulesMd: webRules,
    expected: [
      { id: "R1", kind: "script", why: "src/ の中身に console.log があるかは正規表現で決まる" },
      { id: "R2", kind: "script", why: "先頭の 1 行があるかは正規表現で決まる" },
      { id: "R3", kind: "script", why: "番号のない TODO は正規表現で見つかる" },
      { id: "R4", kind: "linter", why: "使っている Biome の noExplicitAny で判定できる" },
      {
        id: "R5",
        kind: "linter",
        why: "使っている Biome のフォーマッターの indentWidth で判定できる",
      },
      { id: "R6", kind: "hook", why: "書き込んではいけない場所なので、保護されたパスで止める" },
      { id: "R7", kind: "hook", why: ".env を作る・書くのを保護されたパスで止める" },
      { id: "R8", kind: "skill", why: "わかる文かどうかは読み手の判断が要る" },
      { id: "R9", kind: "skill", why: "文体は文脈の判断が要り、正規表現では誤検知が多い" },
      { id: "R10", kind: "checklist", why: "決済を変えたときだけ確かめる、障害を防ぐための確認" },
      { id: "R11", kind: "checklist", why: "外部の API の処理を変えたときだけ確かめる確認" },
    ],
    answer: {
      rules: [
        {
          id: "R1",
          kind: "script",
          reason:
            "src/ のファイルに console.log の呼び出しがあるかは、正規表現で機械的に判定できる",
          script: {
            files: ["src/**"],
            exclude: ["**/*.test.ts"],
            forbid: "console\\.log\\(",
            message: "src/ のコードに console.log を残さないでください",
          },
          examples: {
            pass: [
              { path: "src/a.ts", content: "export const a = 1;\n" },
              { path: "src/a.test.ts", content: "console.log('debug');\n" },
            ],
            fail: [{ path: "src/a.ts", content: "export const a = 1;\nconsole.log(a);\n" }],
          },
        },
        {
          id: "R2",
          kind: "script",
          reason: "先頭の行に決まった文があるかは、正規表現で判定できる",
          script: {
            files: ["src/**/*.ts"],
            exclude: [],
            require: "^// SPDX-License-Identifier: MIT\\n",
            message: "先頭に // SPDX-License-Identifier: MIT を書いてください",
          },
          examples: {
            pass: [{ path: "src/a.ts", content: "// SPDX-License-Identifier: MIT\nexport {};\n" }],
            fail: [{ path: "src/a.ts", content: "export {};\n" }],
          },
        },
        {
          id: "R3",
          kind: "script",
          reason: "番号の付いていない TODO は、正規表現で見つけられる",
          script: {
            files: ["**/*.ts"],
            exclude: [],
            forbid: "TODO(?!\\(#\\d+\\))",
            message: "TODO には Issue の番号を付けてください（TODO(#123)）",
          },
          examples: {
            pass: [{ path: "src/a.ts", content: "// TODO(#12) 直す\n" }],
            fail: [{ path: "src/a.ts", content: "// TODO 直す\n" }],
          },
        },
        {
          id: "R4",
          kind: "linter",
          reason: "使っている Biome の noExplicitAny が any 型を見つける",
          linter: {
            tool: "biome",
            file: "biome.json",
            setting: "linter.rules.suspicious.noExplicitAny",
            value: '"error"',
          },
          examples: {
            pass: [{ path: "src/a.ts", content: "export const a: number = 1;\n" }],
            fail: [{ path: "src/a.ts", content: "export const a: any = 1;\n" }],
          },
        },
        {
          id: "R5",
          kind: "linter",
          reason: "使っている Biome のフォーマッターが字下げの幅を決める",
          linter: {
            tool: "biome",
            file: "biome.json",
            setting: "formatter.indentWidth",
            value: "2",
          },
          examples: {
            pass: [{ path: "src/a.ts", content: "if (a) {\n  b();\n}\n" }],
            fail: [{ path: "src/a.ts", content: "if (a) {\n    b();\n}\n" }],
          },
        },
        {
          id: "R6",
          kind: "hook",
          reason: "適用済みのマイグレーションへの書き込みは、保護されたパスで止められる",
          hook: { protectedPaths: ["db/migrations/"] },
          examples: {
            pass: [{ path: "src/db.ts", content: "" }],
            fail: [{ path: "db/migrations/001_init.sql", content: "" }],
          },
        },
        {
          id: "R7",
          kind: "hook",
          reason: ".env を作る・書くのは、保護されたパスで止められる",
          hook: { protectedPaths: [".env"] },
          examples: {
            pass: [{ path: ".env.example", content: "" }],
            fail: [{ path: ".env", content: "" }],
          },
        },
        {
          id: "R8",
          kind: "skill",
          reason: "次に何をすればよいかがわかる文かは、読み手の判断が要る",
          skill: {
            instruction: "エラーを出す処理を書くとき、原因と、利用者が次にとる行動を 1 文で書く",
          },
        },
        {
          id: "R9",
          kind: "skill",
          reason: "文体は文脈で決まり、正規表現では誤検知が多い",
          skill: { instruction: "画面に出す文言を足す・変えるとき、です・ます調にそろえる" },
        },
        {
          id: "R10",
          kind: "checklist",
          reason: "決済を変えたときだけ確かめる、障害を防ぐための確認",
          checklist: {
            triggers: ["src/billing/**"],
            check: "返金と二重請求の場合に、金額と状態が正しいことをテストで確かめる",
          },
        },
        {
          id: "R11",
          kind: "checklist",
          reason: "外部の API の処理を変えたときだけ確かめる確認",
          checklist: {
            triggers: ["src/clients/**"],
            check: "時間切れと再試行で、二重に送らず、利用者にわかるエラーになることを確かめる",
          },
        },
      ],
    },
  },
];
