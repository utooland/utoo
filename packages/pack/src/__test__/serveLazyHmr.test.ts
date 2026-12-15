import { execFile } from "child_process";
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import { promisify } from "util";
import { expect, it } from "vitest";

const testDir = path.dirname(fileURLToPath(import.meta.url));
const packageRoot = path.resolve(testDir, "../..");
const repoRoot = path.resolve(packageRoot, "../..");

it("catches up a delayed lazy HMR subscription and delivers the next edit after a cached restart", async () => {
  // Isolate the native watcher and dev server from the Vitest worker.
  const targetDir = path.join(repoRoot, "target");
  fs.mkdirSync(targetDir, { recursive: true });
  const project = fs.mkdtempSync(path.join(targetDir, "serve-lazy-hmr-"));
  try {
    const run = (phase: "seed" | "restart") =>
      promisify(execFile)(
        process.execPath,
        [
          path.join(repoRoot, "node_modules/vite-node/vite-node.mjs"),
          path.join(testDir, "serveLazyHmrChild.ts"),
          project,
          phase,
        ],
        {
          cwd: packageRoot,
          timeout: 25_000,
          killSignal: "SIGKILL",
          env: {
            ...process.env,
            DISABLE_PERSISTENT_CACHE: "0",
            TURBO_ENGINE_IGNORE_DIRTY: "1",
            TURBO_ENGINE_SNAPSHOT_MIN_ACTIVE_TIME_MILLIS: "0",
          },
        },
      );
    // A fresh process must restore the dev server's state from disk.
    await run("seed");
    const files = fs.readdirSync(path.join(project, ".cache"), {
      recursive: true,
    });
    expect(files.some((file) => path.basename(file) === "CURRENT")).toBe(true);
    expect(files.some((file) => file.endsWith(".sst"))).toBe(true);
    const { stdout } = await run("restart");
    expect(stdout).toContain("__LAZY_HMR_EDIT_RECEIVED__");
  } finally {
    fs.rmSync(project, { recursive: true, force: true });
  }
}, 55_000);
