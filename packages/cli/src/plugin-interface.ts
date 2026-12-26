/**
 * claude が読み込んだ okloom のプラグインの hook が、この版のランナーと同じ取り決めで動くかを確かめる
 * （docs/decisions.md「#439」）。
 *
 * サンドボックスで書ける場所を絞ると、hook は記録を実行記録の hooks/ にだけ書ける。それを知らない前の版のプラグインの
 * hook は、記録を書けずに働かないので、起動の直後に見分けて止める（絞らない起動では、端末に知らせて続ける）。取り決めの版 2 からは、Stop hook の check に渡す
 * LLM の鍵を検証ゲートとそろえる（llm-keys.ts。docs/decisions.md「#460」）。取り決めの版は
 * プラグインの `hook-interface.json` に書いてある（ファイルがなければ前の版）
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { PLUGIN_UPDATE_COMMANDS } from "./deprecation.ts";

/** ランナーが要る、hook との取り決めの版。hook の側に要ることを足したら、plugin/hook-interface.json と一緒に上げる */
export const HOOK_INTERFACE_VERSION = 2;
export const HOOK_INTERFACE_FILE = "hook-interface.json";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function interfaceVersionOf(pluginDir: string): number {
  try {
    const value: unknown = JSON.parse(readFileSync(join(pluginDir, HOOK_INTERFACE_FILE), "utf8"));
    return isRecord(value) && typeof value.version === "number" ? value.version : 0;
  } catch {
    return 0;
  }
}

/**
 * stream-json の最初の行（system の init。読み込んだプラグインの名前と場所が入る）から、前の版の okloom のプラグインを
 * 見つける。ほかの行なら undefined、新しいプラグインなら null、前の版なら利用者に見せる理由（stops は、起動を止めるか）
 */
export function outdatedPluginReason(line: string, stops = true): string | null | undefined {
  if (!line.includes('"init"')) return undefined;
  let value: unknown;
  try {
    value = JSON.parse(line);
  } catch {
    return undefined;
  }
  if (!isRecord(value) || value.type !== "system" || value.subtype !== "init") return undefined;
  if (!Array.isArray(value.plugins)) return null;
  for (const plugin of value.plugins) {
    if (!isRecord(plugin) || plugin.name !== "okloom" || typeof plugin.path !== "string") continue;
    if (interfaceVersionOf(plugin.path) < HOOK_INTERFACE_VERSION) {
      const how = PLUGIN_UPDATE_COMMANDS.join(" と ");
      return stops
        ? `Claude Code に入っている okloom のプラグインが、この okloom より古い版です。hook の記録の置き場所か、check に渡す環境変数の決まりが合わず、作業役を正しく止められないので、起動の直後に止めました。${how} をこの順に動かして上げてから、もう一度動かしてください`
        : `Claude Code に入っている okloom のプラグインが、この okloom より古い版です。Stop hook が check に渡す環境変数の決まりが、検証ゲートと合いません。${how} をこの順に動かして上げてください`;
    }
  }
  return null;
}
