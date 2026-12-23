import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import vm from "node:vm";
import { AnyMap, originalPositionFor } from "@jridgewell/trace-mapping";
import { parse } from "acorn";
import type { ConfigComplete, HtmlConfig } from "../config/types";
import { getInitialAssetsFromStats } from "../utils/getInitialAssets";

const [, , projectPath, scenario] = process.argv;
if (
  !projectPath ||
  !["production", "development", "node", "merge-entry", "externals"].includes(
    scenario,
  )
) {
  throw new Error("Usage: sharedRuntimeChild <projectPath> <scenario>");
}
const outputDir = path.join(projectPath, "dist");
const publicPath = "/nested/assets/";

function outputHashes(directory: string): Record<string, string> {
  const result: Record<string, string> = {};
  function visit(current: string) {
    for (const item of fs.readdirSync(current, { withFileTypes: true })) {
      const file = path.join(current, item.name);
      if (item.isDirectory()) visit(file);
      else {
        result[path.relative(directory, file)] = createHash("sha256")
          .update(fs.readFileSync(file))
          .digest("hex");
      }
    }
  }
  visit(directory);
  return result;
}

function htmlScripts(name: string): string[] {
  const html = fs.readFileSync(path.join(outputDir, `${name}.html`), "utf8");
  const scripts = [...html.matchAll(/<script\b[^>]*\bsrc="([^"]+)"/g)].map(
    (match) => match[1],
  );
  assert.ok(scripts.length > 0, `No script assets in ${name}.html`);
  for (const script of scripts) {
    assert.ok(script.startsWith(publicPath), `Incorrect publicPath: ${script}`);
    assert.ok(
      fs.existsSync(path.join(outputDir, script.slice(publicPath.length))),
      `HTML references a missing asset: ${script}`,
    );
  }
  return scripts;
}

async function checkMergedEntry() {
  const [src] = htmlScripts("inline");
  const file = src.slice(publicPath.length);
  const outputs = Object.keys(outputHashes(outputDir));
  const scripts = outputs.filter((f) => f.endsWith(".js"));
  assert.deepEqual(
    outputs.filter((f) => f.endsWith(".js.map")),
    [file + ".map"],
  );
  assert.deepEqual(
    scripts,
    [file],
    "only the self-contained entry should remain",
  );
  const code = fs.readFileSync(path.join(outputDir, file), "utf8");
  const context = vm.createContext({
    document: {
      currentScript: {
        src,
        getAttribute: (name: string) => (name === "src" ? src : null),
      },
    },
    URL,
  });
  context.self = context;
  vm.runInContext(code, context, { filename: file });
  await new Promise(setImmediate);
  assert.equal(context.inlineValue, "shared-value");

  // Trace the assignment in the embedded factory through the final entry map.
  assert.ok(code.includes(`//# sourceMappingURL=${file}.map`));
  const map = new AnyMap(
    JSON.parse(fs.readFileSync(path.join(outputDir, file + ".map"), "utf8")),
  );
  const offset = code.indexOf("inlineValue");
  assert.notEqual(offset, -1);
  const lines = code.slice(0, offset).split("\n");
  const original = originalPositionFor(map, {
    line: lines.length,
    column: lines[lines.length - 1].length,
  });
  assert.match(original.source ?? "", /src\/inline\.js$/);
  assert.equal(original.line, 2);
  return src;
}

