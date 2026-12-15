import { execFile } from "child_process";
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import { promisify } from "util";
import { expect, it } from "vitest";

const testDir = path.dirname(fileURLToPath(import.meta.url));
const packageRoot = path.resolve(testDir, "../..");
const repoRoot = path.resolve(packageRoot, "../..");

it("catches up a delayed lazy HMR subscription and delivers the next edit", async () => {
  // Isolate the native watcher and dev server from the Vitest worker.
  const targetDir = path.join(repoRoot, "target");
  fs.mkdirSync(targetDir, { recursive: true });
  const project = fs.mkdtempSync(path.join(targetDir, "serve-lazy-hmr-"));
  try {
    const { stdout } = await promisify(execFile)(
      process.execPath,
      [
        path.join(repoRoot, "node_modules/vite-node/vite-node.mjs"),
        path.join(testDir, "serveLazyHmrChild.ts"),
        project,
      ],
      {
        cwd: packageRoot,
        timeout: 25_000,
        killSignal: "SIGKILL",
      },
    );
    expect(stdout).toContain("__LAZY_HMR_EDIT_RECEIVED__");
  } finally {
    fs.rmSync(project, { recursive: true, force: true });
  }
}, 30_000);
