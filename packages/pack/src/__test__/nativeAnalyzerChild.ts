import assert from "node:assert/strict";
import fs from "node:fs";
import { createRequire, isBuiltin } from "node:module";
import path from "node:path";
import type { ConfigComplete } from "../config/types";

const [, , projectPath, scenario] = process.argv;
assert(
  projectPath &&
    [
      "single",
      "mpa",
      "shared-entry-js",
      "html",
      "node",
      "mixed",
      "server-only",
      "server-functions",
      "server-functions-fragments",
      "server-functions-entry",
      "external-node",
      "external-mixed",
      "workers",
      "service-workers",
    ].includes(scenario),
);

type Edges = { offset: number; length: number };
type ModuleHeader = {
  module_index_hash: string;
  modules: { ident: string; path: string }[];
  module_dependencies: Edges;
  async_module_dependencies: Edges;
  traced_module_dependencies: Edges;
};
type AnalyzeHeader = {
  module_index_hash: string;
  sources: { parent_source_index: number | null; path: string }[];
  chunk_parts: {
    source_index: number;
    output_file_index: number;
    size: number;
    compressed_size: number;
  }[];
  output_files: { filename: string }[];
  output_file_modules: Edges;
  output_file_async_loaders: Edges;
  chunk_groups: {
    id: number;
    kind: string;
    trigger_module_index?: number;
    output_file_indices: number[];
  }[];
  chunk_group_coverage?: "exact" | "unknown";
  route_entries: {
    module_ident: string;
    module_path: string;
    entry_kind?: string;
  }[];
};

// Decode the public artifact format independently of the UI. Both JSON headers
// and adjacency arrays use a big-endian u32 length, followed by their payload.
function readArtifact<T>(filename: string): { header: T; binary: Buffer } {
  const contents = fs.readFileSync(filename);
  const jsonLength = contents.readUInt32BE(0);
  assert(jsonLength > 0 && jsonLength + 4 <= contents.length);
  return {
    header: JSON.parse(contents.subarray(4, jsonLength + 4).toString("utf8")),
    binary: contents.subarray(jsonLength + 4),
  };
}

function readEdges(binary: Buffer, reference: Edges, index: number): number[] {
  if (reference.length === 0) return [];
  const count = binary.readUInt32BE(reference.offset);
  if (index >= count) return [];
  const offsets = reference.offset + 4;
  const start =
    index === 0 ? 0 : binary.readUInt32BE(offsets + (index - 1) * 4);
  const end = binary.readUInt32BE(offsets + index * 4);
  return Array.from({ length: end - start }, (_, i) =>
    binary.readUInt32BE(offsets + count * 4 + (start + i) * 4),
  );
}

function sourcePaths(header: AnalyzeHeader): string[] {
  const fullPath = (index: number): string => {
    const source = header.sources[index];
    return source.parent_source_index === null
      ? source.path
      : fullPath(source.parent_source_index) + source.path;
  };
  return header.sources.map((_, index) => fullPath(index));
}

function assertSource(header: AnalyzeHeader, suffix: string) {
  const indices = new Set(
    sourcePaths(header).flatMap((name, index) =>
      name.endsWith(suffix) ? [index] : [],
    ),
  );
  assert(indices.size > 0, `Missing source attribution for ${suffix}`);
  assert(
    header.chunk_parts.some(
      (part) => indices.has(part.source_index) && part.size > 0,
    ),
    `Missing attributed bytes for ${suffix}`,
  );
}

function hasImportPath(
  graph: ReturnType<typeof readArtifact<ModuleHeader>>,
  from: string,
  to: string,
  requireAsync = false,
  scope?: { roots: Set<string>; members?: Set<number> },
  requireTraced = false,
): boolean {
  const roots = graph.header.modules.flatMap((module, index) =>
    module.path.endsWith(from) && (!scope || scope.roots.has(module.ident))
      ? [{ index, async: false, traced: false }]
      : [],
  );
  assert(roots.length > 0, `Missing graph root ${from}`);
  const visited = new Set<string>();
  for (let position = 0; position < roots.length; position++) {
    const current = roots[position];
    const key = `${current.index}:${current.async}:${current.traced}`;
    if (visited.has(key)) continue;
    visited.add(key);
    if (
      graph.header.modules[current.index].path.endsWith(to) &&
      (!requireAsync || current.async) &&
      (!requireTraced || current.traced) &&
      (!scope?.members || scope.members.has(current.index))
    ) {
      return true;
    }
    for (const index of readEdges(
      graph.binary,
      graph.header.module_dependencies,
      current.index,
    )) {
      roots.push({ index, async: current.async, traced: current.traced });
    }
    for (const index of readEdges(
      graph.binary,
      graph.header.async_module_dependencies,
      current.index,
    )) {
      roots.push({ index, async: true, traced: current.traced });
    }
    for (const index of readEdges(
      graph.binary,
      graph.header.traced_module_dependencies,
      current.index,
    )) {
      roots.push({ index, async: current.async, traced: true });
    }
  }
  return false;
}

function readFiles(directory: string): Record<string, string> {
  return Object.fromEntries(
    fs
      .readdirSync(directory, { recursive: true, encoding: "utf8" })
      .flatMap((item) => {
        const filename = path.join(directory, item);
        return fs.statSync(filename).isFile()
          ? [[item, fs.readFileSync(filename).toString("base64")]]
          : [];
      }),
  );
}

async function assertExportedReport(
  reportPath: string,
  entries: { name: string; path: string; environment: "client" | "server" }[],
) {
  const { exportAnalyzeReport } = await import(
    "../commands/exportAnalyzeReport"
  );
  const records: import("../commands/exportAnalyzeReport").AnalyzeExportRecord[] =
    [];
  for await (const record of exportAnalyzeReport(reportPath))
    records.push(record);
  const graph = readArtifact<ModuleHeader>(
    path.join(reportPath, "data/modules.data"),
  );
  assert.deepEqual(records[0], {
    type: "meta",
    schema_version: 1,
    tool: "@utoo/pack",
    module_index_hash: graph.header.module_index_hash,
    entry_count: entries.length,
    selected_entries: entries.length,
  });
  assert.deepEqual(
    records.filter((record) => record.type === "module"),
    graph.header.modules.map((module, index) => ({
      type: "module",
      ...module,
      dependencies: Object.fromEntries(
        [
          ["sync", graph.header.module_dependencies],
          ["async", graph.header.async_module_dependencies],
          ["traced", graph.header.traced_module_dependencies],
        ].map(([kind, edges]) => [
          kind,
          readEdges(graph.binary, edges as Edges, index).map(
            (target) => graph.header.modules[target].ident,
          ),
        ]),
      ),
    })),
  );
  for (const entry of entries) {
    const { header, binary } = readArtifact<AnalyzeHeader>(
      path.join(reportPath, "data", entry.path.slice(1), "analyze.data"),
    );
    const paths = sourcePaths(header);
    const parts = records
      .filter((record) => record.type === "part")
      .filter((record) => record.entry === entry.path);
    assert.deepEqual(
      parts,
      header.chunk_parts.map((part, id) => ({
        type: "part",
        entry: entry.path,
        id,
        filename: header.output_files[part.output_file_index].filename,
        source_path: paths[part.source_index],
        size: part.size,
        compressed_size: part.compressed_size,
      })),
    );
    const outputs = records
      .filter((record) => record.type === "output")
      .filter((record) => record.entry === entry.path);
    assert.equal(outputs.length, header.output_files.length);
    for (const [index, output] of outputs.entries()) {
      const rawOutput = header.output_files[index];
      assert.equal(output.filename, rawOutput.filename);
      assert.deepEqual(
        output.modules,
        readEdges(binary, header.output_file_modules, index)
          .map((index) => graph.header.modules[index].ident)
          .sort(),
      );
      assert.deepEqual(
        output.async_loaders,
        readEdges(binary, header.output_file_async_loaders, index)
          .map((index) => graph.header.modules[index].ident)
          .sort(),
      );
      const matchingParts = parts.filter(
        (part) => part.filename === output.filename,
      );
      assert.equal(
        output.size,
        matchingParts.reduce((sum, part) => sum + part.size, 0),
      );
      assert.equal(
        output.compressed_size,
        matchingParts.reduce((sum, part) => sum + part.compressed_size, 0),
      );
      if (output.filename.includes("/src/vendor/")) {
        assert.equal(output.kind, "traced");
        assert.equal(output.environment, "server");
        assert.equal(output.coverage, "not_a_chunk");
      }
    }
    assert.deepEqual(
      records.filter(
        (record) => record.type === "group" && record.entry === entry.path,
      ),
      header.chunk_groups.map((group) => ({
        type: "group",
        entry: entry.path,
        id: group.id,
        kind: group.kind,
        trigger_module_ident:
          group.trigger_module_index === undefined
            ? null
            : graph.header.modules[group.trigger_module_index].ident,
        trigger_join:
          group.trigger_module_index === undefined ? "none" : "joined",
        outputs: group.output_file_indices.map(
          (index) => header.output_files[index].filename,
        ),
      })),
    );
  }
}

