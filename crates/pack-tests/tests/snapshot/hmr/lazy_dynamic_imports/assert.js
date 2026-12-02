const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const outputDir = path.join(__dirname, "output");
const files = fs.readdirSync(outputDir).filter((file) => file.endsWith(".js"));

// A dynamic chunk group already registers its own HMR list. The lazy manifest
// must not wrap that list in another one, since nested list updates panic.
const chunkListFiles = new Set(
  files.filter((file) =>
    fs
      .readFileSync(path.join(outputDir, file), "utf8")
      .startsWith('(globalThis["TURBOPACK_CHUNK_LISTS"]'),
  ),
);
const dynamicChunkLists = [...chunkListFiles].filter((file) =>
  fs.readFileSync(path.join(outputDir, file), "utf8").includes('source: "dynamic"'),
);
assert.equal(
  dynamicChunkLists.length,
  2,
  "the unnamed lazy group and the shared named group each need a dynamic HMR list",
);
for (const file of chunkListFiles) {
  const content = fs.readFileSync(path.join(outputDir, file), "utf8");
  for (const nestedList of chunkListFiles) {
    assert.ok(
      !content.includes(`"${nestedList}"`),
      `${file} must not track the HMR chunk list ${nestedList}`,
    );
  }
}

// The dynamic import is served through a manifest chunk whose file name carries
// the activation key, so a request for it can activate the lazy compilation.
const keyedFiles = files.filter((file) =>
  /lazy-compilation-[0-9a-f]{16}/.test(file),
);
const manifestChunks = keyedFiles.filter((file) =>
  fs
    .readFileSync(path.join(outputDir, file), "utf8")
    .includes("lazy compilation proxy"),
);
assert.equal(manifestChunks.length, 1);
assert.ok(
  dynamicChunkLists.some(file =>
    fs.readFileSync(path.join(outputDir, manifestChunks[0]), "utf8").includes(JSON.stringify(file))
  ),
  "the lazy manifest must load the dynamic HMR list",
);

// Until the manifest chunk is requested the target module is not compiled, so
// none of the emitted chunks contain it.
for (const file of files) {
  const content = fs.readFileSync(path.join(outputDir, file), "utf8");
  assert.ok(
    !content.includes("lazy-target-marker"),
    `${file} must not contain the lazily compiled module`,
  );
}

// A manifest registers a factory returning the chunk URLs. Both named imports
// share this factory, but keep individual loaders that import their own module.
const named = [];
for (const file of files) {
  if (file === "main.js" || chunkListFiles.has(file)) continue;
  const registrations = [];
  vm.runInNewContext(fs.readFileSync(path.join(outputDir, file), "utf8"), {
    TURBOPACK: registrations,
  });
  for (const [, ...items] of registrations) {
    for (const [index, id] of items.entries()) {
      if (typeof id === "string" && id.includes("named async group")) {
        named.push({ id, factory: items[index + 1], file });
      }
    }
  }
}
const manifests = named.filter(({ id }) => id.endsWith("manifest chunk)"));
assert.equal(manifests.length, 1, "one shared manifest across both named imports");
const [manifest] = manifests;
async function verifyNamedLoader(target) {
  const loader = named.find(({ id }) => id.includes(`/${target}.js `) && id.endsWith("loader)"));
  assert.ok(loader, `missing loader for ${target}`);
  const requested = [];
  let load;
  loader.factory({
    v: fn => { load = fn; },
    l: url => { requested.push(url); },
    r: id => {
      assert.equal(id, manifest.id);
      assert.deepEqual(requested, [manifest.file]);
      let urls;
      manifest.factory({ v: value => { urls = value; } });
      assert.equal(urls.filter(file => dynamicChunkLists.includes(file)).length, 1);
      return urls;
    },
  });
  const imported = await load(id => id);
  assert.ok(imported.includes(`/${target}.js `), `expected import of ${target}`);
}
Promise.all(["left", "right"].map(verifyNamedLoader)).catch(error => {
  console.error(error);
  process.exitCode = 1;
});
