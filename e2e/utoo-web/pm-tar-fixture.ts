import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import { createRequire } from "node:module";
import path from "node:path";
import zlib from "node:zlib";

export interface TarEntryInput {
  path: string;
  content?: string | Uint8Array | Buffer;
  type?: "file" | "dir" | "symlink" | "hardlink";
  mode?: number;
  linkname?: string;
  rawPath?: boolean;
  longNameFormat?: "pax" | "gnu";
}

export interface CreateTarOptions {
  prefix?: string;
  mtime?: number;
  paxGlobalHeader?: Record<string, string> | null;
}

export type ServerFaultMode =
  | "healthy"
  | "corrupt-gzip"
  | "corrupt-gzip-crc"
  | "corrupt-tar"
  | "truncated-gzip"
  | "truncated-gzip-trailer"
  | "truncated-tar-body"
  | "wrong-integrity"
  | "http-404"
  | "http-503"
  | "stall"
  | { kind: "fail-n-503"; failCount: number }
  | { kind: "redirect-302" };

const MIME_TYPES: Record<string, string> = {
  ".cjs": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".svg": "image/svg+xml",
  ".wasm": "application/wasm",
};

function writeOctal(
  header: Buffer,
  offset: number,
  length: number,
  value: number,
) {
  const octal = Math.max(0, value).toString(8);
  const padded = octal.padStart(length - 1, "0");
  if (padded.length > length - 1) {
    throw new Error(
      `Value ${value} does not fit in octal field of length ${length}`,
    );
  }
  header.write(padded, offset, length - 1, "ascii");
  header[offset + length - 1] = 0;
}

function writeString(
  header: Buffer,
  offset: number,
  length: number,
  value: string,
) {
  const buf = Buffer.from(value, "utf8");
  if (buf.length > length) {
    throw new Error(`String "${value}" exceeds ustar field length ${length}`);
  }
  buf.copy(header, offset);
}

function formatPaxRecord(key: string, value: string): Buffer {
  const body = ` ${key}=${value}\n`;
  let len = Buffer.byteLength(body, "utf8") + 1;
  while (true) {
    const candidate = `${len}${body}`;
    const byteLen = Buffer.byteLength(candidate, "utf8");
    if (byteLen === len) {
      return Buffer.from(candidate, "utf8");
    }
    len = byteLen;
  }
}

function createUstarHeader({
  name,
  size,
  typeflag,
  mode,
  mtime = 1700000000,
  linkname = "",
}: {
  name: string;
  size: number;
  typeflag: string;
  mode: number;
  mtime?: number;
  linkname?: string;
}): Buffer {
  const header = Buffer.alloc(512, 0);
  writeString(header, 0, 100, name);
  writeOctal(header, 100, 8, mode);
  writeOctal(header, 108, 8, 0);
  writeOctal(header, 116, 8, 0);
  writeOctal(header, 124, 12, size);
  writeOctal(header, 136, 12, mtime);
  header.fill(0x20, 148, 156);
  header[156] = typeflag.charCodeAt(0);
  if (linkname) {
    writeString(header, 157, 100, linkname);
  }
  header.write("ustar\0", 257, 6, "ascii");
  header.write("00", 263, 2, "ascii");
  writeString(header, 265, 32, "root");
  writeString(header, 297, 32, "root");

  let checksum = 0;
  for (let i = 0; i < 512; i += 1) {
    checksum += header[i];
  }
  header.write(checksum.toString(8).padStart(6, "0"), 148, 6, "ascii");
  header[154] = 0;
  header[155] = 0x20;
  return header;
}

function padTo512(buf: Buffer): Buffer {
  const rem = buf.length % 512;
  return rem === 0 ? buf : Buffer.concat([buf, Buffer.alloc(512 - rem, 0)]);
}

function normalizeEntryPath(rawPath: string): string {
  return String(rawPath)
    .replaceAll("\\", "/")
    .replace(/^(?:\.\/)+/, "")
    .replace(/^\/+/, "");
}

function needsExtendedName(fullPath: string): boolean {
  return (
    Buffer.byteLength(fullPath, "utf8") > 100 || /[^\x20-\x7e]/.test(fullPath)
  );
}

