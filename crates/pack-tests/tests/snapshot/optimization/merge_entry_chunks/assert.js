const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const output = path.join(__dirname, "output");
const read = (file) => fs.readFileSync(path.join(output, file), "utf8");
const { modules, entrypoints, assets } = JSON.parse(read("stats.json"));

function chunkFor(name) {
  const matches = modules.filter((m) => m.name.endsWith("/input/" + name));
  assert.equal(matches.length, 1, name);
  assert.equal(matches[0].chunks.length, 1, name);
  return matches[0].chunks[0];
}

assert.equal(chunkFor("a.js"), "a.js");
assert.equal(chunkFor("b.js"), "b.js");
const shared = chunkFor("shared.js");
const mixed = chunkFor("mixed.js");
// Stats are sorted in snapshots. Identify the runtime by its shared ownership.
const runtimes = entrypoints.a.chunks.filter(
  (file) => file !== shared && entrypoints.b.chunks.includes(file),
);
assert.equal(runtimes.length, 1);
const [runtime] = runtimes;
assert.deepEqual(entrypoints.a.chunks, ["a.js", shared, mixed, runtime].sort());
assert.deepEqual(entrypoints.b.chunks, ["b.js", shared, runtime].sort());
const initial = new Set([...entrypoints.a.chunks, ...entrypoints.b.chunks]);
const lazy = assets
  .map((asset) => asset.name)
  .filter((file) => !initial.has(file));
assert.equal(lazy.length, 1, "only the lazy module should be outside both initial groups");

// Execute each page in a fresh browser context so a previously registered
// factory cannot hide a missing chunk or a stale reference in otherChunks.
async function start(page, dependencies) {
  const requests = [];
  const scripts = [];
  const document = {
    createElement: () => ({}),
    querySelectorAll: () => [],
    head: {
      getElementsByTagName: (tag) => (tag === "script" ? scripts : []),
      appendChild(script) {
        const name = path.basename(script.src);
        requests.push(name);
        execute(name);
      },
    },
  };
  const context = vm.createContext({ document, URL, setTimeout, clearTimeout });
  context.self = context;
  function execute(file) {
    document.currentScript = {
      src: "https://cdn.example/" + file,
      getAttribute(name) {
        return this[name];
      },
      addEventListener() {},
    };
    scripts.push(document.currentScript);
    vm.runInContext(read(file), context, { filename: file });
  }
  for (const file of [...dependencies, page, runtime]) execute(file);
  await new Promise(setImmediate);
  assert.deepEqual(requests, [], "the bootstrap should only reference registered chunks");
  return { context, requests };
}

async function main() {
  const a = await start("a.js", [shared, mixed]);
  assert.equal(a.context.result, "a:shared:mixed");
  const b = await start("b.js", [shared]);
  assert.equal(b.context.result, "b:shared");
  // Only a needs mixed.js at startup. The lazy import from b still needs its URL.
  // Script loading is synchronous here. A missing registration must fail the
  // test even if its unresolved promise would otherwise let Node exit cleanly.
  const module = await Promise.race([
    b.context.load(),
    new Promise((_, reject) =>
      setImmediate(() => reject(new Error("lazy import did not resolve"))),
    ),
  ]);
  assert.equal(module.value, "lazy:mixed");
  assert.deepEqual(b.requests.sort(), [mixed, ...lazy].sort());
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