async function checkExternalRuntime(
  config: ConfigComplete,
  compile: (options: ConfigComplete["optimization"]) => Promise<void>,
) {
  config.target = "chrome 60";
  config.externals = {
    demo: "window.Demo",
    other: "window.Other",
    unused: "esm unused",
  };
  const names = ["first", "second"];
  for (const [i, name] of names.entries()) {
    fs.writeFileSync(
      path.join(projectPath, `src/${name}.js`),
      `import value from "${i ? "other" : "demo"}"; window.result = value;`,
    );
  }

  async function checkBuild(sharedRuntime: boolean, warn = false) {
    const warnings: string[] = [];
    const originalWarn = console.warn;
    try {
      console.warn = (...args) => warnings.push(args.join(" "));
      await compile({ sharedRuntime, mergeEntryChunks: true, minify: true });
    } finally {
      console.warn = originalWarn;
    }
    const message = warnings.join("\n");
    const diagnostic = /ESM external requires native import\(\)/;
    if (warn) {
      assert.match(message, diagnostic);
      assert.match(message, /chrome 60/);
    } else {
      assert.doesNotMatch(message, diagnostic);
    }
    return Object.keys(outputHashes(outputDir))
      .filter((name) => name.endsWith(".js"))
      .map((name) => fs.readFileSync(path.join(outputDir, name), "utf8"));
  }

  for (const sharedRuntime of [true, false]) {
    const scripts = await checkBuild(sharedRuntime);
    for (const code of scripts) {
      parse(code, { ecmaVersion: 2019, sourceType: "script" });
    }
    for (const name of names) {
      const context = vm.createContext({
        Demo: "first",
        Other: "second",
        document: {},
        URL,
      });
      context.self = context.window = context;
      for (const src of htmlScripts(name)) {
        const file = src.slice(publicPath.length);
        context.document.currentScript = {
          src,
          getAttribute: (key: string) => (key === "src" ? src : null),
        };
        vm.runInContext(
          fs.readFileSync(path.join(outputDir, file), "utf8"),
          context,
          { filename: file },
        );
      }
      await new Promise(setImmediate);
      assert.equal(context.result, name);
    }
  }

  // CommonJS and async wrappers use other helpers, even on legacy targets.
  for (const other of [
    "commonjs other",
    "promise Promise.resolve(window.Other)",
    "script Other@https://example.com/other.js",
  ]) {
    config.externals.other = other;
    for (const code of await checkBuild(true)) {
      parse(code, { ecmaVersion: 2019, sourceType: "script" });
    }
  }

  // A second entry can make the helper necessary even if the first is synchronous.
  config.externals.other = "esm native-esm";
  assert.match((await checkBuild(true, true)).join("\n"), /\bimport\s*\(/);
  // Lazy chunks share the initial runtime too.
  fs.renameSync(
    path.join(projectPath, "src/second.js"),
    path.join(projectPath, "src/lazy.js"),
  );
  fs.writeFileSync(
    path.join(projectPath, "src/second.js"),
    'window.load = () => import("./lazy.js");',
  );
  assert.match((await checkBuild(true, true)).join("\n"), /\bimport\s*\(/);
  config.target = "chrome 63";
  assert.match((await checkBuild(false)).join("\n"), /\bimport\s*\(/);
}

async function main() {
  // The override belongs to pack's addon only. Other napi-rs packages, such as
  // domparser-rs used by HtmlPlugin, must load their own native libraries.
  if (process.env.NAPI_RS_NATIVE_LIBRARY_PATH) {
    await import("../binding");
    delete process.env.NAPI_RS_NATIVE_LIBRARY_PATH;
  }
  const { build } = await import("../commands/build");
  const sources = {
    "shared.js": 'export const value = "shared-value";\n',
    "dynamic.js": 'export default "dynamic-value";\n',
    "worker.js":
      'import("./dynamic.js").then(({ default: value }) => postMessage(value));\n',
    "app.js": `import { value } from "./shared.js";
globalThis.sharedValue = value;
import("./dynamic.js").then(({ default: value }) => { globalThis.dynamicValue = value; });
new Worker(new URL("./worker.js", import.meta.url));
`,
    "first.js": 'import "./app.js";\nconsole.log("first-entry");\n',
    "second.js": 'import "./app.js";\nconsole.log("second-entry");\n',
    "inline.js":
      'import { value } from "./shared.js";\nglobalThis.inlineValue = value;\n',
    "node.js": `import { value } from "./shared.js";
import("./dynamic.js").then(({ default: dynamic }) => console.log(value + ":" + dynamic));
`,
  };
  fs.mkdirSync(path.join(projectPath, "src"), { recursive: true });
  for (const [name, content] of Object.entries(sources)) {
    fs.writeFileSync(path.join(projectPath, "src", name), content);
  }
  const config: ConfigComplete & { html?: HtmlConfig } = {
    mode: scenario === "development" ? "development" : "production",
    target: scenario === "node" ? "current node" : undefined,
    entry:
      scenario === "node"
        ? [{ name: "node", import: "./src/node.js" }]
        : ["first", "second"].map((name) => ({
            name,
            import: `./src/${name}.js`,
            html: { filename: `${name}.html` },
          })),
    html: scenario === "node" ? undefined : { filename: "all.html" },
    output: {
      path: outputDir,
      clean: true,
      publicPath,
      ...(scenario === "node" ? { filename: "node.js" } : {}),
    },
    sourceMaps: false,
    stats: scenario === "production",
    persistentCaching: false,
    optimization: { concatenateModules: true },
  };

  if (scenario === "merge-entry") {
    config.entry = [{ name: "inline", import: "./src/inline.js" }];
    config.html = { filename: "inline.html" };
    config.output = { ...config.output, filename: "[name].[contenthash:8].js" };
    config.sourceMaps = true;
    config.optimization = { minify: true, concatenateModules: false };
  }

  async function compile(options?: ConfigComplete["optimization"]) {
    await build(
      {
        config: {
          ...config,
          optimization: { ...config.optimization, ...options },
        },
        dev: scenario === "development",
        tracing: false,
        buildId: "shared-runtime-test",
      },
      projectPath,
      projectPath,
    );
  }

  if (scenario === "externals") {
    await checkExternalRuntime(config, compile);
    console.log(`__SHARED_RUNTIME__${JSON.stringify({ scenario })}`);
    return;
  }
  await compile();
  const baseline = outputHashes(outputDir);
  if (scenario === "merge-entry") {
    assert.ok(
      Object.keys(baseline).filter((f) => f.endsWith(".js")).length > 1,
    );
    await compile({ mergeEntryChunks: false });
    assert.deepEqual(outputHashes(outputDir), baseline);
    await compile({ mergeEntryChunks: true });
    const firstUrl = await checkMergedEntry();
    fs.writeFileSync(
      path.join(projectPath, "src/shared.js"),
      'export const value = "updated-value";\n',
    );
    await compile({ mergeEntryChunks: true });
    assert.notEqual(
      htmlScripts("inline")[0],
      firstUrl,
      "editing an embedded module must change the entry content hash",
    );

    // A worker can consume a file that appears in only one page's initial list.
    // The worker still needs its URL, even when the loader is part of the bootstrap.
    fs.writeFileSync(
      path.join(projectPath, "src/inline.js"),
      sources["inline.js"] +
        'globalThis.start = () => new Worker(new URL("./worker.js", import.meta.url));',
    );
    fs.writeFileSync(
      path.join(projectPath, "src/worker.js"),
      'import { value } from "./shared.js"; postMessage(value);',
    );
    config.stats = true;
    await compile({
      mergeEntryChunks: true,
      sharedRuntime: true,
      splitChunks: { js: { minChunkSize: 0, maxChunkCountPerGroup: 0 } },
    });
    const [entryUrl] = htmlScripts("inline");
    const stats = JSON.parse(
      fs.readFileSync(path.join(outputDir, "stats.json"), "utf8"),
    );
    const shared = stats.modules.find((m: { name: string }) =>
      m.name.endsWith("src/shared.js"),
    );
    assert.equal(shared.chunks.length, 1);
    const [workerDependency] = shared.chunks;
    const entryFile = entryUrl.slice(publicPath.length);
    assert.notEqual(workerDependency, entryFile);
    assert.ok(fs.existsSync(path.join(outputDir, workerDependency)));
    assert.ok(stats.entrypoints.inline.chunks.includes(workerDependency));
    const code = fs.readFileSync(path.join(outputDir, entryFile), "utf8");
    assert.ok(code.split("workerChunks:")[1]?.includes(workerDependency));
  } else if (scenario === "production") {
    const firstDefault = htmlScripts("first");
    const secondDefault = htmlScripts("second");
    assert.equal(
      firstDefault.length,
      1,
      "Default output must keep its embedded runtime",
    );
    assert.equal(secondDefault.length, 1);
    assert.notEqual(firstDefault[0], secondDefault[0]);
    await compile({ sharedRuntime: true });
    const first = htmlScripts("first");
    const second = htmlScripts("second");
    const all = htmlScripts("all");
    assert.equal(
      first.length,
      2,
      "Entry HTML must include bootstrap and runtime",
    );
    assert.equal(second.length, 2);
    assert.notEqual(
      first[0],
      second[0],
      "Entry bootstraps must remain distinct",
    );
    assert.equal(
      first[1],
      second[1],
      "The runtime must be shared and loaded last",
    );
    assert.deepEqual(all, [first[0], first[1], second[0]]);

    const runtime = first[1].slice(publicPath.length);
    const stats = JSON.parse(
      fs.readFileSync(path.join(outputDir, "stats.json"), "utf8"),
    ) as {
      entrypoints: Record<
        string,
        { assets: { name: string }[]; chunks: string[] }
      >;
      chunks: { id: string; files: string[] }[];
    };
    const runtimeChunks = stats.chunks.filter((chunk) =>
      chunk.files.includes(runtime),
    );
    assert.equal(
      runtimeChunks.length,
      1,
      "Stats must contain the shared runtime",
    );
    for (const [name, scripts] of [
      ["first", first],
      ["second", second],
    ] as const) {
      const entrypoint = stats.entrypoints[name];
      const assets = entrypoint.assets.map((asset) => asset.name);
      const bootstrap = scripts[0].slice(publicPath.length);
      assert.deepEqual(assets.slice(-2), [bootstrap, runtime]);
      assert.deepEqual(entrypoint.chunks.slice(-2), [
        bootstrap,
        runtimeChunks[0].id,
      ]);
    }
    assert.ok(getInitialAssetsFromStats(outputDir).js.includes(runtime));
  } else {
    await compile({ sharedRuntime: true });
    assert.deepEqual(outputHashes(outputDir), baseline);
    await compile({ mergeEntryChunks: true });
    assert.deepEqual(outputHashes(outputDir), baseline);
    if (scenario === "node") {
      const { stdout } = await promisify(execFile)(process.execPath, [
        path.join(outputDir, "node.js"),
      ]);
      assert.equal(stdout.trim(), "shared-value:dynamic-value");
    }
  }
  console.log(`__SHARED_RUNTIME__${JSON.stringify({ scenario })}`);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
