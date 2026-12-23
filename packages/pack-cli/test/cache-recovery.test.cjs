const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");

test("up build reports an unreadable cache once and continues", (t) => {
  const project = fs.mkdtempSync(path.join(os.tmpdir(), "up-cache-recovery-"));
  t.after(() => fs.rmSync(project, { recursive: true, force: true }));
  fs.writeFileSync(
    path.join(project, "index.js"),
    'console.log("cache test");',
  );
  fs.writeFileSync(
    path.join(project, "utoopack.json"),
    JSON.stringify({
      entry: [{ name: "main", import: "./index.js" }],
      persistentCaching: true,
      cacheDirectory: "./cache",
      output: { path: "./dist", filename: "[name].js", clean: true },
    }),
  );

  function build() {
    const { status, error, stdout, stderr } = spawnSync(
      process.execPath,
      [path.resolve(__dirname, "../bin/run.js"), "build", "--root", project],
      {
        cwd: project,
        env: { ...process.env, TURBO_ENGINE_IGNORE_DIRTY: "1" },
        encoding: "utf8",
        timeout: 30_000,
      },
    );
    if (error) throw error;
    assert.equal(status, 0, stdout + stderr);
    assert.ok(fs.statSync(path.join(project, "dist/main.js")).size > 0);
    return stderr;
  }

  const warning = /Turbopack's persistent cache has been deleted/g;
  assert.doesNotMatch(build(), warning);
  const cache = path.join(project, "cache");
  const tables = fs
    .readdirSync(cache, { recursive: true })
    .filter((name) => name.endsWith(".sst"));
  assert.ok(tables.length > 0, "Expected a persisted cache");
  for (const table of tables) fs.unlinkSync(path.join(cache, table));

  const stderr = build();
  assert.equal(stderr.match(warning)?.length, 1, stderr);
  assert.match(stderr, /because it could not be read/);
  assert.doesNotMatch(build(), warning);
});
