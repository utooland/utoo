import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { it } from "vitest";

it.each([
  {
    scenario: "retry",
    title:
      "publishes target-specific headless builds and releases an initially failing project for retry",
  },
  {
    scenario: "functions",
    title:
      "publishes only the affected targets for server function, UI and shared edits",
  },
])(
  "$title",
  async ({ scenario }) => {
    const dir = path.dirname(fileURLToPath(import.meta.url));
    const root = path.resolve(dir, "../../../..");
    const target = path.join(root, "target");
    fs.mkdirSync(target, { recursive: true });
    const project = fs.mkdtempSync(path.join(target, "dev-build-publication-"));
    try {
      await promisify(execFile)(
        process.execPath,
        [
          path.join(root, "node_modules/vite-node/vite-node.mjs"),
          path.join(dir, "devBuildPublicationChild.ts"),
          project,
          scenario,
        ],
        {
          cwd: path.resolve(dir, "../.."),
          timeout: 45_000,
          killSignal: "SIGKILL",
        },
      );
    } finally {
      fs.rmSync(project, { recursive: true, force: true });
    }
  },
  55_000,
);
