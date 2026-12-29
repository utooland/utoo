import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { cases } from "./cases.mjs";

// CodSpeed's exec harness writes one walltime report for the entire suite.
const files = process.argv.slice(2);
assert.equal(files.length, 1, "Expected one CodSpeed results file");
const report = JSON.parse(readFileSync(files[0], "utf8"));
assert.equal(report.instrument.type, "walltime");
assert.equal(report.creator.name, "exec-harness");
assert.equal(report.benchmarks.length, cases.length, "Incomplete Pack results");

const names = new Set();
// A visual hint only. CodSpeed still applies its own regression threshold.
const reviewAtPercent = 10;
const lines = [
  "## Pack build times",
  "",
  "| Benchmark | Rounds | Median | Mean | Best | Rel. std. dev. |",
  "| --- | ---: | ---: | ---: | ---: | ---: |",
];

function ms(ns) {
  assert(Number.isFinite(ns) && ns > 0, "Invalid walltime duration");
  return `${(ns / 1e6).toFixed(1)} ms`;
}

for (const { name, stats } of report.benchmarks) {
  assert.match(name, /^build\/[a-z0-9-]+\/[a-z0-9-]+$/);
  assert(!names.has(name), "Duplicate Pack benchmark");
  names.add(name);
  const { rounds, min_ns, median_ns, mean_ns, stdev_ns } = stats;
  assert(Number.isSafeInteger(rounds) && rounds > 1, "Invalid round count");
  assert(Number.isFinite(stdev_ns) && stdev_ns >= 0, "Invalid deviation");
  // Match the CodSpeed CLI, which divides the sample deviation by Best.
  const relative = (100 * stdev_ns) / min_ns;
  const review = relative >= reviewAtPercent ? " (review)" : "";
  lines.push(
    `| \`${name}\` | ${rounds} | ${ms(median_ns)} | ${ms(mean_ns)} | ${ms(min_ns)} | ${relative.toFixed(1)}%${review} |`,
  );
}

lines.push(
  "",
  "Lower times are faster. Relative standard deviation uses Best as the denominator.",
  `At ${reviewAtPercent}% or higher, review the median and distribution in CodSpeed before attributing a change to code.`,
);
console.log(lines.join("\n"));
