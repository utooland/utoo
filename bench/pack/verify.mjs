import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { lstatSync, readdirSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { basename, dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { isMainThread } from "node:worker_threads";
import {
  cacheDirectory,
  caseConfig,
  cases,
  checkedPath,
  checkRoot,
  workDir,
} from "./cases.mjs";

const cli = "packages/pack-cli/bin/run.js";

function buildEnvironment() {
  const env = { ...process.env };
  for (const key of [
    "TRACING_CHROME",
    "TURBOPACK_TRACING",
    "TURBOPACK_TRACE_SERVER",
    "TURBOPACK_TASK_STATISTICS",
    "RUST_LOG",
    "XCODE_PROFILE",
    "ANALYZE",
    "NAPI_RS_NATIVE_LIBRARY_PATH",
    "NAPI_RS_FORCE_WASI",
    "NAPI_RS_WASI_FLAVOR",
    "DISABLE_PERSISTENT_CACHE",
    "TURBO_ENGINE_READ_ONLY",
    "TURBO_ENGINE_VERSION",
    "TURBO_ENGINE_DISABLE_VERSIONING",
  ]) {
    delete env[key];
  }
  return env;
}

// Observe the CLI's actual CJS loader after the build. Requiring a .node file
// separately would miss a fallback to a published package or WASI.
function checkBinding() {
  const cjs = resolve("packages/pack/cjs");
  const binding = createRequire(import.meta.url).cache[
    resolve(cjs, "binding.js")
  ];
  const native = binding?.children.find(
    (child) =>
      child.filename.endsWith(".node") && child.exports === binding.exports,
  );
  assert(native?.loaded, "CLI did not load the local Pack native binding");
  assert.equal(
    dirname(checkedPath(native.filename)),
    cjs,
    `Unexpected Pack binding outside ${cjs}: ${native.filename}`,
  );
  assert.match(basename(native.filename), /^pack\..+\.node$/);
  assert.equal(typeof native.exports.projectNew, "function");
  assert.equal(
    typeof native.exports.projectWriteAllEntrypointsToDisk,
    "function",
  );
  console.log(`Loaded ${native.filename}`);
}

function nonempty(path) {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  return stat?.isFile() && stat.size > 0;
}

function checkOutput(project) {
  const dist = checkedPath(`${project}/dist`);
  const html = readFileSync(checkedPath(`${dist}/index.html`), "utf8");
  const scripts = [
    ...html.matchAll(/<script\b[^>]*\bsrc=["'](?:\.?\/)?([^"']+\.js)["']/gi),
  ];
  assert(scripts.length, `No JS entry in ${dist}/index.html`);
  const files = readdirSync(dist, { recursive: true });
  for (const [, file] of scripts) {
    assert(
      files.includes(file) && nonempty(`${dist}/${file}`),
      `Missing or empty ${dist}/${file}`,
    );
  }
}

function checkCache(project, persistentCaching) {
  const cache = `${project}/${cacheDirectory}/.cache`;
  if (!persistentCaching) {
    assert(
      !lstatSync(cache, { throwIfNoEntry: false }),
      `Unexpected cache in ${project}`,
    );
    return;
  }

  // A dirty build's "temp" database is discarded on every startup.
  const versions = readdirSync(checkedPath(cache), { withFileTypes: true });
  assert(
    !versions.some(({ name }) => name === "temp"),
    "Temporary Pack cache. Set TURBO_ENGINE_IGNORE_DIRTY=1 for both verification and timing with a dirty local build.",
  );
  // TurboPersistence initializes CURRENT even for an empty database.
  // Require a nonempty data file in the same version directory.
  const populated = versions.some((version) => {
    if (!version.isDirectory() || version.name === "unversioned") return false;
    const db = `${cache}/${version.name}`;
    return (
      nonempty(`${db}/CURRENT`) &&
      readdirSync(db).some(
        (name) => /\.(sst|blob)$/.test(name) && nonempty(`${db}/${name}`),
      )
    );
  });
  assert(populated, `Missing persistent cache snapshot in ${cache}`);
}

function verify(scenario) {
  const project = `${workDir}/${scenario.name}`;
  const config = JSON.parse(
    readFileSync(checkedPath(`${project}/utoopack.json`), "utf8"),
  );
  assert.deepEqual(
    config,
    caseConfig(scenario),
    `Unexpected config in ${project}`,
  );
  for (const dir of ["dist", cacheDirectory]) {
    assert(
      !lstatSync(`${project}/${dir}`, { throwIfNoEntry: false }),
      `Stale ${project}/${dir}. Run prepare.mjs first.`,
    );
  }

  console.log(`Verifying ${project}`);
  execFileSync(
    process.execPath,
    [
      "--import",
      import.meta.url,
      cli,
      "build",
      "--project",
      project,
      "--root",
      ".",
      "--no-tracing",
    ],
    { env: buildEnvironment(), stdio: "inherit" },
  );
  checkOutput(project);
  checkCache(project, scenario.persistentCaching);
  console.log(`Verified ${scenario.name}`);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  checkRoot();
  for (const scenario of cases) verify(scenario);
} else if (isMainThread && process.argv[1] === resolve(cli)) {
  // Preloaded only for untimed verification. Leave loader workers alone.
  process.on("exit", (code) => {
    if (code === 0) checkBinding();
  });
}
