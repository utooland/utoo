import { execFile } from "child_process";
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import { promisify } from "util";
import { expect, it, onTestFinished } from "vitest";

const testDir = path.dirname(fileURLToPath(import.meta.url));
const packageRoot = path.resolve(testDir, "../..");
const repoRoot = path.resolve(packageRoot, "../..");

function fixture() {
  // Isolate the native watcher and dev server from the Vitest worker.
  const targetDir = path.join(repoRoot, "target");
  fs.mkdirSync(targetDir, { recursive: true });
  const project = fs.mkdtempSync(path.join(targetDir, "serve-lazy-hmr-"));
  onTestFinished(() => fs.rmSync(project, { recursive: true, force: true }));
  const run = (phase: "seed" | "restart" | "fallback", version = "") =>
    promisify(execFile)(
      process.execPath,
      [
        path.join(repoRoot, "node_modules/vite-node/vite-node.mjs"),
        path.join(testDir, "serveLazyHmrChild.ts"),
        project,
        phase,
        version,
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
  return { project, run };
}

it("sends a fallback factory only when a route starts using an existing shared chunk", async () => {
  const { stdout } = await fixture().run("fallback");
  expect(stdout).toContain("__HMR_FALLBACK_RECEIVED__");
}, 30_000);

it("catches up a delayed lazy HMR subscription and delivers the next edit after a cached restart", async () => {
  const { project, run } = fixture();
  // A fresh process must restore the dev server's state from disk.
  const seed = await run("seed");
  const version = seed.stdout.match(/__SEEDED_LIST__(\S+)/)?.[1];
  expect(version).toBeTruthy();
  const files = fs.readdirSync(path.join(project, ".cache"), {
    recursive: true,
  });
  expect(files.some((file) => path.basename(file) === "CURRENT")).toBe(true);
  expect(files.some((file) => file.endsWith(".sst"))).toBe(true);
  // Leave the cache intact but rule out reading the previous output from dist.
  fs.rmSync(path.join(project, "dist"), { recursive: true, force: true });
  const { stdout } = await run("restart", version);
  expect(stdout).toContain("__LAZY_HMR_EDIT_RECEIVED__");
}, 55_000);