async function sharedEntryJsScenario(
  analyze: typeof import("../commands/analyze").analyze,
  build: typeof import("../commands/build").build,
) {
  const src = path.join(projectPath, "src");
  const distPath = path.join(projectPath, "dist");
  fs.mkdirSync(src, { recursive: true });
  fs.writeFileSync(path.join(projectPath, "package.json"), '{"private":true}');
  const markers = [0, 1, 2, 3].map((bit) => `shared-mark-${bit}-`);
  for (const [bit, marker] of markers.entries()) {
    fs.writeFileSync(
      path.join(src, `shared${bit}.js`),
      `export const value = "${marker}${String(bit).repeat(1500)}";`,
    );
  }
  // Four overlapping consumer sets. A single common file would leak modules
  // to pages that do not import them.
  const uses = (page: number, bit: number) => (page & (1 << bit)) !== 0;
  const entries = Array.from({ length: 12 }, (_, page) => {
    const name = `p${page}`;
    const bits = [...markers.keys()].filter((bit) => uses(page, bit));
    fs.writeFileSync(
      path.join(src, `${name}.js`),
      [
        ...bits.map(
          (bit) => `import { value as v${bit} } from "./shared${bit}.js";`,
        ),
        `globalThis.${name} = [${bits.map((bit) => `v${bit}`).join(",")}];`,
      ].join("\n"),
    );
    return { name, import: `./src/${name}.js` };
  });

  delete process.env.ANALYZE;
  for (const mergeEntryChunks of [true, false]) {
    let baseline: Record<string, string> | undefined;
    for (const chunks of [undefined, "all", "initial"]) {
      const config: ConfigComplete = {
        mode: "production",
        entry: entries,
        output: { path: distPath, clean: true },
        sourceMaps: false,
        stats: true,
        persistentCaching: false,
        optimization: {
          sharedRuntime: true,
          mergeEntryChunks,
          minify: true,
          minifyBeforeChunking: false,
          splitChunks: {
            js: {
              minChunkSize: 60000,
              maxChunkCountPerGroup: 0,
              maxMergeChunkSize: 30000,
            },
            ...(chunks && {
              chunks,
              cacheGroups: {
                common: { name: "common", chunks: "initial", minChunks: 3 },
              },
            }),
          },
        },
      };
      await build({ config, tracing: false }, projectPath, projectPath);
      const outputs = readFiles(distPath);
      if (chunks === undefined) baseline = outputs;
      if (chunks === "all") assert.deepEqual(outputs, baseline);
      const js = new Map(
        Object.entries(outputs)
          .filter(([name]) => name.endsWith(".js"))
          .map(([name, data]) => [
            name,
            Buffer.from(data, "base64").toString(),
          ]),
      );
      const copies = (source: string) =>
        markers.map((marker) => source.split(marker).length - 1);
      // One shared runtime, one bootstrap per page and, when separate, its local code.
      assert.equal(
        js.size,
        1 +
          entries.length * (mergeEntryChunks ? 1 : 2) +
          (chunks === "initial" ? markers.length : 0),
      );
      assert.deepEqual(
        copies([...js.values()].join("\n")),
        chunks === "initial" ? [1, 1, 1, 1] : [6, 6, 4, 4],
      );
      const stats = JSON.parse(
        fs.readFileSync(path.join(distPath, "stats.json"), "utf8"),
      );
      for (const [page, { name }] of entries.entries()) {
        const scripts: string[] = stats.entrypoints[name].chunks;
        assert(scripts.length > 0 && scripts.every((file) => js.has(file)));
        const source = scripts.map((file) => js.get(file)).join("\n");
        assert.deepEqual(
          copies(source),
          markers.map((_, bit) => Number(uses(page, bit))),
          `Wrong modules for ${name} with chunks=${chunks}, mergeEntryChunks=${mergeEntryChunks}`,
        );
      }

      if (chunks !== "all" && mergeEntryChunks) {
        const reportPath = path.join(projectPath, "report");
        const result = await analyze(
          { config, tracing: false },
          projectPath,
          projectPath,
          { outputPath: reportPath },
        );
        assert.deepEqual(readFiles(distPath), outputs);
        assert.equal(result.entries.length, entries.length);
        await assertExportedReport(reportPath, result.entries);
        const duplicates: {
          module: string;
          id: string | number;
          size: number;
          duplicate_bytes: number;
          files: string[];
          entries: string[];
        }[] = JSON.parse(
          fs.readFileSync(
            path.join(reportPath, "data/duplicate-modules.json"),
            "utf8",
          ),
        );
        if (chunks === "initial") {
          // A single shared output with many consuming pages is not a duplicate.
          assert.deepEqual(duplicates, []);
          continue;
        }
        assert.equal(duplicates.length, markers.length);
        for (const bit of markers.keys()) {
          const duplicate = duplicates.find((row) =>
            row.module.includes(`/src/shared${bit}.js`),
          );
          assert.ok(duplicate);
          assert.ok(duplicate.id !== undefined);
          const consumers = entries
            .filter((_, page) => uses(page, bit))
            .map(({ name }) => name)
            .sort();
          assert.deepEqual(duplicate.entries, consumers);
          assert.equal(new Set(duplicate.files).size, consumers.length);
          assert.ok(duplicate.size >= 1500);
          assert.equal(
            duplicate.duplicate_bytes,
            duplicate.size * (consumers.length - 1),
          );
        }
      }
    }
  }
}

