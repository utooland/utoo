import type { ConfigComplete } from "@utoo/pack-shared";
import fs from "fs";
import type { Context, Next } from "hono";
import os from "os";
import path from "path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { HtmlPlugin } from "../plugins/HtmlPlugin";

const serverMocks = vi.hoisted(() => ({
  serve: vi.fn((_options: unknown) => ({ listening: true })),
  onFound: vi.fn<(file: string) => void>(),
  proxy: vi.fn(async () => new Response("upstream response")),
  hotReloader: {
    start: vi.fn(async () => {}),
    close: vi.fn(async () => {}),
    activateLazyChunk: vi.fn(async (_chunkPath: string) => true),
    getClientPaths: vi.fn(() => []),
    registerClient: vi.fn(),
    handleClientMessage: vi.fn(),
    unregisterClient: vi.fn(),
  },
}));

// Supported Hono 4.12 releases export Context only as a type.
vi.mock(import("hono"), async (load) => ({ Hono: (await load()).Hono }));
vi.mock("@hono/node-server", () => ({ serve: serverMocks.serve }));
vi.mock(import("@hono/node-server/serve-static"), async (importOriginal) => {
  const { serveStatic } = await importOriginal();
  return {
    serveStatic: (options) =>
      serveStatic({
        ...options,
        onFound(file, context) {
          serverMocks.onFound(file);
          return options?.onFound?.(file, context);
        },
      }),
  };
});
vi.mock("@hono/node-ws", () => ({
  createNodeWebSocket: () => ({
    injectWebSocket: vi.fn(),
    upgradeWebSocket: () => (c: Context, next: Next) => {
      if (c.req.header("upgrade")?.toLowerCase() === "websocket") {
        return new Response("HMR upgrade", { status: 426 });
      }
      return next();
    },
  }),
}));
vi.mock("hono/proxy", () => ({ proxy: serverMocks.proxy }));
vi.mock("get-port", () => ({ default: async () => 43127 }));
vi.mock("../core/hmr", () => ({
  createHotReloader: async () => serverMocks.hotReloader,
}));
vi.mock("../config/webpackCompat", () => ({
  resolveBundleOptions: (options: unknown) => options,
}));
vi.mock("../utils/common", () => ({
  blockStdout: vi.fn(),
  getPackPath: () => "/unused-pack-path",
}));

import { type StartServerOptions, serve } from "../commands/dev";

const SPA_HTML = "<!doctype html><title>SPA shell</title>";
const OTHER_HTML = "<!doctype html><title>Other page</title>";
const JS_ASSET = 'console.log("real asset");';
const lifecycleEvents = [
  "SIGINT",
  "SIGTERM",
  "rejectionHandled",
  "uncaughtException",
  "unhandledRejection",
] as const;

let projectPath: string;
let distPath: string;
let originalTitle: string;
let previousListeners: Map<
  string,
  Set<ReturnType<typeof process.listeners>[number]>
>;

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv("XCODE_PROFILE", "");
  vi.stubEnv("NODE_ENV", "test");
  vi.spyOn(console, "warn").mockImplementation(() => {});
  originalTitle = process.title;
  previousListeners = new Map(
    lifecycleEvents.map((event) => [event, new Set(process.listeners(event))]),
  );
  projectPath = fs.mkdtempSync(
    path.join(os.tmpdir(), "utoo-history-fallback-"),
  );
  distPath = path.join(projectPath, "dist");
  fs.mkdirSync(path.join(distPath, "pages"), { recursive: true });
  fs.writeFileSync(path.join(distPath, "index.html"), SPA_HTML);
  fs.writeFileSync(path.join(distPath, "app.js"), JS_ASSET);
  fs.writeFileSync(path.join(distPath, "other.html"), OTHER_HTML);
  fs.writeFileSync(path.join(distPath, "pages", "index.html"), OTHER_HTML);
});