export function createTarBuffer(
  entries: TarEntryInput[],
  {
    prefix = "package/",
    mtime = 1700000000,
    paxGlobalHeader = null,
  }: CreateTarOptions = {},
): Buffer {
  const chunks: Buffer[] = [];
  let extIndex = 0;

  if (paxGlobalHeader) {
    const records = Object.entries(paxGlobalHeader).map(([k, v]) =>
      formatPaxRecord(k, String(v)),
    );
    const payload = Buffer.concat(records);
    chunks.push(
      createUstarHeader({
        name: "pax_global_header",
        size: payload.length,
        typeflag: "g",
        mode: 0o644,
        mtime,
      }),
    );
    chunks.push(padTo512(payload));
  }

  for (const entry of entries) {
    const type = entry.type ?? "file";
    let fullPath: string;
    if (entry.rawPath) {
      fullPath = entry.path;
    } else {
      const rel = normalizeEntryPath(entry.path);
      if (!rel) continue;
      fullPath = `${prefix}${rel}`;
      if (type === "dir" && !fullPath.endsWith("/")) {
        fullPath += "/";
      }
    }

    const content =
      type === "file"
        ? Buffer.isBuffer(entry.content)
          ? entry.content
          : entry.content instanceof Uint8Array
            ? Buffer.from(
                entry.content.buffer,
                entry.content.byteOffset,
                entry.content.byteLength,
              )
            : Buffer.from(String(entry.content ?? ""), "utf8")
        : Buffer.alloc(0);

    const typeflag =
      type === "dir"
        ? "5"
        : type === "symlink"
          ? "2"
          : type === "hardlink"
            ? "1"
            : "0";
    const mode =
      entry.mode ?? (type === "dir" ? 0o755 : type === "symlink" ? 0o777 : 0o644);
    const linkname = entry.linkname ?? "";

    let headerName = fullPath;
    if (needsExtendedName(fullPath)) {
      extIndex += 1;
      const longNameFormat = entry.longNameFormat ?? "pax";
      if (longNameFormat === "gnu") {
        const gnuData = Buffer.from(`${fullPath}\0`, "utf8");
        chunks.push(
          createUstarHeader({
            name: "././@LongLink",
            size: gnuData.length,
            typeflag: "L",
            mode: 0o644,
            mtime,
          }),
        );
        chunks.push(padTo512(gnuData));
        headerName = Buffer.from(fullPath, "utf8")
          .subarray(0, 99)
          .toString("utf8");
        if (/[^\x20-\x7e]/.test(headerName)) {
          headerName = `gnu-entry-${extIndex}`;
        }
      } else {
        const paxData = formatPaxRecord("path", fullPath);
        chunks.push(
          createUstarHeader({
            name: `PaxHeader/entry-${extIndex}`,
            size: paxData.length,
            typeflag: "x",
            mode: 0o644,
            mtime,
          }),
        );
        chunks.push(padTo512(paxData));
        headerName =
          type === "dir" ? `pax-entry-${extIndex}/` : `pax-entry-${extIndex}`;
      }
    }

    chunks.push(
      createUstarHeader({
        name: headerName,
        size: content.length,
        typeflag,
        mode,
        mtime,
        linkname,
      }),
    );

    if (content.length > 0) {
      chunks.push(padTo512(content));
    }
  }

  chunks.push(Buffer.alloc(1024, 0));
  return Buffer.concat(chunks);
}

export function createTgzBuffer(
  entries: TarEntryInput[],
  options?: CreateTarOptions,
): Buffer {
  return zlib.gzipSync(createTarBuffer(entries, options), { level: 6 });
}

export function createEmptyTgzBuffer(): Buffer {
  return zlib.gzipSync(Buffer.alloc(1024, 0), { level: 6 });
}

export function computeIntegrity(buf: Buffer): string {
  return `sha512-${crypto.createHash("sha512").update(buf).digest("base64")}`;
}

export function computeSha1Hex(buf: Buffer): string {
  return crypto.createHash("sha1").update(buf).digest("hex");
}

export function sha256Hex(buf: Buffer): string {
  return crypto.createHash("sha256").update(buf).digest("hex");
}

export function makeCorruptGzip(): Buffer {
  return Buffer.from("not-a-valid-gzip-payload-33-bytes");
}

export function makeCorruptTarTgz(): Buffer {
  return zlib.gzipSync(Buffer.from("not-a-valid-tar-header-26b"));
}

