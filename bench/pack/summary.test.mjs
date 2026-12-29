import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), "pack-stats-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "123.json");
  const benchmarks = [
    "build/with-react/no-cache",
    "build/with-antd/no-cache",
    "build/with-antd/minify-no-cache",
    "build/with-antd/warm-cache",
  ].map((name) => ({
    name,
    stats: {
      rounds: 10,
      min_ns: 800_000_000,
      median_ns: 910_000_000,
      mean_ns: 950_000_000,
      stdev_ns: 40_000_000,
    },
  }));
  function run(...files) {
    const report = {
      creator: { name: "exec-harness" },
      instrument: { type: "walltime" },
      benchmarks,
    };
    writeFileSync(file, JSON.stringify(report));
    return execFileSync(
      process.execPath,
      [fileURLToPath(new URL("summary.mjs", import.meta.url)), file, ...files],
      { encoding: "utf8", stdio: "pipe" },
    );
  }
  return { benchmarks, run };
}

test("summary uses the measured rounds and CodSpeed's Best denominator", (t) => {
  const { benchmarks, run } = fixture(t);
  benchmarks[0].stats.stdev_ns = 80_000_000;
  const output = run();
  assert(
    output.includes("| 10 | 910.0 ms | 950.0 ms | 800.0 ms | 10.0% (review) |"),
  );
  assert.equal(output.match(/5\.0% \|/g)?.length, 3);
  for (const { name } of benchmarks) assert(output.includes(name));
});

test("summary rejects ambiguous, incomplete and invalid statistics", (t) => {
  const { benchmarks, run } = fixture(t);
  assert.throws(() => run("another.json"), /Expected one/);
  benchmarks[3].stats.min_ns = 0;
  assert.throws(run, /Invalid walltime/);
  benchmarks.pop();
  assert.throws(run, /Incomplete Pack/);
});
