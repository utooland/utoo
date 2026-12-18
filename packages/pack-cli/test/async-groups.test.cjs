const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");

function buildFixture(t, chunkFilename) {
  const config = {
    mode: "production",
    entry: [{ name: "main", import: "./app.js", html: {} }],
    output: { path: "./dist", publicPath: "/", chunkFilename },
    persistentCaching: false,
    resolve: {
      alias: {
        "fixture-configured": "./configured.js",
        "fixture-override": "./override.js",
      },
    },
    optimization: {
      asyncGroups: {
        "rc-controls": ["fixture-configured"],
        secondary: ["fixture-override"],
      },
    },
  };
  const sources = {
    "app.js": `import { left } from "./left/importer.js";
globalThis.api = {
  left,
  rightImporter: () => import("./right/importer.js"),
  configured: () => import("fixture-configured"),
  override: () => import(/* webpackChunkName: "rc-controls" */ "fixture-override"),
  throwing: () => import(/* webpackChunkName: "rc-controls" */ "./throwing.js"),
  plain: () => import("./plain.js"),
  legacyMixed: () => import(/* webpackMode: "lazy", webpackIgnore: true */ "./legacy-mixed.js"),
  unsafeName: () => import(/* webpackChunkName: "../outside" */ "./unsafe-name.js"),
  worker: () => new Worker(new URL("./worker.js", import.meta.url)),
  sharedA: () => import(/* webpackChunkName: "overlap-a" */ "./shared.js"),
  partnerA: () => import(/* webpackChunkName: "overlap-a" */ "./partner-a.js"),
  sharedB: () => import(/* webpackChunkName: "overlap-b" */ "./shared.js"),
  partnerB: () => import(/* webpackChunkName: "overlap-b" */ "./partner-b.js"),
  sharedPlain: () => import("./shared.js"),
  available: () => import("./available.js"),
};`,
    "left/importer.js":
      'export const left = () => import(/* webpackMode: "lazy", webpackChunkName: "rc-controls" */ "./view.js");',
    "right/importer.js":
      'export const right = () => import(/* turbopackChunkName: "rc-controls" */ "./view.js");',
    "throwing.js":
      'effects.push("throwing"); throw new Error("only when requested");',
    "worker.js": `globalThis.loadWorkerTarget = () =>
      import(/* turbopackChunkName: "rc-controls" */ "./worker-only.js");`,
    "worker-only.js": 'export default "marker-only-in-worker-target";',
    "shared.js":
      'effects.push("marker-shared-across-groups"); export const token = {};',
    "available.js": `export { token } from "./shared.js";
export const load = () => import(/* webpackChunkName: "overlap-a" */ "./shared.js");`,
  };
  for (const [file, name] of [
    ["left/view", "left"],
    ["right/view", "right"],
    ["configured", "configured"],
    ["override", "override"],
    ["plain", "plain"],
    ["legacy-mixed", "legacy-mixed"],
    ["unsafe-name", "safe"],
    ["partner-a", "partnerA"],
    ["partner-b", "partnerB"],
  ]) {
    sources[`${file}.js`] =
      `effects.push("${name}"); export default "${name}";`;
  }
  return buildProject(t, config, sources);
}

function buildProject(t, config, sources) {
  const project = fs.mkdtempSync(path.join(os.tmpdir(), "up-async-groups-"));
  t.after(() => fs.rmSync(project, { recursive: true, force: true }));
  fs.writeFileSync(path.join(project, "utoopack.json"), JSON.stringify(config));
  for (const [file, source] of Object.entries(sources)) {
    const filename = path.join(project, file);
    fs.mkdirSync(path.dirname(filename), { recursive: true });
    fs.writeFileSync(filename, source);
  }
  execFileSync(
    process.execPath,
    [path.resolve(__dirname, "../bin/run.js"), "build", "--root", project],
    {
      cwd: project,
      encoding: "utf8",
      timeout: 30_000,
    },
  );
  return path.join(project, "dist");
}

