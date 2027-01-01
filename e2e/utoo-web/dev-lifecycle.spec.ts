import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import { expect, type Page, test } from "@playwright/test";

test.setTimeout(90_000);

const repoRoot = path.resolve(__dirname, "../..");
const utooWebDir = path.join(repoRoot, "packages/utoo-web");

let server: http.Server | undefined;
let serverUrl = "";
let tempBundleDir = "";
let missingThreadRequests = 0;

async function bundleMinimalHarness(): Promise<string> {
  // Resolve webpack from @utoo/web's direct devDependencies so CI never relies on unlisted globals.
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const webpack = require(
    require.resolve("webpack", { paths: [utooWebDir] }),
  ) as typeof import("webpack");

  tempBundleDir = fs.mkdtempSync(path.join(os.tmpdir(), "utooweb-dev-lifecycle-"));
  const entryPath = path.join(tempBundleDir, "entry.mjs");
  const outName = "app.js";

  const entrySource = [
    `import { Project } from ${JSON.stringify(path.join(utooWebDir, "esm/index.js"))};`,
    `import workerUrl from ${JSON.stringify(path.join(utooWebDir, "esm/workerInline.js"))};`,
    `import threadWorkerUrl from ${JSON.stringify(path.join(utooWebDir, "esm/threadWorkerInline.js"))};`,
    `import loaderWorkerUrl from ${JSON.stringify(path.join(utooWebDir, "esm/loaderWorkerInline.js"))};`,
    "",
    "const params = new URLSearchParams(location.search);",
    'const cwd = params.get("cwd") || "/dev-lifecycle-project";',
    'const logFilter = params.get("logFilter") || "warn,utoo_wasm=info";',
    "const project = new Project({",
    "  cwd,",
    "  workerUrl,",
    "  threadWorkerUrl,",
    "  loaderWorkerUrl,",
    '  wasmUrl: new URL("/index_bg.wasm", location.origin).href,',
    "  loadersImportMap: {",
    '    "async-pure-loader": [',
    '      "let n = 0;",',
    `      "const bc = new BroadcastChannel('__loader_sync__');",`,
    '      "module.exports = function(source) {",',
    '      "  const cb = this.async();",',
    '      "  const id = ++n;",',
    '      "  const delay = id <= 3 ? 1 : " + Number(params.get("loaderDelay") ?? 40) + ";",',
    `      "  bc.postMessage({ type: 'enter', id, path: this.resourcePath });",`,
    '      "  setTimeout(() => {",',
    '      "    cb(null, source);",',
    '      "  }, delay);",',
    '      "};",',
    '    ].join("\\n"),',
    "  },",
    "  logFilter,",
    "});",
    'await project.mkdir(".", { recursive: true });',
    "window.project = project;",
    "window.threadWorkerUrl = threadWorkerUrl;",
    "window.createCompanionProject = (overrides) => new Project({",
    "  cwd, workerUrl, threadWorkerUrl, loaderWorkerUrl, logFilter,",
    '  wasmUrl: new URL("/index_bg.wasm", location.origin).href,',
    "  ...overrides,",
    "});",
    "window.mountCompanionProject = async (companionCwd = cwd) => {",
    "  const companion = window.createCompanionProject({ cwd: companionCwd });",
    "  await companion.mount();",
    "  return companion;",
    "};",
  ].join("\n");

  fs.writeFileSync(entryPath, entrySource, "utf8");

  await new Promise<void>((resolve, reject) => {
    const compiler = webpack({
      mode: "development",
      devtool: false,
      target: "web",
      entry: entryPath,
      output: {
        path: tempBundleDir,
        filename: outName,
      },
      experiments: {
        topLevelAwait: true,
      },
      resolve: {
        extensions: [".ts", ".js", ".mjs", ".json"],
        alias: {
          "@utoo/pack-shared": path.join(
            repoRoot,
            "packages/pack-shared/esm/index.js",
          ),
        },
        modules: [
          path.join(utooWebDir, "node_modules"),
          path.join(repoRoot, "node_modules"),
        ],
      },
      module: {
        rules: [
          {
            test: /\.m?js$/,
            resolve: {
              fullySpecified: false,
            },
          },
        ],
      },
    });

    compiler.run((err, stats) => {
      compiler.close((closeErr) => {
        if (err || closeErr) {
          reject(err || closeErr);
          return;
        }
        if (stats?.hasErrors()) {
          reject(new Error(stats.toString({ errors: true })));
          return;
        }
        resolve();
      });
    });
  });

  return fs.readFileSync(path.join(tempBundleDir, outName), "utf8");
}

test.beforeAll(async () => {
  const bundleJs = await bundleMinimalHarness();
  const wasmBytes = fs.readFileSync(
    path.join(utooWebDir, "esm/utoo/index_bg.wasm"),
  );
  const html =
    '<!doctype html><html><head><meta charset="utf-8"></head><body><script src="/app.js"></script></body></html>';

  server = http.createServer((req, res) => {
    const pathname = new URL(req.url || "/", "http://127.0.0.1").pathname;
    res.setHeader("Cross-Origin-Opener-Policy", "same-origin");
    res.setHeader("Cross-Origin-Embedder-Policy", "require-corp");
    if (pathname.startsWith("/missing-asset/")) {
      if (pathname === "/missing-asset/threadWorkerUrl") {
        missingThreadRequests++;
      }
      res.writeHead(404);
      res.end();
      return;
    }
    if (pathname === "/app.js") {
      res.writeHead(200, {
        "Content-Type": "application/javascript; charset=utf-8",
      });
      res.end(bundleJs);
      return;
    }
    if (pathname === "/index_bg.wasm") {
      res.writeHead(200, { "Content-Type": "application/wasm" });
      res.end(wasmBytes);
      return;
    }
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    res.end(html);
  });

  await new Promise<void>((resolve) =>
    server!.listen(0, "127.0.0.1", () => resolve()),
  );
  const addr = server.address() as { port: number };
  serverUrl = `http://127.0.0.1:${addr.port}`;
});

test.afterAll(async () => {
  if (server) {
    await new Promise<void>((resolve) => server!.close(() => resolve()));
  }
  if (tempBundleDir) {
    fs.rmSync(tempBundleDir, { recursive: true, force: true });
  }
});

test("unchanged dev reloads skip the persistent snapshot and edits still commit", async ({
  page,
}) => {
  await checkDevCacheReload(page);
});

test("unchanged dev reloads also skip snapshots with two logical CPUs", async ({
  page,
}) => {
  // Low concurrency can change the aggregation tree layout on the first
  // restored build without changing the underlying task graph.
  await checkDevCacheReload(
    page,
    'Object.defineProperty(navigator, "hardwareConcurrency", { value: 2 });',
  );
});

