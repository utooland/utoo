const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const path = require("node:path");
const test = require("node:test");

const pkg = require("../package.json");
const binPath = path.resolve(__dirname, "../bin/run.js");

test("up --version outputs the @utoo/pack-cli package version", () => {
  const { status, error, stdout, stderr } = spawnSync(
    process.execPath,
    [binPath, "--version"],
    { encoding: "utf8", timeout: 10_000 },
  );
  if (error) throw error;
  assert.equal(status, 0, stdout + stderr);
  assert.equal(stdout.trim(), pkg.version);
  assert.notEqual(stdout.trim(), "0.0.0");
});

test("up --help displays the @utoo/pack-cli package version", () => {
  const { status, error, stdout, stderr } = spawnSync(
    process.execPath,
    [binPath, "--help"],
    { encoding: "utf8", timeout: 10_000 },
  );
  if (error) throw error;
  assert.equal(status, 0, stdout + stderr);
  assert.match(stdout, new RegExp(`\\(up v${pkg.version.replaceAll(".", "\\.")}\\)`));
});
