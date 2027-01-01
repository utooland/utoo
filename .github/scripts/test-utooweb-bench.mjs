import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

// Exercise the actual workflow scripts offline, including set -e and pipefail.
function workflow(name) {
  return readFileSync(
    new URL(`../workflows/utooweb-${name}.yml`, import.meta.url),
    "utf8",
  );
}

function step(file, name) {
  const block = workflow(file)
    .split(`      - name: ${name}\n`)[1]
    ?.split("\n      - ")[0];
  assert.ok(block, name);
  return block
    .split("        run: |\n")[1]
    .split(/\n {0,9}\S/)[0]
    .replace(/^ {10}/gm, "");
}

const head = "a".repeat(40);
const base = "b".repeat(40);
const build = "c".repeat(40);
const marker = "<!-- utooweb-bench-report -->";
const runUrl = "https://example.test/actions/runs/42";

function sandbox(t) {
  const cwd = mkdtempSync(join(tmpdir(), "utooweb-bench-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  return cwd;
}

function execute(cwd, script, env) {
  const result = spawnSync("bash", ["-ec", script], {
    cwd,
    encoding: "utf8",
    env: {
      PATH: process.env.PATH,
      GITHUB_OUTPUT: join(cwd, "outputs"),
      ...env,
    },
  });
  assert.ifError(result.error);
  return result;
}

function comment(t, { report, existing = [], sha = head, fail = false } = {}) {
  const cwd = sandbox(t);
  if (report) {
    mkdirSync(join(cwd, "bench-report"));
    writeFileSync(join(cwd, "bench-report/pr-comment.md"), report);
  }
  const mock = `
    gh() {
      [[ "$1" == api ]] || return 9
      case "$2" in
        */pulls/*) echo "$CURRENT_SHA" ;;
        */issues/*/comments*)
          echo '[]'
          echo "$PAGE"
          if [[ "$FAIL" == true ]]; then return 1; fi
          ;;
        --method) echo "$3 $4" >> writes ;;
        *) return 9 ;;
      esac
    }
  `;
  writeFileSync(join(cwd, "writes"), "");
  const result = execute(
    cwd,
    mock + step("bench", "Create or update sticky PR comment"),
    {
      REPO: "org/test",
      PR_NUMBER: "17",
      CURRENT_SHA: sha,
      EXPECTED_HEAD_SHA: head,
      RUN_URL: runUrl,
      REPORT_OUTCOME: report ? "success" : "failure",
      PAGE: JSON.stringify(existing),
      FAIL: String(fail),
    },
  );
  const writes = readFileSync(join(cwd, "writes"), "utf8").trim();
  const body = writes
    ? JSON.parse(readFileSync(join(cwd, "comment-payload.json"), "utf8")).body
    : null;
  return { ...result, writes, body };
}

test("missing artifact updates the existing report with a commit and run link", (t) => {
  const existing = [
    { id: 5, user: { login: "other[bot]" }, body: marker },
    { id: 6, user: { login: "github-actions[bot]" }, body: marker },
  ];
  const result = comment(t, { existing });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.writes, "PATCH repos/org/test/issues/comments/6");
  assert.ok(result.body.startsWith(marker));
  assert.ok(result.body.includes(head.slice(0, 9)));
  assert.ok(result.body.includes(runUrl));
});

test("a failed page of comments never creates a duplicate", (t) => {
  const result = comment(t, { report: marker, fail: true });
  assert.notEqual(result.status, 0);
  assert.equal(result.writes, "");
});

test("creates a report only for the current PR head", (t) => {
  const report = `${marker}\n## Results\n`;
  const current = comment(t, { report });
  assert.equal(current.status, 0, current.stderr);
  assert.equal(current.writes, "POST repos/org/test/issues/17/comments");
  assert.equal(current.body, report);
  const stale = comment(t, { report, sha: base });
  assert.equal(stale.status, 0, stale.stderr);
  assert.equal(stale.writes, "");
});

test("label runs never own or replace the required Web check", () => {
  const ci = workflow("ci");
  assert.doesNotMatch(ci, /\blabeled\b/);
  assert.match(ci, /  pull_request:\n    types: \[opened, synchronize, reopened\]/);
  assert.match(ci, /^    name: utooweb-ci-success$/m);
  assert.match(ci, /uses: \.\/\.github\/workflows\/utooweb-build\.yml/);

  const build = workflow("build");
  assert.match(build, /^  workflow_call:$/m);
  assert.match(build, /  pull_request:\n    types: \[labeled\]/);
  assert.doesNotMatch(build, /utooweb-ci-success|pull_request_target|: write/);
  assert.match(build, /github\.event\.label\.name == 'bench:web-full'/);
  assert.match(build, /needs\.web_changes\.outputs\.reused != 'true'/);
  assert.match(build, /actions\/workflows\/utooweb-ci\.yml\/runs/);
  assert.match(workflow("bench"), /workflows: \["utooweb-ci", "utooweb-build"\]/);
});

test("required Web check accepts only a passing build or an intentional no-code skip", (t) => {
  const cwd = sandbox(t);
  const check = step("ci", "Check success");
  function passes(changes, code, build) {
    return execute(cwd, check, {
      CHANGES: changes,
      CODE: code,
      BUILD: build,
    }).status === 0;
  }
  assert.ok(passes("success", "true", "success"));
  assert.ok(passes("success", "false", "skipped"));
  assert.ok(!passes("success", "true", "skipped"));
  assert.ok(!passes("success", "", "skipped"));
  for (const result of ["failure", "cancelled"]) {
    assert.ok(!passes(result, "false", "skipped"));
    assert.ok(!passes("success", "true", result));
    assert.ok(!passes("success", "false", result));
  }
});

const release = {
  pr_number: 17,
  head_sha: head,
  base_sha: base,
  build_sha: build,
  build_profile: "release",
};

test("the release candidate records the head and the actual merge being tested", (t) => {
  const cwd = sandbox(t);
  const result = execute(
    cwd,
    `git() {
      [[ "$1" == rev-parse && "$2" == "HEAD^1" ]] || return 9
      echo "$MERGE_BASE"
    }
    npm() {
      local name="mock-$(basename "$4").tgz"
      echo tarball > "candidate-artifact/$name"
      echo "$name"
    }\n` + step("build", "Pack @utoo/web benchmark candidate"),
    {
      PR_NUMBER: "17",
      HEAD_SHA: head,
      MERGE_BASE: base,
      GITHUB_SHA: build,
      WASM_PROFILE: "release",
      FULL_BENCH: "true",
    },
  );
  assert.equal(result.status, 0, result.stderr);
  const dir = join(cwd, "candidate-artifact");
  const metadata = JSON.parse(readFileSync(join(dir, "metadata.json"), "utf8"));
  assert.deepEqual(metadata, { ...release, is_full_bench: true });
});

test("a full benchmark can only reuse the same PR, head, base and release build", (t) => {
  const cwd = sandbox(t);
  const dir = join(cwd, "candidate-artifact");
  mkdirSync(dir);
  for (const file of ["utoo-web.tgz", "pack-shared.tgz"]) {
    writeFileSync(join(dir, file), "tarball");
  }
  const metadata = join(dir, "metadata.json");
  function reuse(changes, previousRun = "42") {
    writeFileSync(join(cwd, "outputs"), "");
    writeFileSync(metadata, JSON.stringify({ ...release, ...changes }));
    const result = execute(
      cwd,
      `gh() {
        case "$2" in
          */git/commits/*) echo "$MERGE_BASE" ;;
          "repos/$GITHUB_REPOSITORY/actions/workflows/utooweb-ci.yml/runs?event=pull_request&status=success&head_sha=$HEAD_SHA&per_page=1")
            echo "$PREVIOUS_RUN" ;;
          download) return 0 ;;
          *) return 9 ;;
        esac
      }\n` +
        step("build", "Reuse the tested release for a full benchmark"),
      {
        GITHUB_REPOSITORY: "org/test",
        PREVIOUS_RUN: previousRun,
        PR_NUMBER: "17",
        HEAD_SHA: head,
        MERGE_BASE: base,
        GITHUB_SHA: build,
      },
    );
    assert.equal(result.status, 0, result.stderr);
    return readFileSync(join(cwd, "outputs"), "utf8");
  }
  assert.match(reuse({}), /^matched=true$/m);
  assert.equal(JSON.parse(readFileSync(metadata, "utf8")).is_full_bench, true);
  assert.equal(reuse({}, ""), "");
  for (const changes of [
    { pr_number: 18 },
    { head_sha: base },
    { base_sha: head },
    { build_sha: base },
    { build_profile: "release-local" },
  ]) {
    assert.equal(reuse(changes), "");
  }
  rmSync(join(dir, "utoo-web.tgz"));
  assert.equal(reuse({}), "");
});

test("only release artifacts for the triggering head are benchmarked", (t) => {
  const cwd = sandbox(t);
  mkdirSync(join(cwd, "candidate-meta"));
  function resolve(metadata) {
    writeFileSync(join(cwd, "outputs"), "");
    const file = join(cwd, "candidate-meta/metadata.json");
    writeFileSync(file, JSON.stringify(metadata));
    const result = execute(cwd, step("bench", "Validate candidate metadata"), {
      EVENT_NAME: "workflow_run",
      FOUND: "true",
      FALLBACK_SHA: head,
      RUN_ID: "42",
    });
    assert.equal(result.status, 0, result.stderr);
    return readFileSync(join(cwd, "outputs"), "utf8");
  }
  assert.match(resolve(release), /^rounds=1$/m);
  assert.match(resolve({ ...release, is_full_bench: true }), /^rounds=3$/m);
  for (const invalid of [
    { head_sha: base },
    { build_profile: "release-local" },
    { build_sha: "" },
    { pr_number: 0 },
  ]) {
    assert.match(resolve({ ...release, ...invalid }), /^should_run=false$/m);
  }
});

test("a label added during CI promotes the run and stale heads stay out of the queue", (t) => {
  const cwd = sandbox(t);
  function request(sha, labels) {
    writeFileSync(join(cwd, "outputs"), "");
    const result = execute(
      cwd,
      'gh() { echo "$PR"; }\n' + step("bench", "Check current PR and labels"),
      {
        GITHUB_REPOSITORY: "org/test",
        PR_NUMBER: "17",
        HEAD_SHA: head,
        ROUNDS: "1",
        PR: JSON.stringify({ state: "open", head: { sha }, labels }),
      },
    );
    assert.equal(result.status, 0, result.stderr);
    return readFileSync(join(cwd, "outputs"), "utf8");
  }
  assert.match(request(head, [{ name: "unrelated" }]), /^rounds=1$/m);
  assert.match(request(head, [{ name: "bench:web-full" }]), /^rounds=3$/m);
  assert.equal(request(base, []), "");
});