async function checkDevCacheReload(page: Page, workerHook = "") {
  const messages: string[] = [];
  page.on("console", (msg) => {
    if (msg.text().includes("[persistent-cache]")) messages.push(msg.text());
  });
  const errors = await bootMinimalProject(page, "/dev-cache-reload", {
    workerHook,
  });
  await page.evaluate(async () => {
    const { project } = window as any;
    await project.writeFile(
      "src/index.ts",
      'import { message } from "./dep"; console.log(message);',
    );
  });

  async function run(edit?: string) {
    messages.length = 0;
    const manifest = await page.evaluate(async (edit) => {
      const { project } = window as any;
      if (edit) {
        await project.writeFile("src/dep.ts", `export const message = "${edit}";`);
      }
      let resolve!: (issues: unknown[]) => void;
      const ready = new Promise<unknown[]>((done) => {
        resolve = done;
      });
      const session = await project.dev({
        persistentCaching: true,
        config: {
          entry: [{ import: "./src/index.ts" }],
          output: { path: "dist", filename: "[name].js" },
        },
        onUpdate: ({ issues }: { issues: unknown[] }) => resolve(issues),
      });
      const issues = await ready;
      await session.close();
      if (issues.length) throw new Error(JSON.stringify(issues));
      const root = ".turbopack/.cache/turbopack";
      const [version] = await project.readdir(root);
      return project.readFile(`${root}/${version.name}/manifest.json`, "utf8");
    }, edit);
    await expect
      .poll(() => messages.some((m) => m.includes("saved:")))
      .toBe(true);
    return { manifest, logs: messages.join("\n") };
  }

  async function reload(edit?: string) {
    await page.reload();
    await page.waitForFunction(() => Boolean((window as any).project));
    return run(edit);
  }

  const cold = await run("before");
  const warm = await reload();
  const again = await reload();
  // The replacement has the same byte length and must still be persisted.
  const edited = await reload("edited");
  const after = await reload();
  expect(cold.logs).toContain("skipped_write=false");
  for (const result of [warm, again, after]) {
    expect(result.logs).toContain("hit=true");
    expect(result.logs).toContain("had_new_data=false, skipped_write=true");
  }
  expect(warm.manifest).toBe(cold.manifest);
  expect(again.manifest).toBe(cold.manifest);
  expect(edited.logs).toContain("skipped_write=false");
  expect(edited.manifest).not.toBe(cold.manifest);
  expect(after.manifest).toBe(edited.manifest);
  const output = await page.evaluate(async () => {
    const { project } = window as any;
    const chunks: string[] = [];
    for (const { name } of await project.readdir("dist")) {
      if (name.endsWith(".js")) {
        chunks.push(await project.readFile(`dist/${name}`, "utf8"));
      }
    }
    return chunks.join("\n");
  });
  expect(output).toContain('"edited"');

  // A larger dependency set can change the iteration order of hydrated
  // follower maps. Its first unchanged reload must keep the original slot.
  await page.evaluate(async () => {
    const { project } = window as any;
    const parts = Array.from({ length: 64 }, (_, i) => `part${i}`);
    await Promise.all(
      parts.map((name) =>
        project.writeFile(`src/${name}.ts`, `export const ${name} = "${name}";`),
      ),
    );
    await project.writeFile(
      "src/index.ts",
      [
        ...parts.map((name) => `import { ${name} } from "./${name}";`),
        `console.log(${parts.join(", ")});`,
      ].join("\n"),
    );
  });
  const expanded = await reload();
  const restored = await reload();
  expect(expanded.logs).toContain("skipped_write=false");
  expect(restored.logs).toContain("had_new_data=false, skipped_write=true");
  expect(restored.manifest).toBe(expanded.manifest);
  expect(errors).toEqual([]);
}

test("recursive readdir preserves parent paths and dirent types", async ({
  page,
}) => {
  const pageErrors = await bootMinimalProject(page, "/recursive-readdir");
  const result = await page.evaluate(async () => {
    const project = (window as any).project;
    await project.mkdir("src/nested/deeper", { recursive: true });
    await project.mkdir("src/empty", { recursive: true });
    await project.writeFile("src/nested/view.js", "export default 1");
    await project.writeFile("src/nested/deeper/view.js", "export default 2");
    const direct = await project.readdir("src");
    const recursive = await project.readdir("src", { recursive: true });
    await project.dispose();
    return {
      direct: direct.map((entry: any) => entry.name).sort(),
      paths: recursive
        .map((entry: any) => {
          const path = `${entry.parentPath}/${entry.name}`;
          return entry.isDirectory() ? `${path}/` : path;
        })
        .sort(),
    };
  });
  expect(result.direct).toEqual(["empty", "nested"]);
  expect(result.paths).toEqual([
    "src/empty/",
    "src/nested/",
    "src/nested/deeper/",
    "src/nested/deeper/view.js",
    "src/nested/view.js",
  ]);
  expect(pageErrors).toEqual([]);
});

const makeHeavyModule = (seed: number, count = 40) => {
  const lines = [`export const seed = ${seed};`];
  for (let i = 0; i < count; i += 1) {
    lines.push(`export const item_${i} = ${i} + ${seed};`);
  }
  lines.push(`export const total = item_0 + item_${count - 1};`);
  return lines.join("\n");
};

// wasm-bindgen can use either an exported externref table or numeric handles
// into a private JS heap. Expose the latter only in the two worker probes.
async function inspectWorkerBindings(page: Page) {
  await page.addInitScript(() => {
    const decode = window.atob.bind(window);
    window.atob = (data) =>
      decode(data).replace(
        /function __wbg_get_imports\([^)]*\)\s*\{/,
        `$&if (typeof addHeapObject === "function") {
          self.__wasmHandles = { heap, addHeapObject, dropObject };
        }`,
      );
  });
}

const bootMinimalProject = async (
  page: Page,
  cwd: string,
  { workerHook = "", loaderDelay = 40 } = {},
) => {
  const pageErrors: string[] = [];
  page.on("pageerror", (err) => {
    pageErrors.push(err.message);
  });
  page.on("console", (msg) => {
    const text = msg.text();
    if (/panicked at|aggregated_update_info must not called concurrently/i.test(text)) {
      pageErrors.push(text);
    }
  });

  await page.addInitScript((workerHook) => {
    const origCreateObjectURL = URL.createObjectURL.bind(URL);
    (window as unknown as Record<string, unknown>).__fsoStats = {
      created: 0,
      disconnected: 0,
      callbacks: 0,
    };
    const bc = new BroadcastChannel("__fso_telemetry__");
    bc.onmessage = (ev) => {
      const stats = (
        window as unknown as {
          __fsoStats: {
            created: number;
            disconnected: number;
            callbacks: number;
          };
        }
      ).__fsoStats;
      const m = ev.data?.__fsoMetric;
      if (m === "created") stats.created += 1;
      if (m === "disconnected") stats.disconnected += 1;
      if (m === "callback") stats.callbacks += 1;
    };
    const hook = `
      ${workerHook}
      ;(() => {
        if (typeof FileSystemObserver === "function" && !self.__fsoHooked) {
          self.__fsoHooked = true;
          const bc = new BroadcastChannel("__fso_telemetry__");
          const OrigFSO = FileSystemObserver;
          self.FileSystemObserver = class extends OrigFSO {
            constructor(cb) {
              super((records, obs) => {
                bc.postMessage({ __fsoMetric: "callback", count: records?.length ?? 0 });
                return cb(records, obs);
              });
              bc.postMessage({ __fsoMetric: "created" });
            }
            disconnect() {
              bc.postMessage({ __fsoMetric: "disconnected" });
              return super.disconnect();
            }
          };
        }
      })();
    \n`;
    URL.createObjectURL = ((obj: Blob | MediaSource) => {
      if (
        obj instanceof Blob &&
        (!obj.type || obj.type.includes("javascript"))
      ) {
        return origCreateObjectURL(
          new Blob([hook, obj], {
            type: obj.type || "application/javascript",
          }),
        );
      }
      return origCreateObjectURL(obj);
    }) as typeof URL.createObjectURL;
  }, workerHook);

  const search = new URLSearchParams({ cwd, loaderDelay: String(loaderDelay) });
  await page.goto(`${serverUrl}/?${search}`);
  await page.waitForFunction(
    () => Boolean((window as unknown as { project?: unknown }).project),
    {
      timeout: 15_000,
    },
  );
  await page.evaluate(async () => {
    const project = (window as any).project;
    const entries = await project.readdir(".");
    for (const entry of entries) {
      await project.rm(entry.name, { recursive: true });
    }
    await project.mkdir("src", { recursive: true });
    await project.writeFile(
      "package.json",
      JSON.stringify({
        name: "dev-lifecycle-minimal",
        private: true,
        version: "1.0.0",
      }),
      "utf8",
    );
  });

  return pageErrors;
};

