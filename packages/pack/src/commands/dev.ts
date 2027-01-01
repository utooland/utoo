/**
 * Dev server implementation using Hono + @hono/node-server + @hono/node-ws.
 * Keeps the same public API as dev.ts; do not remove dev.ts until this is verified.
 */

import { Readable } from "node:stream";
import { serve as honoServe } from "@hono/node-server";
import { serveStatic } from "@hono/node-server/serve-static";
import { createNodeWebSocket } from "@hono/node-ws";
import type { DevServerConfig } from "@utoo/pack-shared";
import fs from "fs";
import getPort from "get-port";
import { type Context, Hono, type MiddlewareHandler } from "hono";
import { parseAccept } from "hono/utils/accept";
import { tryDecodeURI } from "hono/utils/url";
import https from "https";
import path from "path";
import { BundleOptions } from "../config/types";
import {
  resolveBundleOptions,
  type WebpackConfig,
} from "../config/webpackCompat";
import {
  createHotReloader,
  type HotReloaderCloseReason,
  type HotReloaderInterface,
} from "../core/hmr";
import { isHmrOriginAllowed } from "../core/hmrOrigin";
import { createHttpProxyMiddleware } from "../core/proxyHono";
import type { Project } from "../core/types";
import { readDevHtml } from "../plugins/HtmlPlugin";
import { getOutputPath } from "../utils/cleanOutput";
import { blockStdout, getPackPath } from "../utils/common";
import { resolveRootPath } from "../utils/findRoot";
import { createSelfSignedCertificate } from "../utils/mkcert";
import { printServerInfo } from "../utils/printServerInfo";
import { xcodeProfilingReady } from "../utils/xcodeProfile";

// --- Path helpers (same logic as dev.ts, not exported) ---

function parsePath(pathStr: string): {
  pathname: string;
  query: string;
  hash: string;
} {
  const hashIndex = pathStr.indexOf("#");
  const queryIndex = pathStr.indexOf("?");
  const hasQuery = queryIndex > -1 && (hashIndex < 0 || queryIndex < hashIndex);

  if (hasQuery || hashIndex > -1) {
    return {
      pathname: pathStr.substring(0, hasQuery ? queryIndex : hashIndex),
      query: hasQuery
        ? pathStr.substring(queryIndex, hashIndex > -1 ? hashIndex : undefined)
        : "",
      hash: hashIndex > -1 ? pathStr.slice(hashIndex) : "",
    };
  }

  return { pathname: pathStr, query: "", hash: "" };
}

function pathHasPrefix(pathStr: string, prefix: string): boolean {
  if (typeof pathStr !== "string") {
    return false;
  }
  const { pathname } = parsePath(pathStr);
  return pathname === prefix || pathname.startsWith(prefix + "/");
}

function removePathPrefix(pathStr: string, prefix: string): string {
  if (!pathHasPrefix(pathStr, prefix)) {
    return pathStr;
  }
  const withoutPrefix = pathStr.slice(prefix.length);
  if (withoutPrefix.startsWith("/")) {
    return withoutPrefix;
  }
  return `/${withoutPrefix}`;
}

function normalizedPublicPath(publicPath: string | undefined): string {
  const escapedPublicPath = publicPath?.replace(/^\/+|\/+$/g, "") || false;

  if (!escapedPublicPath) {
    return "";
  }

  try {
    if (URL.canParse(escapedPublicPath)) {
      const u = new URL(escapedPublicPath).toString();
      return u.endsWith("/") ? u.slice(0, -1) : u;
    }
  } catch {}

  return `/${escapedPublicPath}`;
}

function isRuntimeResolvedPublicPath(publicPath: string | undefined): boolean {
  return publicPath === "runtime" || publicPath === "auto";
}

