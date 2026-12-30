const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { test } = require("node:test");

test("the built WASM needs no host imports outside wasm-bindgen", async () => {
  // Check the artifact distributed to both the main thread and workers.
  const bytes = readFileSync(require.resolve("../esm/utoo/index_bg.wasm"));
  const module = await WebAssembly.compile(bytes);
  const hostImports = WebAssembly.Module.imports(module).filter(
    (entry) => entry.module !== "./index_bg.js",
  );
  assert.deepEqual(hostImports, []);
});
