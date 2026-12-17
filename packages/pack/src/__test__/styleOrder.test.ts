import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { it } from "vitest";

const testDir = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(testDir, "../../../..");
const execute = promisify(execFile);

it.each([
  "common",
  "identical",
  "below-threshold",
  "fragmented",
  "loose",
  "graph",
  "strict",
  "strict-object",
])(
  "preserves CSS scope and conflicting page orders with %s grouping",
  async (mode) => {
    const target = path.join(root, "target");
    fs.mkdirSync(target, { recursive: true });
    const project = fs.mkdtempSync(path.join(target, "style-order-"));
    try {
      // Keep native tasks and shutdown isolated from Vitest.
      await execute(
        process.execPath,
        [
          path.join(root, "node_modules/vite-node/vite-node.mjs"),
          path.join(testDir, "styleOrderChild.ts"),
          project,
          mode,
        ],
        { timeout: 45_000, killSignal: "SIGKILL" },
      );
    } finally {
      fs.rmSync(project, { recursive: true, force: true });
    }
  },
  60_000,
);