function serveDevFile(
  options: Parameters<typeof serveStatic>[0],
  { lazyDynamicImports, shareAsyncCss }: DevServerConfig = {},
): MiddlewareHandler {
  const serve = serveStatic({
    ...options,
    onFound(file, context: Context) {
      if (context.req.method === "HEAD") context.set("devFile", file);
      // Shared CSS keeps the same URL on hot updates. Revalidate it so the
      // browser cannot reuse a stale copy without contacting the dev server.
      if (shareAsyncCss && /\.css$/i.test(file)) {
        context.header("Cache-Control", "no-cache");
      }
      return options?.onFound?.(file, context);
    },
  });
  return async (context, next) => {
    if (context.req.method !== "GET" || context.req.header("range"))
      return serve(context, next);

    const pathname = options?.path ?? tryDecodeURI(context.req.path);
    if (
      !pathname.endsWith("/") &&
      path.posix.extname(pathname) &&
      !/\.(?:html?|xhtml)$/i.test(pathname) &&
      !(lazyDynamicImports && /\.(?:[cm]?js|css)$/i.test(pathname))
    ) {
      return serve(context, next);
    }

    // Reuse Hono's path validation, index resolution, and MIME handling without
    // opening its size-capped GET stream. A sibling lazy activation can replace
    // the manifest or HMR list between Hono's initial stat and the actual open.
    // Older supported Hono versions export Context only as a type.
    const RequestContext = context.constructor as typeof Context;
    const head = new RequestContext(
      new Request(context.req.url, { method: "HEAD" }),
      {
        env: context.env,
        path: context.req.path,
      },
    );
    const response = await serve(head, next);
    const file = head.get("devFile");
    if (!file || response?.status !== 200) return response;

    const headers = new Headers(response.headers);
    const mediaType = headers.get("content-type")?.split(";", 1)[0];
    if (mediaType === "text/html" || mediaType === "application/xhtml+xml") {
      const body = await readDevHtml(file);
      headers.set("Content-Length", String(body.byteLength));
      return context.body(body, { status: 200, headers });
    }

    // Stat and stream one open file so the response describes one generation.
    const handle = await fs.promises.open(file, "r");
    try {
      const { size, mtime } = await handle.stat();
      headers.set("Content-Length", String(size));
      headers.set("Last-Modified", mtime.toUTCString());
      const stream = Readable.toWeb(handle.createReadStream(), {
        strategy: { highWaterMark: 1 },
      });
      return context.body(stream as ReadableStream, { status: 200, headers });
    } catch (error) {
      await handle.close();
      throw error;
    }
  };
}

function workerMountPath(workerPublicPath: string | undefined): string {
  if (!workerPublicPath) return "";
  const origin = "http://localhost";
  if (!URL.canParse(workerPublicPath, origin)) return "";
  const { pathname } = new URL(workerPublicPath, origin);
  return tryDecodeURI(pathname).replace(/\/+$/, "");
}

// --- Public types (match dev.ts for index switch) ---

// The `.<hex>` suffix produced by `[contenthash]` filename templates. Turbopack's
// default `_<hash>` suffix is derived from the asset ident, so it stays the same
// when a manifest chunk is rewritten and needs no stripping.
const CONTENT_HASH_SUFFIX = /\.[0-9a-f]{6,}(\.js)$/;

/**
 * Finds the most recently written chunk in `distRoot` that shares the
 * content-hash-less stem of `chunkPath` (relative to `distRoot`).
 */
async function latestChunkWithSameStem(
  distRoot: string,
  chunkPath: string,
): Promise<string | null> {
  const dir = path.posix.dirname(chunkPath);
  const stem = path.posix
    .basename(chunkPath)
    .replace(CONTENT_HASH_SUFFIX, "$1");
  const absDir = path.join(distRoot, dir);
  let entries: string[];
  try {
    entries = await fs.promises.readdir(absDir);
  } catch {
    return null;
  }
  let latest: { name: string; mtimeMs: number } | null = null;
  for (const name of entries) {
    if (name.replace(CONTENT_HASH_SUFFIX, "$1") !== stem) continue;
    const { mtimeMs } = await fs.promises.stat(path.join(absDir, name));
    if (!latest || mtimeMs > latest.mtimeMs) latest = { name, mtimeMs };
  }
  return latest ? path.posix.join(dir, latest.name) : null;
}

export interface SelfSignedCertificate {
  key: string;
  cert: string;
  rootCA?: string;
}

export interface DevServerReadyContext {
  port: number;
  hostname: string;
  /** Initial client asset paths written for all configured endpoints. */
  clientPaths: string[];
}

export interface DevServerClientBuildContext {
  /** Client asset paths written for all configured endpoints. */
  clientPaths: string[];
  isRebuild: boolean;
}

export const devServerBuildPublicationVersion = 1;

export interface DevServerBuildContext extends DevServerClientBuildContext {
  /** Monotonically increasing publication number within this serve() session. */
  revision: number;
  /** Output directions invalidated in this batch, including previously unpublished changes. */
  changedTargets: Array<"client" | "server">;
  /** Aborted if the dev server closes before the callback settles. Stop publishing on abort. */
  signal: AbortSignal;
}