// Execute emitted scripts with the browser runtime's importScripts loader in a fresh realm.
async function startRuntime(output, workerUrl) {
  const scripts = [];
  const filenames = [];
  const effects = [];
  const context = vm.createContext({
    URL,
    console,
    effects,
    location: new URL(workerUrl ?? "https://example.test/"),
    TURBOPACK_NEXT_CHUNK_URLS: [],
  });
  context.self = context;
  function execute(url) {
    const filename = path.basename(new URL(url, context.location).pathname);
    const code = fs.readFileSync(path.join(output, filename), "utf8");
    scripts.push(code);
    filenames.push(filename);
    vm.runInContext(code, context, { filename });
  }
  context.importScripts = (...urls) => urls.forEach(execute);
  if (workerUrl) {
    vm.runInContext(
      "globalThis.WorkerGlobalScope = class {}; Object.setPrototypeOf(self, WorkerGlobalScope.prototype)",
      context,
    );
    execute(workerUrl);
  } else {
    context.Worker = class Worker {
      constructor(url) {
        this.url = url;
      }
    };
    const html = fs.readFileSync(path.join(output, "index.html"), "utf8");
    for (const [, src] of html.matchAll(/<script\b[^>]*\bsrc="([^"]+)"/g)) {
      context.TURBOPACK_NEXT_CHUNK_URLS.push(
        new URL(src, context.location).href,
      );
      execute(src);
    }
  }
  await new Promise(setImmediate);
  return { context, scripts, filenames, effects };
}

test("up build loads named groups and evaluates their targets on demand", async (t) => {
  const output = buildFixture(t);
  await t.test(
    "comment and configuration groups span different issuers",
    async () => {
      const {
        context: { api },
        scripts,
        filenames,
        effects,
      } = await startRuntime(output);
      // The two same-name imports originate in different parent chunk groups.
      const { right } = await api.rightImporter();
      const initial = scripts.length;
      assert.deepEqual(effects, []);

      assert.equal((await api.left()).default, "left");
      assert.equal(scripts.length, initial + 1);
      assert.match(filenames.at(-1), /^rc-controls-[a-z0-9_-]{13}\.js$/);
      assert.deepEqual(effects, ["left"]);
      assert.equal((await right()).default, "right");
      assert.equal(
        scripts.length,
        initial + 1,
        "the second parent must reuse the same group",
      );
      for (const name of ["configured", "override"]) {
        assert.equal((await api[name]()).default, name);
        assert.equal(
          scripts.length,
          initial + 1,
          `extra script for grouped import ${name}`,
        );
      }
      assert.deepEqual(effects, ["left", "right", "configured", "override"]);
      await assert.rejects(api.throwing(), /only when requested/);
      assert.equal((await api.left()).default, "left");
      assert.equal(scripts.length, initial + 1);
      assert.equal((await api.plain()).default, "plain");
      assert.equal(
        scripts.length,
        initial + 2,
        "the ungrouped import should load independently",
      );
      assert.deepEqual(effects, [
        "left",
        "right",
        "configured",
        "override",
        "throwing",
        "plain",
      ]);
      assert.equal((await api.unsafeName()).default, "safe");
      assert.doesNotMatch(filenames.at(-1), /outside/);
      const beforeLegacy = scripts.length;
      assert.equal((await api.legacyMixed()).default, "legacy-mixed");
      assert.equal(scripts.length, beforeLegacy + 1);
    },
  );

  await t.test(
    "the main thread and its worker have independent groups of the same name",
    async () => {
      const main = await startRuntime(output);
      await assert.rejects(main.context.api.throwing(), /only when requested/);
      assert.ok(
        main.scripts.some((code) => code.includes("only when requested")),
      );
      assert.ok(
        main.scripts.every(
          (code) => !code.includes("marker-only-in-worker-target"),
        ),
      );
      const worker = await startRuntime(output, main.context.api.worker().url);
      assert.equal(
        (await worker.context.loadWorkerTarget()).default,
        "marker-only-in-worker-target",
      );
      assert.ok(
        worker.scripts.every((code) => !code.includes("only when requested")),
      );
    },
  );

  await t.test(
    "multiple names and an ungrouped edge preserve one module instance",
    async () => {
      for (const first of ["sharedA", "sharedB", "sharedPlain", "available"]) {
        const {
          context: { api },
          scripts,
          filenames,
          effects,
        } = await startRuntime(output);
        const { token } = await api[first]();
        assert.ok(token);
        if (first === "sharedA" || first === "sharedB") {
          const count = scripts.length;
          const partner = first === "sharedA" ? "partnerA" : "partnerB";
          assert.equal((await api[partner]()).default, partner);
          assert.equal(
            scripts.length,
            count,
            "the specific import edge selects its group",
          );
        }
        for (const load of [api.sharedA, api.sharedB, api.sharedPlain]) {
          assert.equal((await load()).token, token);
        }
        const parent = await api.available();
        assert.equal((await parent.load()).token, token);
        const marker = "marker-shared-across-groups";
        assert.equal(effects.filter((name) => name === marker).length, 1);
        for (const [index, script] of scripts.entries()) {
          if (script.includes(marker)) {
            assert.doesNotMatch(filenames[index], /^overlap-[ab]-/);
          }
        }
      }
    },
  );
});

