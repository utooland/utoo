import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";

const work = "bench/pack/.work";
const expected = {
  "react-no-cache": ["with-react", false, false],
  "antd-no-cache": ["with-antd", false, false],
  "antd-minify": ["with-antd", false, true],
  "antd-warm": ["with-antd", true, false],
};

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), "pack-bench-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const path = (name) => join(root, name);
  const read = (name) => readFileSync(path(name), "utf8");
  function write(name, contents) {
    mkdirSync(dirname(path(name)), { recursive: true });
    writeFileSync(path(name), contents);
  }
  function run(script, env = {}) {
    return execFileSync(process.execPath, [`bench/pack/${script}.mjs`], {
      cwd: root,
      env: { ...process.env, ...env },
      encoding: "utf8",
      stdio: "pipe",
    });
  }
  mkdirSync(path("bench/pack"), { recursive: true });
  for (const file of ["cases.mjs", "prepare.mjs", "verify.mjs"]) {
    copyFileSync(new URL(file, import.meta.url), path(`bench/pack/${file}`));
  }
  for (const example of ["with-react", "with-antd"]) {
    const source = `examples/${example}`;
    write(`${source}/src/index.tsx`, example);
    write(`${source}/index.html`, "<html></html>");
    write(`${source}/package.json`, "{}");
    write(
      `${source}/utoopack.json`,
      JSON.stringify({
        entry: [
          { import: "./src/index.tsx", html: { template: "./index.html" } },
        ],
        output: { path: "../unsafe", clean: false },
        optimization: { minify: true, moduleIds: "named" },
        cacheDirectory: "../shared",
        persistentCaching: true,
      }),
    );
    write(`${source}/dist/stale.js`, "old");
    write(`${source}/.turbopack/lock`, "old");
    write(`${source}/.env`, "old");
  }
  write("examples/with-antd/tsconfig.json", "{}");
  write("examples/with-antd/node_modules/local/index.js", "local");
  return { path, read, write, run };
}

test("prepare isolates inputs, dependencies, outputs and cache across rebuilds", (t) => {
  const { path, read, write, run } = fixture(t);
  run("prepare");
  assert.deepEqual(
    readdirSync(path(work)).sort(),
    Object.keys(expected).sort(),
  );
  const caches = new Set();
  for (const [name, [source, persistent, minify]] of Object.entries(expected)) {
    const dir = `${work}/${name}`;
    assert.equal(read(`${dir}/src/index.tsx`), source);
    const config = JSON.parse(read(`${dir}/utoopack.json`));
    assert.equal(config.persistentCaching, persistent);
    assert.equal(config.optimization.minify, minify);
    assert.equal(config.optimization.moduleIds, "named");
    assert.equal(config.entry[0].html.template, `${dir}/index.html`);
    assert.deepEqual(config.output, { path: "./dist", clean: true });
    caches.add(resolve(path(dir), config.cacheDirectory));
    assert.equal(
      existsSync(path(`${dir}/tsconfig.json`)),
      source === "with-antd",
    );
    for (const junk of ["dist", ".env", ".turbopack"]) {
      assert(!existsSync(path(`${dir}/${junk}`)));
    }
  }
  assert.equal(caches.size, 4);
  const dep = "node_modules/local/index.js";
  write(`${work}/antd-warm/${dep}`, "changed");
  assert.equal(read(`examples/with-antd/${dep}`), "local");
  assert.equal(read(`${work}/antd-no-cache/${dep}`), "local");
  write(`${work}/antd-warm/.turbopack/stale`, "old");
  write(`${work}/unrelated`, "preserved");
  symlinkSync(
    path("examples/with-antd/dist"),
    path(`${work}/antd-warm/dist`),
    "dir",
  );
  run("prepare");
  assert.equal(read(`${work}/unrelated`), "preserved");
  assert.equal(read("examples/with-antd/dist/stale.js"), "old");
  assert(!existsSync(path(`${work}/antd-warm/dist`)));
  assert(!existsSync(path(`${work}/antd-warm/.turbopack`)));
});