export function makeTruncatedGzip(validTgz: Buffer): Buffer {
  return Buffer.from(
    validTgz.subarray(0, Math.max(24, Math.floor(validTgz.length / 2))),
  );
}

export function makeCorruptGzipCrc(validTgz: Buffer): Buffer {
  const copy = Buffer.from(validTgz);
  if (copy.length >= 8) {
    copy[copy.length - 8] ^= 0xff;
  }
  return copy;
}

export function makeTruncatedGzipTrailer(validTgz: Buffer): Buffer {
  return Buffer.from(validTgz.subarray(0, Math.max(1, validTgz.length - 4)));
}

export function makeTruncatedTarBodyTgz(): Buffer {
  const header = createUstarHeader({
    name: "package/index.js",
    size: 10240,
    typeflag: "0",
    mode: 0o644,
  });
  const partialBody = Buffer.alloc(200, 0x61);
  return zlib.gzipSync(Buffer.concat([header, partialBody]), { level: 6 });
}

export function makeDeterministicBytes(size: number, seed = 1): Buffer {
  const out = Buffer.allocUnsafe(size);
  let state = seed >>> 0 || 1;
  for (let i = 0; i < size; i += 1) {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    out[i] = state & 0xff;
  }
  return out;
}

export const PACK_SHARED_SHIM = `
export function compatOptionsFromWebpack(options) {
  return options;
}

export function renderStyledStringToErrorAnsi(str) {
  if (!str || typeof str !== 'object') return String(str ?? '');
  if (str.type === 'text' || str.type === 'code' || str.type === 'strong') return String(str.value ?? '');
  if (Array.isArray(str.value)) return str.value.map(renderStyledStringToErrorAnsi).join('');
  return '';
}

export function decodeMagicIdentifier(identifier) {
  return String(identifier ?? '');
}

export function formatImportTraces(traces) {
  return Array.isArray(traces) && traces.length > 0 ? JSON.stringify(traces) : '';
}

export function formatIssue(issue) {
  if (!issue || typeof issue !== 'object') return String(issue ?? '');
  const title = issue.title ? renderStyledStringToErrorAnsi(issue.title) : '';
  const desc = issue.description ? renderStyledStringToErrorAnsi(issue.description) : '';
  const loc = issue.filePath ? issue.filePath + ': ' : '';
  return (loc + (title || desc || 'Compilation issue')).trim();
}

export class ModuleBuildError extends Error {
  constructor(message) {
    super(message);
    this.name = 'ModuleBuildError';
  }
}

export function getIssueKey(issue) {
  return JSON.stringify([issue?.severity, issue?.filePath, issue?.title, issue?.description]);
}

export function isWellKnownError(issue) {
  return Boolean(issue && issue.severity === 'error');
}

export function processIssues(map, key, result, throwIssue) {
  const issues = Array.isArray(result?.issues) ? result.issues : [];
  map?.set?.(key, issues);
  if (throwIssue) handleIssues(issues);
}

export function handleIssues(issues, throwErrors = true) {
  if (!Array.isArray(issues)) return;
  const fatal = issues.filter((issue) => issue && (issue.severity === 'fatal' || issue.severity === 'error' || issue.severity === 'bug'));
  if (fatal.length > 0) {
    const messages = fatal.map((issue) => formatIssue(issue));
    if (!throwErrors) {
      for (const msg of messages) console.error(msg);
      return;
    }
    throw new Error('Build issues: ' + messages.join('; '));
  }
}

export function serializeRuleCondition(condition) {
  if (!condition || typeof condition !== 'object') return condition;
  if (Array.isArray(condition.all)) return { all: condition.all.map(serializeRuleCondition) };
  if (Array.isArray(condition.any)) return { any: condition.any.map(serializeRuleCondition) };
  if (condition.not) return { not: serializeRuleCondition(condition.not) };
  const out = {};
  for (const [k, v] of Object.entries(condition)) {
    if (v instanceof RegExp) {
      out[k] = k === 'content'
        ? { source: v.source, flags: v.flags }
        : { type: 'regex', value: { source: v.source, flags: v.flags } };
    } else {
      out[k] = v;
    }
  }
  return out;
}

export function serializeModuleRules(rules, options) {
  if (!rules || typeof rules !== 'object') return rules;
  const out = {};
  for (const [glob, rule] of Object.entries(rules)) {
    if (rule && typeof rule === 'object' && !Array.isArray(rule)) {
      if (Array.isArray(rule.loaders) && options?.checkLoaderItem) {
        for (const item of rule.loaders) options.checkLoaderItem(item, glob);
      }
      out[glob] = rule.condition !== undefined
        ? { ...rule, condition: serializeRuleCondition(rule.condition) }
        : { ...rule };
    } else {
      out[glob] = rule;
    }
  }
  return out;
}

export function rustifyEnv(env) {
  return Object.fromEntries(Object.entries(env ?? {}).map(([k, v]) => [k, String(v ?? '')]));
}

export function proxyFromObject(obj) {
  return obj;
}

export function debounce(fn, ms = 0) {
  let timer;
  return (...args) => {
    clearTimeout(timer);
    timer = setTimeout(() => fn(...args), ms);
  };
}

export const HMR_ACTIONS_SENT_TO_BROWSER = {
  RELOAD: 'reload',
  BUILDING: 'building',
  BUILT: 'built',
  SYNC: 'sync',
  TURBOPACK_MESSAGE: 'turbopack-message',
  CLIENT_CHANGES: 'clientChanges',
  SERVER_ONLY_CHANGES: 'serverOnlyChanges',
  TURBOPACK_CONNECTED: 'turbopack-connected',
};
`;

