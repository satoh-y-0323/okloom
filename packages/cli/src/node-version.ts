/**
 * Okloom を動かしてよい Node.js の版を判定する。
 *
 * 系列ごとの最低版は、セキュリティリリースで脆弱性が修正された版（22 系・24 系は 2026-12-09、
 * 26 系は 2026-12-17 の JSON.parse の脆弱性 CVE-2026-143945 の修正）。
 * docs/decisions.md の「Node.js のバージョン」と package.json の engines は、この一覧から作る値と
 * 一致していることをテストで確かめている。新しいセキュリティリリースが出たら、ここを上げる。
 */

export type Version = {
  readonly major: number;
  readonly minor: number;
  readonly patch: number;
};

/** 系列ごとの最低版。最後の系列より新しい系列は、最後の系列の最低版以上として扱う。 */
export const MINIMUM_VERSIONS: readonly Version[] = [
  { major: 22, minor: 24, patch: 0 },
  { major: 24, minor: 24, patch: 0 },
  { major: 26, minor: 15, patch: 1 },
];

export type CheckResult = { readonly ok: true } | { readonly ok: false; readonly reason: string };

export function parseVersion(text: string): Version | undefined {
  const match = /^v?(\d+)\.(\d+)\.(\d+)/.exec(text.trim());
  if (match === null) {
    return undefined;
  }
  return { major: Number(match[1]), minor: Number(match[2]), patch: Number(match[3]) };
}

export function formatVersion(version: Version): string {
  return `${version.major}.${version.minor}.${version.patch}`;
}

function compare(a: Version, b: Version): number {
  return a.major - b.major || a.minor - b.minor || a.patch - b.patch;
}

function newestLine(): Version {
  const newest = MINIMUM_VERSIONS.at(-1);
  if (newest === undefined) {
    throw new Error("MINIMUM_VERSIONS が空です");
  }
  return newest;
}

/** package.json の engines に書く範囲。例：">=22.24.0 <23 || >=24.24.0 <25 || >=26.15.1" */
export function enginesRange(): string {
  const newest = newestLine();
  return MINIMUM_VERSIONS.map((min) =>
    min === newest ? `>=${formatVersion(min)}` : `>=${formatVersion(min)} <${min.major + 1}`,
  ).join(" || ");
}

function upgradeAdvice(): string {
  const newest = newestLine();
  const older = MINIMUM_VERSIONS.filter((min) => min !== newest)
    .map((min) => `v${min.major} 系なら v${formatVersion(min)} 以上`)
    .join("、");
  return `Node.js を v${formatVersion(newest)} 以上（${older}）に更新してください。https://nodejs.org/`;
}

export function checkNodeVersion(text: string): CheckResult {
  const version = parseVersion(text);
  if (version === undefined) {
    return { ok: false, reason: `Node.js の版（${text}）を読み取れません。${upgradeAdvice()}` };
  }
  const newest = newestLine();
  const minimum =
    version.major > newest.major
      ? newest
      : MINIMUM_VERSIONS.find((min) => min.major === version.major);
  if (minimum === undefined) {
    return {
      ok: false,
      reason: `Node.js v${formatVersion(version)} はサポート対象外の系列です。${upgradeAdvice()}`,
    };
  }
  if (compare(version, minimum) < 0) {
    return {
      ok: false,
      reason: `Node.js v${formatVersion(version)} には修正されていない脆弱性があります。${upgradeAdvice()}`,
    };
  }
  return { ok: true };
}