for (const cwd of ["/", "/lab"]) {
  test(`deps discovers local workspace links before install and build at ${cwd}`, async ({
    page,
  }) => {
    const errors = await bootMinimalProject(page, cwd);
    const result = await page.evaluate(async () => {
      const project = (window as any).project;
      const member = { name: "demo-dep", version: "2.0.0", main: "index.js" };
      await project.mkdir("packages/demo", { recursive: true });
      await project.writeFile(
        "packages/demo/package.json",
        JSON.stringify(member),
      );
      await project.writeFile(
        "packages/demo/index.js",
        'export default "LOCAL_MEMBER"',
      );
      await project.writeFile(
        "src/main.js",
        'import dep from "demo-dep"; console.log(dep)',
      );
      const links = [];
      for (const spec of ["2.0.0", "workspace:*"]) {
        await project.writeFile(
          "package.json",
          JSON.stringify({
            name: "app",
            private: true,
            version: "1.0.0",
            workspaces: ["packages/*"],
            dependencies: { "demo-dep": spec },
          }),
        );
        const lock = await project.deps({ registry: location.origin });
        const { packages } = JSON.parse(lock);
        links.push(packages["node_modules/demo-dep"]);
        await project.install(lock);
      }
      const { issues } = await project.build({
        config: {
          entry: [{ import: "./src/main.js", name: "main" }],
          output: { path: "dist", filename: "[name].js" },
          sourceMaps: false,
        },
      });
      const files = await project.readdir("dist");
      const js = await Promise.all(
        files
          .filter(({ name }: { name: string }) => name.endsWith(".js"))
          .map(({ name }: { name: string }) =>
            project.readFile(`dist/${name}`, "utf8"),
          ),
      );
      await project.dispose();
      return { links, issues, output: js.join("") };
    });
    const link = { link: true, resolved: "packages/demo" };
    expect(result.links).toMatchObject([link, link]);
    expect(result.issues).toEqual([]);
    expect(result.output).toContain("LOCAL_MEMBER");
    expect(errors).toEqual([]);
  });
}

test("rebuild repairs missing and modified assets without removing user files", async ({
  page,
}) => {
  const errors = await bootMinimalProject(page, "/output-repair");
  const result = await page.evaluate(async () => {
    const project = (window as any).project;
    await project.writeFile("src/main.js", 'console.log("required-asset")');
    const config = {
      entry: [{ import: "./src/main.js", name: "main" }],
      output: { path: "dist", filename: "[name].js", clean: false },
    };
    const build = async () => {
      const { issues } = await project.build({ config });
      const files: Record<string, string> = {};
      for (const { name } of await project.readdir("dist")) {
        if (name.endsWith(".js")) {
          files[name] = await project.readFile(`dist/${name}`, "utf8");
        }
      }
      return { issues, files };
    };
    const first = await build();
    await project.writeFile("dist/notes.txt", "keep me");
    await project.writeFile("dist/main.js", "x".repeat(first.files["main.js"].length));
    const overwritten = await build();
    await project.rm("dist/main.js");
    const missing = await build();
    const notes = await project.readFile("dist/notes.txt", "utf8");
    await project.rm("dist", { recursive: true });
    const removed = await build();
    await project.dispose();
    return { first, overwritten, missing, notes, removed };
  });
  expect(result.first.issues).toEqual([]);
  expect(result.first.files["main.js"].length).toBeGreaterThan(0);
  expect(Object.values(result.first.files).join("")).toContain("required-asset");
  expect(result.overwritten).toEqual(result.first);
  expect(result.missing).toEqual(result.first);
  expect(result.removed).toEqual(result.first);
  expect(result.notes).toBe("keep me");
  expect(errors).toEqual([]);
});

test("install refreshes missing and changed packages in cached builds and live dev", async ({
  page,
}) => {
  const errors = await bootMinimalProject(page, "/install-refresh");
  await page.evaluate(async () => {
    const project = (window as any).project;
    await project.writeFile(
      "src/main.js",
      'import value from "demo-dep"; console.log(value)',
    );
    for (const version of [1, 2]) {
      const dir = `packages/v${version}`;
      await project.mkdir(dir, { recursive: true });
      await project.writeFile(
        `${dir}/package.json`,
        JSON.stringify({
          name: "demo-dep",
          version: `${version}.0.0`,
          main: "index.js",
        }),
      );
      await project.writeFile(
        `${dir}/index.js`,
        `export default "VERSION_${version}"`,
      );
    }
  });
  const install = (version: number) =>
    page.evaluate(async (version) => {
      const dir = `packages/v${version}`;
      await (window as any).project.install(
        JSON.stringify({
          name: "app",
          version: "1.0.0",
          lockfileVersion: 3,
          requires: true,
          packages: {
            [dir]: { version: `${version}.0.0` },
            "node_modules/demo-dep": { link: true, resolved: dir },
          },
        }),
      );
    }, version);
  const config = {
    entry: [{ import: "./src/main.js", name: "main" }],
    output: { path: "dist", filename: "[name].js", clean: true },
    sourceMaps: false,
  };
  const build = () =>
    page.evaluate(async (config) => {
      const { issues } = await (window as any).project.build({ config });
      return issues;
    }, config);
  const marker = (dir: string) =>
    page.evaluate(async (dir) => {
      const project = (window as any).project;
      const versions = new Set<string>();
      for (const { name } of await project.readdir(dir)) {
        if (!name.endsWith(".js")) continue;
        const content = await project.readFile(`${dir}/${name}`, "utf8");
        for (const tag of content.match(/VERSION_[12]/g) ?? []) {
          versions.add(tag);
        }
      }
      return [...versions];
    }, dir);
  expect(JSON.stringify(await build())).toContain("demo-dep");
  await install(1);
  expect(await build()).toEqual([]);
  expect(await marker("dist")).toEqual(["VERSION_1"]);
  await page.evaluate(async (config) => {
    const state = window as any;
    state.updates = [];
    await state.project.dev({
      config: { ...config, output: { ...config.output, path: "preview" } },
      onUpdate: ({ issues }: { issues: unknown[] }) =>
        state.updates.push(issues),
    });
  }, config);
  await page.waitForFunction(() => (window as any).updates.length > 0);
  expect(await marker("preview")).toEqual(["VERSION_1"]);
  await install(2);
  expect(await build()).toEqual([]);
  expect(await marker("dist")).toEqual(["VERSION_2"]);
  await expect.poll(() => marker("preview"), { timeout: 10_000 }).toEqual([
    "VERSION_2",
  ]);
  const updates = await page.evaluate(() => (window as any).updates.length);
  await install(2);
  expect(await build()).toEqual([]);
  expect(await page.evaluate(() => (window as any).updates.length)).toBe(updates);
  expect(await page.evaluate(() => (window as any).updates.flat())).toEqual([]);
  await page.evaluate(() => (window as any).project.dispose());
  expect(errors).toEqual([]);
});