test("up build applies the named group stem to content-hashed filename templates", async (t) => {
  for (const template of ["[name].[contenthash:8].js", "[name].js"]) {
    await t.test(template, async (t) => {
      const output = buildFixture(t, template);
      const main = await startRuntime(output);
      assert.equal((await main.context.api.left()).default, "left");
      const mainFile = main.filenames.at(-1);
      const worker = await startRuntime(output, main.context.api.worker().url);
      assert.equal(
        (await worker.context.loadWorkerTarget()).default,
        "marker-only-in-worker-target",
      );
      const workerFile = worker.filenames.at(-1);
      assert.notEqual(workerFile, mainFile);
      for (const filename of [mainFile, workerFile]) {
        if (template.includes("[contenthash:8]")) {
          assert.match(filename, /^rc-controls\.[0-9a-f]{8}\.js$/);
        } else {
          assert.notEqual(filename, "rc-controls.js");
        }
      }
    });
  }
});

function buildDevProject(t, sources, devServer) {
  return buildProject(
    t,
    {
      dev: true,
      devServer,
      mode: "development",
      entry: [{ name: "main", import: "./app.js", html: {} }],
      output: { path: "./dist", publicPath: "/" },
      sourceMaps: false,
      persistentCaching: false,
    },
    sources,
  );
}

test("development shares async chunks by default and supports opting out", async (t) => {
  const sources = {
    "app.js": 'globalThis.routes = [() => import("./a.js"), () => import("./b.js")];',
    "a.js": 'export { token } from "./shared.js"; export const route = "a";',
    "b.js": 'export { token } from "./shared.js"; export const route = "b";',
    "shared.js": 'effects.push("shared-module"); export const token = {};',
  };
  for (const shareAsyncChunks of [undefined, false, true]) {
    const output = buildDevProject(
      t,
      sources,
      shareAsyncChunks === undefined ? undefined : { shareAsyncChunks },
    );
    const { context, scripts, effects } = await startRuntime(output);
    const a = await context.routes[0]();
    const b = await context.routes[1]();
    assert.equal(a.token, b.token);
    assert.deepEqual(effects, ["shared-module"]);
    assert.equal(
      scripts.filter((code) => code.includes("shared-module")).length,
      shareAsyncChunks === false ? 2 : 1,
      `shareAsyncChunks=${shareAsyncChunks}`,
    );
  }
});

async function loadSharedItems(t, count) {
  // Each item is shared by main and its own route. The other route also
  // uses item 0, giving that small module three distinct consumers.
  const ids = Array.from({ length: count }, (_, i) => i);
  const payload = "large-shared-marker".repeat(1500);
  const sources = {
    "app.js": `globalThis.main = () => import("./main.js");
      globalThis.other = () => import("./other.js");
      globalThis.items = [${ids.map((i) => `() => import("./route-${i}.js")`).join(",")}];`,
    "main.js": [
      'export { token } from "./large.js";',
      ...ids.map(
        (i) => `export { default as item${i} } from "./item-${i}.js";`,
      ),
    ].join("\n"),
    "large.js": `export const token = { text: "${payload}" };`,
    "other.js": `export { token } from "./large.js";
      export { default as item0 } from "./item-0.js";`,
  };
  for (const i of ids) {
    sources[`route-${i}.js`] = `export { default } from "./item-${i}.js";`;
    sources[`item-${i}.js`] = `export default { id: "tiny-item[${i}]" };`;
  }
  const { context, scripts } = await startRuntime(buildDevProject(t, sources));
  const before = scripts.length;
  const main = await context.main();
  const requests = scripts.length - before;
  const other = await context.other();
  assert.equal(main.token.text, payload);
  assert.equal(other.token, main.token);
  assert.equal(other.item0, main.item0);
  assert.equal(scripts.filter((code) => code.includes(payload)).length, 1);
  for (const i of ids) {
    assert.equal(main[`item${i}`].id, `tiny-item[${i}]`);
    assert.equal((await context.items[i]()).default, main[`item${i}`]);
  }
  // The runtime can cache a single object even when scripts duplicate its code.
  const copies = ids.map(
    (i) => scripts.filter((code) => code.includes(`tiny-item[${i}]`)).length,
  );
  return { requests, copies };
}

