import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import { expect, type Page, test } from "@playwright/test";

test.setTimeout(120_000);

const repoRoot = path.resolve(__dirname, "../..");
const utooWebDir = path.join(repoRoot, "packages/utoo-web");

let server: http.Server | undefined;
let serverUrl = "";
let tempBundleDir = "";

async function bundleHmrHarness(): Promise<string> {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const webpack = require(
    require.resolve("webpack", { paths: [utooWebDir] }),
  ) as typeof import("webpack");

  tempBundleDir = fs.mkdtempSync(path.join(os.tmpdir(), "utooweb-hmr-e2e-"));
  const entryPath = path.join(tempBundleDir, "entry.mjs");
  const outName = "app.js";

  const entrySource = [
    `import { Project } from ${JSON.stringify(path.join(utooWebDir, "esm/index.js"))};`,
    `import workerUrl from ${JSON.stringify(path.join(utooWebDir, "esm/workerInline.js"))};`,
    `import threadWorkerUrl from ${JSON.stringify(path.join(utooWebDir, "esm/threadWorkerInline.js"))};`,
    `import loaderWorkerUrl from ${JSON.stringify(path.join(utooWebDir, "esm/loaderWorkerInline.js"))};`,
    "",
    "const params = new URLSearchParams(location.search);",
    'const cwd = params.get("cwd") || "/hmr-e2e-project";',
    'const scope = params.get("scope") || "/preview/";',
    'const logFilter = params.get("logFilter") || "warn,utoo_wasm=info";',
    "const project = new Project({",
    "  cwd,",
    "  workerUrl,",
    "  threadWorkerUrl,",
    "  loaderWorkerUrl,",
    '  wasmUrl: new URL("/index_bg.wasm", location.origin).href,',
    "  serviceWorker: {",
    '    url: "/sw.js",',
    "    scope,",
    '    targetDirToCwd: "dist/",',
    "  },",
    "  logFilter,",
    "});",
    'await project.mkdir(".", { recursive: true });',
    "await project.installServiceWorker();",
    "window.project = project;",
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
  const bundleJs = await bundleHmrHarness();
  const wasmBytes = fs.readFileSync(
    path.join(utooWebDir, "esm/utoo/index_bg.wasm"),
  );
  const swJs = fs.readFileSync(
    path.join(utooWebDir, "esm/serviceWorkerBundle.js"),
    "utf8",
  );
  const html =
    '<!doctype html><html><head><meta charset="utf-8"></head><body><div id="frames"></div><script src="/app.js"></script></body></html>';

  server = http.createServer((req, res) => {
    const pathname = new URL(req.url || "/", "http://127.0.0.1").pathname;
    res.setHeader("Cross-Origin-Opener-Policy", "same-origin");
    res.setHeader("Cross-Origin-Embedder-Policy", "require-corp");
    res.setHeader("Service-Worker-Allowed", "/");
    if (pathname === "/app.js") {
      res.writeHead(200, {
        "Content-Type": "application/javascript; charset=utf-8",
      });
      res.end(bundleJs);
      return;
    }
    if (pathname === "/sw.js") {
      res.writeHead(200, {
        "Content-Type": "application/javascript; charset=utf-8",
      });
      res.end(swJs);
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

const trackedPageErrors = new WeakMap<Page, string[]>();

async function bootHmrPage(
  page: Page,
  cwd: string,
  scope = "/preview/",
): Promise<string[]> {
  let pageErrors = trackedPageErrors.get(page);
  if (!pageErrors) {
    pageErrors = [];
    trackedPageErrors.set(page, pageErrors);
    page.on("pageerror", (err) => {
      pageErrors!.push(err.message);
    });
    page.on("console", (msg) => {
      const text = msg.text();
      if (/ReferenceError: process is not defined|panicked at/i.test(text)) {
        pageErrors!.push(text);
      }
    });
  }

  await page.goto(`${serverUrl}/?cwd=${encodeURIComponent(cwd)}&scope=${scope}`);
  await page.waitForFunction(
    () => Boolean((window as unknown as { project?: unknown }).project),
    { timeout: 20_000 },
  );

  // Ensure the page itself is controlled by the active ServiceWorker so iframe
  // navigations under `/preview/` are intercepted deterministically on first load.
  const hasController = await page.evaluate(() =>
    Boolean(navigator.serviceWorker?.controller),
  );
  if (!hasController) {
    await page.reload();
    await page.waitForFunction(
      () =>
        Boolean(
          (window as unknown as { project?: unknown }).project &&
            navigator.serviceWorker?.controller,
        ),
      { timeout: 20_000 },
    );
  }

  await page.evaluate(async () => {
    const project = (window as any).project;
    const entries = await project.readdir(".");
    for (const entry of entries) {
      await project.rm(entry.name, { recursive: true });
    }
    await project.mkdir("src", { recursive: true });
    await project.mkdir("dist", { recursive: true });
    await project.writeFile(
      "package.json",
      JSON.stringify({
        name: "hmr-pipeline-fixture",
        private: true,
        version: "1.0.0",
      }),
      "utf8",
    );
  });

  return pageErrors;
}

async function startPreview(page: Page, id: string, scope = "/preview/") {
  const errors = await bootHmrPage(page, `/preview-${id}`, scope);
  await page.evaluate(async (id) => {
    // Both hosts may have exactly the same URL and referrer.
    history.replaceState(null, "", "/");
    const project = (window as any).project;
    await project.writeFile(
      "dist/index.html",
      `<!doctype html><body>${id}<script src="./id.js"></script>`,
    );
    await project.writeFile("dist/id.js", `document.body.dataset.id = "${id}"`);
  }, id);
  return errors;
}

async function checkPreview(
  page: Page,
  id: string,
  scope = "/preview/",
  frameFirst = false,
) {
  const result = await page.evaluate(async ({ scope, frameFirst }) => {
    const url = `${scope}index.html`;
    const first = frameFirst ? undefined : await fetch(url);
    const frame = document.createElement("iframe");
    frame.src = url;
    frame.id = "preview";
    document.getElementById("preview")?.remove();
    const loaded = new Promise((resolve) => {
      frame.onload = resolve;
    });
    document.body.append(frame);
    await loaded;
    const response = first ?? await fetch(url);
    return {
      status: response.status,
      source: await response.text(),
      marker: frame.contentDocument?.body.innerText,
      script: frame.contentDocument?.body.dataset.id,
      path: frame.contentWindow?.location.pathname,
    };
  }, { scope, frameFirst });
  expect(result).toEqual({
    status: 200,
    source: `<!doctype html><body>${id}<script src="./id.js"></script>`,
    marker: id,
    script: id,
    path: `${scope}index.html`,
  });
}

for (const scope of ["/preview/", "/other/"]) {
  test(`preview tabs isolate concurrent navigations and scripts with second scope ${scope}`, async ({
    page,
    context,
  }) => {
    const errors = await startPreview(page, "A");
    await checkPreview(page, "A");
    const other = await context.newPage();
    const otherErrors = await startPreview(other, "B", scope);
    await Promise.all([
      checkPreview(page, "A"),
      checkPreview(other, "B", scope),
    ]);
    await checkPreview(page, "A");
    await other.locator("#preview").evaluate(
      (frame: HTMLIFrameElement) =>
        new Promise<void>((resolve) => {
          frame.onload = () => resolve();
          frame.contentWindow!.location.reload();
        }),
    );
    await expect(other.frameLocator("#preview").locator("body")).toHaveAttribute(
      "data-id",
      "B",
    );
    await other.evaluate(() => (window as any).project.dispose());
    if (scope === "/preview/") {
      const status = await other.evaluate(async () =>
        (await fetch("/preview/index.html")).status,
      );
      expect(status).toBe(503);
    }
    await other.close();
    await checkPreview(page, "A");
    await page.evaluate(() => (window as any).project.dispose());
    expect([...errors, ...otherErrors]).toEqual([]);
  });
}

async function stopPreviewWorker(page: Page) {
  const cdp = await page.context().newCDPSession(page);
  try {
    const url = await page.evaluate(
      () => navigator.serviceWorker.controller!.scriptURL,
    );
    let version: { versionId: string; runningStatus: string } | undefined;
    cdp.on("ServiceWorker.workerVersionUpdated", ({ versions }) => {
      version = versions.find((worker) => worker.scriptURL === url) ?? version;
    });
    await cdp.send("ServiceWorker.enable");
    await expect.poll(() => version?.runningStatus).toBe("running");
    await cdp.send("ServiceWorker.stopWorker", { versionId: version!.versionId });
    await expect.poll(() => version?.runningStatus).toBe("stopped");
  } finally {
    await cdp.detach();
  }
}

test("the first preview requests after a worker restart recover both hosts and existing frames", async ({
  page,
  context,
  browserName,
}) => {
  test.skip(browserName !== "chromium", "Stopping a live worker requires CDP");
  const errors = await startPreview(page, "A");
  await checkPreview(page, "A");
  const other = await context.newPage();
  const otherErrors = await startPreview(other, "B");
  await checkPreview(other, "B");
  const firstReads = (host: Page) =>
    host.evaluate(async () => {
      const frame = document.querySelector("iframe")!.contentWindow!;
      return Promise.all(
        [window, frame].map(async (client) => {
          const response = await client.fetch("/preview/id.js", {
            signal: AbortSignal.timeout(5_000),
          });
          return [response.status, await response.text()];
        }),
      );
    });
  await stopPreviewWorker(page);
  const expected = (id: string) => [
    200,
    `document.body.dataset.id = "${id}"`,
  ];
  expect(await Promise.all([firstReads(page), firstReads(other)])).toEqual([
    [expected("A"), expected("A")],
    [expected("B"), expected("B")],
  ]);
  await stopPreviewWorker(page);
  await Promise.all([
    checkPreview(page, "A", "/preview/", true),
    checkPreview(other, "B", "/preview/", true),
  ]);
  await other.evaluate(() => (window as any).project.dispose());
  await stopPreviewWorker(page);
  await checkPreview(page, "A");
  // An old iframe can still issue requests after its host has been disposed.
  // Its ID is absent from the live hosts' handshakes after this restart.
  const orphanReads = await other.evaluate(async () => {
    const frame = document.querySelector("iframe")!.contentWindow!;
    const first = await frame.fetch("/preview/id.js");
    const second = await frame.fetch("/preview/id.js");
    return [first.status, second.status];
  });
  expect(orphanReads).toEqual([503, 503]);
  await other.close();
  await page.evaluate(() => (window as any).project.dispose());
  expect([...errors, ...otherErrors]).toEqual([]);
});

const WRITE_FIXTURE_SCRIPT = `
  function makeViewSource(label) {
    return "export function renderView(root) {\\n  root.innerHTML = '<div id=\\"marker\\">' + " + JSON.stringify(label) + " + '</div>';\\n}\\n";
  }

  async function writeHmrFixture(project, initialText) {
    await project.writeFile(
      "src/view.js",
      makeViewSource(initialText),
      "utf8",
    );
    await project.writeFile(
      "src/main.js",
      [
        'import { renderView } from "./view.js";',
        "window.__bootCount = (window.__bootCount || 0) + 1;",
        "window.__hmrApplies = (window.__hmrApplies || 0);",
        'const appRoot = document.getElementById("app");',
        "renderView(appRoot);",
        "if (import.meta.turbopackHot) {",
        '  import.meta.turbopackHot.accept("./view.js", () => {',
        "    window.__hmrApplies += 1;",
        "    renderView(appRoot);",
        "  });",
        "}",
      ].join("\\n"),
      "utf8",
    );
  }

  function makeDevConfig() {
    return {
      entry: [{ import: "./src/main.js" }],
      output: {
        path: "dist",
        publicPath: "/preview/",
        filename: "static/[name].js",
        chunkFilename: "static/[name].js",
      },
      mode: "development",
      devServer: { hot: true },
      sourceMaps: false,
    };
  }

  async function writePreviewHtml(project, scriptPrefix = "/preview/static/") {
    const staticEntries = await project.readdir("dist/static");
    const jsFiles = staticEntries
      .filter((e) => !e.isDirectory() && e.name.endsWith(".js") && (e.name.includes("main") || e.name.includes("turbopack")))
      .map((e) => e.name)
      .sort((a, b) => {
        const aRuntime = a.includes("turbopack") ? 0 : 1;
        const bRuntime = b.includes("turbopack") ? 0 : 1;
        return aRuntime - bRuntime || a.localeCompare(b);
      });
    const scripts = jsFiles
      .map((name) => '<script src="' + scriptPrefix + name + '"></script>')
      .join("\\n");
    await project.writeFile(
      "dist/index.html",
      '<!doctype html><html><head><meta charset="utf-8"></head><body><input id="draft-input" /><div id="app"><div id="marker">booting</div></div>' +
        scripts +
        "</body></html>",
      "utf8",
    );
  }
`;

for (const chunkFilename of [
  "static/[name].js",
  "static/[name].[contenthash].js",
]) {
  test(`preview activates nested lazy imports with ${chunkFilename}`, async ({
    page,
  }) => {
    const errors = await bootHmrPage(page, "/lazy-preview");
    const manifests: number[] = [];
    page.on("response", (response) => {
      if (
        response.fromServiceWorker() &&
        response.url().includes("lazy-compilation-")
      ) {
        manifests.push(response.status());
      }
    });
    const result = await page.evaluate(async (chunkFilename) => {
      const { project } = window as any;
      await project.mkdir("src/nested", { recursive: true });
      await project.writeFile(
        "src/main.js",
        'window.load = () => import("./nested/view.js").then(m => m.default())',
      );
      await project.writeFile(
        "src/nested/view.js",
        'export default async () => (await import("./detail.js")).default',
      );
      await project.writeFile(
        "src/nested/detail.js",
        'window.loaded = true; export default "LAZY_DETAIL"',
      );
      let ready!: () => void;
      const built = new Promise<void>((resolve) => {
        ready = resolve;
      });
      const issues: unknown[] = [];
      const session = await project.dev({
        config: {
          entry: [{ import: "./src/main.js", name: "main" }],
          output: {
            publicPath: "/preview/",
            filename: "static/[name].js",
            chunkFilename,
            path: "dist",
          },
          devServer: { hot: true, lazyDynamicImports: true },
          stats: true,
          sourceMaps: false,
        },
        onUpdate: (result: { issues: unknown[] }) => {
          issues.push(...result.issues);
          ready();
        },
      });
      await built;
      const files = await project.readdir("dist/static");
      const initial = await Promise.all(
        files
          .filter(({ name }: { name: string }) => name.endsWith(".js"))
          .map(({ name }: { name: string }) =>
            project.readFile(`dist/static/${name}`, "utf8"),
          ),
      );
      const stats = JSON.parse(
        await project.readFile("dist/stats.json", "utf8"),
      );
      const scripts = stats.entrypoints.main.chunks
        .filter((name: string) => name.endsWith(".js"))
        .map((name: string) => `<script src="./${name}"></script>`)
        .join("");
      await project.writeFile(
        "dist/index.html",
        `<!doctype html><body>${scripts}`,
      );
      const frame = document.createElement("iframe");
      const loaded = new Promise((resolve) => {
        frame.onload = resolve;
      });
      frame.src = "/preview/index.html";
      document.body.append(frame);
      await loaded;
      const view = frame.contentWindow as any;
      const deferred =
        !view.loaded && !initial.join("").includes("LAZY_DETAIL");
      const values = await Promise.all([view.load(), view.load()]);
      await session.close();
      await project.dispose();
      return { values, deferred, issues };
    }, chunkFilename);
    expect(result).toEqual({
      values: ["LAZY_DETAIL", "LAZY_DETAIL"],
      deferred: true,
      issues: [],
    });
    expect(manifests).toEqual([200, 200]);
    expect(errors).toEqual([]);
  });
}

test.describe("@utoo/web HMR pipeline end-to-end regressions (#3554)", () => {
  test("preserves immediate edits occurring before initial hmrSubscribe baseline settles via expectedVersion across absolute and relative script URLs", async ({
    page,
  }) => {
    const pageErrors = await bootHmrPage(page, "/hmr-early-edit-3554");

    for (const scriptPrefix of ["/preview/static/", "./static/"]) {
      const outcome = await page.evaluate(
        async ({ helperCode, prefix }) => {
          // eslint-disable-next-line no-new-func
          const setup = new Function(
            "return (async () => {" +
              helperCode +
              "\n return { makeViewSource, writeHmrFixture, makeDevConfig, writePreviewHtml }; })()",
          );
          const {
            makeViewSource,
            writeHmrFixture,
            makeDevConfig,
            writePreviewHtml,
          } = await setup();
          const project = (window as any).project;

          for (const entry of await project.readdir(".")) {
            await project.rm(entry.name, { recursive: true });
          }
          await project.mkdir("src", { recursive: true });
          await project.mkdir("dist", { recursive: true });
          await project.writeFile(
            "package.json",
            JSON.stringify({
              name: "hmr-pipeline-fixture",
              private: true,
              version: "1.0.0",
            }),
            "utf8",
          );

          // Delay initial hmrSubscribe by 300ms so the immediate file write ("immediate-v2")
          // finishes rebuilding before WASM hmrEvents reads its initial baseline.
          const origHmrSubscribe = project.hmrSubscribe.bind(project);
          let delayedFirstSub = false;
          project.hmrSubscribe = async (
            id: string,
            cb: (u: unknown) => void,
            expectedVersion?: string,
          ) => {
            if (!delayedFirstSub) {
              delayedFirstSub = true;
              await new Promise((r) => setTimeout(r, 300));
            }
            return origHmrSubscribe(id, cb, expectedVersion);
          };

          await writeHmrFixture(project, "initial-v1");

          let resolveFirstBuild!: () => void;
          const firstBuild = new Promise<void>((r) => {
            resolveFirstBuild = r;
          });
          let firstDone = false;
          const session = await project.dev({
            config: makeDevConfig(),
            onUpdate: () => {
              if (!firstDone) {
                firstDone = true;
                resolveFirstBuild();
              }
            },
          });
          await firstBuild;
          await writePreviewHtml(project, prefix);

          // Also verify ServiceWorker directory root `/preview/` resolves `dist/index.html`.
          const dirSlashStatus = (await fetch("/preview/")).status;

          const iframe = document.createElement("iframe");
          let hmrReadyCount = 0;
          let resolveReady!: () => void;
          const hmrReadyPromise = new Promise<void>((r) => {
            resolveReady = r;
          });
          const onMessage = (event: MessageEvent) => {
            if (
              event.source === iframe.contentWindow &&
              event.data &&
              event.data.type === "hmr-ready"
            ) {
              hmrReadyCount += 1;
              if (hmrReadyCount === 1) {
                session.connectHmrIframe(iframe);
                resolveReady();
              }
            }
          };
          window.addEventListener("message", onMessage);
          document.getElementById("frames")!.appendChild(iframe);
          iframe.src = "/preview/";

          await hmrReadyPromise;
          const initialDocument = iframe.contentDocument;
          (
            initialDocument!.getElementById("draft-input") as HTMLInputElement
          ).value = "unsaved-input-state";

          // Write v2 immediately right after connectHmrIframe while hmrSubscribe is still delayed (300ms).
          await project.writeFile(
            "src/view.js",
            makeViewSource("immediate-v2"),
            "utf8",
          );

          const waitMarker = async (expected: string, timeoutMs = 15_000) => {
            const deadline = performance.now() + timeoutMs;
            while (performance.now() < deadline) {
              const text =
                iframe.contentDocument?.getElementById("marker")?.textContent;
              if (text === expected) {
                return text;
              }
              await new Promise((r) => setTimeout(r, 25));
            }
            return (
              iframe.contentDocument?.getElementById("marker")?.textContent ??
              null
            );
          };

          const v2Text = await waitMarker("immediate-v2");
          const bootAfterV2 = (iframe.contentWindow as any)?.__bootCount;
          const sameDocAfterV2 = iframe.contentDocument === initialDocument;
          const draftAfterV2 = (
            iframe.contentDocument?.getElementById(
              "draft-input",
            ) as HTMLInputElement | null
          )?.value;

          // Subsequent normal edit v3 also applies in-place without reload.
          await project.writeFile(
            "src/view.js",
            makeViewSource("steady-v3"),
            "utf8",
          );
          const v3Text = await waitMarker("steady-v3");
          const bootAfterV3 = (iframe.contentWindow as any)?.__bootCount;
          const sameDocAfterV3 = iframe.contentDocument === initialDocument;
          const draftAfterV3 = (
            iframe.contentDocument?.getElementById(
              "draft-input",
            ) as HTMLInputElement | null
          )?.value;

          window.removeEventListener("message", onMessage);
          iframe.remove();
          project.hmrSubscribe = origHmrSubscribe;
          await session.close();

          return {
            dirSlashStatus,
            hmrReadyCount,
            v2Text,
            v3Text,
            bootAfterV2,
            bootAfterV3,
            sameDocAfterV2,
            sameDocAfterV3,
            draftAfterV2,
            draftAfterV3,
          };
        },
        { helperCode: WRITE_FIXTURE_SCRIPT, prefix: scriptPrefix },
      );

      expect(outcome).toEqual({
        dirSlashStatus: 200,
        hmrReadyCount: 1,
        v2Text: "immediate-v2",
        v3Text: "steady-v3",
        bootAfterV2: 1,
        bootAfterV3: 1,
        sameDocAfterV2: true,
        sameDocAfterV3: true,
        draftAfterV2: "unsaved-input-state",
        draftAfterV3: "unsaved-input-state",
      });
    }

    expect(pageErrors).toEqual([]);
  });

  test("delivers syntax-error issues to dev({ onUpdate }) without process ReferenceError and preserves live preview DOM until recovery", async ({
    page,
  }) => {
    const pageErrors = await bootHmrPage(page, "/hmr-syntax-recovery-3554");

    const outcome = await page.evaluate(async (helperCode) => {
      // eslint-disable-next-line no-new-func
      const setup = new Function(
        "return (async () => {" +
          helperCode +
          "\n return { makeViewSource, writeHmrFixture, makeDevConfig, writePreviewHtml }; })()",
      );
      const {
        makeViewSource,
        writeHmrFixture,
        makeDevConfig,
        writePreviewHtml,
      } = await setup();
      const project = (window as any).project;

      await writeHmrFixture(project, "healthy-v1");

      const observedIssues: Array<Array<{ severity: string; filePath: string }>> =
        [];
      let resolveFirstBuild!: () => void;
      const firstBuild = new Promise<void>((r) => {
        resolveFirstBuild = r;
      });
      let firstDone = false;

      const session = await project.dev({
        config: makeDevConfig(),
        onUpdate: (result: any) => {
          observedIssues.push(
            (result?.issues ?? []).map((i: any) => ({
              severity: i.severity,
              filePath: i.filePath,
            })),
          );
          if (!firstDone) {
            firstDone = true;
            resolveFirstBuild();
          }
        },
      });
      await firstBuild;
      await writePreviewHtml(project);

      const iframe = document.createElement("iframe");
      let client: any = null;
      const onMessage = (event: MessageEvent) => {
        if (
          event.source === iframe.contentWindow &&
          event.data?.type === "hmr-ready"
        ) {
          client = session.connectHmrIframe(iframe);
        }
      };
      window.addEventListener("message", onMessage);
      document.getElementById("frames")!.appendChild(iframe);
      iframe.src = "/preview/index.html";

      const waitMarker = async (expected: string, timeoutMs = 15_000) => {
        const deadline = performance.now() + timeoutMs;
        while (performance.now() < deadline) {
          const text =
            iframe.contentDocument?.getElementById("marker")?.textContent;
          if (text === expected) {
            return text;
          }
          await new Promise((r) => setTimeout(r, 25));
        }
        return (
          iframe.contentDocument?.getElementById("marker")?.textContent ?? null
        );
      };

      await waitMarker("healthy-v1");
      const deadlineClient = performance.now() + 5_000;
      while (!client && performance.now() < deadlineClient) {
        await new Promise((r) => setTimeout(r, 20));
      }
      await client.ready;

      // 1. Introduce a syntax error: onUpdate must receive issues (no `process is not defined`),
      // and HmrServer must gate the MODULE_UNPARSABLE partial update so live DOM stays intact.
      const beforeErrorCount = observedIssues.length;
      await project.writeFile(
        "src/view.js",
        "export function renderView(root) { const broken = ; }\n",
        "utf8",
      );

      const errorDeadline = performance.now() + 10_000;
      let sawErrorIssue = false;
      while (performance.now() < errorDeadline) {
        const recent = observedIssues.slice(beforeErrorCount);
        if (recent.some((list) => list.some((i) => i.severity === "error"))) {
          sawErrorIssue = true;
          break;
        }
        await new Promise((r) => setTimeout(r, 25));
      }
      // Give any erroneous reload or unparsable chunk execution time to manifest if unguarded.
      await new Promise((r) => setTimeout(r, 250));
      const domDuringSyntaxError =
        iframe.contentDocument?.getElementById("marker")?.textContent ?? null;
      const bootDuringSyntaxError = (iframe.contentWindow as any)?.__bootCount;

      // 2. Fix to a brand new value -> merged partial update flushes and updates DOM in-place.
      await project.writeFile(
        "src/view.js",
        makeViewSource("recovered-v2"),
        "utf8",
      );
      const domAfterFixV2 = await waitMarker("recovered-v2");
      const bootAfterFixV2 = (iframe.contentWindow as any)?.__bootCount;

      // 3. Introduce syntax error again, then revert back to the exact previous text ("recovered-v2").
      const beforeSecondError = observedIssues.length;
      await project.writeFile(
        "src/view.js",
        "export function renderView(root) { return (\n",
        "utf8",
      );
      const secondErrDeadline = performance.now() + 10_000;
      while (performance.now() < secondErrDeadline) {
        if (
          observedIssues
            .slice(beforeSecondError)
            .some((list) => list.some((i) => i.severity === "error"))
        ) {
          break;
        }
        await new Promise((r) => setTimeout(r, 25));
      }
      const beforeRevertClean = observedIssues.length;
      await project.writeFile(
        "src/view.js",
        makeViewSource("recovered-v2"),
        "utf8",
      );
      const cleanDeadline = performance.now() + 10_000;
      let sawCleanRevert = false;
      while (performance.now() < cleanDeadline) {
        if (
          observedIssues
            .slice(beforeRevertClean)
            .some((list) => list.length === 0)
        ) {
          sawCleanRevert = true;
          break;
        }
        await new Promise((r) => setTimeout(r, 25));
      }
      const domAfterRevert =
        iframe.contentDocument?.getElementById("marker")?.textContent ?? null;

      window.removeEventListener("message", onMessage);
      await session.close();

      return {
        sawErrorIssue,
        domDuringSyntaxError,
        bootDuringSyntaxError,
        domAfterFixV2,
        bootAfterFixV2,
        sawCleanRevert,
        domAfterRevert,
      };
    }, WRITE_FIXTURE_SCRIPT);

    expect(pageErrors).toEqual([]);
    expect(outcome.sawErrorIssue).toBe(true);
    expect(outcome.domDuringSyntaxError).toBe("healthy-v1");
    expect(outcome.bootDuringSyntaxError).toBe(1);
    expect(outcome.domAfterFixV2).toBe("recovered-v2");
    expect(outcome.bootAfterFixV2).toBe(1);
    expect(outcome.sawCleanRevert).toBe(true);
    expect(outcome.domAfterRevert).toBe("recovered-v2");
  });

  test("isolates multi-iframe HMR baselines, deduplicates iframe reloads, serves SVG MIME under trailing-slash scope, and supports updateInfoSubscribe unsubscribe", async ({
    page,
  }) => {
    const pageErrors = await bootHmrPage(page, "/hmr-multi-client-sw-3554");

    const outcome = await page.evaluate(async (helperCode) => {
      // eslint-disable-next-line no-new-func
      const setup = new Function(
        "return (async () => {" +
          helperCode +
          "\n return { makeViewSource, writeHmrFixture, makeDevConfig, writePreviewHtml }; })()",
      );
      const {
        makeViewSource,
        writeHmrFixture,
        makeDevConfig,
        writePreviewHtml,
      } = await setup();
      const project = (window as any).project;

      await writeHmrFixture(project, "multi-v1");
      await project.writeFile(
        "dist/logo.svg",
        '<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24"><circle cx="12" cy="12" r="10" fill="#1677ff"/></svg>',
        "utf8",
      );

      let resolveFirstBuild!: () => void;
      const firstBuild = new Promise<void>((r) => {
        resolveFirstBuild = r;
      });
      let firstDone = false;
      const session = await project.dev({
        config: makeDevConfig(),
        onUpdate: () => {
          if (!firstDone) {
            firstDone = true;
            resolveFirstBuild();
          }
        },
      });
      await firstBuild;
      await writePreviewHtml(project);

      // Verify ServiceWorker trailing-slash scope (`/preview/`), SVG MIME (`image/svg+xml`), and `Cache-Control: no-store`.
      const svgResp = await fetch("/preview/logo.svg");
      const svgContentType = svgResp.headers.get("content-type");
      const svgCacheControl = svgResp.headers.get("cache-control");
      const svgNaturalWidth = await new Promise<number>((resolve) => {
        const img = new Image();
        img.onload = () => resolve(img.naturalWidth);
        img.onerror = () => resolve(0);
        img.src = "/preview/logo.svg";
      });

      // Verify updateInfoSubscribe returns a working unsubscribe function.
      const updateEvents: string[] = [];
      const unsubscribeUpdates = project.updateInfoSubscribe(
        15,
        (msg: { updateType: string }) => {
          updateEvents.push(msg.updateType);
        },
      );

      const iframe1 = document.createElement("iframe");
      const iframe2 = document.createElement("iframe");
      let client1: any = null;
      let client2: any = null;
      const onMessage = (event: MessageEvent) => {
        if (event.data?.type !== "hmr-ready") {
          return;
        }
        if (event.source === iframe1.contentWindow) {
          client1 = session.connectHmrIframe(iframe1);
        } else if (event.source === iframe2.contentWindow) {
          client2 = session.connectHmrIframe(iframe2);
        }
      };
      window.addEventListener("message", onMessage);

      const waitFrameMarker = async (
        frame: HTMLIFrameElement,
        expected: string,
        timeoutMs = 10_000,
      ) => {
        const deadline = performance.now() + timeoutMs;
        while (performance.now() < deadline) {
          const text =
            frame.contentDocument?.getElementById("marker")?.textContent;
          if (text === expected) {
            return text;
          }
          await new Promise((r) => setTimeout(r, 25));
        }
        return (
          frame.contentDocument?.getElementById("marker")?.textContent ?? null
        );
      };

      document.getElementById("frames")!.appendChild(iframe1);
      iframe1.src = "/preview/index.html";
      await waitFrameMarker(iframe1, "multi-v1");
      while (!client1) {
        await new Promise((r) => setTimeout(r, 15));
      }
      await client1.ready;

      // Advance project to multi-v2 while only iframe1 is connected.
      await project.writeFile(
        "src/view.js",
        makeViewSource("multi-v2"),
        "utf8",
      );
      await waitFrameMarker(iframe1, "multi-v2");

      // Wait briefly for updateInfoSubscribe events from multi-v2, then unsubscribe.
      const updateDeadline = performance.now() + 2_000;
      while (
        !updateEvents.includes("end") &&
        performance.now() < updateDeadline
      ) {
        await new Promise((r) => setTimeout(r, 20));
      }
      const eventsBeforeUnsub = updateEvents.length;
      unsubscribeUpdates();

      // Connect a late second iframe after v2 is already built; both must hot-update to multi-v3.
      document.getElementById("frames")!.appendChild(iframe2);
      iframe2.src = "/preview/index.html";
      await waitFrameMarker(iframe2, "multi-v2");
      while (!client2) {
        await new Promise((r) => setTimeout(r, 15));
      }
      await client2.ready;

      await project.writeFile(
        "src/view.js",
        makeViewSource("multi-v3"),
        "utf8",
      );
      const [frame1V3, frame2V3] = await Promise.all([
        waitFrameMarker(iframe1, "multi-v3"),
        waitFrameMarker(iframe2, "multi-v3"),
      ]);

      // Reload iframe1 twice; HmrServer must close stale ports for the same iframe element.
      for (let i = 0; i < 2; i++) {
        client1 = null;
        iframe1.contentWindow!.location.reload();
        while (!client1) {
          await new Promise((r) => setTimeout(r, 20));
        }
        await client1.ready;
      }

      // Close client2 explicitly and edit to multi-v4: iframe1 updates cleanly once, iframe2 stays at multi-v3.
      client2.close();
      await project.writeFile(
        "src/view.js",
        makeViewSource("multi-v4"),
        "utf8",
      );
      const frame1V4 = await waitFrameMarker(iframe1, "multi-v4");
      const frame1AppliesAfterReload = (iframe1.contentWindow as any)
        ?.__hmrApplies;
      await new Promise((r) => setTimeout(r, 150));
      const frame2AfterClose =
        iframe2.contentDocument?.getElementById("marker")?.textContent ?? null;
      const eventsAfterUnsub = updateEvents.length;

      window.removeEventListener("message", onMessage);
      await session.close();

      return {
        svgStatus: svgResp.status,
        svgContentType,
        svgCacheControl,
        svgNaturalWidth,
        eventsBeforeUnsub,
        eventsAfterUnsub,
        frame1V3,
        frame2V3,
        frame1V4,
        frame1AppliesAfterReload,
        frame2AfterClose,
      };
    }, WRITE_FIXTURE_SCRIPT);

    expect(pageErrors).toEqual([]);
    expect(outcome.svgStatus).toBe(200);
    expect(outcome.svgContentType).toBe("image/svg+xml");
    expect(outcome.svgCacheControl).toBe("no-store");
    expect(outcome.svgNaturalWidth).toBe(24);
    expect(outcome.eventsBeforeUnsub).toBeGreaterThan(0);
    expect(outcome.eventsAfterUnsub).toBe(outcome.eventsBeforeUnsub);
    expect(outcome.frame1V3).toBe("multi-v3");
    expect(outcome.frame2V3).toBe("multi-v3");
    expect(outcome.frame1V4).toBe("multi-v4");
    expect(outcome.frame1AppliesAfterReload).toBe(1);
    expect(outcome.frame2AfterClose).toBe("multi-v3");
  });

  test("delivers shared-chunk fallback factories, CSS updates, and dynamic async chunk additions in-place during HMR", async ({
    page,
  }) => {
    const pageErrors = await bootHmrPage(page, "/hmr-lazy-fallback-css-3554");

    const outcome = await page.evaluate(async () => {
      const project = (window as any).project;

      const observedFallbacks: Array<{
        step: string;
        fallbacks: Array<{ id: string; chunk: string }>;
      }> = [];
      let currentEditStep = "init";
      const origHmrSubscribe = project.hmrSubscribe.bind(project);
      project.hmrSubscribe = async (
        id: string,
        cb: (u: unknown) => void,
        expectedVersion?: string,
      ) => {
        return origHmrSubscribe(
          id,
          (u: any) => {
            if (u?.type === "partial" && Array.isArray(u?.instruction?.merged)) {
              const fallbacks = u.instruction.merged.flatMap((item: any) =>
                Object.entries(item.entries ?? {})
                  .filter(([, entry]: [string, any]) => entry?.fallback != null)
                  .map(([moduleId, entry]: [string, any]) => ({
                    id: moduleId,
                    chunk: String(entry.fallback),
                  })),
              );
              observedFallbacks.push({ step: currentEditStep, fallbacks });
            }
            cb(u);
          },
          expectedVersion,
        );
      };

      const makeRouteASource = (expr: string) =>
        [
          expr,
          'document.getElementById("marker").textContent = routeA;',
          "if (import.meta.turbopackHot) {",
          "  import.meta.turbopackHot.accept();",
          "}",
        ].join("\n") + "\n";

      await project.writeFile(
        "src/shared.js",
        'export const sharedValue = "SHARED_FACTORY";\n',
        "utf8",
      );
      await project.writeFile(
        "src/a.js",
        makeRouteASource('export const routeA = "ONLY_A";'),
        "utf8",
      );
      await project.writeFile(
        "src/b.js",
        'import { sharedValue } from "./shared.js";\nexport const routeB = sharedValue + ":B";\n',
        "utf8",
      );
      await project.writeFile(
        "src/c.js",
        'import { sharedValue } from "./shared.js";\nexport const routeC = sharedValue + ":C";\n',
        "utf8",
      );
      await project.writeFile(
        "src/styles.css",
        "#marker { color: rgb(255, 0, 0); }\n",
        "utf8",
      );
      await project.writeFile(
        "src/main.js",
        [
          'import "./styles.css";',
          "window.__bootCount = (window.__bootCount || 0) + 1;",
          'window.routes = [() => import("./a.js"), () => import("./b.js"), () => import("./c.js")];',
          "void window.routes[0]();",
        ].join("\n"),
        "utf8",
      );

      let resolveFirst!: () => void;
      const firstBuild = new Promise<void>((r) => {
        resolveFirst = r;
      });
      let firstDone = false;
      const session = await project.dev({
        config: {
          entry: [{ import: "./src/main.js" }],
          output: {
            path: "dist",
            publicPath: "/preview/",
            filename: "static/[name].js",
            chunkFilename: "static/[name].js",
          },
          mode: "development",
          devServer: { hot: true },
          sourceMaps: false,
        },
        onUpdate: () => {
          if (!firstDone) {
            firstDone = true;
            resolveFirst();
          }
        },
      });
      await firstBuild;

      const staticEntries = await project.readdir("dist/static");
      let sharedChunkPath = "";
      for (const entry of staticEntries) {
        if (!entry.isDirectory() && entry.name.endsWith(".js")) {
          const code = await project.readFile(
            `dist/static/${entry.name}`,
            "utf8",
          );
          if (code.includes("SHARED_FACTORY")) {
            sharedChunkPath = `static/${entry.name}`;
            break;
          }
        }
      }
      const cssTags = staticEntries
        .filter((e: any) => !e.isDirectory() && e.name.endsWith(".css"))
        .map(
          (e: any) =>
            `<link rel="stylesheet" href="/preview/static/${e.name}">`,
        )
        .join("\n");
      const jsTags = staticEntries
        .filter(
          (e: any) =>
            !e.isDirectory() &&
            e.name.endsWith(".js") &&
            (e.name.includes("main") || e.name.includes("turbopack")),
        )
        .map((e: any) => e.name)
        .sort((a: string, b: string) => {
          const aR = a.includes("turbopack") ? 0 : 1;
          const bR = b.includes("turbopack") ? 0 : 1;
          return aR - bR || a.localeCompare(b);
        })
        .map((name: string) => `<script src="/preview/static/${name}"></script>`)
        .join("\n");
      await project.writeFile(
        "dist/index.html",
        `<!doctype html><html><head><meta charset="utf-8">${cssTags}</head><body><div id="marker">init</div>${jsTags}</body></html>`,
        "utf8",
      );

      const iframe = document.createElement("iframe");
      let client: any = null;
      const onMessage = (event: MessageEvent) => {
        if (
          event.source === iframe.contentWindow &&
          event.data?.type === "hmr-ready"
        ) {
          client = session.connectHmrIframe(iframe);
        }
      };
      window.addEventListener("message", onMessage);
      document.getElementById("frames")!.appendChild(iframe);
      iframe.src = "/preview/index.html";

      const waitMarker = async (expected: string, timeoutMs = 15_000) => {
        const deadline = performance.now() + timeoutMs;
        while (performance.now() < deadline) {
          const text =
            iframe.contentDocument?.getElementById("marker")?.textContent;
          if (text === expected) {
            return text;
          }
          await new Promise((r) => setTimeout(r, 25));
        }
        return (
          iframe.contentDocument?.getElementById("marker")?.textContent ?? null
        );
      };

      await waitMarker("ONLY_A");
      while (!client) {
        await new Promise((r) => setTimeout(r, 15));
      }
      await client.ready;

      const initialColor = iframe.contentWindow!.getComputedStyle(
        iframe.contentDocument!.getElementById("marker")!,
      ).color;

      // 1. Pure async route A starts importing `./shared.js` (already shared by unvisited B and C).
      // Mirrors Node `serveLazyHmrChild.ts` `checkFallback`: delivers `entry.fallback` factory for `shared.js`
      // without changing or reloading `sharedChunkPath`.
      currentEditStep = "add-shared-import";
      await project.writeFile(
        "src/a.js",
        makeRouteASource(
          'import { sharedValue } from "./shared.js";\nexport const routeA = sharedValue + ":ADD_IMPORT";',
        ),
        "utf8",
      );
      const afterFallback = await waitMarker("SHARED_FACTORY:ADD_IMPORT");

      // 2. Subsequent edit adding brand-new async chunk `./extra.js` + CSS edit both apply in-place,
      // and do not re-emit fallback entries for `./shared.js`.
      currentEditStep = "ordinary-and-extra";
      await project.writeFile(
        "src/extra.js",
        'export const extraSuffix = "NEW_ASYNC";\n',
        "utf8",
      );
      await project.writeFile(
        "src/styles.css",
        "#marker { color: rgb(0, 128, 0); }\n",
        "utf8",
      );
      await project.writeFile(
        "src/a.js",
        makeRouteASource(
          'import { sharedValue } from "./shared.js";\nexport const routeA = await import("./extra.js").then((m) => sharedValue + ":" + m.extraSuffix);',
        ),
        "utf8",
      );
      const afterExtraAsync = await waitMarker("SHARED_FACTORY:NEW_ASYNC");

      const colorDeadline = performance.now() + 10_000;
      let updatedColor = "";
      while (performance.now() < colorDeadline) {
        updatedColor = iframe.contentWindow!.getComputedStyle(
          iframe.contentDocument!.getElementById("marker")!,
        ).color;
        if (updatedColor === "rgb(0, 128, 0)") {
          break;
        }
        await new Promise((r) => setTimeout(r, 25));
      }

      const routesBC = await Promise.all([
        (iframe.contentWindow as any).routes[1]().then((m: any) => m.routeB),
        (iframe.contentWindow as any).routes[2]().then((m: any) => m.routeC),
      ]);
      const bootCount = (iframe.contentWindow as any)?.__bootCount;

      window.removeEventListener("message", onMessage);
      await session.close();

      return {
        sharedChunkPath,
        observedFallbacks,
        initialColor,
        updatedColor,
        afterFallback,
        afterExtraAsync,
        routesBC,
        bootCount,
      };
    });

    expect(pageErrors).toEqual([]);
    expect(outcome.sharedChunkPath).not.toBe("");
    const addImportFallbacks = outcome.observedFallbacks
      .filter((item) => item.step === "add-shared-import")
      .flatMap((item) => item.fallbacks);
    expect(addImportFallbacks).toEqual([
      {
        id: "[project]/src/shared.js [client] (ecmascript)",
        chunk: outcome.sharedChunkPath,
      },
    ]);
    const ordinaryFallbacks = outcome.observedFallbacks
      .filter((item) => item.step === "ordinary-and-extra")
      .flatMap((item) => item.fallbacks);
    expect(ordinaryFallbacks).toEqual([]);
    expect(outcome.initialColor).toBe("rgb(255, 0, 0)");
    expect(outcome.updatedColor).toBe("rgb(0, 128, 0)");
    expect(outcome.afterFallback).toBe("SHARED_FACTORY:ADD_IMPORT");
    expect(outcome.afterExtraAsync).toBe("SHARED_FACTORY:NEW_ASYNC");
    expect(outcome.routesBC).toEqual(["SHARED_FACTORY:B", "SHARED_FACTORY:C"]);
    expect(outcome.bootCount).toBe(1);
  });

  test("restarts only a stale-version client and catches up delayed HMR subscriptions across persistent-cache dev() restarts", async ({
    page,
  }) => {
    for (const [idx, scriptPrefix] of [
      "/preview/static/",
      "./static/",
    ].entries()) {
      const pageErrors = await bootHmrPage(
        page,
        `/hmr-persistent-cache-3554-${idx}`,
      );

      const outcome = await page.evaluate(
        async ({ helperCode, prefix }) => {
          // eslint-disable-next-line no-new-func
          const setup = new Function(
            "return (async () => {" +
              helperCode +
              "\n return { makeViewSource, writeHmrFixture, makeDevConfig, writePreviewHtml }; })()",
          );
          const {
            makeViewSource,
            writeHmrFixture,
            makeDevConfig,
            writePreviewHtml,
          } = await setup();
          const project = (window as any).project;

          await writeHmrFixture(project, "seed-v1");

          // Phase 1: Cold seed with persistentCaching: true, then close session to flush snapshot to OPFS.
          let resolveSeed!: () => void;
          const seedDone = new Promise<void>((r) => {
            resolveSeed = r;
          });
          let seenSeed = false;
          const seedSession = await project.dev({
            config: {
              ...makeDevConfig(),
              devServer: { hot: true, browserToTerminal: true },
            },
            persistentCaching: true,
            onUpdate: () => {
              if (!seenSeed) {
                seenSeed = true;
                resolveSeed();
              }
            },
          });
          await seedDone;
          await seedSession.close();

          // Phase 2: Restart dev() hydrating from persistent cache, delay first hmrSubscribe,
          // and edit immediately to cached-v2 before baseline settles.
          const origHmrSubscribe = project.hmrSubscribe.bind(project);
          let delayedFirst = false;
          let forceStaleVersionOnce = false;
          project.hmrSubscribe = async (
            id: string,
            cb: (u: unknown) => void,
            expectedVersion?: string,
          ) => {
            if (!delayedFirst) {
              delayedFirst = true;
              await new Promise((r) => setTimeout(r, 250));
            }
            const effectiveVersion = forceStaleVersionOnce
              ? "evicted-stale-version-id"
              : expectedVersion;
            forceStaleVersionOnce = false;
            return origHmrSubscribe(id, cb, effectiveVersion);
          };

          let resolveCached!: () => void;
          const cachedDone = new Promise<void>((r) => {
            resolveCached = r;
          });
          let seenCached = false;
          const session = await project.dev({
            config: {
              ...makeDevConfig(),
              devServer: { hot: true, browserToTerminal: true },
            },
            persistentCaching: true,
            onUpdate: () => {
              if (!seenCached) {
                seenCached = true;
                resolveCached();
              }
            },
          });
          await cachedDone;
          await writePreviewHtml(project, prefix);

          const healthyFrame = document.createElement("iframe");
          const staleFrame = document.createElement("iframe");
          let healthyConnectCount = 0;
          let healthyClient: any = null;
          let resolveHealthyReady!: () => void;
          const healthyReadyP = new Promise<void>((r) => {
            resolveHealthyReady = r;
          });
          let staleConnectCount = 0;

          const onMessage = (event: MessageEvent) => {
            if (event.data?.type !== "hmr-ready") {
              return;
            }
            if (event.source === healthyFrame.contentWindow) {
              healthyConnectCount += 1;
              if (healthyConnectCount === 1) {
                healthyClient = session.connectHmrIframe(healthyFrame);
                resolveHealthyReady();
              }
            } else if (event.source === staleFrame.contentWindow) {
              staleConnectCount += 1;
              session.connectHmrIframe(staleFrame);
            }
          };
          window.addEventListener("message", onMessage);

          const waitFrameMarker = async (
            frame: HTMLIFrameElement,
            expected: string,
            timeoutMs = 15_000,
          ) => {
            const deadline = performance.now() + timeoutMs;
            while (performance.now() < deadline) {
              const text =
                frame.contentDocument?.getElementById("marker")?.textContent;
              if (text === expected) {
                return text;
              }
              await new Promise((r) => setTimeout(r, 25));
            }
            return (
              frame.contentDocument?.getElementById("marker")?.textContent ??
              null
            );
          };

          document.getElementById("frames")!.appendChild(healthyFrame);
          healthyFrame.src = "/preview/index.html";
          await healthyReadyP;
          const initialHealthyDoc = healthyFrame.contentDocument;
          (
            initialHealthyDoc!.getElementById("draft-input") as HTMLInputElement
          ).value = "cached-draft";

          // Edit immediately while healthyFrame's initial hmrSubscribe is delayed 250ms.
          await project.writeFile(
            "src/view.js",
            makeViewSource("cached-v2"),
            "utf8",
          );
          const healthyV2 = await waitFrameMarker(healthyFrame, "cached-v2");
          await healthyClient?.ready;
          const healthyBootAtV2 = (healthyFrame.contentWindow as any)
            ?.__bootCount;
          const healthySameDocAtV2 =
            healthyFrame.contentDocument === initialHealthyDoc;

          // Also emit 40 x 9,000 CJK logs in one frame with `browserToTerminal: true`:
          // outgoing batches must split cleanly below 1 MB, deliver all 40 entries to the
          // host console, and keep HMR connected.
          let forwardedBigLogCount = 0;
          const origHostLog = console.log;
          console.log = (...args: unknown[]) => {
            if (
              typeof args[0] === "string" &&
              args[0].startsWith("[Browser] 界")
            ) {
              forwardedBigLogCount += 1;
            }
            origHostLog.apply(console, args);
          };
          try {
            (healthyFrame.contentWindow as any).eval(
              'for (let i = 0; i < 40; i++) console.log("界".repeat(9000));',
            );
            const logDeadline = performance.now() + 5_000;
            while (
              forwardedBigLogCount < 40 &&
              performance.now() < logDeadline
            ) {
              await new Promise((r) => setTimeout(r, 20));
            }
          } finally {
            console.log = origHostLog;
          }

          // Connect staleFrame whose first subscription sends an evicted/unknown expectedVersion.
          forceStaleVersionOnce = true;
          document.getElementById("frames")!.appendChild(staleFrame);
          staleFrame.src = "/preview/index.html";

          const reloadDeadline = performance.now() + 10_000;
          while (staleConnectCount < 2 && performance.now() < reloadDeadline) {
            await new Promise((r) => setTimeout(r, 25));
          }
          const staleV2AfterRestart = await waitFrameMarker(
            staleFrame,
            "cached-v2",
          );
          const healthyBootAfterStaleRestart = (
            healthyFrame.contentWindow as any
          )?.__bootCount;

          // Next edit cached-v3 delivers partial HMR to both healthyFrame (after 40 large logs!) and staleFrame.
          await project.writeFile(
            "src/view.js",
            makeViewSource("cached-v3"),
            "utf8",
          );
          const [healthyV3, staleV3] = await Promise.all([
            waitFrameMarker(healthyFrame, "cached-v3"),
            waitFrameMarker(staleFrame, "cached-v3"),
          ]);
          const healthyBootAtV3 = (healthyFrame.contentWindow as any)
            ?.__bootCount;
          const healthySameDocAtV3 =
            healthyFrame.contentDocument === initialHealthyDoc;
          const healthyDraftAtV3 = (
            healthyFrame.contentDocument?.getElementById(
              "draft-input",
            ) as HTMLInputElement | null
          )?.value;

          window.removeEventListener("message", onMessage);
          healthyFrame.remove();
          staleFrame.remove();
          project.hmrSubscribe = origHmrSubscribe;
          await session.close();

          return {
            healthyConnectCount,
            healthyV2,
            healthyBootAtV2,
            healthySameDocAtV2,
            forwardedBigLogCount,
            staleConnectCount,
            staleV2AfterRestart,
            healthyBootAfterStaleRestart,
            healthyV3,
            staleV3,
            healthyBootAtV3,
            healthySameDocAtV3,
            healthyDraftAtV3,
          };
        },
        { helperCode: WRITE_FIXTURE_SCRIPT, prefix: scriptPrefix },
      );

      expect(pageErrors).toEqual([]);
      expect(outcome).toEqual({
        healthyConnectCount: 1,
        healthyV2: "cached-v2",
        healthyBootAtV2: 1,
        healthySameDocAtV2: true,
        forwardedBigLogCount: 40,
        staleConnectCount: 2,
        staleV2AfterRestart: "cached-v2",
        healthyBootAfterStaleRestart: 1,
        healthyV3: "cached-v3",
        staleV3: "cached-v3",
        healthyBootAtV3: 1,
        healthySameDocAtV3: true,
        healthyDraftAtV3: "cached-draft",
      });
    }
  });
});