test("prepare refuses linked inputs and a redirected work directory", (t) => {
  const { path, write, run } = fixture(t);
  write("outside/react-no-cache/sentinel", "keep");
  symlinkSync(path("outside"), path(work), "dir");
  assert.throws(() => run("prepare"), /Unexpected symlink/);
  assert(existsSync(path("outside/react-no-cache/sentinel")));
  rmSync(path(work));
  symlinkSync(path("outside"), path("examples/with-react/src/link"), "dir");
  assert.throws(() => run("prepare"), /Unexpected symlink/);
});

// Exercise the real verification subprocess and preload with a CLI stand-in.
// All files, including the JS stand-in for the native addon, live in tmp.
function mockCli(write) {
  write(
    "packages/pack/cjs/binding.js",
    'module.exports = require(process.env.TEST_FAILURE === "fallback" ? "../pack.test.node" : "./pack.test.node");',
  );
  const addon =
    "module.exports = { projectNew() {}, projectWriteAllEntrypointsToDisk() {} };";
  write("packages/pack/cjs/pack.test.node", addon);
  write("packages/pack/pack.test.node", addon);
  write(
    "packages/pack-cli/bin/run.js",
    `
    const assert = require("node:assert/strict");
    const fs = require("node:fs");
    const project = process.argv[4];
    assert.deepEqual(process.argv.slice(2), ["build", "--project", project, "--root", ".", "--no-tracing"]);
    for (const key of ["RUST_LOG", "TRACING_CHROME", "TURBOPACK_TRACING", "NAPI_RS_NATIVE_LIBRARY_PATH", "DISABLE_PERSISTENT_CACHE"]) {
      assert.equal(process.env[key], undefined);
    }
    const failure = process.env.TEST_FAILURE;
    require.extensions[".node"] = require.extensions[".js"];
    if (failure !== "binding") require("../../pack/cjs/binding.js");
    fs.mkdirSync(project + "/dist");
    fs.writeFileSync(project + "/dist/index.html", failure === "html" ? "" : '<script src="entry.js"></script>');
    fs.writeFileSync(project + "/dist/entry.js", failure === "js" ? "" : "ok");
    const config = JSON.parse(fs.readFileSync(project + "/utoopack.json"));
    if (config.persistentCaching) {
      const version = failure === "dirty" ? "temp" : "aaaaaaa";
      const db = project + "/" + config.cacheDirectory + "/.cache/" + version;
      fs.mkdirSync(db, { recursive: true });
      fs.writeFileSync(db + "/CURRENT", "1");
      fs.writeFileSync(db + "/00001234.sst", failure === "snapshot" ? "" : "data");
    }
  `,
  );
}

test("verify runs each CLI with a clean environment and leaves a warm cache", (t) => {
  const { run, write, path } = fixture(t);
  mockCli(write);
  run("prepare");
  const log = run("verify", {
    RUST_LOG: "debug",
    TRACING_CHROME: "1",
    TURBOPACK_TRACING: "pack",
    NAPI_RS_NATIVE_LIBRARY_PATH: "/wrong",
    DISABLE_PERSISTENT_CACHE: "1",
  });
  assert.equal(log.match(/Loaded .*pack\.test\.node/g)?.length, 4);
  for (const name of Object.keys(expected)) {
    assert(existsSync(path(`${work}/${name}/dist/entry.js`)));
  }
  assert(
    existsSync(path(`${work}/antd-warm/.turbopack/.cache/aaaaaaa/CURRENT`)),
  );
  assert.throws(() => run("verify"), /Stale/);
});

test("verify rejects invalid bindings, outputs and persistent caches", (t) => {
  const { run, write } = fixture(t);
  mockCli(write);
  for (const [failure, reason] of [
    ["binding", /local Pack native binding/],
    ["fallback", /Unexpected Pack binding outside/],
    ["html", /No JS entry/],
    ["js", /Missing or empty/],
    ["dirty", /Temporary Pack cache/],
    ["snapshot", /Missing persistent cache snapshot/],
  ]) {
    run("prepare");
    assert.throws(() => run("verify", { TEST_FAILURE: failure }), reason);
  }
});