test("development keeps small shared modules reusable at the request budget", async (t) => {
  // The 58 items, main and the large shared module make 60 candidates.
  const { copies } = await loadSharedItems(t, 58);
  for (const [i, count] of copies.entries()) {
    assert.equal(count, 1, `copies of item ${i}`);
  }
});

test("development merges small chunks under request pressure and keeps large or widely shared code reusable", async (t) => {
  const { requests, copies } = await loadSharedItems(t, 64);
  assert.ok(requests < copies.length, "small chunks should merge");
  assert.equal(copies[0], 1, "the three routes should reuse item 0");
});

test("development keeps shared route modules together despite many nested imports", async (t) => {
  const ids = Array.from({ length: 48 }, (_, i) => i);
  const imports = ids.map((i) => `() => import("./item-${i}.js")`);
  const routes = `globalThis.routes = [() => import("./a.js"), () => import("./b.js")];
    globalThis.nested = () => import("./nested.js");`;
  const sources = {
    "a.js": 'export * from "./shared.js";',
    "b.js": 'export * from "./shared.js";',
    "shared.js": ids
      .map((i) => `export { default as item${i} } from "./item-${i}.js";`)
      .join("\n"),
    "nested.js": `export const loads = [${imports.join(",")}];`,
  };
  for (const i of ids) {
    sources[`item-${i}.js`] =
      `effects.push(${i}); export default { name: "shared item ${i}" };`;
  }

  for (const [name, entry] of [
    ["direct entry", { "app.js": routes }],
    [
      "dynamic bootstrap",
      {
        "app.js": 'globalThis.ready = import("./bootstrap.js");',
        "bootstrap.js": routes,
      },
    ],
  ]) {
    await t.test(name, async (t) => {
      const output = buildDevProject(t, { ...entry, ...sources }, {
        shareAsyncChunks: true,
      });
      const { context, scripts, effects } = await startRuntime(output);
      await context.ready;
      const before = scripts.length;
      const itemScripts = () =>
        scripts.slice(before).filter((code) => code.includes("shared item "))
          .length;
      const a = await context.routes[0]();
      assert.equal(itemScripts(), 1, "one shared script for the first route");
      const b = await context.routes[1]();
      assert.equal(itemScripts(), 1, "the second route reuses the script");
      assert.deepEqual(
        effects.sort((a, b) => a - b),
        ids,
        "each shared module evaluates once",
      );

      const cold = await startRuntime(output);
      await cold.context.ready;
      const { loads } = await cold.context.nested();
      for (const i of ids) {
        const item = a[`item${i}`];
        assert.equal(item.name, `shared item ${i}`);
        assert.equal(b[`item${i}`], item);
        assert.equal((await loads[i]()).default.name, item.name);
      }
      assert.deepEqual(cold.effects, ids);
    });
  }
});

