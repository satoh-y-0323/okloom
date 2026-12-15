/**
 * Issue と PR の置き場所の口（forge.ts の Forge）を開く。呼ぶ側は置き場所の実装を直接作らず、ここで開く。
 * いまの置き場所は GitHub だけ。M7 でお試しモード（手元のファイル）と GitLab を足すときは、ここで選ぶ
 * （docs/decisions.md「M7 #229」）
 */
import type { Forge } from "./forge.ts";
import { GitHub } from "./github.ts";

export type ForgeOptions = {
  /** 置き場所を決めるリポジトリの中のディレクトリ（GitHub は gh をここで動かし、remote から対象を決める） */
  readonly cwd: string;
  /** 対象のリポジトリ（`OWNER/REPO`）。省略時は cwd から決める */
  readonly repo?: string | undefined;
  readonly env?: NodeJS.ProcessEnv;
};

export function openForge(options: ForgeOptions): Forge {
  return new GitHub(options);
}
