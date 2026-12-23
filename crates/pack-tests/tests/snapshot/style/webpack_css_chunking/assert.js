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

// x and y have different consumer sets and appear in opposite orders in b
// and c. Neither should cross a page rule or be loaded by an unrelated page.
const expectedOrder = {
  a: ["base", "before-a", "shared-x", "rare-ab", "mixed", "after-a", "late"],
  b: ["base", "rare-ab", "shared-y", "shared-x", "mixed", "only-b", "late"],
  c: ["base", "shared-x", "shared-y", "only-c", "mixed", "late"],
  d: ["base", "shared-y", "only-d", "late"],
  e: ["base", "only-e", "shared-y", "late"],
  f: ["only-f"],
};
const initialFiles = new Set();
for (const [entry, expected] of Object.entries(expectedOrder)) {
  const css = initialCss(entry);
  assert.deepEqual(css.flatMap(selectors), expected, "CSS order for " + entry);
  for (const filename of css) {
    assert.match(filename, /^[a-z0-9_-]{13}\.css$/u);
    initialFiles.add(filename);
  }
}

// Mixed initial/lazy styles are shared at startup too, including the suffix
// after each page's local styles.
const initialStyles = Array.from(initialFiles).flatMap(selectors);
for (const style of ["base", "shared-x", "shared-y", "mixed", "late"]) {
  assert.equal(
    initialStyles.filter((name) => name === style).length,
    1,
    "one shared copy of " + style,
  );
}

// External imports are emitted at the beginning of their file. The theme
// import must stay after base.css and before only-e.css's own declarations.
const guarded = initialCss("e");
const theme = guarded.find((name) => selectors(name).includes("only-e"));
assert.ok(theme);
assert.ok(guarded.indexOf(theme) > 0);
assert.match(
  fs.readFileSync(path.join(output, theme), "utf8"),
  /@import[^;]*theme\.css[^;]*;.*\.only-e/su,
);

function deferredSelectors(entry) {
  const deferred = new Set(
    initialChunks(entry)
      .filter((filename) => filename.endsWith(".js"))
      .flatMap((filename) => {
        const js = fs.readFileSync(path.join(output, filename), "utf8");
        return Array.from(js.matchAll(/"([a-z0-9_-]{13}\.css)"/gu), (match) => match[1]);
      }),
  );
  return Array.from(deferred).flatMap(selectors);
}

// Both entries request the same lazy module. Only f still needs the mixed styles.
assert.deepEqual(deferredSelectors("c"), ["async-only"]);
assert.deepEqual(deferredSelectors("f"), ["base", "async-only", "mixed", "late"]);