afterEach(() => {
  for (const event of lifecycleEvents) {
    for (const listener of process.listeners(event)) {
      if (!previousListeners.get(event)?.has(listener)) {
        process.removeListener(event, listener);
      }
    }
  }
  process.title = originalTitle;
  fs.rmSync(projectPath, { force: true, recursive: true });
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

async function startServer(
  config: Partial<ConfigComplete> = {},
  serverOptions: Partial<StartServerOptions> = { historyApiFallback: true },
) {
  await serve({ config: { entry: [], ...config } }, projectPath, projectPath, {
    port: 3000,
    logServerInfo: false,
    ...serverOptions,
  });

  // Keep the real Hono routing and static-file middleware, without opening a port.
  const options = serverMocks.serve.mock.calls[0]?.[0] as unknown as {
    port: number;
    fetch: (request: Request) => Response | Promise<Response>;
  };
  expect(options.port).toBe(43127);

  return (pathname: string, init?: RequestInit) =>
    options.fetch(new Request(`http://localhost:43127${pathname}`, init));
}

describe("shared serve() history fallback option", () => {
  it.each([
    ["/index.html", "index.html"],
    ["/index.xhtml", "index.xhtml"],
    ["/home", "index.html"],
  ])(
    "serves one complete document when %s is replaced between stat and open",
    async (pathname, document) => {
      const request = await startServer();
      const filename = path.join(distPath, document);
      fs.writeFileSync(filename, SPA_HTML);
      const replacement = `${SPA_HTML}<script>console.log("更新")</script>`;
      const candidate = path.join(distPath, "next.html");
      fs.writeFileSync(candidate, replacement);
      // Hono calls onFound after setting the original Content-Length and
      // before opening the stream. Replace the file at that exact point.
      serverMocks.onFound.mockImplementationOnce((file) => {
        expect(file).toBe(filename);
        fs.renameSync(candidate, filename);
      });
      const response = await request(pathname, {
        headers: { accept: "text/html" },
      });
      expect(serverMocks.onFound).toHaveBeenCalledOnce();
      expect(response.status).toBe(200);
      expect(await response.text()).toBe(replacement);
      expect(response.headers.get("content-length")).toBe(
        String(Buffer.byteLength(replacement)),
      );
    },
  );
  it("uses the complete generated HTML when a read races a rewrite", async () => {
    const request = await startServer();
    const filename = path.join(distPath, "index.html");
    // A libuv read can observe the brief truncation inside writeFileSync.
    vi.spyOn(fs.promises, "readFile").mockImplementationOnce(async () => {
      await new HtmlPlugin({ title: "Updated" }).generate(distPath, {
        js: ["app.js"],
        css: [],
      });
      return Buffer.alloc(0);
    });
    const response = await request("/");
    const updated = fs.readFileSync(filename, "utf8");
    expect(updated).toContain("Updated");
    expect(await response.text()).toBe(updated);
    expect(response.headers.get("content-length")).toBe(
      String(Buffer.byteLength(updated)),
    );
    // A later read must still see changes made outside the plugin.
    fs.writeFileSync(filename, OTHER_HTML);
    expect(await (await request("/")).text()).toBe(OTHER_HTML);
  });

  it.each([
    ["b_123.js", "", JS_ASSET],
    ["b_123.js", JS_ASSET.repeat(3), JS_ASSET],
    ["b_123.css", "body{}", "body{color:red}"],
  ])(
    "streams the current lazy asset %s when replaced between stat and open",
    async (name, previous, replacement) => {
      const request = await startServer({
        devServer: { lazyDynamicImports: true },
      });
      // These follow-up requests use ordinary asset filenames. Activating a
      // sibling route can rewrite one after Hono has already taken its stat.
      const file = path.join(distPath, name);
      fs.writeFileSync(file, previous);
      serverMocks.onFound.mockImplementationOnce((resolved) => {
        expect(resolved).toBe(file);
        fs.writeFileSync(file, replacement);
      });
      const response = await request(`/${name}`);
      expect(response.status).toBe(200);
      expect(await response.text()).toBe(replacement);
      expect(response.headers.get("content-length")).toBe(
        String(Buffer.byteLength(replacement)),
      );
    },
  );

  it("closes the lazy asset file when a streaming response is cancelled", async () => {
    const request = await startServer({
      devServer: { lazyDynamicImports: true },
    });
    fs.writeFileSync(path.join(distPath, "large.js"), JS_ASSET.repeat(32_768));
    const open = vi.spyOn(fs.promises, "open");
    const response = await request("/large.js");
    expect(open).toHaveBeenCalledOnce();
    const file = await open.mock.results[0].value;
    await response.body?.cancel();
    await vi.waitFor(() => expect(file.fd).toBe(-1));
  });

  it("preserves HEAD and range lengths for lazy scripts", async () => {
    const request = await startServer({
      devServer: { lazyDynamicImports: true },
    });
    const head = await request("/app.js", { method: "HEAD" });
    expect(head.headers.get("content-length")).toBe(String(JS_ASSET.length));
    expect(await head.text()).toBe("");
    const partial = await request("/app.js", {
      headers: { range: "bytes=0-6" },
    });
    expect(partial.status).toBe(206);
    expect(partial.headers.get("content-length")).toBe("7");
    expect(await partial.text()).toBe(JS_ASSET.slice(0, 7));
  });

  it("keeps simultaneous document reads separate and respects byte ranges", async () => {
    const request = await startServer();
    const [index, other, partial] = await Promise.all([
      request("/index.html"),
      request("/other.html"),
      request("/index.html", { headers: { range: "bytes=0-8" } }),
    ]);
    expect(await index.text()).toBe(SPA_HTML);
    expect(await other.text()).toBe(OTHER_HTML);
    expect(partial.status).toBe(206);
    expect(partial.headers.get("content-length")).toBe("9");
    expect(await partial.text()).toBe(SPA_HTML.slice(0, 9));
  });

  it.each([undefined, false])(
    "preserves unmatched navigation and API responses when fallback is %s",
    async (historyApiFallback) => {
      const request = await startServer(
        {},
        historyApiFallback === undefined ? {} : { historyApiFallback },
      );

      for (const { pathname, accept } of [
        { pathname: "/home", accept: "text/html" },
        { pathname: "/api/data", accept: "*/*" },
      ]) {
        const response = await request(pathname, { headers: { accept } });

        expect(response.status).toBe(404);
        expect(response.headers.get("vary")).toBeNull();
        expect(await response.text()).not.toBe(SPA_HTML);
      }
    },
  );

  it("serves the SPA shell when fallback is explicitly enabled", async () => {
    const request = await startServer({}, { historyApiFallback: true });
    const response = await request("/home", {
      headers: { accept: "text/html" },
    });

    expect(response.status).toBe(200);
    expect(await response.text()).toBe(SPA_HTML);
  });
});

describe("dev server SPA history fallback", () => {
  it.each(["GET", "HEAD"])(
    "varies both HTML and non-HTML responses by Accept for %s",
    async (method) => {
      const request = await startServer();

      for (const [accept, status] of [
        ["text/html", 200],
        ["application/json", 404],
      ] as const) {
        const response = await request("/home", {
          method,
          headers: { accept },
        });

        expect(response.status).toBe(status);
        expect(response.headers.get("vary")).toBe("Accept");
        await response.body?.cancel();
      }
    },
  );

  it.each([
    "/home",
    "/home/settings/profile",
    "/home?tab=details",
    "/v1.0/home",
  ])("serves index.html when refreshing %s", async (pathname) => {
    const request = await startServer();
    const response = await request(pathname, {
      headers: { accept: "text/html,application/xhtml+xml" },
    });

    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("text/html");
    expect(await response.text()).toBe(SPA_HTML);
  });

  it.each([undefined, "*/*", "text/html;q=0.9,*/*;q=0.8"])(
    "supports the default navigation Accept header %s",
    async (accept) => {
      const request = await startServer();
      const response = await request("/home", {
        headers: accept ? { accept } : undefined,
      });

      expect(response.status).toBe(200);
      expect(await response.text()).toBe(SPA_HTML);
    },
  );

  it.each([
    ["/app.js", JS_ASSET],
    ["/other.html", OTHER_HTML],
    ["/pages/", OTHER_HTML],
  ])(
    "serves existing files before fallback: %s",
    async (pathname, contents) => {
      const request = await startServer();
      const response = await request(pathname, {
        headers: { accept: "text/html" },
      });

      expect(response.status).toBe(200);
      expect(response.headers.get("vary")).toBeNull();
      expect(await response.text()).toBe(contents);
    },
  );

  it.each([
    "/missing.js",
    "/assets/missing.css",
    "/missing.html",
    "/missing.js/",
    "/missing%2Ejs",
  ])("does not replace missing files with HTML: %s", async (pathname) => {
    const request = await startServer();
    const response = await request(pathname, {
      headers: { accept: "text/html" },
    });

    expect(response.status).not.toBe(200);
    expect(response.headers.get("vary")).toBeNull();
    expect(await response.text()).not.toBe(SPA_HTML);
  });

  it.each([
    "application/json",
    "text/plain",
    "text/html;q=0",
    "text/html;q=0,*/*;q=1",
    "application/json,text/html;q=0",
    "application/json,*/*;q=0",
  ])("does not return HTML when Accept excludes it: %s", async (accept) => {
    const request = await startServer();
    const response = await request("/api/data", {
      headers: { accept },
    });

    expect(response.status).not.toBe(200);
    expect(await response.text()).not.toBe(SPA_HTML);
  });

  it("does not handle POST navigation requests", async () => {
    const request = await startServer();
    const response = await request("/home", {
      method: "POST",
      headers: { accept: "text/html" },
    });

    expect(response.status).toBe(405);
    expect(response.headers.get("allow")).toBe("GET, HEAD");
  });

  it("leaves missing routes unserved when index.html does not exist", async () => {
    fs.unlinkSync(path.join(distPath, "index.html"));
    const request = await startServer();
    const response = await request("/home", {
      headers: { accept: "text/html" },
    });

    expect(response.status).not.toBe(200);
    expect(await response.text()).not.toBe(SPA_HTML);
  });

  it("supports HEAD navigation under output.publicPath", async () => {
    const request = await startServer({ output: { publicPath: "/app/" } });
    const snapshots = vi.spyOn(fs.promises, "readFile");
    const page = await request("/app/home/settings?tab=details", {
      headers: { accept: "text/html" },
    });
    expect(snapshots).toHaveBeenCalledTimes(1);
    expect(page.status).toBe(200);
    expect(await page.text()).toBe(SPA_HTML);

    snapshots.mockClear();
    const response = await request("/app/home/settings?tab=details", {
      method: "HEAD",
      headers: { accept: "text/html" },
    });

    expect(snapshots).not.toHaveBeenCalled();
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("text/html");
    expect(await response.text()).toBe("");

    const asset = await request("/app/app.js");
    expect(await asset.text()).toBe(JS_ASSET);
    expect(snapshots).not.toHaveBeenCalled();
  });

  it.each([
    ["/js/", "/js/workers/", "/js/app.js", "/js/workers/app.js"],
    ["/assets/js/", "assets", "/assets/js/app.js", "/assets/app.js"],
    ["https://cdn.example/assets/", "", "/app.js", "/app.js"],
    ["auto", "https://example.test/workers/", "/app.js", "/workers/app.js"],
    ["runtime", "//example.test/workers", "/app.js", "/workers/app.js"],
    ["/client", "auto", "/client/app.js", "/auto/app.js"],
    ["/", "/worker files/", "/app.js", "/worker%20files/app.js"],
  ])(
    "serves output files under publicPath %s and workerPublicPath %s",
    async (publicPath, workerPublicPath, appUrl, workerUrl) => {
      const request = await startServer({
        output: { publicPath, workerPublicPath },
      });
      const appAsset = await request(appUrl);
      expect(await appAsset.text()).toBe(JS_ASSET);
      const workerAsset = await request(`${workerUrl}?params=[]`);
      expect(await workerAsset.text()).toBe(JS_ASSET);
    },
  );

  it("activates lazy chunks on the worker mount and serves their latest content hash", async () => {
    fs.writeFileSync(
      path.join(distPath, "lazy-compilation-job.abcdef.js"),
      JS_ASSET,
    );
    const request = await startServer({
      output: { publicPath: "/app/", workerPublicPath: "/app/worker files/" },
      devServer: { lazyDynamicImports: true },
    });
    const chunk = "lazy-compilation-job.123456.js";
    const response = await request(`/app/worker%20files/${chunk}`);
    expect(serverMocks.hotReloader.activateLazyChunk).toHaveBeenCalledWith(
      chunk,
    );
    expect(await response.text()).toBe(JS_ASSET);
  });

  it("matches the worker mount at a path boundary and preserves missing asset responses", async () => {
    fs.writeFileSync(path.join(distPath, "workers-extra.js"), JS_ASSET);
    const request = await startServer({
      output: { publicPath: "/client/", workerPublicPath: "/workers/" },
    });
    expect(await (await request("/workers-extra.js")).text()).toBe(JS_ASSET);
    expect((await request("/workers/missing.js")).status).toBe(404);
    expect(await (await request("/dashboard")).text()).toBe(SPA_HTML);
  });

  it("keeps configured HTTP proxies ahead of fallback", async () => {
    const request = await startServer({
      devServer: {
        proxy: [{ context: "/api", target: "http://upstream.invalid" }],
      },
    });
    const response = await request("/api/data?filter=active", {
      headers: { accept: "text/html" },
    });

    expect(response.status).toBe(200);
    expect(response.headers.get("vary")).toBeNull();
    expect(await response.text()).toBe("upstream response");
    expect(serverMocks.proxy).toHaveBeenCalledWith(
      "http://upstream.invalid/api/data?filter=active",
      expect.objectContaining({ method: "GET" }),
    );
  });

  it("keeps the HMR endpoint ahead of both proxy and fallback", async () => {
    const request = await startServer({
      devServer: {
        proxy: [
          { context: "/turbopack-hmr", target: "http://upstream.invalid" },
        ],
      },
    });
    const response = await request("/turbopack-hmr", {
      headers: {
        accept: "text/html",
        upgrade: "websocket",
        host: "localhost:43127",
        origin: "http://localhost:43127",
      },
    });

    expect(response.status).toBe(426);
    expect(await response.text()).toBe("HMR upgrade");
    expect(serverMocks.proxy).not.toHaveBeenCalled();
  });

  it("accepts the configured page origin behind a TLS proxy", async () => {
    const request = await startServer({
      devServer: { allowedHmrOrigins: ["https://localhost:8000"] },
    });
    const response = await request("/turbopack-hmr", {
      headers: {
        upgrade: "websocket",
        host: "localhost:8000",
        origin: "https://localhost:8000",
      },
    });

    expect(await response.text()).toBe("HMR upgrade");
  });

  it("blocks cross-origin HMR before upgrade, proxy or fallback", async () => {
    const request = await startServer({
      devServer: {
        proxy: [
          { context: "/turbopack-hmr", target: "http://upstream.invalid" },
        ],
      },
    });
    const response = await request("/turbopack-hmr", {
      headers: {
        upgrade: "WebSocket",
        host: "localhost:43127",
        origin: "https://other.test",
        "x-forwarded-host": "other.test",
        "x-forwarded-proto": "https",
      },
    });

    expect(response.status).toBe(403);
    expect(serverMocks.proxy).not.toHaveBeenCalled();
  });

  it("does not return the SPA shell for an ordinary HMR endpoint request", async () => {
    const request = await startServer();
    const response = await request("/turbopack-hmr", {
      headers: { accept: "text/html" },
    });

    expect(response.status).not.toBe(200);
    expect(await response.text()).not.toBe(SPA_HTML);
    expect(serverMocks.proxy).not.toHaveBeenCalled();
  });
});