const HARNESS_HTML = `<!doctype html>
<html>
  <head>
    <meta charset="utf-8" />
    <title>utoo-web pm robustness harness</title>
    <script type="importmap">
      {
        "imports": {
          "comlink": "/pkg/comlink.mjs",
          "@utoo/pack-shared": "/pkg/pack-shared-shim.mjs"
        }
      }
    </script>
  </head>
  <body>
    <script type="module">
      import { Project } from "/pkg/@utoo/web/esm/index.js";
      import workerInline from "/pkg/@utoo/web/esm/workerInline.js";
      import threadWorkerInline from "/pkg/@utoo/web/esm/threadWorkerInline.js";
      import loaderWorkerInline from "/pkg/@utoo/web/esm/loaderWorkerInline.js";
      window.__pmHarness = {
        Project,
        workerInline,
        threadWorkerInline,
        loaderWorkerInline,
        wasmUrl: new URL("/pkg/@utoo/web/esm/utoo/index_bg.wasm", location.origin).href,
      };
    </script>
  </body>
</html>
`;

function resolvePackageFile(
  rootDir: string,
  relPath: string,
): { filePath: string; redirectRel: string | null } | null {
  const safeRoot = path.resolve(rootDir);
  const rawTarget = path.resolve(safeRoot, relPath);
  if (rawTarget !== safeRoot && !rawTarget.startsWith(`${safeRoot}${path.sep}`)) {
    return null;
  }

  if (fs.existsSync(rawTarget) && fs.statSync(rawTarget).isFile()) {
    return { filePath: rawTarget, redirectRel: null };
  }
  if (!path.extname(rawTarget)) {
    const jsPath = `${rawTarget}.js`;
    if (fs.existsSync(jsPath) && fs.statSync(jsPath).isFile()) {
      return { filePath: jsPath, redirectRel: null };
    }
    const indexPath = path.join(rawTarget, "index.js");
    if (fs.existsSync(indexPath) && fs.statSync(indexPath).isFile()) {
      return {
        filePath: indexPath,
        redirectRel: path.posix.join(relPath.replaceAll("\\", "/"), "index.js"),
      };
    }
  } else if (fs.existsSync(rawTarget) && fs.statSync(rawTarget).isDirectory()) {
    const indexPath = path.join(rawTarget, "index.js");
    if (fs.existsSync(indexPath) && fs.statSync(indexPath).isFile()) {
      return {
        filePath: indexPath,
        redirectRel: path.posix.join(relPath.replaceAll("\\", "/"), "index.js"),
      };
    }
  }
  return null;
}

function sendHeaders(
  res: http.ServerResponse,
  status: number,
  contentType: string,
  extraHeaders: Record<string, string> = {},
) {
  res.writeHead(status, {
    "Content-Type": contentType,
    "Cross-Origin-Opener-Policy": "same-origin",
    "Cross-Origin-Embedder-Policy": "require-corp",
    "Cross-Origin-Resource-Policy": "same-origin",
    "Cache-Control": "no-store",
    ...extraHeaders,
  });
}

