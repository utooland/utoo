const assert = require("node:assert/strict");
const test = require("node:test");

test("loading the CLI build command leaves dev and analyzer APIs unloaded", () => {
  require("../cjs/index.js");
  require("../cjs/commands/build.js");

  assert.ok(require.cache[require.resolve("@utoo/pack/build")]);
  for (const entry of [
    "@utoo/pack",
    "@utoo/pack/analyze",
    "@utoo/pack/cjs/commands/analyze.js",
    "@utoo/pack/cjs/commands/dev.js",
  ]) {
    assert.equal(require.cache[require.resolve(entry)], undefined, entry);
  }
});
