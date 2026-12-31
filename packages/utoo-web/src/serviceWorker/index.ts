import * as comlink from "comlink";
import { SWMessageType, WorkerMessageType } from "../message";

declare const self: ServiceWorkerGlobalScope;

const HANDSHAKE_TIMEOUT = 10000; // 10 seconds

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

interface Preview {
  host: Client;
  scope: string;
  targetDirToCwd?: string;
  endpoint: comlink.Remote<{
    readFile(path: string): Promise<Uint8Array<ArrayBuffer>>;
    readLazyChunk(path: string): Promise<Uint8Array<ArrayBuffer>>;
  }>;
}

const hosts = new Map<string, Preview>();
const owners = new Map<string, string>();
const pendingFrames = new Map<
  string,
  { ready: Promise<Preview | undefined>; bind: (owner?: Preview) => void }
>();

function disconnect(id: string) {
  const preview = hosts.get(id);
  if (!preview) return;
  preview.endpoint[comlink.releaseProxy]();
  hosts.delete(id);
  // Keep the IDs until the documents disappear. A disposed tab and its old
  // frames must never fall back to another tab's only remaining preview.
  owners.set(id, id);
}

async function pruneClients() {
  const hostIds = [...hosts.keys()];
  const childIds = [...owners.keys()];
  const clients = await self.clients.matchAll({ type: "all" });
  const live = new Set(clients.map((client) => client.id));
  for (const id of hostIds) {
    if (!live.has(id)) {
      disconnect(id);
      owners.delete(id);
    }
  }
  for (const id of childIds) {
    if (!live.has(id)) owners.delete(id);
  }
}

function connect(
  host: Client,
  data: { scope?: string; targetDirToCwd?: string },
) {
  // Older hosts only supplied these values in the registration URL.
  const params = new URLSearchParams(self.location.search);
  const scope = data.scope ?? params.get("scope");
  if (scope === null) return;
  const targetDirToCwd =
    data.scope === undefined
      ? (params.get("targetDirToCwd") ?? undefined)
      : data.targetDirToCwd;
  const current = hosts.get(host.id);
  if (current) {
    current.scope = scope;
    current.targetDirToCwd = targetDirToCwd;
    return;
  }
  const { port1, port2 } = new MessageChannel();
  host.postMessage(WorkerMessageType.RequestFork, [port2]);
  hosts.set(host.id, {
    host,
    scope,
    targetDirToCwd,
    endpoint: comlink.wrap(port1),
  });
}

function ownerOf(id: string): Preview | undefined {
  return hosts.get(id) ?? hosts.get(owners.get(id) ?? "");
}

function bindFrame(id: string): Response {
  // A new iframe navigation has no clientId, even when both parents have the
  // same referrer. Ask the parent controller to identify its client, then
  // reload the original URL. The reload carries this temporary document's ID.
  // Single-host previews and normal asset requests never need this step.
  let resolve!: (owner?: Preview) => void;
  const ready = new Promise<Preview | undefined>((done) => {
    resolve = done;
  });
  const timer = setTimeout(() => bind(), HANDSHAKE_TIMEOUT);
  function bind(owner?: Preview) {
    clearTimeout(timer);
    pendingFrames.delete(id);
    if (owner) owners.set(id, owner.host.id);
    resolve(owner);
  }
  pendingFrames.set(id, { ready, bind });
  const script = `parent.navigator.serviceWorker.controller.postMessage({
    [${SWMessageType.BindPreview}]: ${JSON.stringify(id)}
  }); location.reload();`;
  return new Response(`<!doctype html><script>${script}</script>`, {
    headers: buildProjectResponseHeaders("text/html"),
  });
}

function serve(event: FetchEvent, preview: Preview, path: string) {
  if (event.resultingClientId) {
    owners.set(event.resultingClientId, preview.host.id);
  }
  return readFileFromProject(preview, path);
}

function unavailable() {
  return new Response("Preview has no matching host", { status: 503 });
}

function route(event: FetchEvent) {
  const url = new URL(event.request.url);
  if (url.origin !== self.location.origin) return;
  const pathFor = (preview: Preview) =>
    resolveScopedProjectPath(
      url.pathname,
      preview.scope,
      preview.targetDirToCwd,
    );
  const known = ownerOf(event.clientId);
  if (known) {
    const path = pathFor(known);
    if (path !== null) event.respondWith(serve(event, known, path));
    return;
  }

  const pending = pendingFrames.get(event.clientId);
  if (pending) {
    // The reload can arrive before the parent's message.
    event.respondWith(
      pending.ready.then((owner) => {
        const path = owner && pathFor(owner);
        return owner && path ? serve(event, owner, path) : unavailable();
      }),
    );
    return;
  }
  let match: Preview | undefined;
  for (const preview of hosts.values()) {
    if (pathFor(preview) === null) continue;
    if (owners.has(event.clientId)) {
      event.respondWith(unavailable());
      return;
    }
    if (
      hosts.size > 1 &&
      event.request.destination === "iframe" &&
      !event.clientId &&
      event.resultingClientId &&
      event.request.referrer !== event.request.url
    ) {
      event.respondWith(bindFrame(event.resultingClientId));
      return;
    }
    if (match) {
      event.respondWith(
        new Response("Ambiguous preview host", { status: 409 }),
      );
      return;
    }
    match = preview;
  }
  if (match) event.respondWith(serve(event, match, pathFor(match)!));
}

if (
  typeof self !== "undefined" &&
  typeof self.skipWaiting === "function" &&
  typeof self.addEventListener === "function"
) {
  self.addEventListener("install", (event) => {
    event.waitUntil(self.skipWaiting());
  });
  self.addEventListener("activate", (event) => {
    event.waitUntil(self.clients.claim());
  });
  self.addEventListener("message", (event) => {
    const host = event.source;
    if (!host || !("id" in host)) return;
    const data = event.data;
    if (data?.[SWMessageType.HandShake] === true) {
      connect(host, data);
    } else if (data?.[SWMessageType.Disconnect] === true) {
      disconnect(host.id);
    } else if (typeof data?.[SWMessageType.BindPreview] === "string") {
      pendingFrames
        .get(data[SWMessageType.BindPreview])
        ?.bind(ownerOf(host.id));
    } else if (data?.[SWMessageType.HeartbeatPing] === true) {
      host.postMessage({ [SWMessageType.HeartbeatPong]: true });
      if (hosts.size > 1 || owners.size > 32) event.waitUntil(pruneClients());
    }
  });
  self.addEventListener("fetch", route);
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

async function readFileFromProject(
  preview: Preview,
  projectPath: string,
): Promise<Response> {
  try {
    const content =
      projectPath.endsWith(".js") && projectPath.includes("lazy-compilation-")
        ? await preview.endpoint.readLazyChunk(projectPath)
        : await preview.endpoint.readFile(projectPath);
    const mimeType = resolveMimeType(projectPath);

    return new Response(content, {
      headers: buildProjectResponseHeaders(mimeType),
    });
  } catch {
    console.error(`File ${projectPath} not found`);
    return new Response("Not Found", { status: 404 });
  }
}