export interface DevServerHandle {
  port: number;
  hostname: string;
  /** Write current entrypoints and their HTML. Closing during onBuild publication rejects with AbortError. */
  writeAllEntrypointsToDisk: Project["writeAllEntrypointsToDisk"];
  /** Close the HTTP server, HMR connections and project without exiting the process. */
  close(): Promise<void>;
}

export interface StartServerOptions {
  port: number;
  https?: boolean;
  hostname?: string;
  logServerInfo?: boolean;
  /** Serve index.html for unmatched SPA routes. Defaults to false; the CLI enables it. */
  historyApiFallback?: boolean;
  /** Handle process signals and errors. Defaults to true; embedded servers can opt out. */
  handleSignals?: boolean;
  /** Deliver asynchronous dev runtime failures to the embedding application.
   * The host owns close(). Errors during initial compilation reject serve(). */
  onFatalError?: (error: Error) => void;
  selfSignedCertificate?: SelfSignedCertificate;
  /**
   * Awaited after successful client output, stats and HTML writes, including
   * rebuilds without a browser. The initial call precedes onReady.
   */
  onClientBuild?: (
    context: DevServerClientBuildContext,
  ) => void | Promise<void>;
  /** Awaited after successful output, configured stats and HTML writes, before the next write. */
  onBuild?: (context: DevServerBuildContext) => void | Promise<void>;
  /**
   * Called after the initial dev build has been written and the HTTP server is
   * listening. Integrations can await this instead of polling the internal
   * server port.
   */
  onReady?: (context: DevServerReadyContext) => void | Promise<void>;
}

/** Options for honoServe excluding fetch; we only use HTTP or HTTPS (no HTTP/2). */
interface ServeOptsBase {
  port: number;
  hostname: string;
  createServer?: typeof https.createServer;
  serverOptions?: { key: Buffer; cert: Buffer };
}

interface ResolvedDevConfig {
  bundleOptions: BundleOptions;
  projectPathResolved: string;
  rootPathResolved: string;
  serveOptsBase: ServeOptsBase;
}

async function resolveDevConfig(
  options: BundleOptions,
  projectPath: string | undefined,
  rootPath: string | undefined,
  serverOptions: StartServerOptions | undefined,
): Promise<ResolvedDevConfig> {
  const cfgDevServer: DevServerConfig = options.config?.devServer ?? {};
  const port =
    typeof serverOptions?.port !== "undefined"
      ? serverOptions.port
      : (cfgDevServer.port ?? 3000);
  const hostname = serverOptions?.hostname ?? cfgDevServer.host ?? "localhost";
  const useHttps =
    typeof serverOptions?.https !== "undefined"
      ? serverOptions.https
      : cfgDevServer.https;

  let selfSignedCertificate = serverOptions?.selfSignedCertificate;
  if (useHttps && !selfSignedCertificate) {
    try {
      const cert = await createSelfSignedCertificate(hostname);
      if (cert) selfSignedCertificate = cert;
    } catch {
      // fall back to http
    }
  }
  const bundleOptions: BundleOptions = {
    ...options,
    config: {
      ...options.config,
      devServer: {
        hot: true,
        ...(options.config?.devServer || {}),
      },
    },
    packPath: getPackPath(),
  };

  const projectPathResolved = projectPath || process.cwd();
  const rootPathResolved = rootPath ?? projectPathResolved;

  const actualPort = await getPort({ port, host: hostname });
  if (actualPort !== port) {
    console.warn(
      `Port ${port} is in use, using available port ${actualPort} instead.`,
    );
  }
  const serveOptsBase: ServeOptsBase = {
    port: actualPort,
    hostname,
    ...(useHttps && selfSignedCertificate
      ? {
          createServer: https.createServer,
          serverOptions: {
            key: fs.readFileSync(selfSignedCertificate.key),
            cert: fs.readFileSync(selfSignedCertificate.cert),
          },
        }
      : {}),
  };
  return {
    bundleOptions,
    projectPathResolved,
    rootPathResolved,
    serveOptsBase,
  };
}

// --- Entry ---