for (const kind of ["inline", "installed", "absolute"]) {
  test(`persistent builds track ${kind} loader changes across fresh workers`, async ({
    page,
  }) => {
    const errors = await bootMinimalProject(page, `/loader-${kind}`);
    await page.evaluate(async () => {
      const { project } = window as any;
      await project.writeFile("src/main.js", 'console.log("ORIGINAL")');
      await project.dispose();
    });
    const build = (version: string, write = true, inline = kind === "inline") =>
      page.evaluate(async ({ inline, version, write, absolute }) => {
        // A cache hit alone does not prove that the transformation was reused.
        const source = `module.exports = s => s.replace("ORIGINAL", "LOADER_${version}_" + Date.now())`;
        const project = (window as any).createCompanionProject({
          loadersImportMap: inline ? { "demo-loader": source } : {},
        });
        await project.mount();
        try {
          if (!inline && write) {
            const dir = "node_modules/demo-loader";
            await project.mkdir(dir, { recursive: true });
            await project.writeFile(`${dir}/package.json`, '{"main":"index.js"}');
            await project.writeFile(`${dir}/index.js`, source);
          }
          const { issues, persistentCacheStats } = await project.build({
            persistentCaching: true,
            config: {
              entry: [{ import: "./src/main.js", name: "main" }],
              output: { path: "dist", filename: "[name].js", clean: true },
              module: {
                rules: {
                  "*.js": {
                    loaders: [
                      absolute
                        ? "/loader-absolute/node_modules/demo-loader/index.js"
                        : "demo-loader",
                    ],
                  },
                },
              },
              sourceMaps: false,
            },
          });
          const tags = [];
          for (const { name } of await project.readdir("dist")) {
            if (name.endsWith(".js")) {
              const js = await project.readFile(`dist/${name}`, "utf8");
              tags.push(...(js.match(/LOADER_[AB]_\d+/g) ?? []));
            }
          }
          return { issues, hit: persistentCacheStats.hit, tags };
        } finally {
          await project.dispose();
        }
      }, { inline, version, write, absolute: kind === "absolute" });
    const first = await build("A");
    expect(first).toEqual({
      issues: [],
      hit: false,
      tags: [expect.stringMatching(/^LOADER_A_/)],
    });
    expect(await build("A", false)).toEqual({ ...first, hit: true });
    const changed = await build("B");
    expect(changed).toEqual({
      issues: [],
      hit: true,
      tags: [expect.stringMatching(/^LOADER_B_/)],
    });
    expect(await build("B", false)).toEqual(changed);
    if (kind === "installed") {
      // The installed file is unchanged while the import map overrides it.
      expect((await build("A", false, true)).tags).toEqual([
        expect.stringMatching(/^LOADER_A_/),
      ]);
      expect((await build("B", false)).tags).toEqual([
        expect.stringMatching(/^LOADER_B_/),
      ]);
    }
    expect(errors).toEqual([]);
  });
}

test("install replaces an installed loader in a live worker pool", async ({
  page,
}) => {
  const errors = await bootMinimalProject(page, "/loader-install");
  const rounds = await page.evaluate(async () => {
    const { project } = window as any;
    await project.writeFile("src/main.js", 'console.log("ORIGINAL")');
    const rounds = [];
    for (const version of [1, 2]) {
      const dir = `packages/v${version}`;
      await project.mkdir(dir, { recursive: true });
      await project.writeFile(`${dir}/package.json`, '{"main":"index.js"}');
      await project.writeFile(
        `${dir}/index.js`,
        `module.exports = s => s.replace("ORIGINAL", "LOADER_${version}")`,
      );
      await project.install(
        JSON.stringify({
          name: "app",
          version: "1.0.0",
          lockfileVersion: 3,
          requires: true,
          packages: {
            [dir]: { version: `${version}.0.0` },
            "node_modules/demo-loader": { link: true, resolved: dir },
          },
        }),
      );
      const { issues } = await project.build({
        config: {
          entry: [{ import: "./src/main.js", name: "main" }],
          output: { path: "dist", filename: "[name].js", clean: true },
          module: { rules: { "*.js": { loaders: ["demo-loader"] } } },
          sourceMaps: false,
        },
      });
      const tags = [];
      for (const { name } of await project.readdir("dist")) {
        if (name.endsWith(".js")) {
          const js = await project.readFile(`dist/${name}`, "utf8");
          tags.push(...(js.match(/LOADER_[12]/g) ?? []));
        }
      }
      rounds.push({ issues, tags });
    }
    await project.dispose();
    return rounds;
  });
  expect(rounds).toEqual([
    { issues: [], tags: ["LOADER_1"] },
    { issues: [], tags: ["LOADER_2"] },
  ]);
  expect(errors).toEqual([]);
});