async function workerScenario(
  analyze: typeof import("../commands/analyze").analyze,
  build: typeof import("../commands/build").build,
) {
  const serviceWorker = scenario === "service-workers";
  const sources: Record<string, string> = {
    "alpha.js": serviceWorker
      ? 'import "./register.js"; globalThis.alpha = true;'
      : 'import "./register.js"; import "./register-shared.js"; globalThis.alpha = true;',
    "beta.js": 'globalThis.beta = "entry-without-workers";',
    "register.js": serviceWorker
      ? 'navigator.serviceWorker.register(new URL("./worker.js", import.meta.url), { scope: "/app/" });'
      : 'globalThis.worker = new Worker(new URL("./worker.js", import.meta.url), { type: "module" }); globalThis.secondWorker = new Worker(new URL("./second-worker.js", import.meta.url), { type: "module" });',
    "worker.js":
      'import { message } from "./worker-dependency.js"; self.postMessage(message);',
    "worker-dependency.js": 'export const message = "isolated-worker-payload";',
  };
  if (!serviceWorker) {
    sources["second-worker.js"] =
      'self.postMessage("second-dedicated-worker-payload");';
    sources["register-shared.js"] =
      'globalThis.sharedWorker = new SharedWorker(new URL("./shared-worker.js", import.meta.url), { type: "module" });';
    sources["shared-worker.js"] =
      'self.onconnect = (event) => event.ports[0].postMessage("isolated-shared-worker-payload");';
  }
  fs.mkdirSync(path.join(projectPath, "src"), { recursive: true });
  fs.writeFileSync(path.join(projectPath, "package.json"), '{"private":true}');
  for (const [name, contents] of Object.entries(sources))
    fs.writeFileSync(path.join(projectPath, "src", name), contents);
  const distPath = path.join(projectPath, "dist");
  const config: ConfigComplete = {
    mode: "production",
    entry: [
      { name: "alpha", import: "./src/alpha.js" },
      { name: "beta", import: "./src/beta.js" },
    ],
    output: { path: distPath, clean: true },
    sourceMaps: false,
    stats: true,
    persistentCaching: false,
    optimization: serviceWorker
      ? undefined
      : {
          concatenateModules: true,
          removeUnusedExports: true,
          removeUnusedImports: true,
          minify: true,
        },
  };
  delete process.env.ANALYZE;
  await build({ config, tracing: false }, projectPath, projectPath);
  const outputsBefore = readFiles(distPath);
  const reportPath = path.join(projectPath, "report");
  const result = await analyze(
    { config, tracing: false },
    projectPath,
    projectPath,
    { outputPath: reportPath },
  );
  assert.deepEqual(readFiles(distPath), outputsBefore);
  const graph = readArtifact<ModuleHeader>(
    path.join(reportPath, "data/modules.data"),
  );
  const reports = result.entries.map((entry) => ({
    entry,
    ...readArtifact<AnalyzeHeader>(
      path.join(reportPath, "data", entry.path.slice(1), "analyze.data"),
    ),
  }));
  const alpha = reports.find((report) => report.entry.name === "alpha");
  const beta = reports.find((report) => report.entry.name === "beta");
  assert(alpha && beta);
  assertSource(alpha.header, "/src/register.js");
  const workerGroups = alpha.header.chunk_groups.filter(
    (group) => group.kind === "worker",
  );
  assert(!beta.header.chunk_groups.some((group) => group.kind === "worker"));
  for (const suffix of [
    "/src/worker.js",
    "/src/second-worker.js",
    "/src/shared-worker.js",
    "/src/worker-dependency.js",
  ])
    assert(
      !sourcePaths(beta.header).some((source) => source.endsWith(suffix)),
      `Unrelated entry includes ${suffix}`,
    );
  const { exportAnalyzeReport } = await import(
    "../commands/exportAnalyzeReport"
  );
  const records: import("../commands/exportAnalyzeReport").AnalyzeExportRecord[] =
    [];
  for await (const record of exportAnalyzeReport(reportPath))
    records.push(record);
  if (serviceWorker) {
    assert(
      graph.header.modules.some((module) =>
        module.ident.includes("service worker entry [/app/]"),
      ),
    );
    // Pack currently rewrites the registration but does not emit the standalone
    // service-worker graph. Analysis must not invent payloads or claim completeness.
    assert(
      !sourcePaths(alpha.header).some((source) =>
        source.endsWith("/src/worker.js"),
      ),
    );
    assert(
      !Object.keys(outputsBefore).some((filename) =>
        /^sw(?:-|\.)/.test(filename),
      ),
    );
    assert.equal(workerGroups.length, 0);
    const exportedAlpha = records.find(
      (record) => record.type === "entry" && record.entry === alpha.entry.path,
    );
    assert(exportedAlpha?.type === "entry");
    assert.equal(
      exportedAlpha.coverage.groups,
      "unknown",
      "Unemitted service worker must not claim exact group coverage",
    );
    assert.equal(alpha.header.chunk_group_coverage, "unknown");
    const exportedBeta = records
      .filter((record) => record.type === "entry")
      .find((record) => record.entry === beta.entry.path);
    assert.equal(exportedBeta?.coverage.groups, "exact");
    return;
  }
  assertSource(alpha.header, "/src/worker.js");
  // Scope hoisting can inline this constant into the worker's source range.
  assert(hasImportPath(graph, "/src/worker.js", "/src/worker-dependency.js"));
  assertSource(alpha.header, "/src/shared-worker.js");
  assertSource(alpha.header, "/src/second-worker.js");
  const payloads = [
    ["/src/register.js", "/src/worker.js"],
    ["/src/register.js", "/src/second-worker.js"],
    ["/src/register-shared.js", "/src/shared-worker.js"],
  ].map(([registration, sourcePath]) => {
    const sourceIndices = new Set(
      sourcePaths(alpha.header).flatMap((source, index) =>
        source.endsWith(sourcePath) ? [index] : [],
      ),
    );
    const outputs = new Set(
      alpha.header.chunk_parts
        .filter((part) => sourceIndices.has(part.source_index))
        .map((part) => part.output_file_index),
    );
    assert(outputs.size > 0, `Missing worker payload ${sourcePath}`);
    return { registration, sourcePath, outputs };
  });
  assert.equal(
    workerGroups.length,
    3,
    "Different worker targets need separate groups, including when registered by one module",
  );
  assert.equal(alpha.header.chunk_group_coverage, "exact");
  assert(
    !alpha.header.chunk_groups.some((group) => group.kind === "async"),
    "Worker loaders must not be reported as dynamic imports",
  );
  const seenPayloads = new Set<string>();
  for (const group of workerGroups) {
    assert.notEqual(
      group.trigger_module_index,
      undefined,
      "Worker group has no joined registration trigger",
    );
    const trigger = graph.header.modules[group.trigger_module_index!];
    const matching = payloads.filter(
      ({ registration, outputs }) =>
        trigger.path.endsWith(registration) &&
        group.output_file_indices.some((index) => outputs.has(index)),
    );
    assert.equal(
      matching.length,
      1,
      `Worker group does not join exactly one registered payload: ${trigger.ident}`,
    );
    const matched = matching[0];
    assert(
      !seenPayloads.has(matched.sourcePath),
      "Worker groups duplicated a payload",
    );
    seenPayloads.add(matched.sourcePath);
    for (const { sourcePath, outputs } of payloads) {
      if (sourcePath !== matched.sourcePath)
        assert(
          !group.output_file_indices.some((index) => outputs.has(index)),
          "Worker group includes another worker's payload",
        );
    }
    assert(
      group.output_file_indices.every(
        (index) => index < alpha.header.output_files.length,
      ),
    );
    const exportedGroup:
      | import("../commands/exportAnalyzeReport").AnalyzeExportGroupRecord
      | undefined = records
      .filter((record) => record.type === "group")
      .find(
        (record) => record.entry === alpha.entry.path && record.id === group.id,
      );
    assert(exportedGroup?.type === "group");
    assert.equal(exportedGroup.kind, "worker");
    assert.equal(exportedGroup.trigger_join, "joined");
    assert.equal(exportedGroup.trigger_module_ident, trigger.ident);
    assert.deepEqual(
      exportedGroup.outputs,
      group.output_file_indices.map(
        (index) => alpha.header.output_files[index].filename,
      ),
    );
  }
  await assertExportedReport(reportPath, result.entries);
}

