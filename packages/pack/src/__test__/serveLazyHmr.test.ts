import type { CssChunkingConfig } from "@utoo/pack-shared";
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
  const run = (
    phase: "seed" | "restart" | "fallback" | "css",
    cssChunking?: CssChunkingConfig,
    lazy = false,
  ) =>
    promisify(execFile)(
      process.execPath,
      [
        path.join(repoRoot, "node_modules/vite-node/vite-node.mjs"),
        path.join(testDir, "serveLazyHmrChild.ts"),
        project,
        phase,
        JSON.stringify({ cssChunking, lazy }),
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

it.each([
  [undefined, false],
  [false, false],
  ["strict", false],
  ["graph", false],
  ["loose", false],
  [true, false],
  [{ type: "strict" }, true],
  [{ type: "graph" }, true],
] satisfies [CssChunkingConfig | undefined, boolean][])(
  "preserves route CSS order and HMR with cssChunking=%j and lazy=%s",
  async (cssChunking, lazy) => {
    const { stdout } = await fixture().run("css", cssChunking, lazy);
    expect(stdout).toContain("__CSS_HMR_RECEIVED__");
  },
  30_000,
);

it("sends a fallback factory only when a route starts using an existing shared chunk", async () => {
  const { stdout } = await fixture().run("fallback");
  expect(stdout).toContain("__HMR_FALLBACK_RECEIVED__");
}, 30_000);

it("catches up a delayed lazy HMR subscription and delivers the next edit after a cached restart", async () => {
  const { project, run } = fixture();
  // A fresh process must restore the dev server's state from disk.
  await run("seed");
  const files = fs.readdirSync(path.join(project, ".cache"), {
    encoding: "utf8",
    recursive: true,
  });
  expect(files.some((file) => path.basename(file) === "CURRENT")).toBe(true);
  expect(files.some((file) => file.endsWith(".sst"))).toBe(true);
  const { stdout } = await run("restart");
  expect(stdout).toContain("__LAZY_HMR_EDIT_RECEIVED__");
}, 55_000);
