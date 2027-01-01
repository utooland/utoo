import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  chromium,
  expect,
  test,
  type BrowserContext,
  type Page,
} from "@playwright/test";
import {
  computeIntegrity,
  computeSha1Hex,
  createEmptyTgzBuffer,
  createTgzBuffer,
  makeCorruptGzip,
  makeDeterministicBytes,
  sha256Hex,
  startLocalPmTestServer,
  type PmTestServer,
} from "./pm-tar-fixture";

const WEB_DIR = path.resolve(process.cwd(), "packages/utoo-web");

interface PhaseTimings {
  launchMs: number;
  gotoMs: number;
  mountMs: number;
  installMs: number;
  opsMs: number;
  disposeMs: number;
  closeMs: number;
  totalMs: number;
  httpReqs: number;
  installCalls: number[];
}

interface CaseRecord {
  id: string;
  dimension: string;
  passed: boolean;
  timings: PhaseTimings;
  details: Record<string, unknown>;
  error: string | null;
}

const recordedCases: CaseRecord[] = [];
let server: PmTestServer;

function newTimings(): PhaseTimings {
  return {
    launchMs: 0,
    gotoMs: 0,
    mountMs: 0,
    installMs: 0,
    opsMs: 0,
    disposeMs: 0,
    closeMs: 0,
    totalMs: 0,
    httpReqs: 0,
    installCalls: [],
  };
}

function makeLockfile(packages: Record<string, unknown>): string {
  return JSON.stringify(
    {
      name: "edge-proj",
      version: "1.0.0",
      lockfileVersion: 3,
      requires: true,
      packages: {
        "": { name: "edge-proj", version: "1.0.0" },
        ...packages,
      },
    },
    null,
    2,
  );
}

function makeSimplePkgTgz(
  name: string,
  version: string,
  extraFiles: Array<{ path: string; content: string | Buffer }> = [],
  tarOptions?: Parameters<typeof createTgzBuffer>[1],
): Buffer {
  return createTgzBuffer(
    [
      {
        path: "package.json",
        content: JSON.stringify({ name, version, main: "index.js" }, null, 2),
      },
      ...extraFiles,
    ],
    tarOptions,
  );
}

function makeTempProfileDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), `utoo-pm-e2e-${prefix}-`));
}

async function withTimedBrowser<T>(
  profileDir: string,
  timings: PhaseTimings,
  fn: (
    page: Page,
    context: BrowserContext,
    attachErrorListener: (p: Page) => void,
  ) => Promise<T>,
): Promise<T> {
  const tLaunch = Date.now();
  const context = await chromium.launchPersistentContext(profileDir, {
    headless: true,
  });
  timings.launchMs += Date.now() - tLaunch;

  const pageErrors: string[] = [];
  const consoleErrors: string[] = [];
  const attachErrorListener = (p: Page) => {
    p.on("pageerror", (err) => pageErrors.push(err?.message || String(err)));
    p.on("console", (msg) => {
      if (msg.type() === "error") consoleErrors.push(msg.text());
    });
  };

  try {
    const page = context.pages()[0] ?? (await context.newPage());
    attachErrorListener(page);
    const tGoto = Date.now();
    await page.goto(`${server.baseUrl}/harness.html`, { waitUntil: "load" });
    await page.waitForFunction(() => Boolean((window as unknown as Record<string, unknown>).__pmHarness), null, {
      timeout: 15_000,
    });
    timings.gotoMs += Date.now() - tGoto;
    return await fn(page, context, attachErrorListener);
  } finally {
    const tClose = Date.now();
    await context.close();
    timings.closeMs += Date.now() - tClose;
    expect(pageErrors).toEqual([]);
  }
}

async function mountProject(
  page: Page,
  timings: PhaseTimings,
  cwd = "/edge-proj",
): Promise<void> {
  const mountMs = await page.evaluate(async (targetCwd) => {
    const w = window as unknown as {
      __pmHarness: {
        Project: new (opts: Record<string, string>) => {
          mount: () => Promise<void>;
        };
        workerInline: string;
        threadWorkerInline: string;
        loaderWorkerInline: string;
        wasmUrl: string;
      };
      __pmProject: unknown;
    };
    const h = w.__pmHarness;
    const t0 = performance.now();
    const project = new h.Project({
      cwd: targetCwd,
      workerUrl: h.workerInline,
      threadWorkerUrl: h.threadWorkerInline,
      loaderWorkerUrl: h.loaderWorkerInline,
      wasmUrl: h.wasmUrl,
    });
    await project.mount();
    w.__pmProject = project;
    return Math.round(performance.now() - t0);
  }, cwd);
  timings.mountMs += mountMs;
}

async function disposeProject(page: Page, timings: PhaseTimings): Promise<void> {
  const disposeMs = await page.evaluate(async () => {
    const w = window as unknown as {
      __pmProject?: { dispose: () => Promise<void> } | null;
    };
    if (!w.__pmProject) return 0;
    const t0 = performance.now();
    await w.__pmProject.dispose();
    w.__pmProject = null;
    return Math.round(performance.now() - t0);
  });
  timings.disposeMs += disposeMs;
}

async function runInstall(
  page: Page,
  timings: PhaseTimings,
  lockfile: string,
  options?: { maxConcurrentDownloads?: number; omit?: Array<"dev" | "optional"> },
  alreadyMounted = false,
  cwd = "/edge-proj",
): Promise<{ ok: boolean; error?: string; ms: number }> {
  if (!alreadyMounted) {
    await mountProject(page, timings, cwd);
  }
  const res = await page.evaluate(
    async ({ lock, opts }) => {
      const p = (
        window as unknown as {
          __pmProject: {
            install: (l: string, o?: unknown) => Promise<void>;
          };
        }
      ).__pmProject;
      const t0 = performance.now();
      try {
        await p.install(lock, opts);
        return { ok: true, ms: Math.round(performance.now() - t0) };
      } catch (err) {
        return {
          ok: false,
          error: (err as Error)?.message || String(err),
          ms: Math.round(performance.now() - t0),
        };
      }
    },
    { lock: lockfile, opts: options },
  );
  timings.installMs += res.ms;
  timings.installCalls.push(res.ms);
  return res;
}

async function timedOp<T>(timings: PhaseTimings, fn: () => Promise<T>): Promise<T> {
  const t0 = Date.now();
  try {
    return await fn();
  } finally {
    timings.opsMs += Date.now() - t0;
  }
}

async function readText(page: Page, filePath: string): Promise<string> {
  return await page.evaluate(async (p) => {
    const proj = (
      window as unknown as {
        __pmProject: { readFile: (f: string, enc: "utf8") => Promise<string> };
      }
    ).__pmProject;
    return await proj.readFile(p, "utf8");
  }, filePath);
}

async function readFileSha256(
  page: Page,
  filePath: string,
): Promise<{ length: number; sha256: string }> {
  return await page.evaluate(async (p) => {
    const proj = (
      window as unknown as {
        __pmProject: { readFile: (f: string) => Promise<Uint8Array> };
      }
    ).__pmProject;
    const raw = await proj.readFile(p);
    const bytes = raw instanceof Uint8Array ? raw : new Uint8Array(raw);
    const copy = new Uint8Array(bytes.byteLength);
    copy.set(bytes);
    const digest = await crypto.subtle.digest("SHA-256", copy.buffer);
    const hex = Array.from(new Uint8Array(digest))
      .map((b) => b.toString(16).padStart(2, "0"))
      .join("");
    return { length: bytes.byteLength, sha256: hex };
  }, filePath);
}

async function statPath(
  page: Page,
  targetPath: string,
): Promise<{ size: number; isFile: boolean; isDirectory: boolean }> {
  return await page.evaluate(async (p) => {
    const proj = (
      window as unknown as {
        __pmProject: {
          stat: (f: string) => Promise<{
            size: number;
            isFile: () => boolean;
            isDirectory: () => boolean;
          }>;
        };
      }
    ).__pmProject;
    const s = await proj.stat(p);
    return { size: s.size, isFile: s.isFile(), isDirectory: s.isDirectory() };
  }, targetPath);
}

async function listDir(
  page: Page,
  dirPath: string,
): Promise<Array<{ name: string; isFile: boolean; isDirectory: boolean }>> {
  return await page.evaluate(async (p) => {
    const proj = (
      window as unknown as {
        __pmProject: {
          readdir: (f: string) => Promise<
            Array<{
              name: string;
              isFile: () => boolean;
              isDirectory: () => boolean;
            }>
          >;
        };
      }
    ).__pmProject;
    const entries = await proj.readdir(p);
    return entries.map((e) => ({
      name: e.name,
      isFile: e.isFile(),
      isDirectory: e.isDirectory(),
    }));
  }, dirPath);
}

async function expectOpReject(
  page: Page,
  filePath: string,
): Promise<{ rejected: boolean; error?: string }> {
  return await page.evaluate(async (p) => {
    const proj = (
      window as unknown as {
        __pmProject: { readFile: (f: string) => Promise<Uint8Array> };
      }
    ).__pmProject;
    try {
      await proj.readFile(p);
      return { rejected: false };
    } catch (err) {
      return { rejected: true, error: (err as Error)?.message || String(err) };
    }
  }, filePath);
}

async function walkOpfsStores(
  page: Page,
): Promise<Array<{ path: string; size: number }>> {
  return await page.evaluate(async () => {
    const results: Array<{ path: string; size: number }> = [];
    async function walk(dir: FileSystemDirectoryHandle, prefix: string) {
      // @ts-expect-error entries() exists in Chromium OPFS
      for await (const [name, handle] of dir.entries()) {
        const full = `${prefix}/${name}`;
        if (handle.kind === "directory") {
          await walk(handle, full);
        } else {
          const file = await handle.getFile();
          results.push({ path: full, size: file.size });
        }
      }
    }
    const root = await navigator.storage.getDirectory();
    try {
      const stores = await root.getDirectoryHandle("stores", { create: false });
      await walk(stores, "/stores");
    } catch (err) {
      if (!err || (err as DOMException).name !== "NotFoundError") throw err;
    }
    return results;
  });
}

async function opfsPathExists(page: Page, segments: string[]): Promise<boolean> {
  return await page.evaluate(async (segs) => {
    let dir = await navigator.storage.getDirectory();
    for (let i = 0; i < segs.length - 1; i += 1) {
      try {
        dir = await dir.getDirectoryHandle(segs[i], { create: false });
      } catch {
        return false;
      }
    }
    const last = segs[segs.length - 1];
    try {
      await dir.getFileHandle(last, { create: false });
      return true;
    } catch {
      try {
        await dir.getDirectoryHandle(last, { create: false });
        return true;
      } catch {
        return false;
      }
    }
  }, segments);
}

async function opfsWriteFile(
  page: Page,
  segments: string[],
  content: string | number[],
): Promise<void> {
  await page.evaluate(
    async ({ segs, data }) => {
      let dir = await navigator.storage.getDirectory();
      for (let i = 0; i < segs.length - 1; i += 1) {
        dir = await dir.getDirectoryHandle(segs[i], { create: true });
      }
      const fh = await dir.getFileHandle(segs[segs.length - 1], {
        create: true,
      });
      const w = await fh.createWritable();
      await w.write(typeof data === "string" ? data : new Uint8Array(data));
      await w.close();
    },
    { segs: segments, data: content },
  );
}

async function waitForCondition(
  checkFn: () => boolean,
  timeoutMs = 15_000,
  intervalMs = 50,
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (checkFn()) return true;
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  return false;
}

async function runCase(
  id: string,
  dimension: string,
  body: (ctx: {
    profileDir: string;
    timings: PhaseTimings;
  }) => Promise<Record<string, unknown>>,
): Promise<void> {
  const profileDir = makeTempProfileDir(id.slice(0, 14));
  const timings = newTimings();
  const reqBefore = server.getTotalRequests();
  const startedAt = Date.now();
  let error: string | null = null;
  let details: Record<string, unknown> = {};

  try {
    details = await body({ profileDir, timings });
  } catch (err) {
    error = (err as Error)?.message || String(err);
    throw err;
  } finally {
    timings.totalMs = Date.now() - startedAt;
    timings.httpReqs = server.getTotalRequests() - reqBefore;
    recordedCases.push({
      id,
      dimension,
      passed: error === null,
      timings,
      details,
      error,
    });
    console.log(
      `[pm] ${error ? "FAIL" : "PASS"} [${dimension}] ${id} | total=${timings.totalMs}ms (launch=${timings.launchMs} goto=${timings.gotoMs} mount=${timings.mountMs} install=${timings.installMs}[${timings.installCalls.join(",")}] ops=${timings.opsMs} dispose=${timings.disposeMs} close=${timings.closeMs}) reqs=${timings.httpReqs}`,
    );
    fs.rmSync(profileDir, { recursive: true, force: true });
  }
}