async function externalScenario(
  analyze: typeof import("../commands/analyze").analyze,
  build: typeof import("../commands/build").build,
) {
  const mixed = scenario === "external-mixed";
  const sources: Record<string, string> = {
    "client.js":
      'import local from "virtual-global"; import remote from "virtual-remote"; globalThis.client = [local, remote];',
    "server-a.js":
      'import a from "virtual-a"; import shared from "virtual-shared"; import missing from "virtual-missing"; import fs from "node:fs"; globalThis.a = [a, shared, missing, typeof fs.readFileSync];',
    "server-b.js":
      'import b from "virtual-b"; import shared from "virtual-shared"; globalThis.b = [b, shared];',
    "vendor/shared/package.json": JSON.stringify({ name: "fixture-shared" }),
    "vendor/shared/common.cjs": 'module.exports = "shared-external-payload";',
    "vendor/shared/unused.cjs": 'module.exports = "unused-shared-payload";',
    "vendor/a/percent%FF.cjs": 'module.exports = "literal-percent-byte";',
    "vendor/a/percent%20name.cjs": 'module.exports = "literal-percent-space";',
  };
  for (const name of ["a", "b"]) {
    const extension = name === "a" ? "cjs" : "mjs";
    Object.assign(sources, {
      [`vendor/${name}/package.json`]: JSON.stringify({
        name: `fixture-${name}`,
        main: `index.${extension}`,
      }),
      [`vendor/${name}/index.${extension}`]: (name === "a"
        ? [
            'const dependency = require("./dependency.cjs");',
            'const data = require("./data.json");',
            'const fs = require("node:fs");',
            'const path = require("node:path");',
            'const payload = fs.readFileSync(path.join(__dirname, "payload.txt"), "utf8");',
            'const binary = fs.readFileSync(path.join(__dirname, "payload.bin"));',
            "module.exports = { dependency, data, payload, binary };",
          ]
        : [
            'import dependency from "./dependency.mjs";',
            'import data from "./data.json" with { type: "json" };',
            'import fs from "node:fs";',
            'const payload = fs.readFileSync(new URL("./payload.txt", import.meta.url), "utf8");',
            "export default { dependency, data, payload };",
          ]
      ).join("\n"),
      [`vendor/${name}/dependency.${extension}`]:
        name === "a"
          ? 'module.exports = { shared: require("../shared/common.cjs"), literal: require("./percent%FF.cjs"), escaped: require("./percent%20name.cjs"), name: "dependency-a" };'
          : 'import shared from "../shared/common.cjs"; export default { shared, name: "dependency-b" };',
      [`vendor/${name}/data.json`]: JSON.stringify({ name, count: 17 }),
      [`vendor/${name}/payload.txt`]: `external-asset-${name}\n`.repeat(256),
      [`vendor/${name}/unused.cjs`]: `module.exports = "unused-${name}-payload";`,
      [`vendor/${name}/unused.txt`]: `unused-${name}-asset`,
    });
  }
  fs.writeFileSync(path.join(projectPath, "package.json"), '{"private":true}');
  for (const [name, contents] of Object.entries(sources)) {
    const filename = path.join(projectPath, "src", name);
    fs.mkdirSync(path.dirname(filename), { recursive: true });
    fs.writeFileSync(filename, contents);
  }
  fs.writeFileSync(
    path.join(projectPath, "src/vendor/a/payload.bin"),
    Buffer.from([0, 255, 254, 128, 129, 192, 245, 0]),
  );
  const distPath = path.join(projectPath, "dist");
  const clientOutput = path.join(distPath, "client");
  const serverOutput = path.join(distPath, "server");
  const externalEntries = [
    { name: "a", import: "./src/server-a.js" },
    { name: "b", import: "./src/server-b.js" },
  ];
  // Virtual package names exercise configured externals without creating or
  // modifying node_modules. Runtime requests resolve from the project root.
  const externals = {
    "virtual-a": "commonjs ./src/vendor/a/index.cjs",
    "virtual-b": "esm ./src/vendor/b/index.mjs",
    "virtual-shared": "commonjs ./src/vendor/shared/common.cjs",
    "virtual-missing": "commonjs absent-runtime-package",
  };
  const config: ConfigComplete = {
    mode: "production",
    entry: mixed
      ? [{ name: "client", import: "./src/client.js" }]
      : externalEntries,
    target: mixed ? undefined : "current node",
    externals: mixed
      ? {
          "virtual-global": "FixtureGlobal",
          "virtual-remote":
            "script FixtureRemote@https://example.invalid/fixture.js",
        }
      : externals,
    server: mixed
      ? {
          entry: externalEntries,
          externals,
          output: { path: serverOutput },
        }
      : undefined,
    output: { path: clientOutput, clean: true },
    sourceMaps: false,
    stats: true,
    persistentCaching: false,
    optimization: { minify: true, concatenateModules: true },
  };
  const originalConfig = JSON.stringify(config);
  delete process.env.ANALYZE;
  await build({ config, tracing: false }, projectPath, projectPath);
  const beforeOutputs = readFiles(distPath);
  const reportPath = path.join(projectPath, "report");
  const result = await analyze(
    { config, tracing: false },
    projectPath,
    projectPath,
    { outputPath: reportPath },
  );
  assert.equal(JSON.stringify(config), originalConfig);
  assert.deepEqual(readFiles(distPath), beforeOutputs);
  assert.equal(result.entries.length, mixed ? 3 : 2);
  await assertExportedReport(reportPath, result.entries);
  const graph = readArtifact<ModuleHeader>(
    path.join(reportPath, "data/modules.data"),
  );
  const reports = result.entries.map((entry) => ({
    entry,
    artifact: readArtifact<AnalyzeHeader>(
      path.join(reportPath, "data", entry.path.slice(1), "analyze.data"),
    ),
  }));
  for (const name of ["a", "b"]) {
    const extension = name === "a" ? "cjs" : "mjs";
    const root = `/src/server-${name}.js`;
    const report = reports.find(
      ({ entry, artifact }) =>
        entry.environment === "server" &&
        artifact.header.route_entries.some((entry) =>
          entry.module_path.endsWith(root),
        ),
    );
    assert(report, `Missing server report ${name}`);
    const { header, binary } = report.artifact;
    assert.equal(header.module_index_hash, graph.header.module_index_hash);
    const scope = {
      roots: new Set(header.route_entries.map((entry) => entry.module_ident)),
    };
    for (const suffix of [
      `/src/vendor/${name}/index.${extension}`,
      `/src/vendor/${name}/dependency.${extension}`,
      `/src/vendor/${name}/data.json`,
      `/src/vendor/${name}/payload.txt`,
      ...(name === "a"
        ? [
            "/src/vendor/a/payload.bin",
            "/src/vendor/a/percent%FF.cjs",
            "/src/vendor/a/percent%20name.cjs",
          ]
        : []),
      "/src/vendor/shared/common.cjs",
    ]) {
      const outputIndices = header.output_files.flatMap((file, index) =>
        file.filename.endsWith(suffix) ? [index] : [],
      );
      assert.equal(
        outputIndices.length,
        1,
        `External ${suffix} must be counted once in ${name}`,
      );
      const outputIndex = outputIndices[0];
      const parts = header.chunk_parts.filter(
        (part) => part.output_file_index === outputIndex,
      );
      assert.equal(
        parts.reduce((size, part) => size + part.size, 0),
        fs.statSync(path.join(projectPath, suffix.slice(1))).size,
        `External ${suffix} must retain its complete on-disk size`,
      );
      if (suffix.endsWith("payload.txt")) {
        const rawSize = parts.reduce((size, part) => size + part.size, 0);
        const compressedSize = parts.reduce(
          (size, part) => size + part.compressed_size,
          0,
        );
        assert(
          compressedSize > 0 && compressedSize < rawSize,
          `Repetitive external asset ${suffix} must have a compressed size`,
        );
      }
      assertSource(header, suffix);
      assert.deepEqual(
        readEdges(binary, header.output_file_modules, outputIndex),
        [],
        "Traced payloads are not emitted bundle modules",
      );
      assert(
        hasImportPath(graph, root, suffix, false, scope, true),
        `Missing traced import chain from ${root} to ${suffix}`,
      );
    }
    for (const [from, to] of [
      [
        `/src/vendor/${name}/index.${extension}`,
        `/src/vendor/${name}/dependency.${extension}`,
      ],
      [
        `/src/vendor/${name}/index.${extension}`,
        `/src/vendor/${name}/data.json`,
      ],
      [
        `/src/vendor/${name}/index.${extension}`,
        `/src/vendor/${name}/payload.txt`,
      ],
      [
        `/src/vendor/${name}/dependency.${extension}`,
        "/src/vendor/shared/common.cjs",
      ],
      ...(name === "a"
        ? [
            ["/src/vendor/a/dependency.cjs", "/src/vendor/a/percent%FF.cjs"],
            [
              "/src/vendor/a/dependency.cjs",
              "/src/vendor/a/percent%20name.cjs",
            ],
          ]
        : []),
    ]) {
      assert(
        hasImportPath(graph, from, to, false, undefined, true),
        `Missing traced dependency ${from} -> ${to}`,
      );
    }
    const other = name === "a" ? "b" : "a";
    assert(
      !header.output_files.some((file) =>
        file.filename.includes(`/src/vendor/${other}/`),
      ),
      `Server ${name} includes the other endpoint's external files`,
    );
    assert(
      !sourcePaths(header).some((source) =>
        source.includes(`/src/vendor/${other}/`),
      ),
    );
  }
  for (const { entry, artifact } of reports) {
    const filenames = artifact.header.output_files.map((file) => file.filename);
    assert(!filenames.some((filename) => filename.includes("unused.")));
    assert(
      !filenames.some(
        (filename) =>
          filename.endsWith(".map") || filename.endsWith(".nft.json"),
      ),
      "Source maps and tracing manifests are not runtime payloads",
    );
    assert(
      !filenames.some((filename) => /(^|\/)(node:)?(fs|path)$/.test(filename)),
    );
    assert(
      !filenames.some(
        (filename) =>
          filename.includes("https://") ||
          filename.includes("FixtureGlobal") ||
          filename.includes("absent-runtime-package"),
      ),
    );
    if (entry.environment === "client") {
      assert(!filenames.some((filename) => filename.includes("/src/vendor/")));
      assert(
        !sourcePaths(artifact.header).some((source) =>
          source.includes("/src/vendor/"),
        ),
      );
    }
  }
  assert(
    !graph.header.modules.some((module) => module.path.includes("unused.")),
  );
  await build({ config, tracing: false }, projectPath, projectPath);
  assert.deepEqual(
    readFiles(distPath),
    beforeOutputs,
    "Analysis changed subsequent build output or stats",
  );
  assert(
    !Object.keys(beforeOutputs).some(
      (filename) => filename.includes("vendor/") || filename.endsWith(".txt"),
    ),
  );
  const assertUntracedStats = () => {
    for (const output of mixed
      ? [clientOutput, serverOutput]
      : [clientOutput]) {
      const stats = JSON.parse(
        fs.readFileSync(path.join(output, "stats.json"), "utf8"),
      );
      const serialized = JSON.stringify(stats);
      for (const tracedFile of [
        "dependency.cjs",
        "dependency.mjs",
        "data.json",
        "payload.txt",
        "payload.bin",
        "percent%FF.cjs",
        "percent%20name.cjs",
      ])
        assert(
          !serialized.includes(tracedFile),
          `Ordinary stats unexpectedly traced ${tracedFile}`,
        );
      assert(
        !stats.assets.some(
          (asset: { name: string }) =>
            asset.name.includes("vendor/") ||
            asset.name.endsWith(".txt") ||
            asset.name.endsWith(".bin"),
        ),
      );
    }
  };
  assertUntracedStats();
  if (mixed) {
    const { serve } = await import("../commands/dev");
    const server = await serve(
      { config: { ...config, mode: "development" }, tracing: false },
      projectPath,
      projectPath,
      {
        port: 0,
        hostname: "127.0.0.1",
        handleSignals: false,
        logServerInfo: false,
        returnHandle: true,
      },
    );
    try {
      assertUntracedStats();
      assert(
        !Object.keys(readFiles(distPath)).some((filename) =>
          filename.includes("vendor/"),
        ),
      );
    } finally {
      await server.close();
    }
    // Like serveStatsChild's SIGTERM path, exit only after dev assertions and
    // close complete. Native dev watchers can retain event-loop references.
    process.exit(0);
  }
}