test.describe("@utoo/web dev session teardown and watcher lifecycle", () => {
  test("disconnects FileSystemObserver on DevSession.close() and emits per-edit aggregated updateInfoSubscribe events across dev() restarts", async ({
    page,
  }) => {
    const pageErrors = await bootMinimalProject(page, "/dev-lifecycle-2bc");

    const result = await page.evaluate(async () => {
      type RecordedUpdate = {
        updateType: string;
        value?: { duration: number; tasks: number } | null;
      };

      const project = (window as any).project;
      await project.writeFile(
        "src/index.ts",
        `import { msg } from "./dep";\nconsole.log(msg);\n`,
        "utf8",
      );
      await project.writeFile(
        "src/dep.ts",
        `export const msg = "v0";\n`,
        "utf8",
      );

      const devConfig = {
        entry: [{ import: "./src/index.ts" }],
        output: { path: "dist" },
      };

      const startSession = async () => {
        let resolveFirst!: () => void;
        const firstUpdate = new Promise<void>((r) => {
          resolveFirst = r;
        });
        let seenFirst = false;
        const session = await project.dev({
          config: devConfig,
          onUpdate: () => {
            if (!seenFirst) {
              seenFirst = true;
              resolveFirst();
            }
          },
        });
        await firstUpdate;
        const distFiles = await project.readdir("dist");
        const mainChunk = distFiles.find(
          (e: { name: string }) =>
            e.name.endsWith(".js") && !e.name.includes("turbopack"),
        );

        let resolveHmr: (() => void) | null = null;
        if (mainChunk) {
          await session.hmrSubscribe(mainChunk.name, (u: any) => {
            if (u?.type && u.type !== "issues" && resolveHmr) {
              const fn = resolveHmr;
              resolveHmr = null;
              fn();
            }
          });
        }

        return {
          session,
          waitNextHmr: () =>
            new Promise<void>((r) => {
              resolveHmr = r;
            }),
        };
      };

      const events: RecordedUpdate[] = [];
      const waitForNewNonZeroEnd = async (baseline: number, timeoutMs = 2_000) => {
        const deadline = performance.now() + timeoutMs;
        while (performance.now() < deadline) {
          const delta = events.slice(baseline);
          if (
            delta.some(
              (e) => e.updateType === "end" && (e.value?.tasks ?? 0) > 0,
            )
          ) {
            return delta;
          }
          await new Promise((r) => setTimeout(r, 15));
        }
        return events.slice(baseline);
      };

      const runEdit = async (
        handle: Awaited<ReturnType<typeof startSession>>,
        nextValue: string,
      ) => {
        const baseline = events.length;
        const fsoBefore = (window as any).__fsoStats.callbacks;
        const hmrDone = handle.waitNextHmr();
        await project.writeFile(
          "src/dep.ts",
          `export const msg = ${JSON.stringify(nextValue)};\n`,
          "utf8",
        );
        await hmrDone;
        const delta = await waitForNewNonZeroEnd(baseline, 800);
        const callbacksDelta = (window as any).__fsoStats.callbacks - fsoBefore;
        return { delta, callbacksDelta };
      };

      const s1 = await startSession();
      project.updateInfoSubscribe(20, (message: RecordedUpdate) => {
        events.push(message);
      });
      // Drain buffered initial compilation events before measuring per-edit deltas.
      await new Promise((r) => setTimeout(r, 150));

      const s1Edit1 = await runEdit(s1, "s1-v1");
      const s1Edit2 = await runEdit(s1, "s1-v2");
      await s1.session.close();

      const s2 = await startSession();
      await new Promise((r) => setTimeout(r, 150));
      const s2Edit1 = await runEdit(s2, "s2-v1");
      const s2Edit2 = await runEdit(s2, "s2-v2");
      await s2.session.close();

      const s3 = await startSession();
      await new Promise((r) => setTimeout(r, 150));
      const s3Edit1 = await runEdit(s3, "s3-v1");
      const s3Edit2 = await runEdit(s3, "s3-v2");
      await s3.session.close();

      await new Promise((r) => setTimeout(r, 50));

      return {
        fsoStats: (window as any).__fsoStats,
        edits: {
          s1Edit1,
          s1Edit2,
          s2Edit1,
          s2Edit2,
          s3Edit1,
          s3Edit2,
        },
      };
    });

    expect(pageErrors).toEqual([]);
    expect(result.fsoStats.created).toBe(3);
    expect(result.fsoStats.disconnected).toBe(3);
    for (const [label, edit] of Object.entries(result.edits)) {
      expect(edit.callbacksDelta, `${label} FSO callbacks`).toBeGreaterThanOrEqual(1);
      expect(
        edit.delta.some((e) => e.updateType === "start"),
        `${label} should emit start`,
      ).toBe(true);
      expect(
        edit.delta.some(
          (e) => e.updateType === "end" && (e.value?.tasks ?? 0) > 0,
        ),
        `${label} should emit non-zero end before close()`,
      ).toBe(true);
    }
  });

  test("supports re-subscribing updateInfoSubscribe in every dev() round without concurrent take() panic", async ({
    page,
  }) => {
    const pageErrors = await bootMinimalProject(page, "/dev-lifecycle-resubscribe");

    const result = await page.evaluate(async () => {
      type RecordedUpdate = {
        updateType: string;
        value?: { duration: number; tasks: number } | null;
      };

      const project = (window as any).project;
      await project.writeFile(
        "src/index.ts",
        `import { msg } from "./dep";\nconsole.log(msg);\n`,
        "utf8",
      );
      await project.writeFile(
        "src/dep.ts",
        `export const msg = "init";\n`,
        "utf8",
      );

      const devConfig = {
        entry: [{ import: "./src/index.ts" }],
        output: { path: "dist" },
      };

      const startSession = async () => {
        let resolveFirst!: () => void;
        const firstUpdate = new Promise<void>((r) => {
          resolveFirst = r;
        });
        let seenFirst = false;
        const session = await project.dev({
          config: devConfig,
          onUpdate: () => {
            if (!seenFirst) {
              seenFirst = true;
              resolveFirst();
            }
          },
        });
        await firstUpdate;
        const distFiles = await project.readdir("dist");
        const mainChunk = distFiles.find(
          (e: { name: string }) =>
            e.name.endsWith(".js") && !e.name.includes("turbopack"),
        );
        let resolveHmr: (() => void) | null = null;
        if (mainChunk) {
          await session.hmrSubscribe(mainChunk.name, (u: any) => {
            if (u?.type && u.type !== "issues" && resolveHmr) {
              const fn = resolveHmr;
              resolveHmr = null;
              fn();
            }
          });
        }
        return {
          session,
          waitNextHmr: () =>
            new Promise<void>((r) => {
              resolveHmr = r;
            }),
        };
      };

      const subscriberLogs: RecordedUpdate[][] = [];
      const waitForAllSubscribersEnd = async (
        baselines: number[],
        timeoutMs = 1_500,
      ) => {
        const deadline = performance.now() + timeoutMs;
        while (performance.now() < deadline) {
          const allReady = baselines.every((base, idx) =>
            subscriberLogs[idx]
              .slice(base)
              .some((e) => e.updateType === "end" && (e.value?.tasks ?? 0) > 0),
          );
          if (allReady) {
            break;
          }
          await new Promise((r) => setTimeout(r, 15));
        }
        return baselines.map((base, idx) => subscriberLogs[idx].slice(base));
      };

      const roundResults: Array<{
        round: number;
        edit1Deltas: RecordedUpdate[][];
        edit2Deltas: RecordedUpdate[][];
        closeOutcome: "closed" | "close_timeout";
      }> = [];

      for (const [roundIdx, aggMs] of [0, 0, 20].entries()) {
        const handle = await startSession();
        const log: RecordedUpdate[] = [];
        subscriberLogs.push(log);
        project.updateInfoSubscribe(aggMs, (message: RecordedUpdate) => {
          log.push(message);
        });
        await new Promise((r) => setTimeout(r, 150));

        const base1 = subscriberLogs.map((l) => l.length);
        const hmr1 = handle.waitNextHmr();
        await Promise.race([
          project.writeFile(
            "src/dep.ts",
            `export const msg = "r${roundIdx}-e1";\n`,
            "utf8",
          ),
          new Promise((_, reject) =>
            setTimeout(() => reject(new Error(`writeFile hung in round ${roundIdx} edit 1`)), 3_000),
          ),
        ]);
        await Promise.race([
          hmr1,
          new Promise((_, reject) =>
            setTimeout(() => reject(new Error(`HMR hung in round ${roundIdx} edit 1`)), 3_000),
          ),
        ]);
        const edit1Deltas = await waitForAllSubscribersEnd(base1, 800);

        const base2 = subscriberLogs.map((l) => l.length);
        const hmr2 = handle.waitNextHmr();
        await Promise.race([
          project.writeFile(
            "src/dep.ts",
            `export const msg = "r${roundIdx}-e2";\n`,
            "utf8",
          ),
          new Promise((_, reject) =>
            setTimeout(() => reject(new Error(`writeFile hung in round ${roundIdx} edit 2`)), 3_000),
          ),
        ]);
        await Promise.race([
          hmr2,
          new Promise((_, reject) =>
            setTimeout(() => reject(new Error(`HMR hung in round ${roundIdx} edit 2`)), 3_000),
          ),
        ]);
        const edit2Deltas = await waitForAllSubscribersEnd(base2, 800);

        const closeOutcome = await Promise.race([
          handle.session.close().then(() => "closed" as const),
          new Promise<"close_timeout">((r) =>
            setTimeout(() => r("close_timeout"), 5_000),
          ),
        ]);

        roundResults.push({
          round: roundIdx + 1,
          edit1Deltas,
          edit2Deltas,
          closeOutcome,
        });
      }

      return { roundResults };
    });

    expect(pageErrors).toEqual([]);
    expect(result.roundResults).toHaveLength(3);
    for (const r of result.roundResults) {
      expect(r.closeOutcome, `round ${r.round} close()`).toBe("closed");
      expect(r.edit1Deltas).toHaveLength(r.round);
      expect(r.edit2Deltas).toHaveLength(r.round);
      for (const [subIdx, delta] of r.edit1Deltas.entries()) {
        expect(
          delta.some((e) => e.updateType === "start"),
          `round ${r.round} edit 1 subscriber ${subIdx} start`,
        ).toBe(true);
        expect(
          delta.some((e) => e.updateType === "end" && (e.value?.tasks ?? 0) > 0),
          `round ${r.round} edit 1 subscriber ${subIdx} end`,
        ).toBe(true);
      }
      for (const [subIdx, delta] of r.edit2Deltas.entries()) {
        expect(
          delta.some((e) => e.updateType === "start"),
          `round ${r.round} edit 2 subscriber ${subIdx} start`,
        ).toBe(true);
        expect(
          delta.some((e) => e.updateType === "end" && (e.value?.tasks ?? 0) > 0),
          `round ${r.round} edit 2 subscriber ${subIdx} end`,
        ).toBe(true);
      }
    }
  });

  test("preserves active updateInfoSubscribe stream when mounting a companion Project on the shared Worker", async ({
    page,
  }) => {
    const pageErrors = await bootMinimalProject(page, "/dev-lifecycle-companion");

    const result = await page.evaluate(async () => {
      type RecordedUpdate = {
        updateType: string;
        value?: { duration: number; tasks: number } | null;
      };

      const project = (window as any).project;
      await project.writeFile(
        "src/index.ts",
        `import { msg } from "./dep";\nconsole.log(msg);\n`,
        "utf8",
      );
      await project.writeFile(
        "src/dep.ts",
        `export const msg = "v0";\n`,
        "utf8",
      );

      let resolveFirst!: () => void;
      const firstUpdate = new Promise<void>((r) => {
        resolveFirst = r;
      });
      let seenFirst = false;
      const session = await project.dev({
        config: {
          entry: [{ import: "./src/index.ts" }],
          output: { path: "dist" },
        },
        onUpdate: () => {
          if (!seenFirst) {
            seenFirst = true;
            resolveFirst();
          }
        },
      });
      await firstUpdate;

      const distFiles = await project.readdir("dist");
      const mainChunk = distFiles.find(
        (e: { name: string }) =>
          e.name.endsWith(".js") && !e.name.includes("turbopack"),
      );
      let resolveHmr: (() => void) | null = null;
      if (mainChunk) {
        await session.hmrSubscribe(mainChunk.name, (u: any) => {
          if (u?.type && u.type !== "issues" && resolveHmr) {
            const fn = resolveHmr;
            resolveHmr = null;
            fn();
          }
        });
      }
      const waitNextHmr = () =>
        new Promise<void>((r) => {
          resolveHmr = r;
        });

      const events: RecordedUpdate[] = [];
      project.updateInfoSubscribe(20, (message: RecordedUpdate) => {
        events.push(message);
      });
      await new Promise((r) => setTimeout(r, 150));

      const waitForNewNonZeroEnd = async (baseline: number) => {
        const deadline = performance.now() + 800;
        while (performance.now() < deadline) {
          const delta = events.slice(baseline);
          if (
            delta.some(
              (e) => e.updateType === "end" && (e.value?.tasks ?? 0) > 0,
            )
          ) {
            return delta;
          }
          await new Promise((r) => setTimeout(r, 15));
        }
        return events.slice(baseline);
      };

      const preBase = events.length;
      const preHmr = waitNextHmr();
      await project.writeFile("src/dep.ts", `export const msg = "v1";\n`, "utf8");
      await preHmr;
      const preCompanionDelta = await waitForNewNonZeroEnd(preBase);

      // Mount a second Project sharing the same Worker and cwd (invokes ProjectInternal.init).
      await (window as any).mountCompanionProject("/dev-lifecycle-companion");

      const postBase1 = events.length;
      const postHmr1 = waitNextHmr();
      await project.writeFile("src/dep.ts", `export const msg = "v2";\n`, "utf8");
      await postHmr1;
      const postCompanionEdit1Delta = await waitForNewNonZeroEnd(postBase1);

      const postBase2 = events.length;
      const postHmr2 = waitNextHmr();
      await project.writeFile("src/dep.ts", `export const msg = "v3";\n`, "utf8");
      await postHmr2;
      const postCompanionEdit2Delta = await waitForNewNonZeroEnd(postBase2);

      await session.close();

      return {
        preCompanionDelta,
        postCompanionEdit1Delta,
        postCompanionEdit2Delta,
      };
    });

    expect(pageErrors).toEqual([]);
    for (const [label, delta] of Object.entries(result)) {
      expect(
        delta.some((e) => e.updateType === "start"),
        `${label} start`,
      ).toBe(true);
      expect(
        delta.some((e) => e.updateType === "end" && (e.value?.tasks ?? 0) > 0),
        `${label} non-zero end`,
      ).toBe(true);
    }
  });

  test("releases cancelled aggregation callbacks during rapid edits and close", async ({
    page,
  }) => {
    await inspectWorkerBindings(page);
    const workerReady = page.waitForEvent("worker");
    const workerHook = `
      for (const name of ["instantiate", "instantiateStreaming"]) {
        const instantiate = WebAssembly[name];
        if (!instantiate) continue;
        WebAssembly[name] = async function (...args) {
          const result = await instantiate.apply(WebAssembly, args);
          self.__externrefs = (result.instance || result).exports.__wbindgen_externrefs;
          return result;
        };
      }
    `;
    const pageErrors = await bootMinimalProject(page, "/dev-timer-cleanup", {
      workerHook,
    });
    const worker = await workerReady;
    // Table capacity grows in chunks, so count live function references.
    const liveCallbacks = () =>
      worker.evaluate(() => {
        const heap = (self as any).__wasmHandles?.heap as unknown[] | undefined;
        if (heap) {
          return heap.filter((value) => typeof value === "function").length;
        }
        const table = (self as any).__externrefs as WebAssembly.Table;
        if (!table) throw new Error("Missing wasm-bindgen reference storage");
        let count = 0;
        for (let i = 0; i < table.length; i++) {
          if (typeof table.get(i) === "function") count++;
        }
        return count;
      });

    const controller = await page.evaluateHandle(async () => {
      const project = (window as any).project;
      const write = (value: number) =>
        project.writeFile("src/index.ts", `console.log(${value});\n`);
      await write(0);
      let builds = 0;
      let completed = 0;
      const aggregated: string[] = [];
      // The immediate subscriber lets each edit finish before we restart the
      // long aggregation window. close() should flush that window just once.
      project.updateInfoSubscribe(0, (event: any) => {
        if (event.updateType === "end" && event.value?.tasks > 0) completed++;
      });
      project.updateInfoSubscribe(60_000, (event: any) => {
        aggregated.push(event.updateType);
      });
      const session = await project.dev({
        config: {
          entry: [{ import: "./src/index.ts" }],
          output: { path: "dist" },
        },
        onUpdate: () => {
          builds++;
        },
      });
      const waitForBuild = async (prevBuilds: number, prevEnds: number) => {
        const deadline = performance.now() + 10_000;
        while (builds === prevBuilds || completed === prevEnds) {
          if (performance.now() > deadline) {
            throw new Error(`Missing build or update after ${prevBuilds} builds`);
          }
          await new Promise((resolve) => setTimeout(resolve, 5));
        }
      };
      await waitForBuild(0, 0);
      return {
        async edit(value: number) {
          const prevBuilds = builds;
          const prevEnds = completed;
          await write(value);
          await waitForBuild(prevBuilds, prevEnds);
        },
        close: () => session.close(),
        aggregated,
      };
    });

    await controller.evaluate((c) => c.edit(1));
    const baseline = await liveCallbacks();
    expect(baseline).toBeGreaterThan(0);
    await controller.evaluate(async (c) => {
      for (let i = 2; i <= 13; i++) await c.edit(i);
      await c.close();
    });
    await expect
      .poll(() => controller.evaluate((c) => c.aggregated), { timeout: 5_000 })
      .toEqual(["start", "end"]);
    // Cancelled timers used to retain two callbacks per edit in the live worker.
    await expect
      .poll(liveCallbacks, { timeout: 5_000 })
      .toBeLessThanOrEqual(baseline);
    expect(pageErrors).toEqual([]);
  });

  test("completes DevSession.close() without hanging when closed mid-fanout with active async loaders", async ({
    page,
  }) => {
    const pageErrors = await bootMinimalProject(page, "/dev-lifecycle-2a");
    const modCount = 80;
    const initialModBody = makeHeavyModule(0, 30);

    const result = await page.evaluate(
      async ({ count, initBody }) => {
        const project = (window as any).project;
        let maxEnteredId = 0;
        let resolveEnter4: (() => void) | null = null;
        const entered4 = new Promise<void>((r) => {
          resolveEnter4 = r;
        });
        const loaderBc = new BroadcastChannel("__loader_sync__");
        loaderBc.onmessage = (ev) => {
          if (ev.data?.type === "enter") {
            maxEnteredId = Math.max(maxEnteredId, ev.data.id);
            if (ev.data.id >= 4 && resolveEnter4) {
              const fn = resolveEnter4;
              resolveEnter4 = null;
              fn();
            }
          }
        };

        const imports: string[] = [];
        const sums: string[] = [];
        for (let i = 0; i < count; i += 1) {
          await project.writeFile(`src/m_${i}.ts`, initBody, "utf8");
          imports.push(`import { total as t_${i} } from "./m_${i}";`);
          sums.push(`t_${i}`);
        }
        const fullHome = `${imports.join("\n")}\nexport const total = ${sums.join(" + ")};\n`;
        const stubHome = `export const total = 0;\n`;
        await project.writeFile("src/Home.ts", stubHome, "utf8");
        await project.writeFile(
          "src/index.ts",
          `import { total } from "./Home";\nconsole.log(total);\n`,
          "utf8",
        );

        let resolveFirst!: () => void;
        const firstUpdate = new Promise<void>((r) => {
          resolveFirst = r;
        });
        let seenFirst = false;
        const session = await project.dev({
          config: {
            entry: [{ import: "./src/index.ts" }],
            output: { path: "dist" },
            module: {
              rules: {
                "*.ts": {
                  loaders: [{ loader: "async-pure-loader" }],
                },
              },
            },
          },
          onUpdate: () => {
            if (!seenFirst) {
              seenFirst = true;
              resolveFirst();
            }
          },
        });
        await firstUpdate;

        // Wait until child module #4 enters loaderWorker while ~60+ sibling modules are still
        // queued in TurboTasks, then invoke session.close() immediately.
        await project.writeFile("src/Home.ts", fullHome, "utf8");
        await entered4;

        const t0 = performance.now();
        const closeOutcome = await Promise.race([
          session.close().then(() => "closed" as const),
          new Promise<"hung_timeout">((r) =>
            setTimeout(() => r("hung_timeout"), 10_000),
          ),
        ]);
        const elapsedMs = Math.round(performance.now() - t0);
        loaderBc.close();
        await new Promise((r) => setTimeout(r, 50));

        return {
          closeOutcome,
          elapsedMs,
          maxEnteredId,
          fsoStats: (window as any).__fsoStats,
        };
      },
      { count: modCount, initBody: initialModBody },
    );

    expect(pageErrors).toEqual([]);
    expect(result.closeOutcome).toBe("closed");
    expect(result.fsoStats.created).toBe(1);
    expect(result.fsoStats.disconnected).toBe(1);
  });

  async function disposeDuringFanout(page: Page, loaderDelay: number) {
    const warnings: string[] = [];
    page.on("console", (msg) => {
      if (msg.type() === "warning") {
        warnings.push(msg.text());
      }
    });
    const pageErrors = await bootMinimalProject(page, "/dev-lifecycle-dispose-3571", {
      loaderDelay,
    });
    const modCount = 40;
    const initialModBody = makeHeavyModule(0, 20);

    const result = await page.evaluate(
      async ({ count, initBody }) => {
        const project = (window as any).project;
        let maxEnteredId = 0;
        let resolveEnter4: (() => void) | null = null;
        const entered4 = new Promise<void>((r) => {
          resolveEnter4 = r;
        });
        const loaderBc = new BroadcastChannel("__loader_sync__");
        loaderBc.onmessage = (ev) => {
          if (ev.data?.type === "enter") {
            maxEnteredId = Math.max(maxEnteredId, ev.data.id);
            if (ev.data.id >= 4 && resolveEnter4) {
              const fn = resolveEnter4;
              resolveEnter4 = null;
              fn();
            }
          }
        };

        const imports: string[] = [];
        const sums: string[] = [];
        for (let i = 0; i < count; i += 1) {
          await project.writeFile(`src/m_${i}.ts`, initBody, "utf8");
          imports.push(`import { total as t_${i} } from "./m_${i}";`);
          sums.push(`t_${i}`);
        }
        const fullHome = `${imports.join("\n")}\nexport const total = ${sums.join(" + ")};\n`;
        const stubHome = `export const total = 0;\n`;
        await project.writeFile("src/Home.ts", stubHome, "utf8");
        await project.writeFile(
          "src/index.ts",
          `import { total } from "./Home";\nconsole.log(total);\n`,
          "utf8",
        );

        let resolveFirst!: () => void;
        const firstUpdate = new Promise<void>((r) => {
          resolveFirst = r;
        });
        let seenFirst = false;
        await project.dev({
          config: {
            entry: [{ import: "./src/index.ts" }],
            output: { path: "dist" },
            module: {
              rules: {
                "*.ts": {
                  loaders: [{ loader: "async-pure-loader" }],
                },
              },
            },
          },
          onUpdate: () => {
            if (!seenFirst) {
              seenFirst = true;
              resolveFirst();
            }
          },
        });
        await firstUpdate;

        // Trigger fanout so loader workers are actively running, then dispose directly.
        await project.writeFile("src/Home.ts", fullHome, "utf8");
        await entered4;

        const t0 = performance.now();
        await project.dispose();
        const disposeMs = Math.round(performance.now() - t0);
        await new Promise((r) => setTimeout(r, 50));
        loaderBc.close();

        return {
          disposeMs,
          maxEnteredId,
          fsoStats: (window as any).__fsoStats,
        };
      },
      { count: modCount, initBody: initialModBody },
    );

    expect(pageErrors).toEqual([]);
    expect(
      warnings.filter((w) =>
        /Rust project disposal exceeded 5000ms/i.test(w),
      ),
    ).toEqual([]);
    // The fourth call triggered disposal. No sibling waiting for this worker may start.
    expect(result.maxEnteredId).toBe(4);
    expect(result.disposeMs).toBeLessThan(1_000);
    expect(result.fsoStats.created).toBe(1);
    expect(result.fsoStats.disconnected).toBe(1);
  }

  for (const delay of [40, 300, 600]) {
    test(`Project.dispose() cancels queued work with an active ${delay}ms loader`, async ({
      page,
    }) => {
      await disposeDuringFanout(page, delay);
    });
  }

  test("Project.dispose() releases a loader that exited before reporting ready", async ({
    page,
  }) => {
    const pageErrors = await bootMinimalProject(page, "/dev-dispose-loader-startup");
    const elapsed = await page.evaluate(async () => {
      const { project, createCompanionProject } = window as any;
      await project.writeFile("src/index.ts", "export default 1");
      const channel = new BroadcastChannel("loader-startup");
      const started = new Promise<void>((resolve) => {
        channel.onmessage = () => resolve();
      });
      const loaderWorkerUrl = URL.createObjectURL(
        new Blob(
          [`onmessage = () => {
            new BroadcastChannel("loader-startup").postMessage("started");
            self.close();
          };`],
          { type: "application/javascript" },
        ),
      );
      try {
        const companion = createCompanionProject({ loaderWorkerUrl });
        await companion.dev({
          config: {
            entry: [{ import: "./src/index.ts" }],
            output: { path: "dist" },
            module: {
              rules: { "*.ts": { loaders: [{ loader: "async-pure-loader" }] } },
            },
          },
        });
        await started;
        const t0 = performance.now();
        await companion.dispose();
        return performance.now() - t0;
      } finally {
        channel.close();
        URL.revokeObjectURL(loaderWorkerUrl);
      }
    });
    expect(pageErrors).toEqual([]);
    expect(elapsed).toBeLessThan(1_000);
  });
});

