/**
 * Issue と PR の置き場所の口（forge.ts の Forge）を開く。呼ぶ側は置き場所の実装を直接作らず、ここで開く
 * （docs/decisions.md「M7 #229」「M7 #230」）。置き場所の種類は kind で選ぶ。
 *
 * - github（既定）：GitHub（github.ts）
 * - local：お試しモードの手元のファイル（local-forge.ts。`okloom run --local`）
 *
 * GitLab を足すときは、ここに種類を足す
 */
import type { Forge } from "./forge.ts";
import { GitHub } from "./github.ts";
import { LocalForge, type LocalForgeOptions } from "./local-forge.ts";

export type GitHubForgeOptions = {
  readonly kind?: "github";
  /** 置き場所を決めるリポジトリの中のディレクトリ（GitHub は gh をここで動かし、remote から対象を決める） */
  readonly cwd: string;
  /** 対象のリポジトリ（`OWNER/REPO`）。省略時は cwd から決める */
  readonly repo?: string | undefined;
  readonly env?: NodeJS.ProcessEnv;
};

export type ForgeOptions = GitHubForgeOptions | ({ readonly kind: "local" } & LocalForgeOptions);

export function openForge(options: ForgeOptions): Forge {
  if (options.kind === "local") return new LocalForge(options);
  return new GitHub(options);
}
