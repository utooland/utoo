const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const outputDir = path.join(__dirname, "output");
const lists = [];
const registrations = [];
for (const file of fs.readdirSync(outputDir)) {
  if (!file.endsWith(".js") || file === "main.js") continue;
  vm.runInNewContext(fs.readFileSync(path.join(outputDir, file), "utf8"), {
    document: { currentScript: file },
    TURBOPACK: registrations,
    TURBOPACK_CHUNK_LISTS: lists,
  });
}

// Count registered module IDs without counting imports inside the factories.
const sharedChunks = registrations.flatMap(([file, ...items]) =>
  items
    .filter(
      (id) =>
        typeof id === "string" && id.endsWith("/shared.js [client] (ecmascript)"),
    )
    .map(() => file),
);
assert.equal(sharedChunks.length, 1, "expected a single shared module factory");

const entries = lists.filter((list) => list.source === "entry");
const dynamic = lists.filter((list) => list.source === "dynamic");
assert.equal(entries.length, 1);
assert.equal(dynamic.length, 2);
for (const { chunks } of dynamic) {
  assert.ok(chunks.includes(sharedChunks[0]));
  assert.ok(chunks.every((chunk) => !entries[0].chunks.includes(chunk)));
}
