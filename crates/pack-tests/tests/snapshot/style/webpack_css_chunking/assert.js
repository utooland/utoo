const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const output = path.join(__dirname, "output");

function initialChunks(entry) {
  const bootstrap = fs.readFileSync(path.join(output, entry + ".js"), "utf8");
  const runtimeParams = bootstrap.match(/\{"otherChunks":[^\n]*\}/u);
  assert.ok(runtimeParams, "missing bootstrap chunk list for " + entry);
  return JSON.parse(runtimeParams[0]).otherChunks.map((chunk) =>
    typeof chunk === "string" ? chunk : chunk.path,
  );
}

function initialCss(entry) {
  return initialChunks(entry).filter((name) => name.endsWith(".css"));
}

function selectors(filename) {
  const css = fs.readFileSync(path.join(output, filename), "utf8");
  return Array.from(css.matchAll(/\.([a-z-]+)\s*\{/gu), (match) => match[1]);
}

const remainders = {
  a: ["before-a", "rare-ab", "mixed", "after-a"],
  b: ["rare-ab", "mixed", "only-b"],
  c: ["only-c", "mixed"],
  d: ["only-d"],
  e: ["only-e"],
};
const [common] = initialCss("a");
assert.ok(common, "entry a must load a common stylesheet");
// Entries b and c import the shared styles in opposite orders. The first
// declared entry (b) wins the tie, regardless of graph traversal order.
assert.deepEqual(selectors(common), ["shared-y", "shared-x"]);

const initialFiles = new Set([common]);
for (const [entry, expected] of Object.entries(remainders)) {
  const css = initialCss(entry);
  assert.equal(css.length, 2, "expected common and entry CSS for " + entry);
  assert.equal(css[0], common, "common CSS must load first for " + entry);
  assert.deepEqual(selectors(css[1]), expected, "entry CSS for " + entry);
  initialFiles.add(css[1]);
}

const unrelated = initialCss("f");
assert.equal(unrelated.length, 1);
assert.deepEqual(selectors(unrelated[0]), ["only-f"]);
initialFiles.add(unrelated[0]);

for (const filename of initialFiles) {
  assert.match(filename, /^[a-z0-9_-]{13}\.css$/u);
}

function deferredSelectors(entry) {
  const deferred = new Set(
    initialChunks(entry)
      .filter((filename) => filename.endsWith(".js"))
      .flatMap((filename) => {
        const js = fs.readFileSync(path.join(output, filename), "utf8");
        return Array.from(js.matchAll(/"([a-z0-9_-]{13}\.css)"/gu), (match) => match[1]);
      })
      .filter((filename) => !initialFiles.has(filename)),
  );
  return Array.from(deferred).flatMap(selectors);
}

// Both entries request the same lazy module. Only f still needs mixed.css.
assert.deepEqual(deferredSelectors("c"), ["async-only"]);
assert.deepEqual(deferredSelectors("f"), ["async-only", "mixed"]);
