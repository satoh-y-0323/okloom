/**
 * `okloom security`（手順の下書き・修正・証拠の保全）が動く置き場所かを確かめる（docs/decisions.md「M7 #231」）。
 *
 * セキュリティ事案の流れは、GitHub のセキュリティアドバイザリー（非公開で報告を受け、修正を一時的な非公開フォークで作り、
 * 告知する）が前提で、口（forge.ts）の外で github.ts の `GitHub` を直接使う。GitLab には、アドバイザリーの ID で読める
 * 報告と、修正だけを置く一時的な非公開フォークに当たるものがない（機密の Issue と機密のマージリクエストは、同じ
 * プロジェクトの中の別の仕組み）。GitLab のプロジェクトで起動したら、何も読まずに理由を示して止まる
 */
import { detectForge, ForgeKindError } from "./open-forge.ts";

/** GitLab で止める理由。GitHub なら null */
export function securityForgeRefusal(top: string, env: NodeJS.ProcessEnv): string | null {
  let kind: "github" | "gitlab";
  try {
    kind = detectForge(top, env).kind;
  } catch (error) {
    if (error instanceof ForgeKindError) return error.message;
    throw error;
  }
  if (kind === "github") return null;
  return "このプロジェクトの置き場所は GitLab です。okloom security は GitHub のセキュリティアドバイザリーと一時的な非公開フォークを前提にしていて、GitLab にはそれに当たるものがないので動きません（docs/architecture.md「GitLab」）。GitLab の機密の Issue とマージリクエストで、人が対応してください";
}
