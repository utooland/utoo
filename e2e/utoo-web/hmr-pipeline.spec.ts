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

async function bootHmrPage(page: Page, cwd: string): Promise<string[]> {
  const pageErrors: string[] = [];
  page.on("pageerror", (err) => {
    pageErrors.push(err.message);
  });
  page.on("console", (msg) => {
    const text = msg.text();
    if (/ReferenceError: process is not defined|panicked at/i.test(text)) {
      pageErrors.push(text);
    }
  });

  await page.goto(`${serverUrl}/?cwd=${encodeURIComponent(cwd)}&scope=/preview/`);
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

  async function writePreviewHtml(project) {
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
      .map((name) => '<script src="/preview/static/' + name + '"></script>')
      .join("\\n");
    await project.writeFile(
      "dist/index.html",
      '<!doctype html><html><head><meta charset="utf-8"></head><body><div id="app"><div id="marker">booting</div></div>' +
        scripts +
        "</body></html>",
      "utf8",
    );
  }
`;

test.describe("@utoo/web HMR pipeline end-to-end regressions (#3554)", () => {
  test("preserves immediate edits occurring before initial hmrSubscribe baseline settles via expectedVersion", async ({
    page,
  }) => {
    const pageErrors = await bootHmrPage(page, "/hmr-early-edit-3554");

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
      await writePreviewHtml(project);

      const iframe = document.createElement("iframe");
      iframe.id = "preview-1";
      let hmrConnected = false;
      let resolveReady!: () => void;
      const hmrReadyPromise = new Promise<void>((r) => {
        resolveReady = r;
      });
      const onMessage = (event: MessageEvent) => {
        if (
          event.source === iframe.contentWindow &&
          event.data &&
          event.data.type === "hmr-ready" &&
          !hmrConnected
        ) {
          hmrConnected = true;
          session.connectHmrIframe(iframe);
          resolveReady();
        }
      };
      window.addEventListener("message", onMessage);
      document.getElementById("frames")!.appendChild(iframe);
      iframe.src = "/preview/index.html";

      await hmrReadyPromise;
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
          iframe.contentDocument?.getElementById("marker")?.textContent ?? null
        );
      };

      const v2Text = await waitMarker("immediate-v2");
      const bootAfterV2 = (iframe.contentWindow as any)?.__bootCount;

      // Subsequent normal edit v3 also applies in-place without reload.
      await project.writeFile(
        "src/view.js",
        makeViewSource("steady-v3"),
        "utf8",
      );
      const v3Text = await waitMarker("steady-v3");
      const bootAfterV3 = (iframe.contentWindow as any)?.__bootCount;

      window.removeEventListener("message", onMessage);
      await session.close();

      return { v2Text, v3Text, bootAfterV2, bootAfterV3 };
    }, WRITE_FIXTURE_SCRIPT);

    expect(pageErrors).toEqual([]);
    expect(outcome.v2Text).toBe("immediate-v2");
    expect(outcome.v3Text).toBe("steady-v3");
    expect(outcome.bootAfterV2).toBe(1);
    expect(outcome.bootAfterV3).toBe(1);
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

      // Verify ServiceWorker trailing-slash scope (`/preview/`) + SVG MIME (`image/svg+xml`).
      const svgResp = await fetch("/preview/logo.svg");
      const svgContentType = svgResp.headers.get("content-type");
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
    expect(outcome.svgNaturalWidth).toBe(24);
    expect(outcome.eventsBeforeUnsub).toBeGreaterThan(0);
    expect(outcome.eventsAfterUnsub).toBe(outcome.eventsBeforeUnsub);
    expect(outcome.frame1V3).toBe("multi-v3");
    expect(outcome.frame2V3).toBe("multi-v3");
    expect(outcome.frame1V4).toBe("multi-v4");
    expect(outcome.frame1AppliesAfterReload).toBe(1);
    expect(outcome.frame2AfterClose).toBe("multi-v3");
  });
});
