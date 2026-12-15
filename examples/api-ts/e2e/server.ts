import { type ChildProcess, spawn } from "node:child_process";
import { once } from "node:events";
import { createInterface } from "node:readline";

export type RunningServer = {
  /** 例：http://localhost:51234 */
  readonly base: string;
  readonly stop: () => Promise<void>;
};

/**
 * 本物のサーバー（src/server.ts）を別のプロセスで起動する。PORT=0 で空いているポートを使い、
 * サーバーが出す「メモの API: <アドレス>」の行を待ってアドレスを読む。
 */
export async function startServer(env: Record<string, string>): Promise<RunningServer> {
  const child: ChildProcess = spawn(process.execPath, ["src/server.ts"], {
    env: { ...process.env, PORT: "0", HOST: "127.0.0.1", ...env },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stderr = "";
  child.stderr?.on("data", (chunk: Buffer) => {
    stderr += chunk.toString();
  });
  const exited = once(child, "exit");
  const lines = createInterface({ input: child.stdout as NodeJS.ReadableStream });
  const base = await new Promise<string>((resolve, reject) => {
    lines.on("line", (line) => {
      const match = /^メモの API: (http:\/\/\S+)$/.exec(line);
      if (match?.[1] !== undefined) resolve(match[1]);
    });
    void exited.then(([code]) =>
      reject(new Error(`サーバーが起動の前に終わった（終了コード ${code}）:\n${stderr}`)),
    );
  });
  return {
    base,
    stop: async () => {
      if (child.exitCode !== null || child.signalCode !== null) return;
      child.kill();
      await exited;
    },
  };
}