async function serverScenario(
  analyze: typeof import("../commands/analyze").analyze,
  build: typeof import("../commands/build").build,
) {
  const withFunctionEntry = scenario === "server-functions-entry";
  const withFragments = scenario === "server-functions-fragments";
  const inputPath = path.join(projectPath, "src");
  const sources: Record<string, string> = {
    "client.js":
      'import { shared } from "./shared.js"; import { client } from "./client-only.js"; globalThis.client = [shared, client];',
    "client-only.js": 'export const client = "browser-only-value";',
    "server-main.js":
      'import { shared } from "./shared.js"; import { server } from "./server-only.js"; globalThis.server = [shared, server]; globalThis.loadServer = () => import("./server-lazy.js");',
    "server-admin.js":
      'import { shared } from "./shared.js"; import { admin } from "./admin-only.js"; globalThis.admin = [shared, admin];',
    "server-only.js":
      'export const server = "server-only-value";\n//# sourceMappingURL=server-only.js.map',
    "server-only.js.map": JSON.stringify({
      version: 3,
      file: "server-only.js",
      sources: ["original-server.ts"],
      sourcesContent: ['export const server: string = "server-only-value";'],
      names: [],
      mappings: "AAAA",
    }),
    "admin-only.js": 'export const admin = "admin-only-value";',
    "server-lazy.js": 'export const lazy = "server-lazy-value";',
    "shared.js": 'export const shared = "shared-in-each-environment";',
    "function-client.js":
      'import { shared } from "./shared.js"; import { perform } from "./actions.js"; globalThis.run = () => perform(shared); globalThis.lazy = () => import("./function-lazy.js");',
    "function-lazy.js":
      'import { perform } from "./actions.js"; export const lazy = () => perform("lazy-client-call");',
    "actions.js":
      '"use server"; import { DatabaseSync } from "node:sqlite"; import { secret } from "./action-private.js"; import { shared } from "./shared.js"; export async function perform(value) { const db = new DatabaseSync(":memory:"); return db.prepare("SELECT 123 AS server_value").get().server_value + secret + shared + value; }',
    "action-private.js": 'export const secret = "server-action-secret";',
    "transport.js":
      "export function createServerReference(id, name) { return async (...args) => ({ id, name, args }); }",
    "register.js":
      "export function registerServerReference(action) { (globalThis.actions ??= []).push(action); }",
  };
  if (withFunctionEntry) {
    // Keep an observable read so concatenation cannot inline the shared source away.
    sources["shared.js"] =
      'export const shared = globalThis.shared ?? "shared-in-each-environment";';
    sources["server-main.js"] +=
      'import { perform } from "./actions.js"; globalThis.serverAction = perform;';
    // The primary runtime must also register a function that only the lazy
    // page and the secondary server entry import directly.
    sources["function-lazy.js"] +=
      'import { lookup } from "./lookup.js"; export const other = () => lookup();';
    sources["lookup.js"] =
      '"use server"; export async function lookup() { return "private-lookup-result"; }';
    sources["secondary.js"] =
      'import { perform } from "./actions.js"; import { lookup } from "./lookup.js"; globalThis.secondaryActions = [perform, lookup];';
  }
  fs.mkdirSync(inputPath, { recursive: true });
  // Keep the proxy transition for both implicit and named runtimes, even
  // when the package declares that its modules have no side effects.
  fs.writeFileSync(
    path.join(projectPath, "package.json"),
    withFragments || withFunctionEntry
      ? '{"private":true,"sideEffects":false}'
      : '{"private":true}',
  );
  for (const [name, contents] of Object.entries(sources))
    fs.writeFileSync(path.join(inputPath, name), contents);

  const distPath = path.join(projectPath, "dist");
  const clientOutput = path.join(distPath, "client");
  const serverOutput = path.join(distPath, "server");
  for (const output of [clientOutput, serverOutput]) {
    fs.mkdirSync(output, { recursive: true });
    fs.writeFileSync(
      path.join(output, "stats.json"),
      JSON.stringify({ existing: output }),
    );
    fs.writeFileSync(path.join(output, "keep.js"), "existing bundle");
  }
  const beforeOutputs = readFiles(distPath);
  const serverConfig: NonNullable<ConfigComplete["server"]> = {
    output: { path: serverOutput, filename: "[name].[contenthash:8].js" },
  };
  const config: ConfigComplete = {
    mode: "production",
    entry: [],
    output: { path: clientOutput, clean: true },
    sourceMaps: false,
    stats: true,
    persistentCaching: false,
    optimization: { minify: true },
  };
  if (scenario === "node") {
    config.target = "current node";
    // The CLI enables concatenation: membership must include modules inside
    // scope-hoisted Node chunk items, not only their enclosing module.
    config.optimization = {
      ...config.optimization,
      concatenateModules: true,
      removeUnusedExports: true,
      removeUnusedImports: true,
    };
    config.entry = [
      { name: "main", import: "./src/server-main.js" },
      { name: "admin", import: "./src/server-admin.js" },
    ];
  } else {
    config.server = serverConfig;
    if (scenario === "mixed") {
      // Names can collide across environments; these are separate endpoints.
      config.entry = [{ name: "alpha", import: "./src/client.js" }];
      serverConfig.entry = [
        { name: "alpha", import: "./src/server-main.js" },
        { name: "admin", import: "./src/server-admin.js" },
      ];
    } else if (scenario === "server-only") {
      // Server entries use the native resolver and may omit their extension.
      serverConfig.entry = "./src/server-main";
    } else {
      config.entry = [
        { name: "functions", import: "./src/function-client.js" },
      ];
      serverConfig.function = {
        clientProxy: "./src/transport.js",
        serverRegister: "./src/register.js",
      };
      config.sourceMaps = true;
      if (withFunctionEntry) {
        config.optimization = {
          minify: true,
          concatenateModules: true,
          removeUnusedImports: true,
          removeUnusedExports: true,
        };
        serverConfig.entry = [
          { name: "alpha", import: "./src/server-main.js" },
          { name: "admin", import: "./src/server-admin.js" },
          { name: "secondary", import: "./src/secondary.js" },
        ];
      } else if (withFragments) {
        config.optimization = { minify: true, treeShaking: true };
      }
    }
  }
  const originalConfig = JSON.stringify(config);
  const reportPath = path.join(projectPath, "report");
  const result = await analyze(
    { config, tracing: false },
    projectPath,
    projectPath,
    { outputPath: reportPath },
  );
  assert.equal(
    JSON.stringify(config),
    originalConfig,
    "Analysis changed server configuration",
  );
  assert.deepEqual(
    readFiles(distPath),
    beforeOutputs,
    "Analysis rewrote client/server bundles or stats",
  );
  assert(fs.existsSync(path.join(reportPath, "index.html")));
  await assertExportedReport(reportPath, result.entries);
  assert.equal(
    result.entries.length,
    withFunctionEntry
      ? 4
      : scenario === "mixed"
        ? 3
        : scenario === "server-only"
          ? 1
          : 2,
  );
  assert.equal(
    new Set(result.entries.map((entry) => entry.path)).size,
    result.entries.length,
    "Entry data paths collide",
  );
  assert.deepEqual(
    JSON.parse(
      fs.readFileSync(path.join(reportPath, "data/entries.json"), "utf8"),
    ),
    result.entries,
  );
  assert(
    !Object.keys(readFiles(reportPath)).some((filename) =>
      filename.endsWith("stats.json"),
    ),
  );
  const graph = readArtifact<ModuleHeader>(
    path.join(reportPath, "data/modules.data"),
  );
  const reports = result.entries.map((entry) => {
    const artifact = readArtifact<AnalyzeHeader>(
      path.join(reportPath, "data", entry.path.slice(1), "analyze.data"),
    );
    const members = new Set(
      artifact.header.output_files.flatMap((_, index) =>
        readEdges(artifact.binary, artifact.header.output_file_modules, index),
      ),
    );
    assert.equal(
      artifact.header.module_index_hash,
      graph.header.module_index_hash,
    );
    assert(
      artifact.header.output_files.length > 0,
      `${entry.name} report is empty`,
    );
    assert(
      artifact.header.chunk_parts.some((part) => part.size > 0),
      `${entry.name} has no attributed bytes`,
    );
    for (const index of members)
      assert(index < graph.header.modules.length, "Invalid graph member index");
    assert(
      !sourcePaths(artifact.header).some((source) =>
        source.endsWith("/original-server.ts"),
      ),
      "Server source attribution no longer matches resolved JavaScript module identities",
    );
    assert(["client", "server"].includes(entry.environment));
    assert(
      artifact.header.route_entries.every(
        (root) =>
          root.entry_kind ===
          (entry.environment === "client" ? "client_bootstrap" : "server"),
      ),
      `Wrong graph-root environment for ${entry.name}`,
    );
    assert(
      artifact.header.output_files.every(
        (file) =>
          file.filename.startsWith("[client-fs]/") ===
          (entry.environment === "client"),
      ),
      `Wrong output environment for ${entry.name}`,
    );
    return {
      entry,
      artifact,
      scope: {
        roots: new Set(
          artifact.header.route_entries.map((root) => root.module_ident),
        ),
        members,
      },
    };
  });
  type Report = (typeof reports)[number];
  const findReport = (suffix: string, environment: "client" | "server") => {
    const matches = reports.filter(
      (report) =>
        report.entry.environment === environment &&
        report.artifact.header.route_entries.some((root) =>
          root.module_path.endsWith(suffix),
        ),
    );
    assert.equal(
      matches.length,
      1,
      `Expected one ${environment} entry rooted at ${suffix}`,
    );
    return matches[0];
  };
  const verify = (
    report: Report,
    root: string,
    included: string[],
    excluded: string[],
  ) => {
    assertSource(report.artifact.header, root);
    for (const suffix of included) {
      assertSource(report.artifact.header, suffix);
      assert(
        hasImportPath(graph, root, suffix, false, report.scope),
        `Missing scoped import chain from ${root} to ${suffix}`,
      );
    }
    for (const suffix of excluded)
      assert(
        !sourcePaths(report.artifact.header).some((source) =>
          source.endsWith(suffix),
        ),
        `${root} unexpectedly includes ${suffix}`,
      );
  };
  if (scenario !== "server-functions" && !withFragments) {
    const main = findReport("/src/server-main.js", "server");
    verify(
      main,
      "/src/server-main.js",
      ["/src/shared.js", "/src/server-only.js", "/src/server-lazy.js"],
      ["/src/client-only.js", "/src/admin-only.js"],
    );
    assert(
      hasImportPath(
        graph,
        "/src/server-main.js",
        "/src/server-lazy.js",
        true,
        main.scope,
      ),
    );
    if (scenario !== "server-only") {
      const admin = findReport("/src/server-admin.js", "server");
      verify(
        admin,
        "/src/server-admin.js",
        ["/src/shared.js", "/src/admin-only.js"],
        [
          "/src/client-only.js",
          "/src/server-only.js",
          "/src/server-lazy.js",
          "/src/action-private.js",
        ],
      );
    }
  }
  if (scenario === "node" || scenario === "server-only") {
    assert(reports.every((report) => report.entry.environment === "server"));
  } else {
    const functionCase = scenario.startsWith("server-functions");
    const clientRoot = functionCase
      ? "/src/function-client.js"
      : "/src/client.js";
    const serverRoot = functionCase ? "/src/actions.js" : "/src/server-main.js";
    const client = findReport(clientRoot, "client");
    const server = findReport(serverRoot, "server");
    verify(
      client,
      clientRoot,
      [
        "/src/shared.js",
        ...(functionCase ? ["/src/transport.js"] : ["/src/client-only.js"]),
      ],
      [
        "/src/server-only.js",
        "/src/admin-only.js",
        "/src/action-private.js",
        "/src/register.js",
      ],
    );
    if (functionCase)
      verify(
        server,
        serverRoot,
        ["/src/shared.js", "/src/action-private.js", "/src/register.js"],
        ["/src/function-client.js", "/src/transport.js"],
      );
    if (withFunctionEntry) {
      verify(
        findReport("/src/secondary.js", "server"),
        "/src/secondary.js",
        ["/src/actions.js", "/src/action-private.js", "/src/lookup.js"],
        ["/src/transport.js", "/src/admin-only.js"],
      );
      assert.equal(
        server.entry.path,
        findReport("/src/server-main.js", "server").entry.path,
        "Server Functions must belong to the primary configured server entry",
      );
      assert.equal(
        findReport("/src/lookup.js", "server").entry.path,
        server.entry.path,
        "A function discovered through a lazy page must join the primary entry",
      );
    }
    if (functionCase) {
      // The proxy, graph marker and implementation can have the same path.
      // Restrict the target to the actual registered server root.
      const actions = new Set(
        graph.header.modules.flatMap(({ path, ident }, index) =>
          path.endsWith(serverRoot) && server.scope.roots.has(ident)
            ? [index]
            : [],
        ),
      );
      assert.equal(actions.size, 1);
      for (const [from, roots] of [
        [clientRoot, client.scope.roots],
        ...(withFunctionEntry
          ? [["/src/server-main.js", server.scope.roots] as const]
          : []),
      ] as const) {
        assert(
          hasImportPath(graph, from, serverRoot, false, {
            roots,
            members: actions,
          }),
          `${from} should reach the same server function`,
        );
      }
      assert(
        hasImportPath(graph, clientRoot, serverRoot, true, {
          roots: client.scope.roots,
          members: actions,
        }),
        "Lazy client imports should also reach the server function",
      );
    }
    const sharedMembers = (report: Report) =>
      [...report.scope.members].filter((index) =>
        graph.header.modules[index].path.endsWith("/src/shared.js"),
      );
    const clientShared = sharedMembers(client);
    const serverShared = sharedMembers(server);
    if (withFunctionEntry) {
      assert.equal(
        serverShared.length,
        1,
        "Server entry and function should reuse shared.js",
      );
      assert.deepEqual(
        serverShared,
        sharedMembers(findReport("/src/server-admin.js", "server")),
      );
    }
    assert(
      clientShared.length > 0 && serverShared.length > 0,
      "Shared source missing in one environment",
    );
    assert(
      clientShared.every((index) => !serverShared.includes(index)),
      "Client/server shared source identities were merged",
    );
    if (scenario === "mixed") {
      assert.equal(client.entry.name, "alpha");
      assert.equal(server.entry.name, "alpha");
    }
  }
  if (
    scenario === "mixed" ||
    scenario === "node" ||
    scenario.startsWith("server-functions")
  ) {
    delete process.env.ANALYZE;
    await build({ config, tracing: false }, projectPath, projectPath);
    if (scenario.startsWith("server-functions")) {
      const clientFiles = Object.entries(readFiles(clientOutput));
      assert(clientFiles.some(([file]) => file.endsWith(".js.map")));
      const client = clientFiles
        .filter(([file]) => /\.js(\.map)?$/.test(file))
        .map(([, bytes]) => Buffer.from(bytes, "base64").toString())
        .join("\n");
      assert.match(client, /lazy-client-call/);
      assert.doesNotMatch(
        client,
        /server-action-secret|private-lookup-result|node:sqlite|DatabaseSync|server_value/,
      );
      const server = Object.entries(readFiles(serverOutput))
        .filter(([file]) => file.endsWith(".js"))
        .map(([, bytes]) => Buffer.from(bytes, "base64").toString())
        .join("\n");
      assert.match(server, /server-action-secret/);
      assert.match(server, /node:sqlite/);
      if (withFunctionEntry)
        assert.equal(server.match(/private-lookup-result/g)?.length, 1);
      assert.equal(
        server.match(/SELECT 123 AS server_value/g)?.length,
        1,
        "Share one function implementation across the server entries",
      );
      // Node 20 can still build and inspect the bundles without node:sqlite.
      if (isBuiltin("node:sqlite")) {
        const entry = fs
          .readdirSync(serverOutput)
          .find((file) =>
            withFunctionEntry
              ? /^alpha\..+\.js$/.test(file)
              : file === "index.js",
          );
        assert(entry);
        const require = createRequire(import.meta.url);
        await require(path.join(serverOutput, entry));
        const { actions, serverAction } = globalThis as typeof globalThis & {
          actions: ((value: string) => Promise<string>)[];
          serverAction?: (value: string) => Promise<string>;
        };
        assert.equal(
          actions.length,
          withFunctionEntry ? 2 : 1,
          "register each implementation once in the primary entry",
        );
        const perform = withFunctionEntry ? serverAction : actions[0];
        assert(perform && actions.includes(perform));
        assert.equal(
          await perform("!"),
          "123server-action-secretshared-in-each-environment!",
        );
        if (withFunctionEntry) {
          const lookup = actions.find((action) => action !== perform);
          assert(lookup);
          assert.equal(await lookup(""), "private-lookup-result");
        }
      }
    }
    const statsAt = (output: string) =>
      JSON.parse(fs.readFileSync(path.join(output, "stats.json"), "utf8"));
    const topStats = statsAt(clientOutput);
    assert.deepEqual(
      Object.keys(topStats.entrypoints).sort(),
      scenario === "mixed"
        ? ["alpha"]
        : scenario.startsWith("server-functions")
          ? ["functions"]
          : ["admin", "main"],
    );
    if (scenario === "mixed" || withFunctionEntry)
      assert.deepEqual(Object.keys(statsAt(serverOutput).entrypoints).sort(), [
        "admin",
        "alpha",
        ...(withFunctionEntry ? ["secondary"] : []),
      ]);
  }
}

