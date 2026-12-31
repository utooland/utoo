import * as comlink from "comlink";
import { SWMessageType, WorkerMessageType } from "../message";

declare const self: ServiceWorkerGlobalScope;

const HANDSHAKE_TIMEOUT = 10000; // 10 seconds
const RECOVERY_TIMEOUT = 1000;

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

// Activation runs once per registration. A restart loses all ports without
// another activation, so discover the live hosts once on the first event.
let cold = true;
let recovering: Set<() => void> | undefined;
const newDocuments = new Set<string>();

async function recoverHosts() {
  cold = false;
  const listeners = new Set<() => void>();
  recovering = listeners;
  setTimeout(() => {
    recovering = undefined;
    newDocuments.clear();
    for (const notify of listeners) notify();
  }, RECOVERY_TIMEOUT);
  for (const client of await self.clients.matchAll()) {
    if (!hosts.has(client.id)) {
      client.postMessage({ [SWMessageType.Reconnect]: true });
    }
  }
}

function waitForHost(matches: () => boolean): Promise<void> {
  return new Promise((resolve) => {
    function check() {
      if (!recovering || matches()) {
        recovering?.delete(check);
        resolve();
      }
    }
    recovering?.add(check);
    check();
  });
}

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
    if (!live.has(id)) {
      ownerOf(id)?.host.postMessage({
        [SWMessageType.PreviewClient]: id,
        removed: true,
      });
      owners.delete(id);
    }
  }
}

function connect(
  host: Client,
  data: { scope?: string; targetDirToCwd?: string; clients?: string[] },
) {
  // Older hosts only supplied these values in the registration URL.
  const params = new URLSearchParams(self.location.search);
  const scope = data.scope ?? params.get("scope");
  if (scope === null) return;
  const targetDirToCwd =
    data.scope === undefined
      ? (params.get("targetDirToCwd") ?? undefined)
      : data.targetDirToCwd;
  if (Array.isArray(data.clients)) {
    for (const id of data.clients) {
      if (typeof id === "string" && !owners.has(id)) owners.set(id, host.id);
    }
  }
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
    // The host remembers frame ownership across worker restarts. No file
    // data, project configuration or ports are written to browser storage.
    preview.host.postMessage({
      [SWMessageType.PreviewClient]: event.resultingClientId,
    });
  }
  return readFileFromProject(preview, path);
}

function unavailable() {
  return new Response("Preview has no matching host", { status: 503 });
}

function handleFetch(event: FetchEvent) {
  const url = new URL(event.request.url);
  if (url.origin !== self.location.origin) return;
  if (cold) event.waitUntil(recoverHosts());
  if (
    recovering &&
    event.request.destination === "document" &&
    event.resultingClientId
  ) {
    // A brand new document has no previous preview to restore. Its normal
    // startup scripts must be able to load before it can install a preview.
    newDocuments.add(event.resultingClientId);
  }
  if (
    recovering &&
    !newDocuments.has(event.clientId) &&
    !ownerOf(event.clientId) &&
    !pendingFrames.has(event.clientId) &&
    (event.clientId ||
      event.request.destination === "iframe" ||
      (event.request.destination === "document" &&
        resolveScopedProjectPath(
          url.pathname,
          new URLSearchParams(self.location.search).get("scope") ?? "/",
        ) !== null))
  ) {
    // Multiple hosts can answer in any order. Never use a sibling's port for
    // the first request while its actual owner is still reconnecting.
    const ready = () =>
      event.clientId
        ? Boolean(ownerOf(event.clientId))
        : [...hosts.values()].some(
            (host) =>
              resolveScopedProjectPath(url.pathname, host.scope) !== null,
          );
    event.respondWith(
      waitForHost(ready).then(
        () => route(event, url.pathname) ?? fetch(event.request),
      ),
    );
    return;
  }
  const response = route(event, url.pathname);
  if (response) event.respondWith(response);
}

function route(
  event: FetchEvent,
  pathname: string,
): Response | Promise<Response> | undefined {
  const pathFor = (preview: Preview) =>
    resolveScopedProjectPath(pathname, preview.scope, preview.targetDirToCwd);
  const known = ownerOf(event.clientId);
  if (known) {
    const path = pathFor(known);
    return path === null ? undefined : serve(event, known, path);
  }

  const pending = pendingFrames.get(event.clientId);
  if (pending) {
    // The reload can arrive before the parent's message.
    return pending.ready.then((owner) => {
      const path = owner && pathFor(owner);
      return owner && path ? serve(event, owner, path) : unavailable();
    });
  }
  let match: Preview | undefined;
  for (const preview of hosts.values()) {
    if (pathFor(preview) === null) continue;
    // A surviving frame from a disposed host cannot be reclaimed after a
    // restart. Only an initial navigation without a client ID can fall back
    // to the single matching preview.
    if (event.clientId) return unavailable();
    if (
      (hosts.size > 1 || recovering) &&
      event.request.destination === "iframe" &&
      event.resultingClientId &&
      event.request.referrer !== event.request.url
    ) {
      return bindFrame(event.resultingClientId);
    }
    if (match) {
      return new Response("Ambiguous preview host", { status: 409 });
    }
    match = preview;
  }
  return match && serve(event, match, pathFor(match)!);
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
    cold = false;
    event.waitUntil(self.clients.claim());
  });
  self.addEventListener("message", (event) => {
    const host = event.source;
    if (!host || !("id" in host)) return;
    const data = event.data;
    if (data?.[SWMessageType.HandShake] === true) {
      connect(host, data);
      for (const notify of recovering ?? []) notify();
    } else if (data?.[SWMessageType.Disconnect] === true) {
      disconnect(host.id);
    } else if (typeof data?.[SWMessageType.BindPreview] === "string") {
      const pending = pendingFrames.get(data[SWMessageType.BindPreview]);
      if (pending) {
        event.waitUntil(
          waitForHost(() => Boolean(ownerOf(host.id))).then(() =>
            pending.bind(ownerOf(host.id)),
          ),
        );
      }
    } else if (data?.[SWMessageType.HeartbeatPing] === true) {
      if (cold) event.waitUntil(recoverHosts());
      host.postMessage({ [SWMessageType.HeartbeatPong]: true });
      if (hosts.size > 1 || owners.size > 32) event.waitUntil(pruneClients());
    }
  });
  self.addEventListener("fetch", handleFetch);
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
