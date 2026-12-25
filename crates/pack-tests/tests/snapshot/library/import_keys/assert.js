const assert = require("node:assert/strict");
const fs = require("node:fs");
const vm = require("node:vm");

const code = fs.readFileSync("output/main.js", "utf8");
assert.equal(code.split("currentValue").length - 1, 1);
assert.equal(code.split("readValue").length - 1, 1);
for (const commonjs of [true, false]) {
  const reads = [];
  let version = 0;
  const external = {
    __esModule: true,
    get default() {
      reads.push("default");
      return {
        version: ++version,
        readValue(value) {
          return this.version + value;
        },
      };
    },
    get currentValue() {
      reads.push("named");
      return version * 10;
    },
  };
  const sandbox = { URL };
  if (commonjs) {
    sandbox.module = { exports: {} };
    sandbox.exports = sandbox.module.exports;
    sandbox.require = (name) => {
      assert.equal(name, "external");
      return external;
    };
  } else {
    sandbox.External = external;
  }
  vm.runInNewContext(code, sandbox, { timeout: 2000 });
  const lib = commonjs ? sandbox.module.exports : sandbox.Library;
  assert.deepEqual(reads, []);
  assert.deepEqual([...lib.read()], [11, 22, 33, 44, 55, 66, 77, 88]);
  assert.deepEqual(reads, Array(8).fill(["default", "named"]).flat());
  assert.equal(lib.withLocal(9), 18);
  const failure = new Error("changed external");
  Object.defineProperty(external, "default", {
    get() {
      throw failure;
    },
  });
  assert.throws(lib.read, (error) => error === failure);
}
