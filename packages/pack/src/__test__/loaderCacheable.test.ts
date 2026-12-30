import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { expect, it } from "vitest";

const testDir = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(testDir, "../../../..");
const execute = promisify(execFile);

it("respects loader cacheable(false) across production builds without invalidating cached siblings", async () => {
  const target = path.join(root, "target");
  fs.mkdirSync(target, { recursive: true });
  const project = fs.mkdtempSync(path.join(target, "loader-cacheable-"));
  const dist = path.join(project, "dist");
  const registry = path.join(project, "registry.json");
  try {
    fs.writeFileSync(
      path.join(project, "index.js"),
      'import a from "./a.fixture"; import b from "./b.fixture"; console.log(a, b);',
    );
    fs.writeFileSync(path.join(project, "a.fixture"), "volatile");
    fs.writeFileSync(path.join(project, "b.fixture"), "stable");
    fs.writeFileSync(
      path.join(project, "loader.cjs"),
      `const fs = require("node:fs");
module.exports = function (source) {
  const counter = __dirname + "/" + source + ".runs";
  fs.appendFileSync(counter, "x");
  const run = fs.statSync(counter).size;
  if (source === "volatile") {
    this.cacheable(false);
    fs.mkdirSync(__dirname + "/dist", { recursive: true });
    fs.writeFileSync(__dirname + "/dist/icon.svg", "<svg/>");
    fs.writeFileSync(__dirname + "/registry.json", JSON.stringify({ file: "icon.svg", run }));
  }
  return "export default " + JSON.stringify(source + "-" + run);
};`,
    );

    // Only the on-disk cache survives between builds.
    for (const run of [1, 2, 3]) {
      fs.rmSync(dist, { recursive: true, force: true });
      fs.rmSync(registry, { force: true });
      await execute(
        process.execPath,
        [
          path.join(root, "node_modules/vite-node/vite-node.mjs"),
          path.join(testDir, "loaderCacheableChild.ts"),
          project,
        ],
        {
          timeout: 25_000,
          killSignal: "SIGKILL",
          env: {
            ...process.env,
            UTOO_ROOT_PATH: "",
            DISABLE_PERSISTENT_CACHE: "0",
            TURBO_ENGINE_IGNORE_DIRTY: "1",
            TURBO_ENGINE_SNAPSHOT_MIN_ACTIVE_TIME_MILLIS: "0",
          },
        },
      );
      expect(fs.statSync(path.join(project, "volatile.runs")).size).toBe(run);
      expect(fs.statSync(path.join(project, "stable.runs")).size).toBe(1);
      expect(fs.readFileSync(path.join(dist, "icon.svg"), "utf8")).toBe(
        "<svg/>",
      );
      expect(JSON.parse(fs.readFileSync(registry, "utf8"))).toEqual({
        file: "icon.svg",
        run,
      });
      const js = fs
        .readdirSync(dist)
        .filter((name) => name.endsWith(".js"))
        .map((name) => fs.readFileSync(path.join(dist, name), "utf8"))
        .join("\n");
      expect(js).toContain(`volatile-${run}`);
      expect(js).toContain("stable-1");
    }
  } finally {
    fs.rmSync(project, { recursive: true, force: true });
  }
}, 90_000);

it("resolves style loaders installed beside Pack when the app cannot see them", async () => {
  // Keep Pack inside the build root but its node_modules outside the app's
  // lookup paths, as with peer dependencies in a pnpm virtual store.
  const workspace = path.dirname(root);
  const project = fs.mkdtempSync(path.join(workspace, "pack-peer-"));
  try {
    fs.writeFileSync(
      path.join(project, "index.js"),
      'import "./a.less"; import "./b.scss";',
    );
    fs.writeFileSync(
      path.join(project, "a.less"),
      "@w: 17px; .a { width: @w }",
    );
    fs.writeFileSync(
      path.join(project, "b.scss"),
      "$w: 29px; .b { width: $w }",
    );
    await execute(
      process.execPath,
      [
        path.join(root, "node_modules/vite-node/vite-node.mjs"),
        path.join(testDir, "loaderCacheableChild.ts"),
        project,
        workspace,
      ],
      {
        timeout: 45_000,
        env: { ...process.env, UTOO_ROOT_PATH: "", NODE_PATH: "" },
      },
    );
    const dist = path.join(project, "dist");
    const css = fs
      .readdirSync(dist, { recursive: true })
      .filter((file) => file.endsWith(".css"))
      .map((file) => fs.readFileSync(path.join(dist, file), "utf8"))
      .join("\n");
    expect(css).toContain("17px");
    expect(css).toContain("29px");
  } finally {
    fs.rmSync(project, { recursive: true, force: true });
  }
}, 60_000);
