import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  compareSemver,
  parseSemver,
  selectPackSharedVersion,
} from "./resolve-pack-shared-version.mjs";

const scriptPath = fileURLToPath(
  new URL("./resolve-pack-shared-version.mjs", import.meta.url),
);
const releaseWorkflow = readFileSync(
  new URL("../workflows/utooweb-release.yml", import.meta.url),
  "utf8",
);

test("latest tag always selects dist-tags.latest even when beta is newer", () => {
  const version = selectPackSharedVersion(
    { latest: "1.6.25", beta: "1.6.26-beta.0" },
    "latest",
  );
  assert.equal(version, "1.6.25");
});

test("prerelease tag selects tag version when newer than latest", () => {
  const version = selectPackSharedVersion(
    { latest: "1.6.25", beta: "1.6.26-beta.0" },
    "beta",
  );
  assert.equal(version, "1.6.26-beta.0");
});

test("stale prerelease tags fall back to latest", () => {
  assert.equal(
    selectPackSharedVersion(
      { latest: "1.6.25", alpha: "1.5.40-alpha.3" },
      "alpha",
    ),
    "1.6.25",
  );
  assert.equal(
    selectPackSharedVersion(
      { latest: "1.6.25", beta: "1.6.25-beta.0" },
      "beta",
    ),
    "1.6.25",
  );
});

test("missing dist-tag falls back to latest", () => {
  assert.equal(selectPackSharedVersion({ latest: "1.6.25" }, "beta"), "1.6.25");
});

test("compareSemver handles prerelease numeric, lexical, and length ordering", () => {
  assert.equal(compareSemver("1.6.26-beta.10", "1.6.26-beta.2"), 1);
  assert.equal(compareSemver("1.6.26-alpha.1", "1.6.26-beta.0"), -1);
  assert.equal(compareSemver("1.6.26-beta", "1.6.26-beta.0"), -1);
  assert.equal(compareSemver("1.6.26-beta.0", "1.6.26"), -1);
  assert.equal(compareSemver("1.6.26", "1.6.26"), 0);
});

test("rejects missing latest or invalid SemVer values", () => {
  assert.throws(() => parseSemver("invalid"), /Invalid SemVer version/);
  assert.throws(
    () => parseSemver(123),
    /Invalid SemVer version: expected string/,
  );
  assert.throws(
    () => selectPackSharedVersion({ beta: "1.6.26-beta.0" }, "beta"),
    /Missing @utoo\/pack-shared dist-tags\.latest/,
  );
  assert.throws(
    () => selectPackSharedVersion({ latest: "not-a-version" }, "latest"),
    /Invalid SemVer version/,
  );
  assert.throws(
    () =>
      selectPackSharedVersion(
        { latest: "1.6.25", beta: "bad-beta" },
        "beta",
      ),
    /Invalid SemVer version/,
  );
});

test("CLI respects PACK_SHARED_VERSION override", () => {
  const output = execFileSync(process.execPath, [scriptPath, "beta"], {
    encoding: "utf8",
    env: { ...process.env, PACK_SHARED_VERSION: "1.6.26-beta.0" },
  });
  assert.equal(output.trim(), "1.6.26-beta.0");

  assert.throws(() =>
    execFileSync(process.execPath, [scriptPath, "beta"], {
      encoding: "utf8",
      env: { ...process.env, PACK_SHARED_VERSION: "invalid-ver" },
      stdio: "pipe",
    }),
  );
});

test("utooweb-release workflow resolves and pins @utoo/pack-shared before publish", () => {
  assert.match(
    releaseWorkflow,
    /PACK_SHARED_VERSION=\$\(node \.github\/scripts\/resolve-pack-shared-version\.mjs "\$\{TAG\}"\)/,
  );
  assert.match(
    releaseWorkflow,
    /npm pkg set "dependencies\.@utoo\/pack-shared=\$\{PACK_SHARED_VERSION\}" --workspace=@utoo\/web/,
  );
});