function sendGzip(res: http.ServerResponse, payload: Buffer) {
  sendHeaders(res, 200, "application/gzip", {
    "Content-Length": String(payload.length),
  });
  res.end(payload);
}

export interface PmTestServer {
  baseUrl: string;
  registerPackage: (
    key: string,
    opts: { urlPath?: string; tgz: Buffer; mode?: ServerFaultMode },
  ) => string;
  setMode: (key: string, mode: ServerFaultMode) => void;
  setPayload: (key: string, tgz: Buffer) => void;
  getRequestCount: (key: string) => number;
  getRedirectTargetCount: (key: string) => number;
  getTotalRequests: () => number;
  resetCounts: () => void;
  releaseStalled: () => void;
  close: () => Promise<void>;
}

interface PackageRecord {
  tgz: Buffer;
  mode: ServerFaultMode;
  urlPath: string;
  failStartCount: number;
}

export async function startLocalPmTestServer(
  webDir: string,
): Promise<PmTestServer> {
  const requireFromWeb = createRequire(path.join(webDir, "package.json"));
  const comlinkEsmPath = requireFromWeb.resolve("comlink/dist/esm/comlink.mjs");

  const packages = new Map<string, PackageRecord>();
  const pathToKey = new Map<string, string>();
  const counts = new Map<string, number>();
  const redirectTargetCounts = new Map<string, number>();
  let monotonicTotalRequests = 0;
  const stalledSockets = new Set<NonNullable<http.IncomingMessage["socket"]>>();

  const wrongIntegrityPayload = createTgzBuffer([
    {
      path: "package.json",
      content: JSON.stringify({ name: "wrong-integrity", version: "0.0.0" }),
    },
    { path: "index.js", content: 'module.exports = "WRONG_INTEGRITY";\n' },
  ]);
  const corruptGzipPayload = makeCorruptGzip();
  const corruptTarPayload = makeCorruptTarTgz();
  const truncatedTarBodyPayload = makeTruncatedTarBodyTgz();

  const server = http.createServer((req, res) => {
    const reqUrl = new URL(req.url || "/", "http://127.0.0.1");
    const pathname = reqUrl.pathname;

    if (pathname === "/harness.html" || pathname === "/") {
      sendHeaders(res, 200, MIME_TYPES[".html"]);
      res.end(HARNESS_HTML);
      return;
    }

    if (pathname === "/pkg/comlink.mjs") {
      sendHeaders(res, 200, MIME_TYPES[".mjs"]);
      res.end(fs.readFileSync(comlinkEsmPath));
      return;
    }

    if (pathname === "/pkg/pack-shared-shim.mjs") {
      sendHeaders(res, 200, MIME_TYPES[".mjs"]);
      res.end(PACK_SHARED_SHIM);
      return;
    }

    if (pathname.startsWith("/pkg/@utoo/web/")) {
      const rel = decodeURIComponent(pathname.slice("/pkg/@utoo/web/".length));
      const resolved = resolvePackageFile(webDir, rel);
      if (!resolved) {
        sendHeaders(res, 404, "text/plain; charset=utf-8");
        res.end(`Not found: ${rel}`);
        return;
      }
      if (resolved.redirectRel) {
        sendHeaders(res, 302, "text/plain; charset=utf-8", {
          Location: `/pkg/@utoo/web/${resolved.redirectRel}`,
        });
        res.end();
        return;
      }
      const ext = path.extname(resolved.filePath).toLowerCase();
      sendHeaders(res, 200, MIME_TYPES[ext] || "application/octet-stream");
      fs.createReadStream(resolved.filePath).pipe(res);
      return;
    }

    if (pathname.startsWith("/registry-target/")) {
      const key = decodeURIComponent(
        pathname.slice("/registry-target/".length),
      ).replace(/\.tgz$/, "");
      const entry = packages.get(key);
      if (!entry) {
        sendHeaders(res, 404, "text/plain; charset=utf-8");
        res.end(`Unknown redirect target: ${key}`);
        return;
      }
      redirectTargetCounts.set(key, (redirectTargetCounts.get(key) || 0) + 1);
      sendGzip(res, entry.tgz);
      return;
    }

    if (pathname.startsWith("/registry/")) {
      const decodedPath = decodeURIComponent(pathname);
      const key = pathToKey.get(pathname) || pathToKey.get(decodedPath);
      if (!key) {
        sendHeaders(res, 404, "text/plain; charset=utf-8");
        res.end(`Unknown tarball: ${pathname}`);
        return;
      }
      const nextCount = (counts.get(key) || 0) + 1;
      counts.set(key, nextCount);
      monotonicTotalRequests += 1;
      const entry = packages.get(key)!;
      const mode = entry.mode;

      if (mode === "stall") {
        if (req.socket) {
          stalledSockets.add(req.socket);
          req.socket.once("close", () => stalledSockets.delete(req.socket));
        }
        return;
      }
      if (typeof mode === "object" && mode.kind === "fail-n-503") {
        if (nextCount - entry.failStartCount <= mode.failCount) {
          sendHeaders(res, 503, "text/plain; charset=utf-8");
          res.end(`Simulated transient 503 for ${key}`);
          return;
        }
        sendGzip(res, entry.tgz);
        return;
      }
      if (typeof mode === "object" && mode.kind === "redirect-302") {
        sendHeaders(res, 302, "text/plain; charset=utf-8", {
          Location: `/registry-target/${encodeURIComponent(key)}.tgz`,
        });
        res.end();
        return;
      }
      if (mode === "http-404") {
        sendHeaders(res, 404, "text/plain; charset=utf-8");
        res.end(`Simulated 404 for ${key}`);
        return;
      }
      if (mode === "http-503") {
        sendHeaders(res, 503, "text/plain; charset=utf-8");
        res.end(`Simulated 503 for ${key}`);
        return;
      }
      if (mode === "corrupt-gzip") {
        sendGzip(res, corruptGzipPayload);
        return;
      }
      if (mode === "corrupt-gzip-crc") {
        sendGzip(res, makeCorruptGzipCrc(entry.tgz));
        return;
      }
      if (mode === "corrupt-tar") {
        sendGzip(res, corruptTarPayload);
        return;
      }
      if (mode === "truncated-gzip") {
        sendGzip(res, makeTruncatedGzip(entry.tgz));
        return;
      }
      if (mode === "truncated-gzip-trailer") {
        sendGzip(res, makeTruncatedGzipTrailer(entry.tgz));
        return;
      }
      if (mode === "truncated-tar-body") {
        sendGzip(res, truncatedTarBodyPayload);
        return;
      }
      if (mode === "wrong-integrity") {
        sendGzip(res, wrongIntegrityPayload);
        return;
      }
      sendGzip(res, entry.tgz);
      return;
    }

    sendHeaders(res, 404, "text/plain; charset=utf-8");
    res.end("Not found");
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });

  const addr = server.address();
  if (!addr || typeof addr === "string") {
    throw new Error("Expected TCP address");
  }
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  const releaseStalled = () => {
    for (const sock of stalledSockets) {
      sock.destroy();
    }
    stalledSockets.clear();
  };

  return {
    baseUrl,
    registerPackage(key, { urlPath, tgz, mode = "healthy" }) {
      const raw = urlPath || `/registry/${key}.tgz`;
      const normalized = raw.startsWith("/") ? raw : `/${raw}`;
      packages.set(key, {
        tgz,
        mode,
        urlPath: normalized,
        failStartCount: counts.get(key) || 0,
      });
      pathToKey.set(normalized, key);
      counts.set(key, counts.get(key) || 0);
      return `${baseUrl}${normalized}`;
    },
    setMode(key, mode) {
      const entry = packages.get(key);
      if (!entry) throw new Error(`Unknown package key: ${key}`);
      entry.mode = mode;
      entry.failStartCount = counts.get(key) || 0;
    },
    setPayload(key, tgz) {
      const entry = packages.get(key);
      if (!entry) throw new Error(`Unknown package key: ${key}`);
      entry.tgz = tgz;
    },
    getRequestCount(key) {
      return counts.get(key) || 0;
    },
    getRedirectTargetCount(key) {
      return redirectTargetCounts.get(key) || 0;
    },
    getTotalRequests() {
      return monotonicTotalRequests;
    },
    resetCounts() {
      for (const key of counts.keys()) counts.set(key, 0);
      for (const key of redirectTargetCounts.keys()) {
        redirectTargetCounts.set(key, 0);
      }
      for (const entry of packages.values()) entry.failStartCount = 0;
    },
    releaseStalled,
    close() {
      releaseStalled();
      return new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