export function serve(
  options: BundleOptions | WebpackConfig,
  projectPath: string | undefined,
  rootPath: string | undefined,
  serverOptions: StartServerOptions & { returnHandle: true },
): Promise<DevServerHandle>;
export function serve(
  options: BundleOptions | WebpackConfig,
  projectPath: string | undefined,
  rootPath: string | undefined,
  serverOptions: StartServerOptions & { returnHandle: false },
): Promise<void>;
export function serve(
  options: BundleOptions | WebpackConfig,
  projectPath: string | undefined,
  rootPath: string | undefined,
  serverOptions: StartServerOptions & { returnHandle: boolean },
): Promise<DevServerHandle | void>;
// Keep the legacy overload last for integrations using Parameters<typeof serve>.
export function serve(
  options: BundleOptions | WebpackConfig,
  projectPath?: string,
  rootPath?: string,
  serverOptions?: StartServerOptions & { returnHandle?: false },
): Promise<void>;
export function serve(
  options: BundleOptions | WebpackConfig,
  projectPath?: string,
  rootPath?: string,
  serverOptions?: StartServerOptions & { returnHandle?: boolean },
): Promise<DevServerHandle | void> {
  const bundleOptions = resolveBundleOptions(options, projectPath, rootPath);

  rootPath = resolveRootPath(projectPath, rootPath);
  return runDev(bundleOptions, projectPath, rootPath, serverOptions).then(
    (handle) => {
      if (serverOptions?.returnHandle) return handle;
    },
  );
}

const HMR_PATH = "/turbopack-hmr";

