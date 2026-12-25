const assert = require("node:assert/strict");
const fs = require("node:fs");
const vm = require("node:vm");

assert.deepEqual(fs.readdirSync("output"), ["main.js"]);
const code = fs.readFileSync("output/main.js", "utf8");
assert.doesNotMatch(code, /Failed to load script/);

for (const commonjs of [false, true]) {
  const external = { answer: 17 };
  const sandbox = { URL, evaluations: 0 };
  if (commonjs) {
    sandbox.module = { exports: {} };
    sandbox.exports = sandbox.module.exports;
    sandbox.require = (name) => {
      assert.equal(name, "external-value");
      return external;
    };
  } else {
    sandbox.ExternalValue = external;
  }
  vm.runInNewContext(code, sandbox, { timeout: 2000 });
  const lib = commonjs ? sandbox.module.exports : sandbox.Library;
  assert.equal(lib.answer, 17);
  external.answer = 23;
  assert.equal(lib.answer, 23);
  assert.equal(lib.count, 0);
  lib.increment();
  assert.equal(lib.count, 1);
  assert.equal(lib.url, "file:///ROOT/input/index.js");
  assert.deepEqual([...lib.keys], ["./value.js"]);
  assert.equal(sandbox.evaluations, 0);
  assert.equal(lib.read("./value.js"), 42);
  assert.equal(lib.read("./value.js"), 42);
  assert.equal(sandbox.evaluations, 1);
  assert.throws(() => lib.read("./missing.js"), { code: "MODULE_NOT_FOUND" });
}
