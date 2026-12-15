import { rmSync } from "node:fs";

// 前の実行の証拠が混ざらないよう、実行のはじめに証拠の置き場所を空にする
export default function globalSetup(): void {
  rmSync("e2e-results", { recursive: true, force: true });
}