test("WASM workers measure elapsed time from a common performance origin", async ({
  page,
}) => {
  // Read the actual import passed to WASM without changing the browser clock.
  const workerHook = `
    for (const name of ["instantiate", "instantiateStreaming"]) {
      const instantiate = WebAssembly[name];
      if (!instantiate) continue;
      WebAssembly[name] = function (module, imports) {
        for (const namespace of Object.values(imports)) {
          for (const [key, fn] of Object.entries(namespace)) {
            if (!key.startsWith("__wbg_now_")) continue;
            // Date.now ignores the receiver. Debug bindings wrap both in
            // zero-argument functions, so arity cannot distinguish them.
            const read = (clock) => {
              const handles = self.__wasmHandles;
              if (!handles) return fn(clock);
              const index = handles.addHeapObject(clock);
              try {
                return fn(index);
              } finally {
                handles.dropObject(index);
              }
            };
            read({ now() { self.__readClock = () => read(performance); return 0; } });
          }
        }
        return instantiate.apply(WebAssembly, arguments);
      };
    }
  `;
  const first = page.waitForEvent("worker");
  await inspectWorkerBindings(page);
  const errors = await bootMinimalProject(page, "/clock-a", { workerHook });
  const sample = async (worker: import("@playwright/test").Worker) =>
    worker.evaluate(() => {
      const before = performance.timeOrigin + performance.now();
      const instant = (self as any).__readClock();
      const after = performance.timeOrigin + performance.now();
      return { origin: performance.timeOrigin, before, instant, after };
    });

  const a = await first;
  const start = await sample(a);
  await page.evaluate(async () => {
    await new Promise((resolve) => setTimeout(resolve, 80));
  });
  const other = await page.context().newPage();
  const second = other.waitForEvent("worker");
  await inspectWorkerBindings(other);
  const otherErrors = await bootMinimalProject(other, "/clock-b", { workerHook });
  const middle = await sample(await second);
  const end = await sample(a);
  await other.evaluate(() => (window as any).project.dispose());
  await other.close();
  await page.evaluate(() => (window as any).project.dispose());
  expect(middle.origin - start.origin).toBeGreaterThan(50);
  for (const [from, to] of [[start, middle], [middle, end]]) {
    const elapsed = to.instant - from.instant;
    expect(elapsed).toBeGreaterThanOrEqual(to.before - from.after - 1);
    expect(elapsed).toBeLessThanOrEqual(to.after - from.before + 1);
  }
  expect([...errors, ...otherErrors]).toEqual([]);
});