test.describe.serial("PM install robustness (persistent OPFS)", () => {
  test.beforeAll(async () => {
    server = await startLocalPmTestServer(WEB_DIR);
  });

  test.afterAll(async () => {
    const outPath = process.env.PM_ROBUSTNESS_JSON_OUT;
    if (outPath) {
      fs.mkdirSync(path.dirname(outPath), { recursive: true });
      const wasmPath = path.join(WEB_DIR, "esm/utoo/index_bg.wasm");
      const wasmBytes = fs.existsSync(wasmPath)
        ? fs.statSync(wasmPath).size
        : null;
      fs.writeFileSync(
        outPath,
        `${JSON.stringify(
          {
            generatedAt: new Date().toISOString(),
            wasmBytes,
            wasmSha256: fs.existsSync(wasmPath)
              ? sha256Hex(fs.readFileSync(wasmPath))
              : null,
            cases: recordedCases,
          },
          null,
          2,
        )}\n`,
      );
    }
    await server?.close();
  });

  // ── A. Archive Format & Security ─────────────────────────────────────────
  test("tar-corrupt-gzip-no-integrity", async () => {
    await runCase(
      "tar-corrupt-gzip-no-integrity",
      "archive-security",
      async ({ profileDir, timings }) => {
        const healthyCode = 'module.exports = "GZIP_HEALED_OK";\n';
        const tgz = makeSimplePkgTgz("pkg-bad-gz", "1.0.0", [
          { path: "index.js", content: healthyCode },
        ]);
        const url = server.registerPackage("pkg-bad-gz", {
          urlPath: "/registry/pkg-bad-gz/pkg-bad-gz-1.0.0.tgz",
          tgz,
          mode: "corrupt-gzip",
        });
        const lock = makeLockfile({
          "node_modules/pkg-bad-gz": { version: "1.0.0", resolved: url },
        });

        const first = await withTimedBrowser(profileDir, timings, async (p) => {
          const r = await runInstall(p, timings, lock);
          await disposeProject(p, timings);
          return r;
        });
        expect(first.ok).toBe(false);
        const req1 = server.getRequestCount("pkg-bad-gz");

        server.setMode("pkg-bad-gz", "healthy");
        const second = await withTimedBrowser(
          profileDir,
          timings,
          async (p) => {
            const r = await runInstall(p, timings, lock);
            const content = await timedOp(timings, () =>
              readText(p, "node_modules/pkg-bad-gz/index.js"),
            );
            await disposeProject(p, timings);
            return { ...r, content };
          },
        );
        const req2 = server.getRequestCount("pkg-bad-gz");
        expect(req2).toBeGreaterThan(req1);
        expect(second.ok).toBe(true);
        expect(second.content).toBe(healthyCode);
        return { req1, req2 };
      },
    );
  });

  test("tar-corrupt-and-truncated-streams-no-integrity", async () => {
    await runCase(
      "tar-corrupt-and-truncated-streams-no-integrity",
      "archive-security",
      async ({ profileDir, timings }) => {
        const variants = [
          { key: "pkg-bad-tar", mode: "corrupt-tar" as const },
          { key: "pkg-trunc-gz", mode: "truncated-gzip" as const },
          { key: "pkg-bad-gz-crc", mode: "corrupt-gzip-crc" as const },
          { key: "pkg-trunc-gz-trailer", mode: "truncated-gzip-trailer" as const },
          { key: "pkg-trunc-tar", mode: "truncated-tar-body" as const },
        ];
        const summary: Record<string, unknown> = {};
        for (const v of variants) {
          const healthyCode = `module.exports = "${v.key}_OK";\n`;
          const tgz = makeSimplePkgTgz(v.key, "1.0.0", [
            { path: "index.js", content: healthyCode },
          ]);
          const url = server.registerPackage(v.key, {
            urlPath: `/registry/${v.key}/${v.key}-1.0.0.tgz`,
            tgz,
            mode: v.mode,
          });
          const lock = makeLockfile({
            [`node_modules/${v.key}`]: { version: "1.0.0", resolved: url },
          });
          const r1 = await withTimedBrowser(profileDir, timings, async (p) => {
            const r = await runInstall(p, timings, lock);
            await disposeProject(p, timings);
            return r;
          });
          expect(r1.ok).toBe(false);
          const req1 = server.getRequestCount(v.key);

          server.setMode(v.key, "healthy");
          const r2 = await withTimedBrowser(profileDir, timings, async (p) => {
            const r = await runInstall(p, timings, lock);
            const content = await timedOp(timings, () =>
              readText(p, `node_modules/${v.key}/index.js`),
            );
            await disposeProject(p, timings);
            return { ...r, content };
          });
          const req2 = server.getRequestCount(v.key);
          expect(req2).toBeGreaterThan(req1);
          expect(r2.ok).toBe(true);
          expect(r2.content).toBe(healthyCode);
          summary[v.key] = { req1, req2 };
        }
        return summary;
      },
    );
  });

  test("tar-path-traversal-rejected", async () => {
    await runCase(
      "tar-path-traversal-rejected",
      "archive-security",
      async ({ profileDir, timings }) => {
        const evilCases = [
          { key: "pkg-evil-rel", path: "../escape.js" },
          { key: "pkg-evil-nested", path: "package/../../evil.js" },
          { key: "pkg-evil-abs", path: "/etc/passwd" },
        ];
        const details: Record<string, unknown> = {};
        for (const ec of evilCases) {
          const evilTgz = createTgzBuffer([
            {
              path: "package/package.json",
              rawPath: true,
              content: `{"name":"${ec.key}","version":"1.0.0"}`,
            },
            { path: ec.path, rawPath: true, content: "PWNED" },
          ]);
          const url = server.registerPackage(ec.key, {
            urlPath: `/registry/${ec.key}/${ec.key}-1.0.0.tgz`,
            tgz: evilTgz,
          });
          const lock = makeLockfile({
            [`node_modules/${ec.key}`]: { version: "1.0.0", resolved: url },
          });

          const first = await withTimedBrowser(
            profileDir,
            timings,
            async (p) => {
              const r = await runInstall(p, timings, lock);
              const escaped = await timedOp(timings, async () => {
                const a = await opfsPathExists(p, ["escape.js"]);
                const b = await opfsPathExists(p, ["edge-proj", "escape.js"]);
                const c = await opfsPathExists(p, ["edge-proj", "evil.js"]);
                const d = await opfsPathExists(p, [
                  "edge-proj",
                  "node_modules",
                  "evil.js",
                ]);
                return a || b || c || d;
              });
              await disposeProject(p, timings);
              return { r, escaped };
            },
          );
          expect(first.r.ok).toBe(false);
          expect(first.escaped).toBe(false);
          // InvalidInput security rejection must fail fast with 1 request (no retry loop).
          const reqAfterReject = server.getRequestCount(ec.key);
          expect(reqAfterReject).toBe(1);

          const healthyCode = `module.exports = "${ec.key}_CLEAN";\n`;
          server.setPayload(
            ec.key,
            makeSimplePkgTgz(ec.key, "1.0.0", [
              { path: "index.js", content: healthyCode },
            ]),
          );
          const retry = await withTimedBrowser(
            profileDir,
            timings,
            async (p) => {
              const r = await runInstall(p, timings, lock);
              const content = await timedOp(timings, () =>
                readText(p, `node_modules/${ec.key}/index.js`),
              );
              await disposeProject(p, timings);
              return { ...r, content };
            },
          );
          expect(retry.ok).toBe(true);
          expect(retry.content).toBe(healthyCode);
          expect(server.getRequestCount(ec.key)).toBe(2);
          details[ec.key] = { reqAfterReject, totalReqs: 2 };
        }
        return details;
      },
    );
  });

  test("tar-gnu-longname-pax-global-and-prefixes", async () => {
    await runCase(
      "tar-gnu-longname-pax-global-and-prefixes",
      "archive-security",
      async ({ profileDir, timings }) => {
        const gnuLongPath = `${"longseg/".repeat(15)}leaf.txt`;
        const unicodePath = "docs/中文 空格/说明-🚀.md";
        const unicodeContent = "# 中文标题\nEmoji 🚀✨\n";

        const pkgA = createTgzBuffer(
          [
            {
              path: "package.json",
              content: '{"name":"pkg-ext","version":"1.0.0"}',
            },
            { path: gnuLongPath, content: "GNU_LONG_OK", longNameFormat: "gnu" },
            {
              path: unicodePath,
              content: unicodeContent,
              longNameFormat: "pax",
            },
          ],
          { paxGlobalHeader: { comment: "git-archive-sha-123456" } },
        );
        const pkgB = createTgzBuffer([
          {
            path: "./package/package.json",
            rawPath: true,
            content: '{"name":"pkg-dotslash","version":"1.0.0"}',
          },
          {
            path: "./package/index.js",
            rawPath: true,
            content: "DOT_SLASH_OK",
          },
        ]);
        const pkgC = makeSimplePkgTgz(
          "pkg-custom-root",
          "1.0.0",
          [{ path: "index.js", content: "CUSTOM_ROOT_OK" }],
          { prefix: "my-repo-abc1234/" },
        );
        const pkgD = makeSimplePkgTgz(
          "pkg-bare",
          "1.0.0",
          [{ path: "index.js", content: "BARE_OK" }],
          { prefix: "" },
        );

        const urlA = server.registerPackage("pkg-ext", {
          urlPath: "/registry/pkg-ext/pkg-ext-1.0.0.tgz",
          tgz: pkgA,
        });
        const urlB = server.registerPackage("pkg-dotslash", {
          urlPath: "/registry/pkg-dotslash/pkg-dotslash-1.0.0.tgz",
          tgz: pkgB,
        });
        const urlC = server.registerPackage("pkg-custom-root", {
          urlPath: "/registry/pkg-custom-root/pkg-custom-root-1.0.0.tgz",
          tgz: pkgC,
        });
        const urlD = server.registerPackage("pkg-bare", {
          urlPath: "/registry/pkg-bare/pkg-bare-1.0.0.tgz",
          tgz: pkgD,
        });

        const lock = makeLockfile({
          "node_modules/pkg-ext": {
            version: "1.0.0",
            resolved: urlA,
            integrity: computeIntegrity(pkgA),
          },
          "node_modules/pkg-dotslash": {
            version: "1.0.0",
            resolved: urlB,
            integrity: computeIntegrity(pkgB),
          },
          "node_modules/pkg-custom-root": {
            version: "1.0.0",
            resolved: urlC,
            integrity: computeIntegrity(pkgC),
          },
          "node_modules/pkg-bare": {
            version: "1.0.0",
            resolved: urlD,
            integrity: computeIntegrity(pkgD),
          },
        });

        await withTimedBrowser(profileDir, timings, async (p) => {
          const r = await runInstall(p, timings, lock);
          expect(r.ok).toBe(true);
          await timedOp(timings, async () => {
            expect(await readText(p, `node_modules/pkg-ext/${gnuLongPath}`)).toBe(
              "GNU_LONG_OK",
            );
            expect(await readText(p, `node_modules/pkg-ext/${unicodePath}`)).toBe(
              unicodeContent,
            );
            expect(await readText(p, "node_modules/pkg-dotslash/index.js")).toBe(
              "DOT_SLASH_OK",
            );
            expect(
              await readText(p, "node_modules/pkg-custom-root/index.js"),
            ).toBe("CUSTOM_ROOT_OK");
            expect(await readText(p, "node_modules/pkg-bare/index.js")).toBe(
              "BARE_OK",
            );
          });
          await disposeProject(p, timings);
        });
        return { packages: 4 };
      },
    );
  });

  test("tar-symlinks-hardlinks-and-duplicate-entries", async () => {
    await runCase(
      "tar-symlinks-hardlinks-and-duplicate-entries",
      "archive-security",
      async ({ profileDir, timings }) => {
        const tgz = createTgzBuffer([
          {
            path: "package.json",
            content: '{"name":"pkg-links","version":"1.0.0"}',
          },
          { path: "index.js", content: "MAIN_OK" },
          { type: "symlink", path: "bad-link.js", linkname: "../../etc/passwd" },
          {
            type: "hardlink",
            path: "hard-link.js",
            linkname: "package/index.js",
          },
          { type: "dir", path: "empty-dir" },
          { path: "no-parent/a/b/file.txt", content: "DEEP_NO_PARENT" },
          { path: "dup.js", content: "FIRST_VERSION" },
          { path: "dup.js", content: "SECOND_VERSION" },
        ]);
        const url = server.registerPackage("pkg-links", {
          urlPath: "/registry/pkg-links/pkg-links-1.0.0.tgz",
          tgz,
        });
        const lock = makeLockfile({
          "node_modules/pkg-links": {
            version: "1.0.0",
            resolved: url,
            integrity: computeIntegrity(tgz),
          },
        });

        await withTimedBrowser(profileDir, timings, async (p) => {
          const r = await runInstall(p, timings, lock);
          expect(r.ok).toBe(true);
          await timedOp(timings, async () => {
            expect(await readText(p, "node_modules/pkg-links/dup.js")).toBe(
              "SECOND_VERSION",
            );
            expect(
              await readText(p, "node_modules/pkg-links/no-parent/a/b/file.txt"),
            ).toBe("DEEP_NO_PARENT");
            expect(
              (await expectOpReject(p, "node_modules/pkg-links/bad-link.js"))
                .rejected,
            ).toBe(true);
            const names = (await listDir(p, "node_modules/pkg-links")).map(
              (e) => e.name,
            );
            expect(names.filter((n) => n === "dup.js")).toHaveLength(1);
          });
          await disposeProject(p, timings);
        });
        return {};
      },
    );
  });

  test("tar-empty-zero-byte-binary-and-large-stress", async () => {
    await runCase(
      "tar-empty-zero-byte-binary-and-large-stress",
      "archive-security",
      async ({ profileDir, timings }) => {
        const emptyTgz = createEmptyTgzBuffer();
        const ramp = Buffer.from(Array.from({ length: 256 }, (_, i) => i));
        const binaryPayload = Buffer.concat([
          ramp,
          makeDeterministicBytes(128 * 1024, 42),
        ]);
        const binSha = sha256Hex(binaryPayload);
        const largeSize = 2.5 * 1024 * 1024;
        const largeBytes = makeDeterministicBytes(largeSize, 1337);
        const largeSha = sha256Hex(largeBytes);

        const specialTgz = makeSimplePkgTgz("pkg-special", "1.0.0", [
          { path: "empty.txt", content: Buffer.alloc(0) },
          { path: "bin/all-bytes.bin", content: binaryPayload },
          { path: ".env.example", content: "FOO=bar\n" },
          { path: "a/b/c/d/e/f/g/h/i/j/deep.txt", content: "deep-10-ok\n" },
        ]);
        const largeTgz = makeSimplePkgTgz("pkg-large", "1.0.0", [
          { path: "payload.bin", content: largeBytes },
        ]);
        const manyFiles: Array<{ path: string; content: string }> = [];
        for (let d = 0; d < 16; d += 1) {
          const dirName = `dir-${String(d).padStart(2, "0")}`;
          for (let f = 0; f < 20; f += 1) {
            manyFiles.push({
              path: `${dirName}/file-${String(f).padStart(2, "0")}.js`,
              content: `export const id = "${dirName}/${f}";\n`,
            });
          }
        }
        const manyTgz = makeSimplePkgTgz("pkg-many", "1.0.0", manyFiles);

        const emptyUrl = server.registerPackage("pkg-empty", {
          urlPath: "/registry/pkg-empty/pkg-empty-1.0.0.tgz",
          tgz: emptyTgz,
        });
        const specialBase = server.registerPackage("pkg-special", {
          urlPath:
            "/registry/pkg-special/pkg-special-1.0.0-very-long-tarball-name.tgz",
          tgz: specialTgz,
        });
        const largeUrl = server.registerPackage("pkg-large", {
          urlPath: "/registry/pkg-large/pkg-large-1.0.0.tgz",
          tgz: largeTgz,
        });
        const manyUrl = server.registerPackage("pkg-many", {
          urlPath: "/registry/pkg-many/pkg-many-1.0.0.tgz",
          tgz: manyTgz,
        });

        const lock = makeLockfile({
          "node_modules/pkg-empty": {
            version: "1.0.0",
            resolved: emptyUrl,
            integrity: computeIntegrity(emptyTgz),
          },
          "node_modules/pkg-special": {
            version: "1.0.0",
            resolved: `${specialBase}?token=abc&v=1#frag`,
            integrity: computeIntegrity(specialTgz),
          },
          "node_modules/pkg-large": {
            version: "1.0.0",
            resolved: largeUrl,
            integrity: computeIntegrity(largeTgz),
          },
          "node_modules/pkg-many": {
            version: "1.0.0",
            resolved: manyUrl,
            integrity: computeIntegrity(manyTgz),
          },
        });

        await withTimedBrowser(profileDir, timings, async (p) => {
          const r = await runInstall(p, timings, lock);
          expect(r.ok).toBe(true);
          await disposeProject(p, timings);
        });

        await withTimedBrowser(profileDir, timings, async (p) => {
          await mountProject(p, timings);
          await timedOp(timings, async () => {
            expect(
              (await statPath(p, "node_modules/pkg-special/empty.txt")).size,
            ).toBe(0);
            expect(
              (
                await readFileSha256(
                  p,
                  "node_modules/pkg-special/bin/all-bytes.bin",
                )
              ).sha256,
            ).toBe(binSha);
            expect(
              await readText(p, "node_modules/pkg-special/.env.example"),
            ).toBe("FOO=bar\n");
            expect(
              await readText(
                p,
                "node_modules/pkg-special/a/b/c/d/e/f/g/h/i/j/deep.txt",
              ),
            ).toBe("deep-10-ok\n");
            const largeInfo = await readFileSha256(
              p,
              "node_modules/pkg-large/payload.bin",
            );
            expect(largeInfo.length).toBe(largeSize);
            expect(largeInfo.sha256).toBe(largeSha);
            expect(
              (await listDir(p, "node_modules/pkg-many")).filter(
                (e) => e.isDirectory,
              ),
            ).toHaveLength(16);
            expect(
              await listDir(p, "node_modules/pkg-many/dir-08"),
            ).toHaveLength(20);
            expect(
              await readText(p, "node_modules/pkg-many/dir-15/file-19.js"),
            ).toBe('export const id = "dir-15/19";\n');
          });
          await disposeProject(p, timings);
        });
        return { largeBytes: largeSize, manyFiles: manyFiles.length };
      },
    );
  });

  // ── B. Lockfile & Graph Semantics ────────────────────────────────────────
  test("lockfile-empty-and-missing-resolved", async () => {
    await runCase(
      "lockfile-empty-and-missing-resolved",
      "lockfile-semantics",
      async ({ profileDir, timings }) => {
        const okTgz = makeSimplePkgTgz("pkg-ok", "1.0.0", [
          { path: "index.js", content: "OK" },
        ]);
        const okUrl = server.registerPackage("pkg-ok", {
          urlPath: "/registry/pkg-ok/pkg-ok-1.0.0.tgz",
          tgz: okTgz,
        });
        const mixedLock = makeLockfile({
          "node_modules/pkg-no-resolved": { version: "1.0.0" },
          "node_modules/pkg-ok": {
            version: "1.0.0",
            resolved: okUrl,
            integrity: computeIntegrity(okTgz),
          },
        });

        await withTimedBrowser(profileDir, timings, async (p) => {
          const r1 = await runInstall(p, timings, makeLockfile({}));
          expect(r1.ok).toBe(true);
          const r2 = await runInstall(p, timings, mixedLock, undefined, true);
          expect(r2.ok).toBe(true);
          await timedOp(timings, async () => {
            expect(await readText(p, "node_modules/pkg-ok/index.js")).toBe("OK");
          });
          await disposeProject(p, timings);
        });
        return {};
      },
    );
  });

  test("lockfile-omit-dev-optional-and-platform-bins", async () => {
    await runCase(
      "lockfile-omit-dev-optional-and-platform-bins",
      "lockfile-semantics",
      async ({ timings }) => {
        const mk = (key: string) => {
          const tgz = makeSimplePkgTgz(key, "1.0.0", [
            { path: "index.js", content: key },
          ]);
          const url = server.registerPackage(key, {
            urlPath: `/registry/${key}/${key}-1.0.0.tgz`,
            tgz,
          });
          return { url, integrity: computeIntegrity(tgz) };
        };
        const prod = mk("pkg-prod");
        const dev = mk("pkg-dev");
        const opt = mk("pkg-opt");
        const devOpt = mk("pkg-dev-opt");
        const plat = mk("pkg-platform");

        const lock = makeLockfile({
          "node_modules/pkg-prod": {
            version: "1.0.0",
            resolved: prod.url,
            integrity: prod.integrity,
          },
          "node_modules/pkg-dev": {
            version: "1.0.0",
            resolved: dev.url,
            integrity: dev.integrity,
            dev: true,
          },
          "node_modules/pkg-opt": {
            version: "1.0.0",
            resolved: opt.url,
            integrity: opt.integrity,
            optional: true,
          },
          "node_modules/pkg-dev-opt": {
            version: "1.0.0",
            resolved: devOpt.url,
            integrity: devOpt.integrity,
            devOptional: true,
          },
          "node_modules/pkg-platform": {
            version: "1.0.0",
            resolved: plat.url,
            integrity: plat.integrity,
            optional: true,
            os: ["darwin"],
            cpu: ["arm64"],
          },
        });

        const runOmit = async (omit: Array<"dev" | "optional">) => {
          server.resetCounts();
          const dir = makeTempProfileDir("omit");
          try {
            await withTimedBrowser(dir, timings, async (p) => {
              const r = await runInstall(p, timings, lock, { omit });
              expect(r.ok).toBe(true);
              await disposeProject(p, timings);
            });
            return {
              prod: server.getRequestCount("pkg-prod"),
              dev: server.getRequestCount("pkg-dev"),
              opt: server.getRequestCount("pkg-opt"),
              devOpt: server.getRequestCount("pkg-dev-opt"),
              plat: server.getRequestCount("pkg-platform"),
            };
          } finally {
            fs.rmSync(dir, { recursive: true, force: true });
          }
        };

        const omitNone = await runOmit([]);
        expect(omitNone).toEqual({
          prod: 1,
          dev: 1,
          opt: 1,
          devOpt: 1,
          plat: 0,
        });
        const omitDev = await runOmit(["dev"]);
        expect(omitDev).toEqual({
          prod: 1,
          dev: 0,
          opt: 1,
          devOpt: 1,
          plat: 0,
        });
        const omitBoth = await runOmit(["dev", "optional"]);
        expect(omitBoth).toEqual({
          prod: 1,
          dev: 0,
          opt: 0,
          devOpt: 0,
          plat: 0,
        });

        // Warm reinstall with omit=["dev"] on the same profile must prune pkg-dev while keeping pkg-prod.
        const warmDir = makeTempProfileDir("omit-warm");
        try {
          await withTimedBrowser(warmDir, timings, async (p) => {
            expect((await runInstall(p, timings, lock, { omit: [] })).ok).toBe(
              true,
            );
            expect(await readText(p, "node_modules/pkg-prod/index.js")).toBe(
              "pkg-prod",
            );
            expect(await readText(p, "node_modules/pkg-dev/index.js")).toBe(
              "pkg-dev",
            );
            await disposeProject(p, timings);
          });
          await withTimedBrowser(warmDir, timings, async (p) => {
            expect(
              (await runInstall(p, timings, lock, { omit: ["dev"] })).ok,
            ).toBe(true);
            expect(await readText(p, "node_modules/pkg-prod/index.js")).toBe(
              "pkg-prod",
            );
            expect(
              (await expectOpReject(p, "node_modules/pkg-dev/index.js"))
                .rejected,
            ).toBe(true);
            await disposeProject(p, timings);
          });
        } finally {
          fs.rmSync(warmDir, { recursive: true, force: true });
        }

        return { omitNone, omitDev, omitBoth, warmDevPruned: true };
      },
    );
  });

  test("lockfile-shasum-sha1-and-integrity-sha512", async () => {
    await runCase(
      "lockfile-shasum-sha1-and-integrity-sha512",
      "lockfile-semantics",
      async ({ profileDir, timings }) => {
        const s1Tgz = makeSimplePkgTgz("pkg-sha1", "1.0.0", [
          { path: "index.js", content: "SHA1_OK" },
        ]);
        const s5Tgz = makeSimplePkgTgz("pkg-sha512", "1.0.0", [
          { path: "index.js", content: "SHA512_OK" },
        ]);
        const s1Url = server.registerPackage("pkg-sha1", {
          urlPath: "/registry/pkg-sha1/pkg-sha1-1.0.0.tgz",
          tgz: s1Tgz,
          mode: "wrong-integrity",
        });
        const s5Url = server.registerPackage("pkg-sha512", {
          urlPath: "/registry/pkg-sha512/pkg-sha512-1.0.0.tgz",
          tgz: s5Tgz,
          mode: "wrong-integrity",
        });

        const s1Lock = makeLockfile({
          "node_modules/pkg-sha1": {
            version: "1.0.0",
            resolved: s1Url,
            shasum: computeSha1Hex(s1Tgz),
          },
        });
        const s5Lock = makeLockfile({
          "node_modules/pkg-sha512": {
            version: "1.0.0",
            resolved: s5Url,
            integrity: computeIntegrity(s5Tgz),
          },
        });

        await withTimedBrowser(profileDir, timings, async (p) => {
          expect((await runInstall(p, timings, s1Lock)).ok).toBe(false);
          server.setMode("pkg-sha1", "healthy");
          expect((await runInstall(p, timings, s1Lock, undefined, true)).ok).toBe(
            true,
          );
          expect(await readText(p, "node_modules/pkg-sha1/index.js")).toBe(
            "SHA1_OK",
          );

          expect((await runInstall(p, timings, s5Lock, undefined, true)).ok).toBe(
            false,
          );
          server.setMode("pkg-sha512", "healthy");
          expect((await runInstall(p, timings, s5Lock, undefined, true)).ok).toBe(
            true,
          );
          expect(await readText(p, "node_modules/pkg-sha512/index.js")).toBe(
            "SHA512_OK",
          );
          await disposeProject(p, timings);
        });
        return {
          sha1Reqs: server.getRequestCount("pkg-sha1"),
          sha512Reqs: server.getRequestCount("pkg-sha512"),
        };
      },
    );
  });

  test("lockfile-deep-nested-scoped-and-diamond-dedup", async () => {
    await runCase(
      "lockfile-deep-nested-scoped-and-diamond-dedup",
      "lockfile-semantics",
      async ({ profileDir, timings }) => {
        const mk = (
          key: string,
          extra: Array<{ path: string; content: string }> = [],
        ) => {
          const tgz = makeSimplePkgTgz(key, "1.0.0", [
            { path: "index.js", content: key },
            ...extra,
          ]);
          const url = server.registerPackage(key, {
            urlPath: `/registry/${key}/${key}-1.0.0.tgz`,
            tgz,
          });
          return { url, integrity: computeIntegrity(tgz) };
        };
        const a = mk("pkg-a");
        const b = mk("pkg-b");
        const c = mk("pkg-c");
        const s1 = mk("@s1/pkg", [{ path: "sub/helper.js", content: "HELPER" }]);
        const s2 = mk("@s2/inner");
        const v1 = mk("shared-v1");
        const v2 = mk("shared-v2");
        const dia = mk("pkg-diamond");

        const lock = makeLockfile({
          "node_modules/a": { version: "1.0.0", resolved: a.url, integrity: a.integrity },
          "node_modules/a/node_modules/b": { version: "1.0.0", resolved: b.url, integrity: b.integrity },
          "node_modules/a/node_modules/b/node_modules/c": { version: "1.0.0", resolved: c.url, integrity: c.integrity },
          "node_modules/@s1/pkg": { version: "1.0.0", resolved: s1.url, integrity: s1.integrity },
          "node_modules/@s1/pkg/node_modules/@s2/inner": { version: "1.0.0", resolved: s2.url, integrity: s2.integrity },
          "node_modules/shared-lib": { version: "1.0.0", resolved: v1.url, integrity: v1.integrity },
          "node_modules/@s1/pkg/node_modules/shared-lib": { version: "2.0.0", resolved: v2.url, integrity: v2.integrity },
          "node_modules/d1": { version: "1.0.0", resolved: dia.url, integrity: dia.integrity },
          "node_modules/d2": { version: "1.0.0", resolved: dia.url, integrity: dia.integrity },
          "node_modules/a/node_modules/d3": { version: "1.0.0", resolved: dia.url, integrity: dia.integrity },
          "node_modules/@s1/pkg/node_modules/d4": { version: "1.0.0", resolved: dia.url, integrity: dia.integrity },
        });

        await withTimedBrowser(profileDir, timings, async (p) => {
          expect((await runInstall(p, timings, lock)).ok).toBe(true);
          await timedOp(timings, async () => {
            expect(
              await readText(
                p,
                "node_modules/a/node_modules/b/node_modules/c/index.js",
              ),
            ).toBe("pkg-c");
            expect(
              await readText(
                p,
                "node_modules/@s1/pkg/node_modules/@s2/inner/index.js",
              ),
            ).toBe("@s2/inner");
            expect(await readText(p, "node_modules/shared-lib/index.js")).toBe(
              "shared-v1",
            );
            expect(
              await readText(
                p,
                "node_modules/@s1/pkg/node_modules/shared-lib/index.js",
              ),
            ).toBe("shared-v2");
            expect(await readText(p, "node_modules/d1/index.js")).toBe("pkg-diamond");
            expect(await readText(p, "node_modules/d2/index.js")).toBe("pkg-diamond");
            expect(
              await readText(p, "node_modules/a/node_modules/d3/index.js"),
            ).toBe("pkg-diamond");
            expect(
              await readText(p, "node_modules/@s1/pkg/node_modules/d4/index.js"),
            ).toBe("pkg-diamond");
            expect(
              await readText(p, "node_modules/@s1/pkg/sub/../index.js"),
            ).toBe("@s1/pkg");
            const names = (await listDir(p, "node_modules/@s1/pkg")).map(
              (e) => e.name,
            );
            expect(names).toContain("node_modules");
            expect(names.length).toBe(new Set(names).size);
          });
          await disposeProject(p, timings);
        });
        expect(server.getRequestCount("pkg-diamond")).toBe(1);
        return { diamondReqs: 1 };
      },
    );
  });

  test("lockfile-upgrade-downgrade-and-partial-diff", async () => {
    await runCase(
      "lockfile-upgrade-downgrade-and-partial-diff",
      "lockfile-semantics",
      async ({ profileDir, timings }) => {
        const a1 = makeSimplePkgTgz("pkg-a", "1.0.0", [{ path: "v.txt", content: "a1" }]);
        const b1 = makeSimplePkgTgz("pkg-b", "1.0.0", [
          { path: "v.txt", content: "b1" },
          { path: "only-v1.txt", content: "1" },
        ]);
        const b2 = makeSimplePkgTgz("pkg-b", "2.0.0", [
          { path: "v.txt", content: "b2" },
          { path: "only-v2.txt", content: "2" },
        ]);
        const c1 = makeSimplePkgTgz("pkg-c", "1.0.0", [{ path: "v.txt", content: "c1" }]);
        const d1 = makeSimplePkgTgz("pkg-d", "1.0.0", [{ path: "v.txt", content: "d1" }]);

        const uA1 = server.registerPackage("ud-a1", { urlPath: "/registry/ud-a/a-1.0.0.tgz", tgz: a1 });
        const uB1 = server.registerPackage("ud-b1", { urlPath: "/registry/ud-b/b-1.0.0.tgz", tgz: b1 });
        const uB2 = server.registerPackage("ud-b2", { urlPath: "/registry/ud-b/b-2.0.0.tgz", tgz: b2 });
        const uC1 = server.registerPackage("ud-c1", { urlPath: "/registry/ud-c/c-1.0.0.tgz", tgz: c1 });
        const uD1 = server.registerPackage("ud-d1", { urlPath: "/registry/ud-d/d-1.0.0.tgz", tgz: d1 });

        const lock1 = makeLockfile({
          "node_modules/pkg-a": { version: "1.0.0", resolved: uA1, integrity: computeIntegrity(a1) },
          "node_modules/pkg-b": { version: "1.0.0", resolved: uB1, integrity: computeIntegrity(b1) },
          "node_modules/pkg-c": { version: "1.0.0", resolved: uC1, integrity: computeIntegrity(c1) },
        });
        const lock2 = makeLockfile({
          "node_modules/pkg-a": { version: "1.0.0", resolved: uA1, integrity: computeIntegrity(a1) },
          "node_modules/pkg-b": { version: "2.0.0", resolved: uB2, integrity: computeIntegrity(b2) },
          "node_modules/pkg-d": { version: "1.0.0", resolved: uD1, integrity: computeIntegrity(d1) },
        });

        await withTimedBrowser(profileDir, timings, async (p) => {
          expect((await runInstall(p, timings, lock1)).ok).toBe(true);
          expect((await runInstall(p, timings, lock2, undefined, true)).ok).toBe(true);
          expect(server.getRequestCount("ud-a1")).toBe(1);
          await timedOp(timings, async () => {
            expect(await readText(p, "node_modules/pkg-b/v.txt")).toBe("b2");
            expect(await readText(p, "node_modules/pkg-d/v.txt")).toBe("d1");
            expect(
              (await expectOpReject(p, "node_modules/pkg-b/only-v1.txt")).rejected,
            ).toBe(true);
          });
          expect((await runInstall(p, timings, lock1, undefined, true)).ok).toBe(true);
          expect(server.getRequestCount("ud-b1")).toBe(1);
          await timedOp(timings, async () => {
            expect(await readText(p, "node_modules/pkg-b/v.txt")).toBe("b1");
            expect(await readText(p, "node_modules/pkg-b/only-v1.txt")).toBe("1");
            expect(
              (await expectOpReject(p, "node_modules/pkg-b/only-v2.txt")).rejected,
            ).toBe(true);
          });
          await disposeProject(p, timings);
        });
        return { untouchedAReqs: 1, downgradedB1Reqs: 1 };
      },
    );
  });

  // ── C. Network Faults & Concurrency ──────────────────────────────────────
  test("net-transient-503-retry-and-302-redirect", async () => {
    await runCase(
      "net-transient-503-retry-and-302-redirect",
      "network-concurrency",
      async ({ profileDir, timings }) => {
        const retryTgz = makeSimplePkgTgz("pkg-retry", "1.0.0", [
          { path: "index.js", content: "RETRY_OK" },
        ]);
        const redirTgz = makeSimplePkgTgz("pkg-redir", "1.0.0", [
          { path: "index.js", content: "REDIR_OK" },
        ]);
        const retryUrl = server.registerPackage("pkg-retry", {
          urlPath: "/registry/pkg-retry/pkg-retry-1.0.0.tgz",
          tgz: retryTgz,
          mode: { kind: "fail-n-503", failCount: 2 },
        });
        const redirUrl = server.registerPackage("pkg-redir", {
          urlPath: "/registry/pkg-redir/pkg-redir-1.0.0.tgz",
          tgz: redirTgz,
          mode: { kind: "redirect-302" },
        });
        const lock = makeLockfile({
          "node_modules/pkg-retry": {
            version: "1.0.0",
            resolved: retryUrl,
            integrity: computeIntegrity(retryTgz),
          },
          "node_modules/pkg-redir": {
            version: "1.0.0",
            resolved: redirUrl,
            integrity: computeIntegrity(redirTgz),
          },
        });

        await withTimedBrowser(profileDir, timings, async (p) => {
          expect((await runInstall(p, timings, lock)).ok).toBe(true);
          await timedOp(timings, async () => {
            expect(await readText(p, "node_modules/pkg-retry/index.js")).toBe(
              "RETRY_OK",
            );
            expect(await readText(p, "node_modules/pkg-redir/index.js")).toBe(
              "REDIR_OK",
            );
          });
          await disposeProject(p, timings);
        });
        expect(server.getRequestCount("pkg-retry")).toBe(3);
        expect(server.getRedirectTargetCount("pkg-redir")).toBe(1);
        return { retryReqs: 3, redirTargets: 1 };
      },
    );
  });

  test("net-http-404-and-partial-batch-isolation", async () => {
    await runCase(
      "net-http-404-and-partial-batch-isolation",
      "network-concurrency",
      async ({ profileDir, timings }) => {
        const pkgs: Record<string, unknown> = {};
        for (let i = 0; i < 10; i += 1) {
          const key = `batch-${i}`;
          const tgz = makeSimplePkgTgz(key, "1.0.0", [
            { path: "index.js", content: key },
          ]);
          const url = server.registerPackage(key, {
            urlPath: `/registry/${key}/${key}-1.0.0.tgz`,
            tgz,
            mode: i === 5 ? "http-404" : "healthy",
          });
          pkgs[`node_modules/${key}`] = {
            version: "1.0.0",
            resolved: url,
            integrity: computeIntegrity(tgz),
          };
        }
        const lock = makeLockfile(pkgs);

        await withTimedBrowser(profileDir, timings, async (p) => {
          expect((await runInstall(p, timings, lock)).ok).toBe(false);
          await disposeProject(p, timings);
        });
        // HTTP 404 must fail fast with 1 request (no 3x retry backoff).
        expect(server.getRequestCount("batch-5")).toBe(1);
        const healthyBefore = Array.from({ length: 10 }, (_, i) =>
          i === 5 ? 0 : server.getRequestCount(`batch-${i}`),
        );

        server.setMode("batch-5", "healthy");
        await withTimedBrowser(profileDir, timings, async (p) => {
          expect((await runInstall(p, timings, lock)).ok).toBe(true);
          await timedOp(timings, async () => {
            for (let i = 0; i < 10; i += 1) {
              expect(await readText(p, `node_modules/batch-${i}/index.js`)).toBe(
                `batch-${i}`,
              );
            }
          });
          await disposeProject(p, timings);
        });

        let extraHealthy = 0;
        for (let i = 0; i < 10; i += 1) {
          if (i !== 5) {
            extraHealthy += server.getRequestCount(`batch-${i}`) - healthyBefore[i];
          }
        }
        expect(extraHealthy).toBe(0);
        expect(server.getRequestCount("batch-5")).toBe(2);
        return { extraHealthyFetches: extraHealthy, batch5TotalReqs: 2 };
      },
    );
  });

  test("concurrency-bounded-downloads-and-jitter-stress", async () => {
    await runCase(
      "concurrency-bounded-downloads-and-jitter-stress",
      "network-concurrency",
      async ({ profileDir, timings }) => {
        const pkgs: Record<string, unknown> = {};
        for (let i = 0; i < 50; i += 1) {
          const key = `stress-${String(i).padStart(2, "0")}`;
          const tgz = makeSimplePkgTgz(key, "1.0.0", [
            { path: "index.js", content: key },
          ]);
          const url = server.registerPackage(key, {
            urlPath: `/registry/${key}/${key}-1.0.0.tgz`,
            tgz,
            mode: i % 5 === 0 ? { kind: "fail-n-503", failCount: 1 } : "healthy",
          });
          pkgs[`node_modules/${key}`] = {
            version: "1.0.0",
            resolved: url,
            integrity: computeIntegrity(tgz),
          };
        }
        const lock = makeLockfile(pkgs);

        await withTimedBrowser(profileDir, timings, async (p) => {
          expect(
            (await runInstall(p, timings, lock, { maxConcurrentDownloads: 4 }))
              .ok,
          ).toBe(true);
          const okCount = await timedOp(timings, () =>
            p.evaluate(async () => {
              const proj = (
                window as unknown as {
                  __pmProject: {
                    readFile: (f: string, enc: "utf8") => Promise<string>;
                  };
                }
              ).__pmProject;
              let ok = 0;
              for (let i = 0; i < 50; i += 1) {
                const key = `stress-${String(i).padStart(2, "0")}`;
                if (
                  (await proj.readFile(`node_modules/${key}/index.js`, "utf8")) ===
                  key
                ) {
                  ok += 1;
                }
              }
              return ok;
            }),
          );
          expect(okCount).toBe(50);
          await disposeProject(p, timings);
        });
        for (let i = 0; i < 50; i += 1) {
          const key = `stress-${String(i).padStart(2, "0")}`;
          expect(server.getRequestCount(key)).toBe(i % 5 === 0 ? 2 : 1);
        }
        return { packages: 50 };
      },
    );
  });

  test("concurrency-50-cold-reads-and-cross-tab-install", async () => {
    await runCase(
      "concurrency-50-cold-reads-and-cross-tab-install",
      "network-concurrency",
      async ({ profileDir, timings }) => {
        const pkgs: Record<string, unknown> = {};
        for (let i = 0; i < 5; i += 1) {
          const key = `ct-${i}`;
          const files = Array.from({ length: 10 }, (_, j) => ({
            path: `mod-${j}.js`,
            content: `export const v = "${key}:${j}";\n`,
          }));
          const tgz = makeSimplePkgTgz(key, "1.0.0", files);
          const url = server.registerPackage(key, {
            urlPath: `/registry/${key}/${key}-1.0.0.tgz`,
            tgz,
          });
          pkgs[`node_modules/${key}`] = {
            version: "1.0.0",
            resolved: url,
            integrity: computeIntegrity(tgz),
          };
        }
        const lock = makeLockfile(pkgs);

        await withTimedBrowser(profileDir, timings, async (p) => {
          expect((await runInstall(p, timings, lock)).ok).toBe(true);
          await disposeProject(p, timings);
        });

        await withTimedBrowser(profileDir, timings, async (p) => {
          await mountProject(p, timings);
          const results = await timedOp(timings, () =>
            p.evaluate(async () => {
              const proj = (
                window as unknown as {
                  __pmProject: {
                    readFile: (f: string, enc: "utf8") => Promise<string>;
                    stat: (f: string) => Promise<{ isFile: () => boolean; size: number }>;
                    readdir: (f: string) => Promise<Array<{ name: string }>>;
                  };
                }
              ).__pmProject;
              const tasks: Array<Promise<boolean>> = [];
              for (let i = 0; i < 5; i += 1) {
                for (let j = 0; j < 4; j += 1) {
                  tasks.push(
                    proj
                      .readFile(`node_modules/ct-${i}/mod-${j}.js`, "utf8")
                      .then((v) => v === `export const v = "ct-${i}:${j}";\n`),
                  );
                  tasks.push(
                    proj
                      .stat(`node_modules/ct-${i}/mod-${j}.js`)
                      .then((s) => s.isFile() && s.size > 0),
                  );
                }
                tasks.push(
                  proj.readdir(`node_modules/ct-${i}`).then((e) => e.length >= 11),
                );
                tasks.push(
                  proj
                    .readdir(`node_modules/ct-${i}`)
                    .then((e) => e.some((x) => x.name === "package.json")),
                );
              }
              return await Promise.all(tasks);
            }),
          );
          expect(results).toHaveLength(50);
          expect(results.every(Boolean)).toBe(true);
          await disposeProject(p, timings);
        });

        const tabDir = makeTempProfileDir("cross-tab");
        try {
          await withTimedBrowser(tabDir, timings, async (p1, ctx, attach) => {
            const p2 = await ctx.newPage();
            attach(p2);
            await p2.goto(`${server.baseUrl}/harness.html`, { waitUntil: "load" });
            await p2.waitForFunction(
              () => Boolean((window as unknown as Record<string, unknown>).__pmHarness),
              null,
              { timeout: 15_000 },
            );
            const [r1, r2] = await Promise.all([
              runInstall(p1, timings, lock, undefined, false, "/tab-1"),
              runInstall(p2, timings, lock, undefined, false, "/tab-2"),
            ]);
            expect(r1.ok).toBe(true);
            expect(r2.ok).toBe(true);
            const stores = await walkOpfsStores(p1);
            expect(stores.filter((f) => f.path.includes(".tmp"))).toHaveLength(0);
            const [tab1File, tab2File] = await Promise.all([
              p1.evaluate(async () => {
                const proj = (
                  window as unknown as {
                    __pmProject: {
                      readFile: (p: string, e: string) => Promise<string>;
                    };
                  }
                ).__pmProject;
                return await proj.readFile("node_modules/ct-0/mod-0.js", "utf8");
              }),
              p2.evaluate(async () => {
                const proj = (
                  window as unknown as {
                    __pmProject: {
                      readFile: (p: string, e: string) => Promise<string>;
                    };
                  }
                ).__pmProject;
                return await proj.readFile("node_modules/ct-0/mod-0.js", "utf8");
              }),
            ]);
            expect(tab1File.length).toBeGreaterThan(0);
            expect(tab2File).toBe(tab1File);
            await disposeProject(p1, timings);
            await disposeProject(p2, timings);
          });
        } finally {
          fs.rmSync(tabDir, { recursive: true, force: true });
        }
        return { concurrentOps: 50, orphanTmp: 0 };
      },
    );
  });

  test("interrupted-install-abort-recovery", async () => {
    await runCase(
      "interrupted-install-abort-recovery",
      "network-concurrency",
      async ({ profileDir, timings }) => {
        const fastTgz = makeSimplePkgTgz("pkg-fast", "1.0.0", [
          { path: "index.js", content: "FAST_OK" },
        ]);
        const stallTgz = makeSimplePkgTgz("pkg-stall", "1.0.0", [
          { path: "index.js", content: "STALL_RECOVERED" },
        ]);
        const fastUrl = server.registerPackage("pkg-fast", {
          urlPath: "/registry/pkg-fast/pkg-fast-1.0.0.tgz",
          tgz: fastTgz,
        });
        const stallUrl = server.registerPackage("pkg-stall", {
          urlPath: "/registry/pkg-stall/pkg-stall-1.0.0.tgz",
          tgz: stallTgz,
          mode: "stall",
        });
        const lock = makeLockfile({
          "node_modules/pkg-fast": {
            version: "1.0.0",
            resolved: fastUrl,
            integrity: computeIntegrity(fastTgz),
          },
          "node_modules/pkg-stall": {
            version: "1.0.0",
            resolved: stallUrl,
            integrity: computeIntegrity(stallTgz),
          },
        });

        await withTimedBrowser(profileDir, timings, async (p) => {
          await mountProject(p, timings);
          const pending = p
            .evaluate(async (l) => {
              const proj = (
                window as unknown as {
                  __pmProject: { install: (x: string) => Promise<void> };
                }
              ).__pmProject;
              try {
                await proj.install(l);
              } catch {
                // Expected abort on dispose.
              }
            }, lock)
            .catch(() => {});
          expect(
            await waitForCondition(() => server.getRequestCount("pkg-stall") >= 1),
          ).toBe(true);
          await disposeProject(p, timings);
          server.releaseStalled();
          await pending;
        });

        server.setMode("pkg-stall", "healthy");
        await withTimedBrowser(profileDir, timings, async (p) => {
          expect((await runInstall(p, timings, lock)).ok).toBe(true);
          await timedOp(timings, async () => {
            expect(await readText(p, "node_modules/pkg-fast/index.js")).toBe(
              "FAST_OK",
            );
            expect(await readText(p, "node_modules/pkg-stall/index.js")).toBe(
              "STALL_RECOVERED",
            );
            const stores = await walkOpfsStores(p);
            expect(stores.filter((f) => f.path.includes(".tmp"))).toHaveLength(0);
          });
          await disposeProject(p, timings);
        });
        return { orphanTmp: 0 };
      },
    );
  });

  // ── D. OPFS Storage & Coherence ──────────────────────────────────────────
  test("warm-install-bounds-large-pack-reads", async () => {
    await runCase(
      "warm-install-bounds-large-pack-reads",
      "storage-coherence",
      async ({ profileDir, timings }) => {
        const payload = makeDeterministicBytes(2 * 1024 * 1024, 42);
        const tgz = makeSimplePkgTgz("pkg-warm", "1.0.0", [
          { path: "payload.bin", content: payload },
        ]);
        const resolved = server.registerPackage("pkg-warm", {
          urlPath: "/registry/pkg-warm/pkg-warm-1.0.0.tgz",
          tgz,
        });
        const lock = makeLockfile({
          "node_modules/pkg-warm": {
            version: "1.0.0",
            resolved,
            integrity: computeIntegrity(tgz),
          },
        });

        await withTimedBrowser(profileDir, timings, async (page) => {
          expect((await runInstall(page, timings, lock)).ok).toBe(true);
          await disposeProject(page, timings);
        });
        const requests = server.getRequestCount("pkg-warm");
        expect(requests).toBe(1);

        // A fresh worker has no cached handles. Count actual OPFS reads
        // instead of relying on a wall-clock threshold on shared runners.
        const measureOfflineInstall = async (page: Page) => {
          const [worker] = await Promise.all([
            page.waitForEvent("worker"),
            mountProject(page, timings),
          ]);
          await page.context().setOffline(true);
          const counter = await worker.evaluateHandle(() => {
            const stats = { bytes: 0 };
            const read = Blob.prototype.arrayBuffer;
            Blob.prototype.arrayBuffer = function () {
              stats.bytes += this.size;
              return read.call(this);
            };
            return stats;
          });
          const result = await runInstall(page, timings, lock, undefined, true);
          expect(result.ok).toBe(true);
          const bytes = await counter.evaluate((stats) => stats.bytes);
          const file = await readFileSha256(
            page,
            "node_modules/pkg-warm/payload.bin",
          );
          expect(file.sha256).toBe(sha256Hex(payload));
          expect(server.getRequestCount("pkg-warm")).toBe(requests);
          await disposeProject(page, timings);
          return bytes;
        };
        const readBytes = await withTimedBrowser(
          profileDir,
          timings,
          measureOfflineInstall,
        );
        expect(readBytes).toBeGreaterThanOrEqual(32 * 1024);
        expect(readBytes).toBeLessThan(256 * 1024);

        // Losing the optimization must not strand an offline project. Verify
        // the whole pack once, then reuse the rebuilt record on the next boot.
        const recoveryBytes = await withTimedBrowser(
          profileDir,
          timings,
          async (page) => {
            await page.evaluate(async () => {
              const root = await navigator.storage.getDirectory();
              const store = await root.getDirectoryHandle("stores");
              await store.removeEntry(".opfs-pack-checks-v1.json");
            });
            return measureOfflineInstall(page);
          },
        );
        expect(recoveryBytes).toBeGreaterThanOrEqual(payload.length);
        const restoredBytes = await withTimedBrowser(
          profileDir,
          timings,
          measureOfflineInstall,
        );
        expect(restoredBytes).toBeGreaterThanOrEqual(32 * 1024);
        expect(restoredBytes).toBeLessThan(256 * 1024);
        return {
          payloadBytes: payload.length,
          readBytes,
          recoveryBytes,
          restoredBytes,
        };
      },
    );
  });

  test("store-corrupt-pack-crc-truncate-and-dangling-ref", async () => {
    await runCase(
      "store-corrupt-pack-crc-truncate-and-dangling-ref",
      "storage-coherence",
      async ({ profileDir, timings }) => {
        const specs = [
          { key: "pkg-trunc-int", withInt: true },
          { key: "pkg-trunc-noint", withInt: false },
          { key: "pkg-bitflip-int", withInt: true },
          { key: "pkg-payload-bitflip", withInt: true },
          { key: "pkg-payload-bitflip-large", withInt: true },
          { key: "pkg-dangling-ref", withInt: false },
          { key: "pkg-garbage-ref", withInt: false },
        ];
        const entries: Record<string, unknown> = {};
        for (const s of specs) {
          const tgz = makeSimplePkgTgz(s.key, "1.0.0", [
            { path: "index.js", content: `${s.key}_OK` },
            // Put the damaged entry outside the cached 32 KiB tail.
            ...(s.key === "pkg-payload-bitflip-large"
              ? [{ path: "padding.bin", content: Buffer.alloc(128 * 1024) }]
              : []),
          ]);
          const url = server.registerPackage(s.key, {
            urlPath: `/registry/${s.key}/${s.key}-1.0.0.tgz`,
            tgz,
          });
          entries[`node_modules/${s.key}`] = {
            version: "1.0.0",
            resolved: url,
            ...(s.withInt ? { integrity: computeIntegrity(tgz) } : {}),
          };
        }
        const wsDemoTgz = makeSimplePkgTgz("pkg-ws-demo", "1.0.0", [
          { path: "index.js", content: "SHOULD_NOT_OVERWRITE_WORKSPACE" },
        ]);
        const wsDemoUrl = server.registerPackage("pkg-ws-demo", {
          urlPath: "/registry/pkg-ws-demo/pkg-ws-demo-1.0.0.tgz",
          tgz: wsDemoTgz,
        });
        entries["packages/demo"] = {
          version: "1.0.0",
          resolved: wsDemoUrl,
        };
        entries["node_modules/demo"] = {
          resolved: "packages/demo",
          link: true,
        };
        const lock = makeLockfile(entries);

        await withTimedBrowser(profileDir, timings, async (p) => {
          await opfsWriteFile(
            p,
            ["edge-proj", "packages", "demo", "src", "index.ts"],
            "USER_WORKSPACE_SOURCE",
          );
          expect((await runInstall(p, timings, lock)).ok).toBe(true);
          expect(await readText(p, "packages/demo/src/index.ts")).toBe(
            "USER_WORKSPACE_SOURCE",
          );
          expect(
            (await expectOpReject(p, "packages/demo/fuse.link")).rejected,
          ).toBe(true);
          await disposeProject(p, timings);
        });

        await withTimedBrowser(profileDir, timings, async (p) => {
          await timedOp(timings, () =>
            p.evaluate(async () => {
              async function walk(dir: FileSystemDirectoryHandle, prefix: string) {
                // @ts-expect-error entries() exists in Chromium OPFS
                for await (const [name, handle] of dir.entries()) {
                  const full = `${prefix}/${name}`;
                  if (handle.kind === "directory") {
                    await walk(handle, full);
                    continue;
                  }
                  if (
                    (full.includes("pkg-trunc-int") ||
                      full.includes("pkg-trunc-noint")) &&
                    full.endsWith(".pack")
                  ) {
                    const w = await handle.createWritable();
                    await w.write(new Uint8Array([0xde, 0xad, 0xbe, 0xef, 0, 1]));
                    await w.close();
                  } else if (
                    full.includes("pkg-bitflip-int") &&
                    full.endsWith(".pack")
                  ) {
                    const f = await handle.getFile();
                    const bytes = new Uint8Array(await f.arrayBuffer());
                    bytes[Math.max(0, bytes.length - 12)] ^= 0xff;
                    const w = await handle.createWritable();
                    await w.write(bytes);
                    await w.close();
                  } else if (
                    full.includes("pkg-payload-bitflip") &&
                    full.endsWith(".pack")
                  ) {
                    const f = await handle.getFile();
                    const bytes = new Uint8Array(await f.arrayBuffer());
                    const marker = full.includes("pkg-payload-bitflip-large")
                      ? "pkg-payload-bitflip-large_OK"
                      : "pkg-payload-bitflip_OK";
                    const needle = new TextEncoder().encode(marker);
                    let pos = -1;
                    for (let i = 0; i <= bytes.length - needle.length; i += 1) {
                      let matched = true;
                      for (let j = 0; j < needle.length; j += 1) {
                        if (bytes[i + j] !== needle[j]) {
                          matched = false;
                          break;
                        }
                      }
                      if (matched) {
                        pos = i;
                        break;
                      }
                    }
                    if (pos < 0) {
                      throw new Error(
                        `Failed to locate ${marker} payload bytes inside .pack`,
                      );
                    }
                    bytes[pos] ^= 0xff;
                    const w = await handle.createWritable();
                    await w.write(bytes);
                    await w.close();
                  } else if (
                    full.includes("pkg-dangling-ref") &&
                    full.endsWith(".pack")
                  ) {
                    await dir.removeEntry(name);
                  } else if (
                    full.includes("pkg-garbage-ref") &&
                    full.endsWith(".pack.ref")
                  ) {
                    const w = await handle.createWritable();
                    await w.write("garbage-nonexistent-path\n");
                    await w.close();
                  }
                }
              }
              const root = await navigator.storage.getDirectory();
              const stores = await root.getDirectoryHandle("stores", {
                create: false,
              });
              await walk(stores, "/stores");
            }),
          );
          await disposeProject(p, timings);
        });

        // Reinstall must repair changed packs before the first read, even
        // if the size, index and tail still match the original package.
        const reqsBefore = Object.fromEntries(
          specs.map((s) => [s.key, server.getRequestCount(s.key)]),
        );
        await withTimedBrowser(profileDir, timings, async (p) => {
          expect((await runInstall(p, timings, lock)).ok).toBe(true);
          await timedOp(timings, async () => {
            for (const s of specs) {
              expect(await readText(p, `node_modules/${s.key}/index.js`)).toBe(
                `${s.key}_OK`,
              );
              expect(server.getRequestCount(s.key)).toBeGreaterThan(
                reqsBefore[s.key],
              );
            }
            expect(await readText(p, "packages/demo/src/index.ts")).toBe(
              "USER_WORKSPACE_SOURCE",
            );
            expect(
              (await expectOpReject(p, "packages/demo/fuse.link")).rejected,
            ).toBe(true);
          });
          await disposeProject(p, timings);
        });
        expect(server.getRequestCount("pkg-ws-demo")).toBe(0);
        return { recovered: specs.length, workspacePreserved: true };
      },
    );
  });

  test("legacy-extracted-node-modules-upgrade-migration", async () => {
    await runCase(
      "legacy-extracted-node-modules-upgrade-migration",
      "storage-coherence",
      async ({ profileDir, timings }) => {
        const legacyTgz = makeSimplePkgTgz("pkg-mig", "1.0.0", [
          { path: "index.js", content: "OLD_LOOSE_V1" },
          { path: "stale-old.txt", content: "STALE_V1" },
        ]);
        const v2Tgz = makeSimplePkgTgz("pkg-mig", "2.0.0", [
          { path: "index.js", content: "NEW_PACK_V2" },
        ]);
        const v2Url = server.registerPackage("pkg-mig-v2", {
          urlPath: "/registry/pkg-mig/pkg-mig-2.0.0.tgz",
          tgz: v2Tgz,
        });
        const lockV2 = makeLockfile({
          "node_modules/pkg-mig": {
            version: "2.0.0",
            resolved: v2Url,
            integrity: computeIntegrity(v2Tgz),
          },
        });

        await withTimedBrowser(profileDir, timings, async (p) => {
          await opfsWriteFile(
            p,
            ["edge-proj", "node_modules", "pkg-mig", "package.json"],
            '{"name":"pkg-mig","version":"1.0.0"}',
          );
          await opfsWriteFile(
            p,
            ["edge-proj", "node_modules", "pkg-mig", "index.js"],
            "OLD_LOOSE_V1",
          );
          await opfsWriteFile(
            p,
            ["edge-proj", "node_modules", "pkg-mig", "stale-old.txt"],
            "STALE_V1",
          );
          await opfsWriteFile(
            p,
            ["stores", "pkg-mig", "-", "pkg-mig-1.0.0.tgz"],
            Array.from(legacyTgz),
          );
        });

        await withTimedBrowser(profileDir, timings, async (p) => {
          expect((await runInstall(p, timings, lockV2)).ok).toBe(true);
          await timedOp(timings, async () => {
            expect(await readText(p, "node_modules/pkg-mig/index.js")).toBe(
              "NEW_PACK_V2",
            );
            // Single-ownership invariant: fuse.link never deletes non-fuse.link entries.
            expect(await readText(p, "node_modules/pkg-mig/stale-old.txt")).toBe(
              "STALE_V1",
            );
          });
          await disposeProject(p, timings);
        });

        // Reinstall dev package after omit must preserve user-note.txt.
        const devTgz = makeSimplePkgTgz("pkg-dev-note", "1.0.0", [
          { path: "index.js", content: "DEV_NOTE_PKG" },
        ]);
        const devUrl = server.registerPackage("pkg-dev-note", {
          urlPath: "/registry/pkg-dev-note/pkg-dev-note-1.0.0.tgz",
          tgz: devTgz,
        });
        const devLock = makeLockfile({
          "node_modules/pkg-dev-note": {
            version: "1.0.0",
            dev: true,
            resolved: devUrl,
            integrity: computeIntegrity(devTgz),
          },
        });
        await withTimedBrowser(profileDir, timings, async (p) => {
          expect((await runInstall(p, timings, devLock)).ok).toBe(true);
          await p.evaluate(async () => {
            const proj = (
              window as unknown as {
                __pmProject: {
                  writeFile: (a: string, b: string, enc: string) => Promise<void>;
                };
              }
            ).__pmProject;
            await proj.writeFile(
              "node_modules/pkg-dev-note/user-note.txt",
              "KEEP_USER_NOTE",
              "utf8",
            );
          });
          expect(
            (await runInstall(p, timings, devLock, { omit: ["dev"] }, true)).ok,
          ).toBe(true);
          expect(
            (await expectOpReject(p, "node_modules/pkg-dev-note/index.js"))
              .rejected,
          ).toBe(true);
          expect(
            await readText(p, "node_modules/pkg-dev-note/user-note.txt"),
          ).toBe("KEEP_USER_NOTE");

          expect((await runInstall(p, timings, devLock, undefined, true)).ok).toBe(
            true,
          );
          expect(await readText(p, "node_modules/pkg-dev-note/index.js")).toBe(
            "DEV_NOTE_PKG",
          );
          expect(
            await readText(p, "node_modules/pkg-dev-note/user-note.txt"),
          ).toBe("KEEP_USER_NOTE");
          await disposeProject(p, timings);
        });
        return { packWins: true, userNotePreservedAcrossOmitAndRestore: true };
      },
    );
  });

  test("legacy-tgz-store-reuse-and-cleanup", async () => {
    await runCase(
      "legacy-tgz-store-reuse-and-cleanup",
      "storage-coherence",
      async ({ profileDir, timings }) => {
        const reuseTgz = makeSimplePkgTgz("pkg-reuse", "1.0.0", [
          { path: "index.js", content: "REUSED_FROM_LEGACY_TGZ" },
        ]);
        const corruptFallbackTgz = makeSimplePkgTgz("pkg-reuse-bad", "1.0.0", [
          { path: "index.js", content: "FALLBACK_AFTER_BAD_LEGACY" },
        ]);
        // Server returns 404 for pkg-reuse so ANY network fetch would fail!
        const reuseUrl = server.registerPackage("pkg-reuse", {
          urlPath: "/registry/pkg-reuse/pkg-reuse-1.0.0.tgz",
          tgz: reuseTgz,
          mode: "http-404",
        });
        const badUrl = server.registerPackage("pkg-reuse-bad", {
          urlPath: "/registry/pkg-reuse-bad/pkg-reuse-bad-1.0.0.tgz",
          tgz: corruptFallbackTgz,
          mode: "healthy",
        });
        const lock = makeLockfile({
          "node_modules/pkg-reuse": {
            version: "1.0.0",
            resolved: reuseUrl,
          },
          "node_modules/pkg-reuse-bad": {
            version: "1.0.0",
            resolved: badUrl,
          },
        });

        await withTimedBrowser(profileDir, timings, async (p) => {
          // Seed valid legacy tgz + old extracted dir + ._resolved sentinel.
          await opfsWriteFile(
            p,
            ["stores", "pkg-reuse", "-", "pkg-reuse-1.0.0.tgz"],
            Array.from(reuseTgz),
          );
          await opfsWriteFile(
            p,
            ["stores", "pkg-reuse", "-", "pkg-reuse-1.0.0", "index.js"],
            "OLD_EXTRACTED",
          );
          await opfsWriteFile(
            p,
            ["stores", "pkg-reuse", "-", "pkg-reuse-1.0.0._resolved"],
            "",
          );
          // Seed corrupt 33B legacy tgz (should be deleted and fall back to network).
          await opfsWriteFile(
            p,
            ["stores", "pkg-reuse-bad", "-", "pkg-reuse-bad-1.0.0.tgz"],
            Array.from(makeCorruptGzip()),
          );
          // Seed another project using the legacy 0.2.12 directory fuse.link.
          await opfsWriteFile(
            p,
            ["legacy-proj-a", "node_modules", "pkg-reuse", "fuse.link"],
            "/stores/pkg-reuse/-/pkg-reuse-1.0.0\n",
          );
        });

        await withTimedBrowser(profileDir, timings, async (p) => {
          const r = await runInstall(p, timings, lock);
          expect(r.ok).toBe(true);
          await timedOp(timings, async () => {
            expect(await readText(p, "node_modules/pkg-reuse/index.js")).toBe(
              "REUSED_FROM_LEGACY_TGZ",
            );
            expect(
              await readText(p, "node_modules/pkg-reuse-bad/index.js"),
            ).toBe("FALLBACK_AFTER_BAD_LEGACY");
            const storeFiles = await walkOpfsStores(p);
            const paths = storeFiles.map((f) => f.path);
            expect(paths.some((x) => x.endsWith(".tgz"))).toBe(false);
            // Shared legacy extracted dir & ._resolved sentinel MUST be preserved for older projects.
            expect(paths.some((x) => x.endsWith("._resolved"))).toBe(true);
            expect(paths.some((x) => x.includes("/pkg-reuse-1.0.0/"))).toBe(true);
            expect(paths.some((x) => x.includes("pkg-reuse-1.0.0-") && x.endsWith(".pack"))).toBe(true);
            expect(paths.some((x) => x.includes("pkg-reuse-bad-1.0.0-") && x.endsWith(".pack"))).toBe(true);
          });
          await disposeProject(p, timings);
        });

        // Legacy Project A (0.2.12 dir fuse.link) must still read, readdir (without /stores leak), and stat without reinstalling.
        await withTimedBrowser(profileDir, timings, async (p) => {
          await mountProject(p, timings, "/legacy-proj-a");
          await timedOp(timings, async () => {
            expect(await readText(p, "node_modules/pkg-reuse/index.js")).toBe(
              "OLD_EXTRACTED",
            );
            const entries = await listDir(p, "node_modules/pkg-reuse");
            const names = entries.map((e) => e.name);
            expect(names).toContain("index.js");
            expect(names.some((n) => n.includes("/stores"))).toBe(false);
            const st = await statPath(p, "node_modules/pkg-reuse/index.js");
            expect(st.isFile).toBe(true);
            expect(st.size).toBe("OLD_EXTRACTED".length);
          });
          await disposeProject(p, timings);
        });
        expect(server.getRequestCount("pkg-reuse")).toBe(0);
        expect(server.getRequestCount("pkg-reuse-bad")).toBe(1);
        return { reuseHttpReqs: 0, corruptFallbackReqs: 1, legacyProjAReadOk: true };
      },
    );
  });

  test("fs-api-convergence-and-project-reinstall", async () => {
    await runCase(
      "fs-api-convergence-and-project-reinstall",
      "storage-coherence",
      async ({ profileDir, timings }) => {
        const sampleBin = makeDeterministicBytes(4096, 7);
        const sampleSha = sha256Hex(sampleBin);
        const tgz = makeSimplePkgTgz("pkg-fs", "1.0.0", [
          { path: "index.js", content: "FS_BASE" },
          { path: "sub/nested.txt", content: "nested-ok" },
          { path: "bin/sample.bin", content: sampleBin },
        ]);
        const url = server.registerPackage("pkg-fs", {
          urlPath: "/registry/pkg-fs/pkg-fs-1.0.0.tgz",
          tgz,
        });
        const lock = makeLockfile({
          "node_modules/pkg-fs": {
            version: "1.0.0",
            resolved: url,
            integrity: computeIntegrity(tgz),
          },
        });

        await withTimedBrowser(profileDir, timings, async (p) => {
          expect((await runInstall(p, timings, lock)).ok).toBe(true);
          await timedOp(timings, async () => {
            expect(
              (await statPath(p, "node_modules/pkg-fs/index.js")).isFile,
            ).toBe(true);
            expect(
              (await statPath(p, "node_modules/pkg-fs/sub")).isDirectory,
            ).toBe(true);
            await p.evaluate(async () => {
              const proj = (
                window as unknown as {
                  __pmProject: {
                    copyFile: (a: string, b: string) => Promise<void>;
                    writeFile: (a: string, b: string, c: string) => Promise<void>;
                  };
                }
              ).__pmProject;
              await proj.copyFile("node_modules/pkg-fs/bin/sample.bin", "copied.bin");
              await proj.writeFile("node_modules/pkg-fs/extra.txt", "extra-ok", "utf8");
            });
            expect((await readFileSha256(p, "copied.bin")).sha256).toBe(sampleSha);
            expect(await readText(p, "node_modules/pkg-fs/extra.txt")).toBe("extra-ok");
            await p.evaluate(async () => {
              const proj = (
                window as unknown as {
                  __pmProject: {
                    rm: (a: string, o?: { recursive?: boolean }) => Promise<void>;
                  };
                }
              ).__pmProject;
              await proj.rm("node_modules/pkg-fs/extra.txt");
            });
            expect(
              (await expectOpReject(p, "node_modules/pkg-fs/extra.txt")).rejected,
            ).toBe(true);
            await p.evaluate(async () => {
              const proj = (
                window as unknown as {
                  __pmProject: {
                    rm: (a: string, o?: { recursive?: boolean }) => Promise<void>;
                  };
                }
              ).__pmProject;
              await proj.rm("node_modules/pkg-fs", { recursive: true });
            });
            expect(
              (await expectOpReject(p, "node_modules/pkg-fs/index.js")).rejected,
            ).toBe(true);
          });

          const reqBefore = server.getRequestCount("pkg-fs");
          expect((await runInstall(p, timings, lock, undefined, true)).ok).toBe(true);
          expect(await readText(p, "node_modules/pkg-fs/index.js")).toBe("FS_BASE");
          await p.evaluate(async () => {
            const proj = (
              window as unknown as {
                __pmProject: {
                  rm: (a: string, o?: { recursive?: boolean }) => Promise<void>;
                };
              }
            ).__pmProject;
            await proj.rm("/edge-proj", { recursive: true });
          });
          expect(
            (await expectOpReject(p, "node_modules/pkg-fs/index.js")).rejected,
          ).toBe(true);
          await disposeProject(p, timings);

          expect((await runInstall(p, timings, lock)).ok).toBe(true);
          expect(await readText(p, "node_modules/pkg-fs/index.js")).toBe("FS_BASE");
          expect(server.getRequestCount("pkg-fs")).toBe(reqBefore);
          await disposeProject(p, timings);
        });
        return { warmRequestsAdded: 0 };
      },
    );
  });

  test("turbopack-build-consumes-installed-graph", async () => {
    await runCase(
      "turbopack-build-consumes-installed-graph",
      "storage-coherence",
      async ({ profileDir, timings }) => {
        const v1Tgz = makeSimplePkgTgz("shared-lib", "1.0.0", [
          { path: "index.js", content: 'export const value = "SHARED_LIB_V1_MARKER";\n' },
        ]);
        const v2Tgz = makeSimplePkgTgz("shared-lib", "2.0.0", [
          { path: "index.js", content: 'export const value = "SHARED_LIB_V2_MARKER";\n' },
        ]);
        const widgetTgz = makeSimplePkgTgz("@acme/widget", "1.0.0", [
          {
            path: "index.js",
            content:
              'import { value } from "shared-lib";\nexport const widgetValue = "WIDGET:" + value;\n',
          },
        ]);
        const metaTgz = makeSimplePkgTgz("pkg-meta", "1.0.0", [
          { path: "index.js", content: 'export { default as meta } from "./data.json";\n' },
          { path: "data.json", content: JSON.stringify({ tag: "PACK_JSON_OK" }) },
        ]);

        const v1Url = server.registerPackage("b-shared-v1", { urlPath: "/registry/b-shared-lib/shared-lib-1.0.0.tgz", tgz: v1Tgz });
        const v2Url = server.registerPackage("b-shared-v2", { urlPath: "/registry/b-shared-lib/shared-lib-2.0.0.tgz", tgz: v2Tgz });
        const widgetUrl = server.registerPackage("b-widget", { urlPath: "/registry/@acme/b-widget/widget-1.0.0.tgz", tgz: widgetTgz });
        const metaUrl = server.registerPackage("b-meta", { urlPath: "/registry/b-meta/pkg-meta-1.0.0.tgz", tgz: metaTgz });

        const lock = makeLockfile({
          "node_modules/shared-lib": { version: "1.0.0", resolved: v1Url, integrity: computeIntegrity(v1Tgz) },
          "node_modules/@acme/widget": { version: "1.0.0", resolved: widgetUrl, integrity: computeIntegrity(widgetTgz) },
          "node_modules/@acme/widget/node_modules/shared-lib": { version: "2.0.0", resolved: v2Url, integrity: computeIntegrity(v2Tgz) },
          "node_modules/pkg-meta": { version: "1.0.0", resolved: metaUrl, integrity: computeIntegrity(metaTgz) },
        });

        const cfg = JSON.stringify({
          entry: [{ import: "./src/index.js", name: "main" }],
          output: { path: "./dist", filename: "[name].js", clean: true },
          sourceMaps: false,
          optimization: { minify: false },
        });
        const pkgJson = JSON.stringify({ name: "edge-build-app", version: "1.0.0", type: "module" });
        const entry = [
          'import { value as v1 } from "shared-lib";',
          'import { widgetValue } from "@acme/widget";',
          'import { meta } from "pkg-meta";',
          'globalThis.__EDGE_BUILD_RESULT__ = [v1, widgetValue, meta.tag].join("|");',
          "console.log(globalThis.__EDGE_BUILD_RESULT__);",
        ].join("\n");

        await withTimedBrowser(profileDir, timings, async (p) => {
          expect((await runInstall(p, timings, lock)).ok).toBe(true);
          await timedOp(timings, async () => {
            await p.evaluate(
              async ({ pj, c, e }) => {
                const proj = (
                  window as unknown as {
                    __pmProject: {
                      writeFile: (a: string, b: string, enc: string) => Promise<void>;
                      mkdir: (a: string, o?: { recursive?: boolean }) => Promise<void>;
                    };
                  }
                ).__pmProject;
                await proj.writeFile("package.json", pj, "utf8");
                await proj.writeFile("utoopack.json", c, "utf8");
                await proj.mkdir("src", { recursive: true });
                await proj.writeFile("src/index.js", e, "utf8");
              },
              { pj: pkgJson, c: cfg, e: entry },
            );
          });

          const buildAndCheck = async (cleanup: boolean) => {
            const out = await timedOp(timings, () =>
              p.evaluate(async (clean) => {
                const proj = (
                  window as unknown as {
                    __pmProject: {
                      build: (o?: { cleanup?: boolean }) => Promise<{
                        issues?: Array<{ severity?: string }>;
                      }>;
                      readdir: (d: string) => Promise<Array<{ name: string; isFile: () => boolean }>>;
                      readFile: (f: string, enc: "utf8") => Promise<string>;
                    };
                  }
                ).__pmProject;
                const r = await proj.build(clean ? { cleanup: true } : undefined);
                const js = (await proj.readdir("dist"))
                  .filter((e) => e.isFile() && e.name.endsWith(".js"))
                  .map((e) => e.name);
                const text = (
                  await Promise.all(
                    js.map((name) => proj.readFile(`dist/${name}`, "utf8")),
                  )
                ).join("\n");
                return { issues: r.issues || [], text, js };
              }, cleanup),
            );
            expect(
              out.issues.filter(
                (i) => i.severity === "fatal" || i.severity === "error",
              ),
            ).toHaveLength(0);
            expect(out.text).toContain("SHARED_LIB_V1_MARKER");
            expect(out.text).toContain("SHARED_LIB_V2_MARKER");
            expect(out.text).toContain("PACK_JSON_OK");
            return out.js;
          };

          const jsFiles = await buildAndCheck(false);
          const reqsBefore = server.getTotalRequests();
          await p.evaluate(async () => {
            const proj = (
              window as unknown as {
                __pmProject: {
                  rm: (a: string, o?: { recursive?: boolean }) => Promise<void>;
                };
              }
            ).__pmProject;
            await proj.rm("node_modules", { recursive: true });
          });
          expect((await runInstall(p, timings, lock, undefined, true)).ok).toBe(true);
          expect(server.getTotalRequests()).toBe(reqsBefore);
          await buildAndCheck(true);
          await disposeProject(p, timings);
          return { jsFiles };
        });
        return { warmRequestsAdded: 0 };
      },
    );
  });

  test("workspace-link-switch-nested-pack-and-build", async () => {
    await runCase(
      "workspace-link-switch-nested-pack-and-build",
      "storage-coherence",
      async ({ profileDir, timings }) => {
        const demoV1Tgz = makeSimplePkgTgz("demo", "1.0.0", [
          { path: "index.js", content: 'export const demo = "REGISTRY_DEMO_V1";\n' },
        ]);
        const helperV1Tgz = makeSimplePkgTgz("helper", "1.0.0", [
          { path: "index.js", content: 'export const helper = "ROOT_HELPER_V1";\n' },
        ]);
        const helperV2Tgz = makeSimplePkgTgz("helper", "2.0.0", [
          { path: "index.js", content: 'export const helper = "NESTED_HELPER_V2";\n' },
        ]);
        const demoV1Url = server.registerPackage("ws-demo-v1", {
          urlPath: "/registry/ws-demo/demo-1.0.0.tgz",
          tgz: demoV1Tgz,
        });
        const helperV1Url = server.registerPackage("ws-helper-v1", {
          urlPath: "/registry/ws-helper/helper-1.0.0.tgz",
          tgz: helperV1Tgz,
        });
        const helperV2Url = server.registerPackage("ws-helper-v2", {
          urlPath: "/registry/ws-helper/helper-2.0.0.tgz",
          tgz: helperV2Tgz,
        });

        const lockV1 = makeLockfile({
          "node_modules/demo": {
            version: "1.0.0",
            resolved: demoV1Url,
            integrity: computeIntegrity(demoV1Tgz),
          },
          "node_modules/helper": {
            version: "1.0.0",
            resolved: helperV1Url,
            integrity: computeIntegrity(helperV1Tgz),
          },
        });
        const lockV2 = makeLockfile({
          "packages/demo": { version: "2.0.0" },
          "node_modules/demo": { link: true, resolved: "packages/demo" },
          "node_modules/helper": {
            version: "1.0.0",
            resolved: helperV1Url,
            integrity: computeIntegrity(helperV1Tgz),
          },
          "packages/demo/node_modules/helper": {
            version: "2.0.0",
            resolved: helperV2Url,
            integrity: computeIntegrity(helperV2Tgz),
          },
        });

        const cfg = JSON.stringify({
          entry: [{ import: "./src/index.js", name: "main" }],
          output: { path: "./dist", filename: "[name].js", clean: true },
          sourceMaps: false,
          optimization: { minify: false },
        });
        const rootPkg = JSON.stringify({
          name: "edge-ws-app",
          version: "1.0.0",
          type: "module",
        });
        const demoPkg = JSON.stringify({
          name: "demo",
          version: "2.0.0",
          type: "module",
          main: "index.js",
        });
        const entry = [
          'import { demo } from "demo";',
          'import { helper as rootHelper } from "helper";',
          "console.log(demo, rootHelper);",
        ].join("\n");

        const seedApp = async (p: Page, demoCode: string) => {
          await p.evaluate(
            async ({ rp, c, e, dp, dc }) => {
              const proj = (
                window as unknown as {
                  __pmProject: {
                    writeFile: (a: string, b: string, enc: string) => Promise<void>;
                    mkdir: (a: string, o?: { recursive?: boolean }) => Promise<void>;
                  };
                }
              ).__pmProject;
              await proj.writeFile("package.json", rp, "utf8");
              await proj.writeFile("utoopack.json", c, "utf8");
              await proj.mkdir("src", { recursive: true });
              await proj.writeFile("src/index.js", e, "utf8");
              await proj.mkdir("packages/demo", { recursive: true });
              await proj.writeFile("packages/demo/package.json", dp, "utf8");
              await proj.writeFile("packages/demo/index.js", dc, "utf8");
            },
            { rp: rootPkg, c: cfg, e: entry, dp: demoPkg, dc: demoCode },
          );
        };

        const runBuild = async (p: Page) => {
          return await p.evaluate(async () => {
            const proj = (
              window as unknown as {
                __pmProject: {
                  build: (o?: { cleanup?: boolean }) => Promise<{
                    issues?: Array<{ severity?: string; title?: string }>;
                  }>;
                  readdir: (d: string) => Promise<Array<{ name: string; isFile: () => boolean }>>;
                  readFile: (f: string, enc: "utf8") => Promise<string>;
                };
              }
            ).__pmProject;
            const r = await proj.build({ cleanup: true });
            const js = (await proj.readdir("dist"))
              .filter((e) => e.isFile() && e.name.endsWith(".js"))
              .map((e) => e.name);
            const text = (
              await Promise.all(js.map((name) => proj.readFile(`dist/${name}`, "utf8")))
            ).join("\n");
            return { issues: r.issues || [], text };
          });
        };

        const demoV2Code =
          'import { helper } from "helper";\nexport const demo = "WORKSPACE_DEMO_V2:" + helper;\n';
        const demoV2Edited =
          'import { helper } from "helper";\nexport const demo = "WORKSPACE_DEMO_V2_EDITED:" + helper;\n';

        // 1. Switch from registry demo@1.0.0 to workspace packages/demo@2.0.0.
        await withTimedBrowser(profileDir, timings, async (p) => {
          expect((await runInstall(p, timings, lockV1)).ok).toBe(true);
          await seedApp(p, demoV2Code);
          const b1 = await runBuild(p);
          expect(b1.issues.filter((i) => i.severity === "error" || i.severity === "fatal")).toHaveLength(0);
          expect(b1.text).toContain("REGISTRY_DEMO_V1");

          expect((await runInstall(p, timings, lockV2, undefined, true)).ok).toBe(true);
          expect(await readText(p, "node_modules/demo/index.js")).toBe(demoV2Code);
          expect(
            await readText(p, "node_modules/demo/node_modules/helper/index.js"),
          ).toContain("NESTED_HELPER_V2");

          const b2 = await runBuild(p);
          expect(b2.issues.filter((i) => i.severity === "error" || i.severity === "fatal")).toHaveLength(0);
          expect(b2.text).toContain("WORKSPACE_DEMO_V2");
          expect(b2.text).toContain("NESTED_HELPER_V2");
          expect(b2.text).toContain("ROOT_HELPER_V1");
          expect(b2.text).not.toContain("REGISTRY_DEMO_V1");
          await disposeProject(p, timings);
        });

        // 2. Edit workspace source and verify a new session/build picks up the edit.
        await withTimedBrowser(profileDir, timings, async (p) => {
          await mountProject(p, timings);
          await seedApp(p, demoV2Edited);
          const b3 = await runBuild(p);
          expect(b3.issues.filter((i) => i.severity === "error" || i.severity === "fatal")).toHaveLength(0);
          expect(b3.text).toContain("WORKSPACE_DEMO_V2_EDITED");
          expect(b3.text).toContain("NESTED_HELPER_V2");
          await disposeProject(p, timings);
        });

        // 3. Clean browser profile installs workspace link and builds cleanly.
        const cleanProfile = makeTempProfileDir("ws-clean");
        try {
          await withTimedBrowser(cleanProfile, timings, async (p) => {
            await mountProject(p, timings);
            await seedApp(p, demoV2Code);
            expect((await runInstall(p, timings, lockV2, undefined, true)).ok).toBe(true);
            const bc = await runBuild(p);
            expect(bc.issues.filter((i) => i.severity === "error" || i.severity === "fatal")).toHaveLength(0);
            expect(bc.text).toContain("WORKSPACE_DEMO_V2");
            expect(bc.text).toContain("NESTED_HELPER_V2");
            expect(bc.text).toContain("ROOT_HELPER_V1");
            await disposeProject(p, timings);
          });
        } finally {
          fs.rmSync(cleanProfile, { recursive: true, force: true });
        }
        return { switchBuildOk: true, cleanBuildOk: true, editReloadOk: true };
      },
    );
  });

  test("cross-tab-omit-invalidates-memory-cache", async () => {
    await runCase(
      "cross-tab-omit-invalidates-memory-cache",
      "storage-coherence",
      async ({ profileDir, timings }) => {
        const prodTgz = makeSimplePkgTgz("ct-prod", "1.0.0", [
          { path: "index.js", content: "CT_PROD_OK" },
        ]);
        const devTgz = makeSimplePkgTgz("ct-dev", "1.0.0", [
          { path: "index.js", content: "CT_DEV_OK" },
        ]);
        const prodUrl = server.registerPackage("ct-prod", {
          urlPath: "/registry/ct-prod/ct-prod-1.0.0.tgz",
          tgz: prodTgz,
        });
        const devUrl = server.registerPackage("ct-dev", {
          urlPath: "/registry/ct-dev/ct-dev-1.0.0.tgz",
          tgz: devTgz,
        });
        const lock = makeLockfile({
          "node_modules/ct-prod": {
            version: "1.0.0",
            resolved: prodUrl,
            integrity: computeIntegrity(prodTgz),
          },
          "node_modules/ct-dev": {
            version: "1.0.0",
            dev: true,
            resolved: devUrl,
            integrity: computeIntegrity(devTgz),
          },
        });

        await withTimedBrowser(
          profileDir,
          timings,
          async (tabA, context, attachErrorListener) => {
            expect((await runInstall(tabA, timings, lock)).ok).toBe(true);
            expect(await readText(tabA, "node_modules/ct-dev/index.js")).toBe(
              "CT_DEV_OK",
            );

            const tabB = await context.newPage();
            attachErrorListener(tabB);
            await tabB.goto(`${server.baseUrl}/harness.html`, {
              waitUntil: "load",
            });
            await tabB.waitForFunction(
              () => Boolean((window as unknown as Record<string, unknown>).__pmHarness),
              null,
              { timeout: 15_000 },
            );
            await mountProject(tabB, timings);
            expect(await readText(tabB, "node_modules/ct-dev/index.js")).toBe(
              "CT_DEV_OK",
            );

            // Tab B omits dev deps first; Tab A still has warm memory cache.
            expect(
              (await runInstall(tabB, timings, lock, { omit: ["dev"] }, true))
                .ok,
            ).toBe(true);
            expect(
              (await expectOpReject(tabB, "node_modules/ct-dev/index.js"))
                .rejected,
            ).toBe(true);

            // Now Tab A omits dev deps -> MUST invalidate Tab A's stale cache.
            expect(
              (await runInstall(tabA, timings, lock, { omit: ["dev"] }, true))
                .ok,
            ).toBe(true);
            expect(
              (await expectOpReject(tabA, "node_modules/ct-dev/index.js"))
                .rejected,
            ).toBe(true);
            expect(await readText(tabA, "node_modules/ct-prod/index.js")).toBe(
              "CT_PROD_OK",
            );

            await disposeProject(tabB, timings);
            await tabB.close();
            await disposeProject(tabA, timings);
          },
        );
        return { crossTabInvalidated: true };
      },
    );
  });

  test("omit-fails-when-fuse-link-locked-and-recovers", async () => {
    await runCase(
      "omit-fails-when-fuse-link-locked-and-recovers",
      "storage-coherence",
      async ({ profileDir, timings }) => {
        const lockedTgz = makeSimplePkgTgz("lk-dev", "1.0.0", [
          { path: "index.js", content: "LOCKED_DEV_OK" },
        ]);
        const otherTgz = makeSimplePkgTgz("lk-other", "1.0.0", [
          { path: "index.js", content: "OTHER_DEV_OK" },
        ]);
        const lockedUrl = server.registerPackage("lk-dev", {
          urlPath: "/registry/lk-dev/lk-dev-1.0.0.tgz",
          tgz: lockedTgz,
        });
        const otherUrl = server.registerPackage("lk-other", {
          urlPath: "/registry/lk-other/lk-other-1.0.0.tgz",
          tgz: otherTgz,
        });
        const lock = makeLockfile({
          "node_modules/lk-dev": {
            version: "1.0.0",
            dev: true,
            resolved: lockedUrl,
            integrity: computeIntegrity(lockedTgz),
          },
          "node_modules/lk-other": {
            version: "1.0.0",
            dev: true,
            resolved: otherUrl,
            integrity: computeIntegrity(otherTgz),
          },
        });

        await withTimedBrowser(profileDir, timings, async (p) => {
          expect((await runInstall(p, timings, lock)).ok).toBe(true);
          expect(await readText(p, "node_modules/lk-dev/index.js")).toBe(
            "LOCKED_DEV_OK",
          );
          expect(await readText(p, "node_modules/lk-other/index.js")).toBe(
            "OTHER_DEV_OK",
          );

          // Hold an exclusive SyncAccessHandle on lk-dev/fuse.link from a DedicatedWorker.
          await p.evaluate(async () => {
            const workerSrc = `
              let handle = null;
              self.onmessage = async (e) => {
                try {
                  if (e.data === "lock") {
                    const root = await navigator.storage.getDirectory();
                    const proj = await root.getDirectoryHandle("edge-proj");
                    const nm = await proj.getDirectoryHandle("node_modules");
                    const pkg = await nm.getDirectoryHandle("lk-dev");
                    const fh = await pkg.getFileHandle("fuse.link");
                    handle = await fh.createSyncAccessHandle();
                    self.postMessage({ ok: true, step: "locked" });
                  } else if (e.data === "unlock") {
                    if (handle) { handle.close(); handle = null; }
                    self.postMessage({ ok: true, step: "unlocked" });
                  }
                } catch (err) {
                  self.postMessage({ ok: false, error: err?.message || String(err) });
                }
              };
            `;
            const url = URL.createObjectURL(
              new Blob([workerSrc], { type: "text/javascript" }),
            );
            const w = new Worker(url);
            (window as unknown as { __lkWorker: Worker; __lkWorkerUrl: string }).__lkWorker = w;
            (window as unknown as { __lkWorkerUrl: string }).__lkWorkerUrl = url;
            await new Promise<void>((resolve, reject) => {
              w.onmessage = (ev) =>
                ev.data.ok ? resolve() : reject(new Error(ev.data.error));
              w.onerror = (ev) => reject(new Error(ev.message || "worker error"));
              w.postMessage("lock");
            });
          });

          const lockedRes = await runInstall(
            p,
            timings,
            lock,
            { omit: ["dev"] },
            true,
          );
          expect(lockedRes.ok).toBe(false);
          // Partial omit must still remove and invalidate lk-other while lk-dev stays readable.
          expect(
            (await expectOpReject(p, "node_modules/lk-other/index.js")).rejected,
          ).toBe(true);
          expect(await readText(p, "node_modules/lk-dev/index.js")).toBe(
            "LOCKED_DEV_OK",
          );

          // Release lock and retry omit -> must succeed and remove lk-dev.
          await p.evaluate(async () => {
            const w = (window as unknown as { __lkWorker: Worker; __lkWorkerUrl: string });
            await new Promise<void>((resolve, reject) => {
              w.__lkWorker.onmessage = (ev) =>
                ev.data.ok ? resolve() : reject(new Error(ev.data.error));
              w.__lkWorker.postMessage("unlock");
            });
            w.__lkWorker.terminate();
            URL.revokeObjectURL(w.__lkWorkerUrl);
          });

          const retryRes = await runInstall(
            p,
            timings,
            lock,
            { omit: ["dev"] },
            true,
          );
          expect(retryRes.ok).toBe(true);
          expect(
            (await expectOpReject(p, "node_modules/lk-dev/index.js")).rejected,
          ).toBe(true);

          await disposeProject(p, timings);
        });
        return { lockErrorPropagated: true, recoveredAfterUnlock: true };
      },
    );
  });
});
