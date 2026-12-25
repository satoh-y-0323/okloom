/**
 * 脆弱性のある版に付ける `npm deprecate` の文の形（docs/release.md「脆弱性のある版に deprecate を付ける」）。
 * 文を組み立てる `scripts/deprecate.ts` と、起動のたびに自分の版の文を読む `version-check.ts` が、
 * この 1 つの形を使う（docs/decisions.md「#155」）。
 */

export const PACKAGE_NAME = "okloom";

/**
 * Claude Code のプラグインを上げるコマンド（この順）。1 つめで手元のマーケットプレイスの写しを新しくしないと、2 つめは
 * 「最新」と答えて何もしない（docs/decisions.md「#447」）
 */
export const PLUGIN_UPDATE_COMMANDS = [
  `claude plugin marketplace update ${PACKAGE_NAME}`,
  `claude plugin update ${PACKAGE_NAME}@${PACKAGE_NAME}`,
] as const;

/** 脆弱性の文の書き出し。これで始まる deprecate の文を、脆弱性のある版の印とみなす */
export const SECURITY_PREFIX = "Security vulnerability";

/** GitHub のセキュリティアドバイザリーの URL。ID は GHSA の文字だけ */
export const ADVISORY_URL =
  /^https:\/\/github\.com\/[^/\s]+\/[^/\s]+\/security\/advisories\/(GHSA(?:-[23456789cfghjmpqrvwx]{4}){3})$/;

export type SecurityDeprecation = {
  /** アドバイザリーの ID（`GHSA-xxxx-xxxx-xxxx`） */
  readonly id: string;
  /** 直した版（上げる先） */
  readonly fixed: string;
  readonly advisory: string;
};

/** 脆弱性のある版に付ける文。npm install のときに英語で表示される（docs/decisions.md「#154」） */
export function formatSecurityDeprecation(input: SecurityDeprecation): string {
  return (
    `${SECURITY_PREFIX} ${input.id}. ` +
    `Upgrade to ${PACKAGE_NAME} ${input.fixed} or later (npm install -g ${PACKAGE_NAME}@latest) ` +
    `and the plugin (${PLUGIN_UPDATE_COMMANDS.join(", then ")}). ` +
    `Details: ${input.advisory}`
  );
}

const SECURITY_MESSAGE = new RegExp(
  `^${SECURITY_PREFIX} (GHSA(?:-[23456789cfghjmpqrvwx]{4}){3})\\. ` +
    `Upgrade to ${PACKAGE_NAME} (\\d+\\.\\d+\\.\\d+) or later .*Details: (\\S+)$`,
);

/**
 * deprecate の文から、アドバイザリーの ID・直した版・URL を読み取る。
 * `formatSecurityDeprecation` の形でなければ null（脆弱性の文かどうかは `SECURITY_PREFIX` で見分ける）。
 */
export function parseSecurityDeprecation(message: string): SecurityDeprecation | null {
  const match = SECURITY_MESSAGE.exec(message.trim());
  if (match === null) return null;
  const [, id = "", fixed = "", advisory = ""] = match;
  const url = ADVISORY_URL.exec(advisory);
  if (url === null || url[1] !== id) return null;
  return { id, fixed, advisory };
}