test("rejects missing Worker and WASM assets during mount and allows retry", async ({
  page,
}) => {
  await bootMinimalProject(page, "/startup");
  missingThreadRequests = 0;
  const script = await page.evaluate(async () =>
    (await fetch((window as any).threadWorkerUrl)).text(),
  );
  await page.route("**/thread-worker.js", (route) =>
    route.fulfill({ contentType: "application/javascript", body: script }),
  );
  const result = await page.evaluate(async () => {
    const { project, createCompanionProject } = window as any;
    await project.dispose();
    const errors: string[] = [];
    for (const key of ["workerUrl", "threadWorkerUrl", "wasmUrl"]) {
      const failed = createCompanionProject({
        [key]: new URL(`/missing-asset/${key}`, location.origin).href,
      });
      try {
        await failed.mount();
      } catch (error) {
        errors.push(String(error));
      }
      await failed.dispose();
      await failed.dispose();
    }
    const retry = createCompanionProject({
      threadWorkerUrl: new URL("/thread-worker.js", location.origin).href,
    });
    await retry.mount();
    const manifest = await retry.readFile("package.json", "utf8");
    await retry.writeFile("src/main.js", 'console.log("retry")');
    const { issues } = await retry.build({
      config: {
        entry: [{ import: "./src/main.js", name: "main" }],
        output: { path: "dist", filename: "[name].js" },
      },
    });
    const output = await retry.readFile("dist/main.js", "utf8");
    await retry.dispose();
    return { errors, manifest, issues, output };
  });
  expect(missingThreadRequests).toBe(1);
  expect(result.errors).toEqual([
    expect.stringMatching(/Worker/i),
    expect.stringMatching(/Thread Worker.*404/i),
    expect.stringMatching(/WASM|WebAssembly|404/i),
  ]);
  expect(JSON.parse(result.manifest).name).toBe("dev-lifecycle-minimal");
  expect(result.issues).toEqual([]);
  expect(result.output).toContain("retry");
});