test("development emits shared paths once for overlapping async loaders", async (t) => {
  const ids = Array.from({ length: 27 }, (_, i) => i);
  const items = ids.map((i) => `./nested/item-${i}.js`);
  const groups = [ids.slice(0, 21), ids, ids.slice(0, 26).reverse()];
  const load = (file) => `() => import("${file}")`;
  const sources = {
    "app.js":
      'globalThis.routes = [() => import("./a.js"), () => import("./b.js")];',
    "a.js": `export const loads = [${groups
      .map((_, i) => load(`./group-${i}.js`))
      .join(",")}];`,
    "b.js": `export const loads = [${items.map(load).join(",")}];`,
  };
  for (const [i, group] of groups.entries()) {
    sources[`group-${i}.js`] = [
      ...group.map((id) => `import item${id} from "${items[id]}";`),
      `export const values = [${group.map((id) => `item${id}`).join(",")}];`,
    ].join("\n");
  }
  for (const i of ids) {
    sources[`nested/item-${i}.js`] =
      `effects.push(${i}); export default { value: ${i} };`;
  }
  const output = buildDevProject(t, sources, {
    shareAsyncChunks: true,
    hot: true,
    dynamicHmrChunkLists: false,
  });
  const { context, scripts, effects, filenames } = await startRuntime(output);
  const before = scripts.length;
  const route = await context.routes[0]();
  const loaders = scripts.slice(before).join("\n");
  assert.deepEqual(effects, []);

  const start = scripts.length;
  const loaded = [];
  for (const [i, group] of groups.entries()) {
    const { values } = await route.loads[i]();
    assert.deepEqual(Array.from(values, (item) => item.value), group);
    loaded.push(values);
  }
  assert.deepEqual(effects, ids);
  // One script per shared item and per group, without a manifest request.
  const files = filenames.slice(start);
  assert.equal(files.length, ids.length + groups.length);
  for (const file of files) {
    assert.equal(loaders.split(JSON.stringify(file)).length - 1, 1, file);
  }
  const other = await context.routes[1]();
  const count = scripts.length;
  for (const [i, group] of groups.entries()) {
    for (const [j, id] of group.entries()) {
      assert.equal((await other.loads[id]()).default, loaded[i][j]);
    }
  }
  assert.equal(scripts.length, count);
  assert.deepEqual(effects, ids);
});

test("development reuses a named child group across different async parents", async (t) => {
  const sources = {
    "app.js": `globalThis.parents = [
      () => import(/* webpackChunkName: "parent-a" */ "./parent-a.js"),
      () => import(/* webpackChunkName: "parent-b" */ "./parent-b.js"),
    ];`,
    "child.js": `import a from "./marker-a.js";
      import b from "./marker-b.js";
      export const value = "shared child: " + a + b;
      export const sibling = () => import(/* webpackChunkName: "children" */ "./sibling.js");`,
    "sibling.js": `export const parent = () => import(/* webpackChunkName: "parent-a" */ "./parent-a.js");`,
  };
  for (const name of ["a", "b"]) {
    sources[`marker-${name}.js`] = `export default "${name}";`;
    sources[`parent-${name}.js`] =
      `export { default as marker } from "./marker-${name}.js";
      export const child = () => import(/* webpackChunkName: "children" */ "./child.js");`;
  }
  const output = buildDevProject(t, sources, { shareAsyncChunks: true });
  const childFiles = fs
    .readdirSync(output)
    .filter((name) => name.endsWith(".js"))
    .filter((name) => {
      const code = fs.readFileSync(path.join(output, name), "utf8");
      return code.includes("shared child: ");
    });
  assert.equal(
    childFiles.length,
    1,
    "parent-specific dependencies must not produce extra copies of the child group",
  );

  const childLoads = [];
  for (const first of [0, 1]) {
    const runtime = await startRuntime(output);
    const parents = runtime.context.parents;
    const parent = await parents[first]();
    const cached = new Set(runtime.filenames);
    const before = runtime.filenames.length;
    const child = await parent.child();
    const requested = runtime.filenames.slice(before);
    assert.ok(
      requested.includes(childFiles[0]),
      "each cold parent must request the same child script",
    );
    childLoads.push({ cached, requested });
    assert.equal(child.value, "shared child: ab");
    const after = runtime.filenames.length;
    const sibling = await child.sibling();
    assert.equal(
      runtime.filenames.length,
      after,
      "the sibling is already in the child group",
    );
    const a = await parents[0]();
    assert.equal(await sibling.parent(), a);
    const other = await parents[1 - first]();
    const shared = runtime.filenames.length;
    assert.equal(await other.child(), child);
    assert.equal(runtime.filenames.length, shared);
  }
  // Each parent may have already loaded its own marker from the child group.
  const requests = childLoads.flatMap((load) => load.requested);
  const assets = [...new Set(requests)].sort();
  for (const { cached, requested } of childLoads) {
    assert.deepEqual(
      requested.sort(),
      assets.filter((file) => !cached.has(file)),
      "both parents must request the same child assets except those already loaded",
    );
  }
});
