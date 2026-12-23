const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const output = path.join(__dirname, "output");
const files = fs
  .readdirSync(output)
  .filter((file) => file.endsWith(".js"))
  .map((file) => fs.readFileSync(path.join(output, file), "utf8"));

const markerChunk = (marker) => {
  const matches = files.filter((code) => code.includes(marker));
  assert.equal(matches.length, 1, `expected one chunk containing ${marker}`);
  return matches[0];
};

// At 96 bytes the two modules fit together only if they are minified before chunking.
assert.notEqual(
  markerChunk("max-chunk-size-alpha"),
  markerChunk("max-chunk-size-beta"),
  "the unminified modules must split at 96 bytes even with a one-chunk count target",
);
