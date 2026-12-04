import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const workflow = readFileSync(
  new URL("../workflows/pack-release.yml", import.meta.url),
  "utf8",
);
const waitStep = workflow.match(
  /^      - name: Wait for ecosystem packages\n(?:^        [^\n]*\n)*?^        run: \|\n((?:^          [^\n]*\n|^\n)+)/m,
);
assert.ok(waitStep, "expected the release workflow's npm readiness step");
const script = waitStep[1].replace(/^ {10}/gm, "");

function runWaitStep(missingPackage, availableAfter) {
  const registry = `
    npm() {
      [[ "$1" == view && "$2" == @utoo/*@"$VERSION" ]] || return 2
      case "$3" in
        version) printf '%s\\n' "$VERSION" ;;
        dist.tarball) printf 'https://registry.npmjs.org/%s\\n' "$2" ;;
        *) return 2 ;;
      esac
    }
    curl() {
      [[ " $* " == *" --head "* && " $* " == *" --fail "* ]] || return 2
      url=""
      for arg in "$@"; do url="$arg"; done
      url_prefix=https://registry.npmjs.org/
      [[ "$url" == "$url_prefix"@utoo/*@"$VERSION" ]] || return 2
      if [[ "$url" == "$url_prefix$MISSING_PACKAGE@$VERSION" ]] &&
         (( attempt < AVAILABLE_AFTER )); then
        return 22
      fi
    }
    sleep() { :; }
  `;
  const result = spawnSync("bash", ["-c", registry + script], {
    encoding: "utf8",
    env: {
      ...process.env,
      VERSION: "1.6.14",
      MISSING_PACKAGE: missingPackage,
      AVAILABLE_AFTER: String(availableAfter),
    },
  });
  assert.ifError(result.error);
  return result;
}

test("proceeds immediately when all tarballs are available", () => {
  const { status, stdout } = runWaitStep("@utoo/pack", 1);
  assert.equal(status, 0, stdout);
  assert.doesNotMatch(stdout, /Waiting for/);
});

test("retries when metadata is visible before the Pack tarball", () => {
  const { status, stdout } = runWaitStep("@utoo/pack", 2);
  assert.equal(status, 0, stdout);
  assert.match(stdout, /Waiting for @utoo\/pack@1\.6\.14 \(attempt 1\/18\)/);
  assert.match(stdout, /All ecosystem packages are available on npm/);
});

test("fails if an optional native tarball stays unavailable", () => {
  const { status, stdout } = runWaitStep("@utoo/pack-win32-x64-msvc", 19);
  assert.equal(status, 1, stdout);
  assert.match(
    stdout,
    /Waiting for @utoo\/pack-win32-x64-msvc@1\.6\.14 .*18\/18/,
  );
  assert.match(stdout, /ecosystem tests were not started/);
});
