const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const path = require("node:path");
const test = require("node:test");

const pkg = require("../package.json");
const binPath = path.resolve(__dirname, "../bin/run.js");

function runUp(flag, env = process.env) {
  const { status, error, stdout, stderr } = spawnSync(
    process.execPath,
    [binPath, flag],
    { env, encoding: "utf8", timeout: 10_000 },
  );
  if (error) throw error;
  assert.equal(status, 0, stdout + stderr);
  return stdout;
}

for (const ci of ["false", "true"]) {
  test(`up --version prints only the package version with CI=${ci}`, () => {
    const stdout = runUp("--version", { ...process.env, CI: ci });
    assert.equal(stdout, `${pkg.version}\n`);
    assert.notEqual(stdout.trim(), "0.0.0");
  });
}

test("up --help displays the @utoo/pack-cli package version", () => {
  const stdout = runUp("--help");
  assert.ok(stdout.includes(`(up v${pkg.version})`), stdout);
});