async function main() {
  // This override is Pack-specific; domparser-rs must use its own native addon.
  if (process.env.NAPI_RS_NATIVE_LIBRARY_PATH) {
    await import("../binding");
    delete process.env.NAPI_RS_NATIVE_LIBRARY_PATH;
  }
  const { analyze } = await import("../commands/analyze");
  const { build } = await import("../commands/build");
  if (scenario === "shared-entry-js") {
    await sharedEntryJsScenario(analyze, build);
    return;
  }
  if (scenario === "workers" || scenario === "service-workers") {
    await workerScenario(analyze, build);
    return;
  }
  if (scenario.startsWith("external-")) {
    await externalScenario(analyze, build);
    return;
  }
  if (
    [
      "node",
      "mixed",
      "server-only",
      "server-functions",
      "server-functions-fragments",
      "server-functions-entry",
    ].includes(scenario)
  ) {
    await serverScenario(analyze, build);
    return;
  }
  const sources: Record<string, string> = {
    "alpha.js": [
      'import { shared } from "./shared.js";',
      'import { alpha } from "./alpha-only.js";',
      'import { compiled } from "./compiled-widget.js";',
      'import "./alpha.css";',
      "globalThis.alpha = [shared, alpha, compiled];",
      'globalThis.loadLazy = () => import("./lazy.js");',
    ].join("\n"),
    "beta.js": [
      'import { shared } from "./shared.js";',
      'import { beta } from "./beta-only.js";',
      'import "./beta.css";',
      "globalThis.beta = [shared, beta];",
    ].join("\n"),
    "shared.js": 'export const shared = "shared-between-pages";',
    "alpha-only.js": 'export const alpha = "alpha-private-module";',
    "beta-only.js": 'export const beta = "beta-private-module";',
    "lazy.js": 'export const lazy = "alpha-lazy-module";',
    "compiled-widget.js": [
      'export const compiled = "precompiled-widget";',
      "//# sourceMappingURL=compiled-widget.js.map",
    ].join("\n"),
    "compiled-widget.js.map": JSON.stringify({
      version: 3,
      file: "compiled-widget.js",
      sources: ["original-widget.ts"],
      sourcesContent: ['export const compiled: string = "precompiled-widget";'],
      names: [],
      mappings: "AAAA",
    }),
    "alpha.css": ".alpha { color: red; }",
    "beta.css": ".beta { color: blue; }",
  };
  const inputPath = path.join(projectPath, "src");
  fs.mkdirSync(inputPath, { recursive: true });
  fs.writeFileSync(path.join(projectPath, "package.json"), '{"private":true}');
  for (const [filename, contents] of Object.entries(sources)) {
    fs.writeFileSync(path.join(inputPath, filename), contents);
  }
  const originalHtml =
    '<!doctype html><html><head><title>HTML entry</title></head><body><div id="app"></div><script type="module" src="./src/alpha.js"></script></body></html>';
  fs.writeFileSync(path.join(projectPath, "index.html"), originalHtml);

  const distPath = path.join(projectPath, "dist");
  fs.mkdirSync(distPath, { recursive: true });
  fs.writeFileSync(path.join(distPath, "stats.json"), '{"existingStats":true}');
  fs.writeFileSync(path.join(distPath, "keep.js"), 'console.log("keep");');
  const existingOutputs = readFiles(distPath);
  const config: ConfigComplete = {
    mode: "production",
    entry: [
      {
        name: "alpha",
        import: scenario === "html" ? "./index.html" : "./src/alpha.js",
        html: {},
      },
      ...(scenario === "mpa"
        ? [{ name: "nested/beta", import: "./src/beta.js", html: {} }]
        : []),
    ],
    output: {
      path: distPath,
      filename: "[name].[contenthash:8].js",
      chunkFilename: "chunks/[name].[contenthash:8].js",
      clean: true,
    },
    stats: true,
    sourceMaps: false,
    persistentCaching: false,
    optimization: {
      minify: true,
      ...(scenario === "single"
        ? {
            concatenateModules: true,
            removeUnusedExports: true,
            removeUnusedImports: true,
          }
        : {}),
    },
  };
  const originalConfig = JSON.stringify(config);
  const reportPath = path.join(projectPath, "report");
  const previousAnalyze = process.env.ANALYZE;
  process.env.ANALYZE = "true";
  let result: Awaited<ReturnType<typeof analyze>>;
  try {
    result = await analyze(
      { config, tracing: false },
      projectPath,
      projectPath,
      { outputPath: reportPath },
    );
  } finally {
    if (previousAnalyze === undefined) delete process.env.ANALYZE;
    else process.env.ANALYZE = previousAnalyze;
  }
  assert.equal(result.outputPath, reportPath);
  assert.equal(
    JSON.stringify(config),
    originalConfig,
    "Caller config was mutated",
  );
  assert.equal(
    fs.readFileSync(path.join(projectPath, "index.html"), "utf8"),
    originalHtml,
    "Analysis changed the HTML entry",
  );
  assert.deepEqual(
    readFiles(distPath),
    existingOutputs,
    "Analysis changed dist",
  );
  assert.deepEqual(
    result.entries.map((entry) => entry.name).sort(),
    scenario === "mpa" ? ["alpha", "nested/beta"] : ["alpha"],
  );
  assert(result.entries.every((entry) => entry.environment === "client"));
  await assertExportedReport(reportPath, result.entries);
  assert.deepEqual(
    JSON.parse(
      fs.readFileSync(path.join(reportPath, "data/entries.json"), "utf8"),
    ),
    result.entries,
  );
  assert(
    fs.existsSync(path.join(reportPath, "index.html")),
    "Report UI missing",
  );
  assert(
    !Object.keys(readFiles(reportPath)).some((name) =>
      name.endsWith("stats.json"),
    ),
    "Native analysis must not generate Webpack stats",
  );

  const graph = readArtifact<ModuleHeader>(
    path.join(reportPath, "data/modules.data"),
  );
  assert(graph.header.module_index_hash, "Missing graph identity");
  const entryReports = new Map(
    result.entries.map((entry) => [
      entry.name,
      readArtifact<AnalyzeHeader>(
        path.join(
          reportPath,
          "data",
          entry.path.replace(/^\//, ""),
          "analyze.data",
        ),
      ).header,
    ]),
  );
  const alpha = entryReports.get("alpha");
  assert(alpha);
  for (const [name, report] of entryReports) {
    assert.equal(report.module_index_hash, graph.header.module_index_hash);
    assert(report.output_files.length > 0, `No outputs for ${name}`);
    assertSource(report, "/src/shared.js");
    const ownModule = name === "alpha" ? "alpha" : "beta";
    const otherModule = name === "alpha" ? "beta" : "alpha";
    assertSource(report, `/src/${ownModule}.js`);
    assertSource(report, `/src/${ownModule}-only.js`);
    assertSource(report, `/src/${ownModule}.css`);
    assert(
      !sourcePaths(report).some((source) =>
        source.endsWith(`/src/${otherModule}-only.js`),
      ),
      `Entry ${name} included another entry's private module`,
    );
    assert(
      report.route_entries.some((entry) =>
        entry.module_path.endsWith(`/src/${ownModule}.js`),
      ),
      `Entry ${name} lacks its exact module root`,
    );
    assert(
      !report.route_entries.some((entry) =>
        entry.module_path.endsWith(`/src/${otherModule}.js`),
      ),
    );
  }
  assertSource(alpha, "/src/lazy.js");
  // Original input maps must not break the join between the source treemap and
  // resolved module graph. The actual imported JS is the analyzer's identity.
  assertSource(alpha, "/src/compiled-widget.js");
  assert(
    !sourcePaths(alpha).some((source) =>
      source.endsWith("/original-widget.ts"),
    ),
  );
  assert(hasImportPath(graph, "/src/alpha.js", "/src/shared.js"));
  assert(hasImportPath(graph, "/src/alpha.js", "/src/compiled-widget.js"));
  assert(hasImportPath(graph, "/src/alpha.js", "/src/lazy.js", true));
  if (scenario === "single") {
    const entry = result.entries.find((entry) => entry.name === "alpha")!;
    const artifact = readArtifact<AnalyzeHeader>(
      path.join(reportPath, "data", entry.path.slice(1), "analyze.data"),
    );
    const members = new Set(
      artifact.header.output_files.flatMap((_, index) =>
        readEdges(artifact.binary, artifact.header.output_file_modules, index),
      ),
    );
    const scope = {
      members,
      roots: new Set(
        artifact.header.route_entries.map((root) => root.module_ident),
      ),
    };
    for (const suffix of [
      "/src/alpha-only.js",
      "/src/compiled-widget.js",
      "/src/shared.js",
    ]) {
      assert(
        hasImportPath(graph, "/src/alpha.js", suffix, false, scope),
        `Scope-hoisted browser output is missing the actual member ${suffix}`,
      );
    }
  }
  if (scenario === "mpa") {
    const beta = entryReports.get("nested/beta");
    assert(beta);
    assert(
      !sourcePaths(beta).some((source) => source.endsWith("/src/lazy.js")),
    );
    assert(hasImportPath(graph, "/src/beta.js", "/src/shared.js"));
    assert(!hasImportPath(graph, "/src/beta.js", "/src/alpha-only.js"));

    // The analyzer's private config must not disable stats on a later build.
    delete process.env.ANALYZE;
    await build({ config, tracing: false }, projectPath, projectPath);
    const stats = JSON.parse(
      fs.readFileSync(path.join(distPath, "stats.json"), "utf8"),
    );
    assert.deepEqual(Object.keys(stats.entrypoints).sort(), [
      "alpha",
      "nested/beta",
    ]);
    assert(stats.assets.length > 0);
    assert(
      !stats.assets.some((asset: { name: string }) =>
        asset.name.endsWith(".map"),
      ),
      "Analysis must not enable source maps for a later ordinary build",
    );
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
