import { SWMessageType } from "../message";
import { Project } from "../project/Project";

declare const self: ServiceWorkerGlobalScope;

const HANDSHAKE_TIMEOUT = 10000; // 10 seconds
const HANDSHAKE_WARNING_INTERVAL = 3000; // 3 seconds

const MIME_BY_EXTENSION: Record<string, string> = {
  ".avif": "image/avif",
  ".cjs": "application/javascript",
  ".css": "text/css",
  ".gif": "image/gif",
  ".htm": "text/html",
  ".html": "text/html",
  ".ico": "image/x-icon",
  ".jpeg": "image/jpeg",
  ".jpg": "image/jpeg",
  ".js": "application/javascript",
  ".json": "application/json",
  ".map": "application/json",
  ".mjs": "application/javascript",
  ".otf": "font/otf",
  ".png": "image/png",
  ".svg": "image/svg+xml",
  ".ttf": "font/ttf",
  ".txt": "text/plain; charset=utf-8",
  ".wasm": "application/wasm",
  ".webp": "image/webp",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".xml": "application/xml",
};

export function resolveMimeType(projectPath: string): string {
  const cleanPath = projectPath.split("?", 1)[0].split("#", 1)[0];
  const lastSlash = cleanPath.lastIndexOf("/");
  const fileName =
    lastSlash === -1 ? cleanPath : cleanPath.slice(lastSlash + 1);
  const dotIndex = fileName.lastIndexOf(".");
  if (dotIndex === -1) {
    return "application/octet-stream";
  }
  const ext = fileName.slice(dotIndex).toLowerCase();
  return MIME_BY_EXTENSION[ext] ?? "application/octet-stream";
}

export function resolveScopedProjectPath(
  pathname: string,
  scope: string,
  targetDirToCwd?: string | null,
): string | null {
  const normalizedScope =
    !scope || scope === "/" ? "/" : scope.replace(/\/+$/, "");

  let subPath: string;
  if (normalizedScope === "/") {
    subPath = pathname.startsWith("/") ? pathname : `/${pathname}`;
  } else if (pathname === normalizedScope) {
    subPath = "/index.html";
  } else if (pathname.startsWith(`${normalizedScope}/`)) {
    subPath = pathname.slice(normalizedScope.length);
  } else {
    return null;
  }

  if (subPath === "/") {
    subPath = "/index.html";
  }

  const baseDir = (targetDirToCwd ?? ".").replace(/\/+$/, "") || ".";
  return `${baseDir}${subPath}`;
}

let _resolve: () => void;
let _handshakeCompleted = false;
let _promise: Promise<void> = new Promise((resolve) => {
  _resolve = () => {
    _handshakeCompleted = true;
    resolve();
  };
});

let _projectEndpoint: ReturnType<typeof Project.fork>;

const isServiceWorkerRuntime =
  typeof self !== "undefined" &&
  typeof (self as Partial<ServiceWorkerGlobalScope>).skipWaiting ===
    "function" &&
  typeof self.location?.search === "string";

const params = isServiceWorkerRuntime
  ? new URLSearchParams(self.location.search)
  : null;
const _serviceWorkerScope = params?.get("scope") ?? null;
const _targetDirToCwd = params?.get("targetDirToCwd") ?? null;

if (isServiceWorkerRuntime && typeof self.addEventListener === "function") {
  self.addEventListener("install", (event: ExtendableEvent) => {
    event.waitUntil(self.skipWaiting());
  });

  self.addEventListener("activate", (event: ExtendableEvent) => {
    event.waitUntil(self.clients.claim());
  });

  self.addEventListener("message", (event: ExtendableMessageEvent) => {
    if (event.data && event.data[SWMessageType.HandShake] === true) {
      console.log("[ServiceWorker] Handshake message received");
      _projectEndpoint = Project.fork(
        new MessageChannel(),
        event.source as Client,
      );
      _resolve();
      console.log("[ServiceWorker] Handshake completed, ProjectEndpoint ready");
    } else if (event.data && event.data[SWMessageType.HeartbeatPing] === true) {
      (event.source as Client).postMessage({
        [SWMessageType.HeartbeatPong]: true,
      });
    }
  });

  self.addEventListener("fetch", (event: FetchEvent) => {
    if (typeof _serviceWorkerScope !== "string") {
      return;
    }
    const url = new URL(event.request.url);
    const relativePathToCwd = resolveScopedProjectPath(
      url.pathname,
      _serviceWorkerScope,
      _targetDirToCwd,
    );
    if (relativePathToCwd === null) {
      return;
    }

    event.respondWith(
      (async () => {
        try {
          await waitForHandshake(event.request.url);
        } catch (e) {
          console.error((e as Error).message);
          return new Response((e as Error).message, {
            status: 503,
            statusText: "Service Unavailable",
          });
        }
        return readFileFromProject(relativePathToCwd);
      })(),
    );
  });
}

async function waitForHandshake(requestUrl: string): Promise<void> {
  if (_handshakeCompleted) return;

  const startTime = Date.now();
  const warningTimer = setInterval(() => {
    const elapsed = Date.now() - startTime;
    console.warn(
      `[ServiceWorker] Still waiting for handshake... (${elapsed}ms elapsed, request: ${requestUrl})`,
    );
  }, HANDSHAKE_WARNING_INTERVAL);

  const timeoutPromise = new Promise<never>((_, reject) => {
    setTimeout(() => {
      reject(
        new Error(
          `[ServiceWorker] Handshake timeout after ${HANDSHAKE_TIMEOUT}ms. ` +
            `Make sure the main thread calls installServiceWorker() and sends the handshake message. ` +
            `Request: ${requestUrl}`,
        ),
      );
    }, HANDSHAKE_TIMEOUT);
  });

  try {
    await Promise.race([_promise, timeoutPromise]);
  } finally {
    clearInterval(warningTimer);
  }
}

export function buildProjectResponseHeaders(
  mimeType: string,
): Record<string, string> {
  return {
    "Cache-Control": "no-store",
    "Content-Type": mimeType,
    ...(mimeType === "text/html"
      ? { "Cross-Origin-Embedder-Policy": "credentialless" }
      : {}),
  };
}

async function readFileFromProject(projectPath: string): Promise<Response> {
  try {
    const content = await _projectEndpoint.readFile(projectPath);
    const mimeType = resolveMimeType(projectPath);

    return new Response(content, {
      headers: buildProjectResponseHeaders(mimeType),
    });
  } catch {
    console.error(`File ${projectPath} not found`);
    return new Response("Not Found", { status: 404 });
  }
}
