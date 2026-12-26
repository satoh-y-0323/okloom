/**
 * コマンドを包まずに「exit 0」を返す、テスト用の srt の SandboxManager（docs/decisions.md「#461」）。over で関数を差し替える。
 * events に、始めた・片付けた順番を残す。srt は、openSandbox と試行のループにそのまま渡せる
 */
import { SRT_VERSION, type Srt } from "../sandbox.ts";

export function fakeManager(over: Record<string, unknown> = {}) {
  const events: string[] = [];
  const manager: Record<string, unknown> = {
    initialize: async () => void events.push("始める"),
    isSupportedPlatform: () => true,
    checkDependencies: () => ({ warnings: [], errors: [] }),
    wrapWithSandbox: async () => "exit 0",
    registerCommandNetworkLists: () => {},
    unregisterCommandNetworkLists: () => {},
    getSandboxViolationStore: () => ({
      getViolationsForCommand: () => [],
      subscribe: () => () => {},
    }),
    getConfig: () => undefined,
    updateConfig: () => {},
    cleanupAfterCommand: () => {},
    reset: async () => void events.push("片付ける"),
    ...over,
  };
  const loaded = { SandboxManager: manager } as unknown as Srt;
  return {
    events,
    manager,
    srt: {
      platform: "linux" as const,
      loadSrt: async () => loaded,
      srtVersion: () => SRT_VERSION,
    },
  };
}