async function runDev(
  options: BundleOptions,
  projectPath?: string,
  rootPath?: string,
  serverOptions?: StartServerOptions,
): Promise<DevServerHandle> {
  blockStdout();
  if (!serverOptions?.onFatalError) process.title = "utoopack-dev-server";

  if (process.env.XCODE_PROFILE) {
    await xcodeProfilingReady();
  }

  if (!serverOptions?.onFatalError) process.env.NODE_ENV = "development";

  const {
    bundleOptions,
    projectPathResolved,
    rootPathResolved,
    serveOptsBase,
  } = await resolveDevConfig(options, projectPath, rootPath, serverOptions);

  let failed = false;
  const onFatalError =
    serverOptions?.onFatalError &&
    ((error: Error) => {
      if (failed) return;
      failed = true;
      serverOptions.onFatalError?.(error);
    });
  const hotReloader: HotReloaderInterface = await createHotReloader(
    bundleOptions,
    projectPathResolved,
    rootPathResolved,
    serverOptions?.onClientBuild,
    serverOptions?.onBuild,
    onFatalError,
  );
  let server: ReturnType<typeof honoServe> | undefined;
  let webSocket: ReturnType<typeof createNodeWebSocket> | undefined;
  let closePromise: Promise<void> | undefined;
  const exception = (error: Error) => {
    console.error(error);
  };
  const rejectionHandled = () => {};
  const onSignal = () => {
    void closeDevServer("process-exit").then(
      () => process.exit(0),
      (error) => {
        console.error(error);
        process.exit(1);
      },
    );
  };
  const closeResources = async (reason: HotReloaderCloseReason) => {
    process.off("SIGINT", onSignal);
    process.off("rejectionHandled", rejectionHandled);
    process.off("uncaughtException", exception);
    process.off("unhandledRejection", exception);

    const closeHttp = new Promise<void>((resolve, reject) => {
      if (!server) {
        resolve();
        return;
      }
      server.close((error) => {
        if (
          error &&
          (error as NodeJS.ErrnoException).code !== "ERR_SERVER_NOT_RUNNING"
        ) {
          reject(error);
        } else {
          resolve();
        }
      });
      // Stop accepting requests before terminating existing HTTP connections.
      if (
        "closeAllConnections" in server &&
        typeof server.closeAllConnections === "function"
      ) {
        server.closeAllConnections();
      }
    });
    const closeWebSocket = new Promise<void>((resolve, reject) => {
      if (!webSocket) {
        resolve();
        return;
      }
      for (const client of webSocket.wss.clients) {
        client.terminate();
      }
      webSocket.wss.close((error) => {
        if (error) reject(error);
        else resolve();
      });
    });
    const results = await Promise.allSettled([
      closeHttp,
      closeWebSocket,
      hotReloader.close(reason),
    ]);
    const errors = results.flatMap((result) =>
      result.status === "rejected" ? [result.reason] : [],
    );
    if (errors.length > 0) {
      throw new AggregateError(errors, "Failed to close the dev server");
    }
  };
  function closeDevServer(reason: HotReloaderCloseReason) {
    // Keep handling forwarded signals until the pending cache flush finishes.
    closePromise ??= closeResources(reason).finally(() => {
      process.off("SIGTERM", onSignal);
    });
    return closePromise;
  }

  const handle: DevServerHandle = {
    port: serveOptsBase.port,
    hostname: serveOptsBase.hostname,
    writeAllEntrypointsToDisk() {
      if (closePromise) {
        return Promise.reject(new Error("The dev server is closing or closed"));
      }
      return hotReloader.writeAllEntrypointsToDisk();
    },
    close() {
      return closeDevServer("session");
    },
  };

  try {
    await hotReloader.start();

    const distRoot = getOutputPath(options.config, projectPathResolved);
    const publicPath = options.config?.output?.publicPath;
    // Skip prefix stripping for runtime-resolved publicPath modes and when publicPath is absent.
    const normalizedPrefix =
      publicPath && !isRuntimeResolvedPublicPath(publicPath)
        ? normalizedPublicPath(publicPath)
        : "";
    const mountPaths = [
      normalizedPrefix,
      workerMountPath(options.config?.output?.workerPublicPath),
    ]
      .filter((prefix) => prefix.startsWith("/"))
      .sort((a, b) => b.length - a.length);

    const app = new Hono();
    webSocket = createNodeWebSocket({ app });
    const { injectWebSocket, upgradeWebSocket } = webSocket;

    // Manifest chunks of lazily compiled dynamic imports are rewritten under a
    // new content hash on activation; serve the browser's stable URL from there.
    const lazyChunkAliases = new Map<string, string>();
    const stripPublicPathPrefix = (reqPath: string): string => {
      const prefix = mountPaths.find((mount) => pathHasPrefix(reqPath, mount));
      return prefix ? removePathPrefix(reqPath, prefix) : reqPath;
    };
    const rewriteRequestPath = (reqPath: string): string => {
      // Aliases are keyed by the output-relative chunk path, i.e. after the
      // public-path prefix is removed.
      const distPath = stripPublicPathPrefix(reqPath);
      const alias = lazyChunkAliases.get(distPath.replace(/^\/+/, ""));
      return alias ? `/${alias}` : distPath;
    };

    // HMR WebSocket route must be registered before "/*" so it is not handled by serveStatic
    app.get(
      HMR_PATH,
      (c, next) => {
        if (
          c.req.header("upgrade")?.toLowerCase() === "websocket" &&
          !isHmrOriginAllowed(c.req.header("origin"), c.req.header("host"), {
            hostname: serveOptsBase.hostname,
            secure: Boolean(serveOptsBase.serverOptions),
            allowedHmrOrigins:
              bundleOptions.config.devServer?.allowedHmrOrigins,
          })
        ) {
          return c.body(null, 403);
        }
        return next();
      },
      upgradeWebSocket((_c) => ({
        onOpen(_ev, ws) {
          hotReloader.registerClient(ws);
        },
        onMessage(ev, ws) {
          try {
            const data =
              typeof ev.data === "string" ? ev.data : ev.data.toString();
            hotReloader.handleClientMessage(ws, data);
          } catch (err) {
            console.error("HMR message error", err);
          }
        },
        onClose(_ev, ws) {
          hotReloader.unregisterClient(ws);
        },
        onError(err) {
          console.error("HMR WebSocket error", err);
        },
      })),
    );

    const proxyRules = bundleOptions.config?.devServer?.proxy;
    if (proxyRules && proxyRules.length > 0) {
      app.use("*", createHttpProxyMiddleware(proxyRules));
    }

    if (bundleOptions.config?.devServer?.lazyDynamicImports) {
      // Requesting the manifest chunk of a lazily compiled dynamic import is what
      // activates it, so rebuild the owning entrypoints before serveStatic reads it.
      app.use("/*", async (c, next) => {
        if (
          (c.req.method === "GET" || c.req.method === "HEAD") &&
          c.req.path.includes("lazy-compilation-")
        ) {
          const chunkPath = decodeURIComponent(
            stripPublicPathPrefix(c.req.path),
          ).replace(/^\/+/, "");
          try {
            if (await hotReloader.activateLazyChunk(chunkPath)) {
              // The activated manifest has different content, so a content-hashed
              // chunk filename puts it under a new name while the browser keeps
              // requesting the URL baked into the entry. Serve the newest file
              // with the same stem for that URL.
              const current = await latestChunkWithSameStem(
                distRoot,
                chunkPath,
              );
              if (current && current !== chunkPath) {
                lazyChunkAliases.set(chunkPath, current);
              }
            }
          } catch (err) {
            console.error(err);
          }
        }
        await next();
      });
    }

    // GET handles HEAD automatically in Hono; serveStatic serves both
    app.get(
      "/*",
      serveDevFile(
        { root: distRoot, rewriteRequestPath },
        bundleOptions.config?.devServer,
      ),
    );

    // Framework integrations keep their own routing unless they explicitly opt in.
    if (serverOptions?.historyApiFallback === true) {
      const serveIndex = serveDevFile({ root: distRoot, path: "index.html" });
      app.get("/*", (c, next) => {
        let pathname: string;
        try {
          pathname = decodeURIComponent(c.req.path);
        } catch {
          return next();
        }
        if (
          pathname === HMR_PATH ||
          path.posix.basename(pathname).includes(".")
        ) {
          return next();
        }

        // Both the SPA shell and the miss response depend on Accept.
        c.header("Vary", "Accept", { append: true });
        const acceptedTypes = parseAccept(
          (c.req.header("accept") || "*/*").toLowerCase(),
        );
        const htmlAccept =
          acceptedTypes.find(({ type }) => type === "text/html") ??
          acceptedTypes.find(({ type }) => type === "text/*") ??
          acceptedTypes.find(({ type }) => type === "*/*");
        if (!htmlAccept?.q || acceptedTypes[0]?.type === "application/json") {
          return next();
        }

        return serveIndex(c, next);
      });
    }

    app.all("*", (c) => {
      if (c.req.method === "GET" || c.req.method === "HEAD") {
        return c.notFound();
      }
      return c.body(null, 405, { Allow: "GET, HEAD" });
    });

    server = honoServe({
      ...serveOptsBase,
      fetch: app.fetch,
    });
    injectWebSocket(server);
    const httpServer = server;

    if (!httpServer.listening) {
      let retried = false;
      await new Promise<void>((resolve, reject) => {
        const onListening = () => {
          httpServer.off("error", onError);
          resolve();
        };
        const onError = (error: NodeJS.ErrnoException) => {
          // The port probe precedes the initial build. If another process took
          // that port meanwhile, let the OS choose and bind a new one atomically.
          if (!retried && error.code === "EADDRINUSE") {
            retried = true;
            httpServer.once("error", onError);
            httpServer.listen(0, serveOptsBase.hostname);
            return;
          }
          httpServer.off("listening", onListening);
          reject(error);
        };

        httpServer.once("listening", onListening);
        httpServer.once("error", onError);
      });
      if (retried) {
        const address = httpServer.address();
        if (!address || typeof address === "string") {
          throw new Error("Expected a TCP listener address");
        }
        console.warn(
          `Port ${serveOptsBase.port} is in use, using available port ${address.port} instead.`,
        );
        serveOptsBase.port = address.port;
        handle.port = address.port;
      }
    }

    if (onFatalError) {
      httpServer.on("error", onFatalError);
      httpServer.once("close", () => {
        if (!closePromise)
          onFatalError(new Error("Development listener closed unexpectedly"));
      });
    }
    await serverOptions?.onReady?.({
      port: serveOptsBase.port,
      hostname: serveOptsBase.hostname,
      clientPaths: hotReloader.getClientPaths(),
    });

    if (serverOptions?.logServerInfo !== false) {
      const scheme = serveOptsBase.serverOptions ? "https" : "http";
      const displayHost =
        serveOptsBase.hostname === "0.0.0.0"
          ? "localhost"
          : serveOptsBase.hostname;
      printServerInfo(scheme, displayHost, serveOptsBase.port);
    }

    if (serverOptions?.handleSignals !== false) {
      process.on("SIGINT", onSignal);
      process.on("SIGTERM", onSignal);
      process.on("rejectionHandled", rejectionHandled);
      process.on("uncaughtException", exception);
      process.on("unhandledRejection", exception);
    }
    return handle;
  } catch (error) {
    try {
      await handle.close();
    } catch (closeError) {
      throw new AggregateError(
        [error, closeError],
        "Failed to start and close the dev server",
      );
    }
    throw error;
  }
}
