import { expect, type Page, test } from "@playwright/test";

const OPEN_LOG_PATTERN = /\[persistent-cache\] open: (.*)/;
const SAVED_LOG_PATTERN = /\[persistent-cache\] saved: (.*)/;
const INVALIDATED_WARN_PATTERN = /Turbopack's persistent cache has been deleted/;
const BUILD_LOG_PATTERN = /build finished in (.*)/;
const DEV_BUILD_LOG_PATTERN = /dev build finished in (.*)/;
const INVALID_EVICTION_WARN_PATTERN = /Invalid turbopackMemoryEviction value/;
const FATAL_CONSOLE_PATTERNS = [
  /Worker: Dependency/i,
  /Failed to install dependencies/i,
  /Installation failed/i,
  /panic/i,
];

const REGISTRY = process.env.UTOO_E2E_REGISTRY || "https://registry.npmjs.org";

const COMMON_TSCONFIG = JSON.stringify(
  {
    compilerOptions: {
      target: "ES2022",
      lib: ["ES2022", "DOM", "DOM.Iterable"],
      module: "ESNext",
      moduleResolution: "Bundler",
      jsx: "react-jsx",
      strict: true,
      skipLibCheck: true,
      esModuleInterop: true,
      resolveJsonModule: true,
    },
    include: ["src"],
  },
  null,
  2,
);

const REACT_PKG_JSON = JSON.stringify(
  {
    name: "stress-react-app",
    private: true,
    version: "1.0.0",
    dependencies: {
      react: "^19.1.0",
      "react-dom": "^19.1.0",
    },
  },
  null,
  2,
);

const INDEX_TSX = `import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App";
import "./styles.css";

const container =
  document.getElementById("root") ??
  document.body.appendChild(document.createElement("div"));
createRoot(container).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
`;

const collectConsoleMessages = (page: Page) => {
  const messages: string[] = [];
  page.on("console", (message) => {
    messages.push(message.text());
  });
  return messages;
};

const stripAnsi = (value: string) =>
  // biome-ignore lint/suspicious/noControlCharactersInRegex: console logs contain ANSI color escapes
  value.replace(/\u001b\[[0-9;]*m/g, "");

const waitForConsoleMatch = async (
  messages: string[],
  pattern: RegExp,
  startIndex = 0,
  timeoutMs = 20_000,
) => {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    for (let i = startIndex; i < messages.length; i += 1) {
      const cleaned = stripAnsi(messages[i]);
      if (pattern.test(cleaned)) {
        return cleaned;
      }
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(
    `Timed out waiting for console pattern ${pattern} after index ${startIndex}`,
  );
};

const waitForProjectReady = async (page: Page) => {
  await page.waitForFunction(
    () => Boolean((window as unknown as { project?: unknown }).project),
    { timeout: 60_000 },
  );
};

const cleanProjectRoot = async (page: Page) => {
  await page.evaluate(async () => {
    const project = (window as any).project;
    const entries = await project.readdir(".");
    for (const entry of entries) {
      await project.rm(entry.name, { recursive: true });
    }
  });
};

const writeFiles = async (page: Page, files: Record<string, string>) => {
  await page.evaluate(async (entries) => {
    const project = (window as any).project;
    const createdDirs = new Set<string>();
    for (const [filePath, content] of Object.entries(entries)) {
      const lastSlash = filePath.lastIndexOf("/");
      if (lastSlash !== -1) {
        const dirPath = filePath.slice(0, lastSlash);
        if (!createdDirs.has(dirPath)) {
          await project.mkdir(dirPath, { recursive: true });
          createdDirs.add(dirPath);
        }
      }
      await project.writeFile(filePath, content, "utf8");
    }
  }, files);
};

const installDeps = async (page: Page) => {
  return page.evaluate(async (registry) => {
    const project = (window as any).project;
    const start = performance.now();
    const lockfile: string = await project.deps({
      registry,
      concurrency: 20,
    });
    await project.writeFile("package-lock.json", lockfile, "utf8");
    await project.install(lockfile, { maxConcurrentDownloads: 20 });
    return Math.round(performance.now() - start);
  }, REGISTRY);
};

const setupFreshProject = async (
  page: Page,
  files: Record<string, string>,
  extraFilesAfterInstall?: Record<string, string>,
) => {
  await page.goto("/?e2eEmptyProject=1");
  await waitForProjectReady(page);
  await cleanProjectRoot(page);
  await writeFiles(page, files);
  const installMs = await installDeps(page);
  if (extraFilesAfterInstall) {
    await writeFiles(page, extraFilesAfterInstall);
  }
  return installMs;
};

type BuildInspectResult = {
  elapsedMs: number;
  fatalIssues: Array<{ severity?: string; title?: unknown; filePath?: string }>;
  jsFiles: string[];
  bundleJs: string;
  cacheVersions: string[];
  cacheVersion: string;
  versionEntries: string[];
  slotFiles: string[];
  manifest: { activeSlot: "a" | "b"; generation: number; checksum: number } | null;
  manifestRaw: string;
  activeSlotFile: string;
  cacheSize: number;
  cacheMagic: string;
};

const runBuild = async (
  page: Page,
  options: {
    outputPath?: string;
    cacheDirectory?: string;
    persistentCaching?: boolean;
    ignorePersistentCache?: boolean;
    cleanup?: boolean;
    mode?: "development" | "production";
    outputClean?: boolean;
    define?: Record<string, string>;
    turbopackMemoryEviction?: boolean | "auto" | "full" | string;
    turbopackGc?: boolean;
  } = {},
): Promise<BuildInspectResult> => {
  const outPath = options.outputPath ?? ".stress-dist";
  const cacheBase = options.cacheDirectory ?? ".turbopack";
  return page.evaluate(
    async ({ opts, outDir, cacheRoot }) => {
      const project = (window as any).project;
      const start = performance.now();
      const res = await project.build({
        ...(opts.persistentCaching === undefined
          ? {}
          : { persistentCaching: opts.persistentCaching }),
        ...(opts.ignorePersistentCache === undefined
          ? {}
          : { ignorePersistentCache: opts.ignorePersistentCache }),
        ...(opts.cleanup === undefined ? {} : { cleanup: opts.cleanup }),
        config: {
          entry: [{ import: "./src/index.tsx", name: "index" }],
          output: {
            path: outDir,
            publicPath: `/preview/${outDir}`,
            clean: opts.outputClean ?? true,
          },
          ...(opts.cacheDirectory === undefined
            ? {}
            : { cacheDirectory: opts.cacheDirectory }),
          ...(opts.mode === undefined ? {} : { mode: opts.mode }),
          ...(opts.define === undefined ? {} : { define: opts.define }),
          ...(opts.turbopackMemoryEviction === undefined
            ? {}
            : { turbopackMemoryEviction: opts.turbopackMemoryEviction }),
          ...(opts.turbopackGc === undefined
            ? {}
            : { turbopackGc: opts.turbopackGc }),
          nodePolyFill: true,
        },
      });
      const elapsedMs = Math.round(performance.now() - start);
      const issues: Array<{
        severity?: string;
        title?: unknown;
        filePath?: string;
      }> = Array.isArray(res?.issues) ? res.issues : [];
      const fatalIssues = issues.filter(
        (issue) =>
          issue.severity === "error" ||
          issue.severity === "fatal" ||
          issue.severity === "bug",
      );

      const jsFiles: string[] = [];
      let bundleJs = "";
      const walk = async (dir: string): Promise<void> => {
        let entries: Array<{ name: string; isDirectory: () => boolean }> = [];
        try {
          entries = await project.readdir(dir);
        } catch {
          return;
        }
        for (const entry of entries) {
          const full = `${dir}/${entry.name}`;
          if (entry.isDirectory()) {
            await walk(full);
          } else if (entry.name.endsWith(".js")) {
            jsFiles.push(full.replace(new RegExp(`^${outDir}/`), ""));
            bundleJs += `\n${await project.readFile(full, "utf8")}`;
          }
        }
      };
      await walk(outDir);
      jsFiles.sort();

      const cacheVersions: string[] = [];
      try {
        const entries = await project.readdir(`${cacheRoot}/.cache/turbopack`);
        for (const entry of entries) {
          if (entry.isDirectory()) {
            cacheVersions.push(entry.name);
          }
        }
      } catch {
        // cache dir absent
      }

      let cacheVersion = "";
      let versionEntries: string[] = [];
      let slotFiles: string[] = [];
      let manifest: {
        activeSlot: "a" | "b";
        generation: number;
        checksum: number;
      } | null = null;
      let manifestRaw = "";
      let activeSlotFile = "";
      let cacheSize = 0;
      let cacheMagic = "";

      if (cacheVersions.length > 0) {
        cacheVersion = cacheVersions[0];
        const versionDir = `${cacheRoot}/.cache/turbopack/${cacheVersion}`;
        const entries = await project.readdir(versionDir);
        versionEntries = entries
          .map((e: { name: string }) => e.name)
          .sort();
        slotFiles = versionEntries.filter(
          (name: string) => name.startsWith("slot-") && name.endsWith(".bin"),
        );
        try {
          manifestRaw = await project.readFile(
            `${versionDir}/manifest.json`,
            "utf8",
          );
          manifest = JSON.parse(manifestRaw);
          if (manifest) {
            activeSlotFile = `slot-${manifest.activeSlot}.bin`;
            const bytes: Uint8Array = await project.readFile(
              `${versionDir}/${activeSlotFile}`,
            );
            cacheSize = bytes.byteLength;
            cacheMagic = String.fromCharCode(...bytes.slice(0, 16));
          }
        } catch {
          // manifest or slot may be missing/corrupted
        }
      }

      return {
        elapsedMs,
        fatalIssues,
        jsFiles,
        bundleJs,
        cacheVersions,
        cacheVersion,
        versionEntries,
        slotFiles,
        manifest,
        manifestRaw,
        activeSlotFile,
        cacheSize,
        cacheMagic,
      };
    },
    { opts: options, outDir: outPath, cacheRoot: cacheBase },
  );
};

const parseKv = (line: string): Record<string, string> => {
  const out: Record<string, string> = {};
  for (const m of line.matchAll(/([a-zA-Z_]+)=([^,\s]+)/g)) {
    out[m[1]] = m[2];
  }
  return out;
};

const assertNoUnexpectedErrors = (
  consoleMessages: string[],
  pageErrors: string[],
  allowPatterns: RegExp[] = [],
) => {
  const fatal = consoleMessages
    .map(stripAnsi)
    .filter(
      (msg) =>
        !allowPatterns.some((allow) => allow.test(msg)) &&
        FATAL_CONSOLE_PATTERNS.some((pattern) => pattern.test(msg)),
    );
  expect(fatal).toEqual([]);
  expect(pageErrors).toEqual([]);
};

// ============================================================================
// Case 1: Offline structural mutations (delete, rename, barrel, tsconfig paths, node_modules)
// ============================================================================
test("@stress case 1: offline delete, rename, barrel, tsconfig paths, and node_modules edit", async ({
  page,
}) => {
  test.setTimeout(5 * 60 * 1000);
  const consoleMessages = collectConsoleMessages(page);
  const pageErrors: string[] = [];
  page.on("pageerror", (err) => pageErrors.push(err.message));

  const tsconfigV1 = JSON.stringify(
    {
      compilerOptions: {
        target: "ES2022",
        lib: ["ES2022", "DOM", "DOM.Iterable"],
        module: "ESNext",
        moduleResolution: "Bundler",
        jsx: "react-jsx",
        strict: true,
        skipLibCheck: true,
        esModuleInterop: true,
        resolveJsonModule: true,
        paths: {
          "@alias/*": ["./src/aliased/v1/*"],
        },
      },
      include: ["src"],
    },
    null,
    2,
  );

  await setupFreshProject(
    page,
    {
      "package.json": REACT_PKG_JSON,
      "tsconfig.json": tsconfigV1,
      "src/index.tsx": INDEX_TSX,
      "src/styles.css": "body { margin: 0; }\n",
      "src/components/TempWidget.tsx": `export function TempWidget() { return <div>TEMP_WIDGET_ALIVE</div>; }\n`,
      "src/components/OldCard.tsx": `export function OldCard() { return <div>OLD_CARD_V1</div>; }\n`,
      "src/utils/barrel.ts": `export { OldCard as ActiveCard } from "../components/OldCard";\n`,
      "src/aliased/v1/greeting.ts": `export const GREETING = "ALIAS_V1";\n`,
      "src/aliased/v2/greeting.ts": `export const GREETING = "ALIAS_V2";\n`,
      "src/App.tsx": `import { TempWidget } from "./components/TempWidget";
import { ActiveCard } from "./utils/barrel";
import { GREETING } from "@alias/greeting";
import { LOCAL_TAG } from "local-stress-pkg";
export function App() {
  return <div><TempWidget /><ActiveCard /><span>{GREETING}</span><span>{LOCAL_TAG}</span></div>;
}
`,
    },
    {
      "node_modules/local-stress-pkg/package.json": JSON.stringify({
        name: "local-stress-pkg",
        version: "1.0.0",
        main: "index.js",
      }),
      "node_modules/local-stress-pkg/index.js": `export const LOCAL_TAG = "LOCAL_PKG_V1";\n`,
    },
  );

  const s1Start = consoleMessages.length;
  const s1 = await runBuild(page, { persistentCaching: true });
  expect(s1.fatalIssues).toEqual([]);
  expect(s1.bundleJs).toContain("TEMP_WIDGET_ALIVE");
  expect(s1.bundleJs).toContain("OLD_CARD_V1");
  expect(s1.bundleJs).toContain("ALIAS_V1");
  expect(s1.bundleJs).toContain("LOCAL_PKG_V1");
  const s1Open = await waitForConsoleMatch(consoleMessages, OPEN_LOG_PATTERN, s1Start);
  expect(s1Open).toContain("hit=false");
  await waitForConsoleMatch(consoleMessages, SAVED_LOG_PATTERN, s1Start);

  // Offline structural mutations: delete TempWidget, move OldCard -> deep/nested/dir/MovedCard,
  // update barrel & tsconfig paths v1 -> v2
  const tsconfigV2 = tsconfigV1.replace("./src/aliased/v1/*", "./src/aliased/v2/*");
  await page.evaluate(async () => {
    const project = (window as any).project;
    await project.rm("src/components/TempWidget.tsx");
    await project.rm("src/components/OldCard.tsx");
  });
  await writeFiles(page, {
    "tsconfig.json": tsconfigV2,
    "src/deep/nested/dir/MovedCard.tsx": `export function MovedCard() { return <div>MOVED_CARD_OK</div>; }\n`,
    "src/utils/barrel.ts": `export { MovedCard as ActiveCard } from "../deep/nested/dir/MovedCard";\n`,
    "src/App.tsx": `import { ActiveCard } from "./utils/barrel";
import { GREETING } from "@alias/greeting";
import { LOCAL_TAG } from "local-stress-pkg";
export function App() {
  return <div><ActiveCard /><span>{GREETING}</span><span>{LOCAL_TAG}</span></div>;
}
`,
  });

  await page.reload();
  await waitForProjectReady(page);
  const s2Start = consoleMessages.length;
  const s2 = await runBuild(page, { persistentCaching: true });
  const s2Open = await waitForConsoleMatch(consoleMessages, OPEN_LOG_PATTERN, s2Start);
  console.log("[STRESS CASE 1 structural]", {
    openLog: s2Open,
    elapsedMs: s2.elapsedMs,
    hasTemp: s2.bundleJs.includes("TEMP_WIDGET_ALIVE"),
    hasOldCard: s2.bundleJs.includes("OLD_CARD_V1"),
    hasMovedCard: s2.bundleJs.includes("MOVED_CARD_OK"),
    hasAliasV1: s2.bundleJs.includes("ALIAS_V1"),
    hasAliasV2: s2.bundleJs.includes("ALIAS_V2"),
  });
  expect(s2.fatalIssues).toEqual([]);
  expect(s2Open).toContain("hit=true");
  expect(s2Open).toContain("state=cached");
  expect(s2.bundleJs).not.toContain("TEMP_WIDGET_ALIVE");
  expect(s2.bundleJs).not.toContain("OLD_CARD_V1");
  expect(s2.bundleJs).not.toContain("ALIAS_V1");
  expect(s2.bundleJs).toContain("MOVED_CARD_OK");
  expect(s2.bundleJs).toContain("ALIAS_V2");

  // Offline edit inside node_modules (probes whether persistent cache detects node_modules drift)
  await writeFiles(page, {
    "node_modules/local-stress-pkg/index.js": `export const LOCAL_TAG = "LOCAL_PKG_V2";\n`,
  });
  await page.reload();
  await waitForProjectReady(page);
  const s3Start = consoleMessages.length;
  const s3 = await runBuild(page, { persistentCaching: true });
  const s3Open = await waitForConsoleMatch(consoleMessages, OPEN_LOG_PATTERN, s3Start);
  const s3Saved = await waitForConsoleMatch(consoleMessages, SAVED_LOG_PATTERN, s3Start);
  console.log("[STRESS CASE 1 node_modules edit]", {
    openLog: s3Open,
    savedLog: s3Saved,
    elapsedMs: s3.elapsedMs,
    hasLocalPkgV1: s3.bundleJs.includes("LOCAL_PKG_V1"),
    hasLocalPkgV2: s3.bundleJs.includes("LOCAL_PKG_V2"),
  });
  expect(s3.fatalIssues).toEqual([]);
  expect(s3.bundleJs).toContain("LOCAL_PKG_V2");
  expect(s3.bundleJs).not.toContain("LOCAL_PKG_V1");

  assertNoUnexpectedErrors(consoleMessages, pageErrors);
});

// ============================================================================
// Case 2: Circular deps, dynamic import chunks, and broken-graph recovery
// ============================================================================
test("@stress case 2: circular deps, dynamic import chunks, and broken-graph recovery", async ({
  page,
}) => {
  test.setTimeout(5 * 60 * 1000);
  const consoleMessages = collectConsoleMessages(page);
  const pageErrors: string[] = [];
  page.on("pageerror", (err) => pageErrors.push(err.message));

  await setupFreshProject(page, {
    "package.json": REACT_PKG_JSON,
    "tsconfig.json": COMMON_TSCONFIG,
    "src/index.tsx": INDEX_TSX,
    "src/styles.css": "body { margin: 0; }\n",
    "src/cycle/a.ts": `import { bLabel } from "./b";
export const aValue = "CYCLE_A";
export function readCycle() { return aValue + ":" + bLabel() + ":CYCLE_OK"; }
`,
    "src/cycle/b.ts": `import { aValue } from "./a";
export function bLabel() { return "CYCLE_B_FROM_" + aValue; }
`,
    "src/lazy/HeavyPane.tsx": `export default function HeavyPane() { return <div>LAZY_V1</div>; }\n`,
    "src/App.tsx": `import { lazy, Suspense } from "react";
import { readCycle } from "./cycle/a";
const HeavyPane = lazy(() => import("./lazy/HeavyPane"));
export function App() {
  return <div><span>{readCycle()}</span><Suspense fallback="loading"><HeavyPane /></Suspense></div>;
}
`,
  });

  const s1Start = consoleMessages.length;
  const s1 = await runBuild(page, { persistentCaching: true });
  await waitForConsoleMatch(consoleMessages, SAVED_LOG_PATTERN, s1Start);
  expect(s1.fatalIssues).toEqual([]);
  expect(s1.jsFiles.length).toBeGreaterThan(1);
  expect(s1.bundleJs).toContain("CYCLE_OK");
  expect(s1.bundleJs).toContain("LAZY_V1");
  expect(s1.manifest).not.toBeNull();
  console.log("[STRESS CASE 2 baseline]", {
    jsFiles: s1.jsFiles,
    manifest: s1.manifest,
  });

  // Offline broken import -> must fail cleanly WITHOUT mutating manifest/slot
  await writeFiles(page, {
    "src/App.tsx": `import { lazy, Suspense } from "react";
import { readCycle } from "./cycle/a";
import { Recovered } from "./missing/DoesNotExist";
const HeavyPane = lazy(() => import("./lazy/HeavyPane"));
export function App() {
  return <div><Recovered /><span>{readCycle()}</span><Suspense fallback="loading"><HeavyPane /></Suspense></div>;
}
`,
  });
  await page.reload();
  await waitForProjectReady(page);
  const s2Start = consoleMessages.length;
  const s2 = await runBuild(page, { persistentCaching: true });
  const s2Open = await waitForConsoleMatch(consoleMessages, OPEN_LOG_PATTERN, s2Start);
  expect(s2Open).toContain("hit=true");
  expect(s2.fatalIssues.length).toBeGreaterThan(0);
  expect(s2.manifest).toEqual(s1.manifest);
  expect(s2.slotFiles).toEqual([s1.activeSlotFile]);
  console.log("[STRESS CASE 2 broken graph]", {
    fatalCount: s2.fatalIssues.length,
    manifestPreserved: JSON.stringify(s2.manifest) === JSON.stringify(s1.manifest),
  });

  // Offline fix missing module & update lazy chunk -> must hit cache and advance generation
  await writeFiles(page, {
    "src/missing/DoesNotExist.tsx": `export function Recovered() { return <div>RECOVERED_MODULE_OK</div>; }\n`,
    "src/lazy/HeavyPane.tsx": `export default function HeavyPane() { return <div>LAZY_V2</div>; }\n`,
  });
  await page.reload();
  await waitForProjectReady(page);
  const s3Start = consoleMessages.length;
  const s3 = await runBuild(page, { persistentCaching: true });
  const s3Open = await waitForConsoleMatch(consoleMessages, OPEN_LOG_PATTERN, s3Start);
  const s3Saved = await waitForConsoleMatch(consoleMessages, SAVED_LOG_PATTERN, s3Start);
  expect(s3Open).toContain("hit=true");
  expect(s3Open).toContain("state=cached");
  expect(s3.fatalIssues).toEqual([]);
  expect(s3.bundleJs).toContain("RECOVERED_MODULE_OK");
  expect(s3.bundleJs).toContain("LAZY_V2");
  expect(s3.bundleJs).not.toContain("LAZY_V1");
  expect(s3.bundleJs).toContain("CYCLE_OK");
  expect(s3.manifest?.generation).toBe((s1.manifest?.generation ?? 0) + 1);
  console.log("[STRESS CASE 2 recovered]", {
    openLog: s3Open,
    savedLog: s3Saved,
    manifest: s3.manifest,
    jsFiles: s3.jsFiles,
  });

  assertNoUnexpectedErrors(consoleMessages, pageErrors);
});

// ============================================================================
// Case 3: Adversarial OPFS corruption
// ============================================================================
test("@stress case 3: tampered manifest, partial dual-slot, raw_len bomb, invalidated.json, and zero-byte junk", async ({
  page,
}) => {
  test.setTimeout(5 * 60 * 1000);
  const consoleMessages = collectConsoleMessages(page);
  const pageErrors: string[] = [];
  page.on("pageerror", (err) => pageErrors.push(err.message));

  await setupFreshProject(page, {
    "package.json": REACT_PKG_JSON,
    "tsconfig.json": COMMON_TSCONFIG,
    "src/index.tsx": INDEX_TSX,
    "src/styles.css": "body { margin: 0; }\n",
    "src/App.tsx": `export function App() { return <div>CORRUPT_TEST_V1</div>; }\n`,
  });

  // Baseline valid slot-a.bin (gen=1)
  const b0Start = consoleMessages.length;
  const b0 = await runBuild(page, { persistentCaching: true });
  await waitForConsoleMatch(consoleMessages, SAVED_LOG_PATTERN, b0Start);
  expect(b0.fatalIssues).toEqual([]);
  expect(b0.activeSlotFile).toBe("slot-a.bin");
  expect(b0.manifest?.generation).toBe(1);
  const realChecksum = b0.manifest!.checksum;
  const versionDir = `.turbopack/.cache/turbopack/${b0.cacheVersion}`;

  // 3a. Tampered manifest checksum -> fallback scan hits slot-a & self-heals manifest
  const extractManifestChecksum = (raw: string) =>
    raw.match(/"checksum"\s*:\s*"([0-9a-f]{16})"/)?.[1] ?? "";
  const realChecksumStr = extractManifestChecksum(b0.manifestRaw);
  expect(realChecksumStr).toMatch(/^[0-9a-f]{16}$/);
  await page.evaluate(async (dir) => {
    const project = (window as any).project;
    await project.writeFile(
      `${dir}/manifest.json`,
      JSON.stringify({ activeSlot: "a", generation: 1, checksum: "000000000000dead" }),
      "utf8",
    );
  }, versionDir);
  await page.reload();
  await waitForProjectReady(page);
  const s3aStart = consoleMessages.length;
  const s3a = await runBuild(page, { persistentCaching: true });
  const s3aOpen = await waitForConsoleMatch(consoleMessages, OPEN_LOG_PATTERN, s3aStart);
  const s3aSaved = await waitForConsoleMatch(consoleMessages, SAVED_LOG_PATTERN, s3aStart);
  const s3aChecksumStr = extractManifestChecksum(s3a.manifestRaw);
  console.log("[STRESS CASE 3a]", {
    realChecksumStr,
    s3aChecksumStr,
    s3aOpen,
    s3aSaved,
    manifest: s3a.manifestRaw,
  });
  expect(s3a.fatalIssues).toEqual([]);
  expect(s3aOpen).toContain("hit=true");
  expect(s3aOpen).toContain("state=cached");
  expect(s3aChecksumStr).not.toBe("000000000000dead");
  expect(s3aChecksumStr).toMatch(/^[0-9a-f]{16}$/);
  // If save_snapshot skipped writing, manifest must retain the exact repaired slot-a checksum.
  if (s3aSaved.includes("skipped_write=true")) {
    expect(s3aChecksumStr).toBe(realChecksumStr);
    expect(s3a.manifest?.activeSlot).toBe("a");
  }

  // Re-establish a clean single slot-a before 3b so 3b tests deterministic A(valid)+B(corrupt)
  await page.evaluate(async (dir) => {
    const project = (window as any).project;
    const baseManifest = JSON.parse(await project.readFile(`${dir}/manifest.json`, "utf8"));
    if (baseManifest.activeSlot !== "a") {
      const bBytes: Uint8Array = await project.readFile(`${dir}/slot-b.bin`);
      await project.writeFile(`${dir}/slot-a.bin`, bBytes);
    }
    const entries = await project.readdir(dir);
    for (const e of entries) {
      if (e.name !== "slot-a.bin" && e.name !== "manifest.json") {
        await project.rm(`${dir}/${e.name}`, { recursive: true });
      }
    }
  }, versionDir);
  // 3b. Partial dual-slot corruption: valid slot-a + corrupt slot-b pointed by manifest (gen=99)
  await page.evaluate(async (dir) => {
    const project = (window as any).project;
    await project.writeFile(`${dir}/slot-b.bin`, new Uint8Array([1, 2, 3, 4, 5, 6, 7]));
    await project.writeFile(
      `${dir}/manifest.json`,
      JSON.stringify({ activeSlot: "b", generation: 99, checksum: 999999 }),
      "utf8",
    );
  }, versionDir);
  await page.reload();
  await waitForProjectReady(page);
  const s3bStart = consoleMessages.length;
  const s3b = await runBuild(page, { persistentCaching: true });
  const s3bOpen = await waitForConsoleMatch(consoleMessages, OPEN_LOG_PATTERN, s3bStart);
  const s3bSaved = await waitForConsoleMatch(consoleMessages, SAVED_LOG_PATTERN, s3bStart);
  console.log("[STRESS CASE 3b]", { s3bOpen, s3bSaved, manifest: s3b.manifestRaw });
  expect(s3b.fatalIssues).toEqual([]);
  expect(s3bOpen).toContain("hit=true");
  expect(s3bOpen).toContain("state=cached");
  expect(s3bOpen).toContain("slot=a");
  expect(s3b.manifest?.generation).toBeLessThan(99);

  // Offline edit V2 -> must produce clean single slot containing V2
  await writeFiles(page, {
    "src/App.tsx": `export function App() { return <div>CORRUPT_TEST_V2</div>; }\n`,
  });
  await page.reload();
  await waitForProjectReady(page);
  const s3b2Start = consoleMessages.length;
  const s3b2 = await runBuild(page, { persistentCaching: true });
  await waitForConsoleMatch(consoleMessages, SAVED_LOG_PATTERN, s3b2Start);
  expect(s3b2.fatalIssues).toEqual([]);
  expect(s3b2.bundleJs).toContain("CORRUPT_TEST_V2");
  expect(s3b2.slotFiles).toEqual([s3b2.activeSlotFile]);

  // 3c. OOM bomb: overwrite header raw_len (offset 36..44 LE u64) with 256 MiB
  await page.evaluate(
    async ({ dir, slotFile }) => {
      const project = (window as any).project;
      const raw: Uint8Array = await project.readFile(`${dir}/${slotFile}`);
      const tampered = raw.slice();
      const view = new DataView(tampered.buffer, tampered.byteOffset, tampered.byteLength);
      view.setBigUint64(36, BigInt(256 * 1024 * 1024), true);
      await project.writeFile(`${dir}/${slotFile}`, tampered);
    },
    { dir: versionDir, slotFile: s3b2.activeSlotFile },
  );
  await page.reload();
  await waitForProjectReady(page);
  const s3cStart = consoleMessages.length;
  const s3c = await runBuild(page, { persistentCaching: true });
  const s3cOpen = await waitForConsoleMatch(consoleMessages, OPEN_LOG_PATTERN, s3cStart);
  const s3cWarn = await waitForConsoleMatch(
    consoleMessages,
    INVALIDATED_WARN_PATTERN,
    s3cStart,
  );
  expect(s3c.fatalIssues).toEqual([]);
  expect(s3cOpen).toContain("hit=false");
  expect(s3cOpen).toContain("state=invalidated");
  expect(s3cWarn).toContain("could not be read");
  expect(s3c.cacheMagic).toBe("UTOO_WASM_CACHE2");

  // 3d. Root-level __turbo_tasks_invalidated_db marker must take precedence over valid slots
  await page.evaluate(async () => {
    const project = (window as any).project;
    await project.mkdir(".turbopack/.cache/turbopack/0.0.0-extra-stale", { recursive: true });
    await project.writeFile(
      ".turbopack/.cache/turbopack/0.0.0-extra-stale/slot-a.bin",
      new Uint8Array([1, 2, 3]),
    );
    await project.writeFile(
      ".turbopack/.cache/turbopack/__turbo_tasks_invalidated_db",
      JSON.stringify({
        reason_code:
          "turbo_tasks_backend::database::db_invalidation::invalidation_reasons::PANIC",
      }),
      "utf8",
    );
  });
  await page.reload();
  await waitForProjectReady(page);
  const s3dStart = consoleMessages.length;
  const s3d = await runBuild(page, { persistentCaching: true });
  const s3dOpen = await waitForConsoleMatch(consoleMessages, OPEN_LOG_PATTERN, s3dStart);
  const s3dWarn = await waitForConsoleMatch(
    consoleMessages,
    INVALIDATED_WARN_PATTERN,
    s3dStart,
  );
  const s3dRootEntries = await page.evaluate(async () => {
    const entries = await (window as any).project.readdir(".turbopack/.cache/turbopack");
    return entries.map((e: { name: string }) => e.name).sort();
  });
  expect(s3d.fatalIssues).toEqual([]);
  expect(s3dOpen).toContain("hit=false");
  expect(s3dOpen).toContain("state=invalidated");
  expect(s3dWarn).toContain("internal error in Turbopack");
  expect(s3dRootEntries).toEqual([s3d.cacheVersion]);
  expect(s3d.cacheMagic).toBe("UTOO_WASM_CACHE2");

  // 3e. Zero-byte slot files + junk subdir without manifest
  await page.evaluate(async (dir) => {
    const project = (window as any).project;
    await project.rm(`${dir}/manifest.json`);
    await project.writeFile(`${dir}/slot-a.bin`, new Uint8Array(0));
    await project.writeFile(`${dir}/slot-b.bin`, new Uint8Array(0));
    await project.mkdir(`${dir}/junk-subdir`, { recursive: true });
    await project.writeFile(`${dir}/junk-subdir/file.bin`, new Uint8Array([9, 9, 9]));
  }, versionDir);
  await page.reload();
  await waitForProjectReady(page);
  const s3eStart = consoleMessages.length;
  const s3e = await runBuild(page, { persistentCaching: true });
  const s3eOpen = await waitForConsoleMatch(consoleMessages, OPEN_LOG_PATTERN, s3eStart);
  expect(s3e.fatalIssues).toEqual([]);
  expect(s3eOpen).toContain("hit=false");
  expect(s3eOpen).toContain("state=invalidated");
  expect(s3e.versionEntries).toEqual(["manifest.json", s3e.activeSlotFile]);
  expect(s3e.cacheMagic).toBe("UTOO_WASM_CACHE2");

  console.log("[STRESS CASE 3 complete]", {
    healedChecksum: s3a.manifest?.checksum,
    finalEntries: s3e.versionEntries,
  });

  assertNoUnexpectedErrors(consoleMessages, pageErrors);
});

// ============================================================================
// Case 4: Rapid dev debounce churn, 3-way concurrent build, dispose flush, nested cacheDirectory
// ============================================================================
test("@stress case 4: rapid dev debounce churn, 3-way concurrent builds, dispose flush, and nested cacheDirectory", async ({
  page,
}) => {
  test.setTimeout(5 * 60 * 1000);
  const consoleMessages = collectConsoleMessages(page);
  const pageErrors: string[] = [];
  page.on("pageerror", (err) => pageErrors.push(err.message));

  await setupFreshProject(page, {
    "package.json": REACT_PKG_JSON,
    "tsconfig.json": COMMON_TSCONFIG,
    "src/index.tsx": INDEX_TSX,
    "src/styles.css": "body { margin: 0; }\n",
    "src/components/CounterCard.tsx": `export function CounterCard() { return <div>CHURN_0</div>; }\n`,
    "src/App.tsx": `import { CounterCard } from "./components/CounterCard";
export function App() { return <CounterCard />; }
`,
  });

  // 4a. Start dev(), burst 5 edits within 200ms, immediately close() (before 1500ms debounce)
  const devStart = consoleMessages.length;
  await page.evaluate(async () => {
    const project = (window as any).project;
    let firstUpdate!: () => void;
    const firstDone = new Promise<void>((resolve) => {
      firstUpdate = resolve;
    });
    const session = await project.dev({
      persistentCaching: true,
      config: {
        entry: [{ import: "./src/index.tsx", name: "index" }],
        output: {
          path: ".stress-dev-out",
          publicPath: "/preview/.stress-dev-out",
          clean: true,
        },
        nodePolyFill: true,
      },
      onUpdate: (res: { issues?: Array<{ severity?: string }> }) => {
        const fatal = (res.issues ?? []).filter(
          (i) => i.severity === "error" || i.severity === "fatal",
        );
        if (fatal.length === 0) {
          firstUpdate();
        }
      },
    });
    await firstDone;
    for (let i = 1; i <= 5; i += 1) {
      await project.writeFile(
        "src/components/CounterCard.tsx",
        `export function CounterCard() { return <div>CHURN_${i}</div>; }\n`,
        "utf8",
      );
      await new Promise((r) => setTimeout(r, 35));
    }
    await session.close();
  });
  await waitForConsoleMatch(consoleMessages, DEV_BUILD_LOG_PATTERN, devStart);
  const devSaved = await waitForConsoleMatch(consoleMessages, SAVED_LOG_PATTERN, devStart);
  console.log("[STRESS CASE 4a dev burst]", { savedLog: devSaved });

  await page.reload();
  await waitForProjectReady(page);
  const afterBurstStart = consoleMessages.length;
  const afterBurst = await runBuild(page, { persistentCaching: true });
  const afterBurstOpen = await waitForConsoleMatch(
    consoleMessages,
    OPEN_LOG_PATTERN,
    afterBurstStart,
  );
  console.log("[STRESS CASE 4a reload verify]", {
    openLog: afterBurstOpen,
    hasChurn5: afterBurst.bundleJs.includes("CHURN_5"),
    hasOldChurn: [0, 1, 2, 3, 4].some((n) =>
      afterBurst.bundleJs.includes(`CHURN_${n}`),
    ),
  });
  expect(afterBurst.fatalIssues).toEqual([]);
  expect(afterBurstOpen).toContain("hit=true");
  expect(afterBurst.bundleJs).toContain("CHURN_5");
  for (let n = 0; n <= 4; n += 1) {
    expect(afterBurst.bundleJs).not.toContain(`CHURN_${n}`);
  }

  // 4b. 3-way concurrent build()
  const concResults = await page.evaluate(async () => {
    const project = (window as any).project;
    const makeCfg = (out: string) => ({
      entry: [{ import: "./src/index.tsx", name: "index" }],
      output: { path: out, publicPath: `/preview/${out}`, clean: true },
      nodePolyFill: true,
    });
    const list = await Promise.all([
      project.build({ persistentCaching: true, config: makeCfg(".stress-c1") }),
      project.build({ persistentCaching: true, config: makeCfg(".stress-c2") }),
      project.build({ persistentCaching: true, config: makeCfg(".stress-c3") }),
    ]);
    return list.map((r: { issues?: Array<{ severity?: string }> }) =>
      (r.issues ?? []).filter(
        (i) => i.severity === "error" || i.severity === "fatal" || i.severity === "bug",
      ),
    );
  });
  expect(concResults).toEqual([[], [], []]);
  await page.reload();
  await waitForProjectReady(page);
  const postConcStart = consoleMessages.length;
  const postConc = await runBuild(page, { persistentCaching: true });
  const postConcOpen = await waitForConsoleMatch(
    consoleMessages,
    OPEN_LOG_PATTERN,
    postConcStart,
  );
  expect(postConcOpen).toContain("hit=true");
  expect(postConc.fatalIssues).toEqual([]);

  // 4c. Nested cacheDirectory: "src/.nested-cache" + dev() watcher + project.dispose() flush
  await page.reload();
  await waitForProjectReady(page);
  const nestedStart = consoleMessages.length;
  const nestedStats = await page.evaluate(async () => {
    const project = (window as any).project;
    let updateCount = 0;
    let resolveFirst!: () => void;
    let resolveSecond!: () => void;
    const firstDone = new Promise<void>((r) => {
      resolveFirst = r;
    });
    const secondDone = new Promise<void>((r) => {
      resolveSecond = r;
    });

    await project.dev({
      persistentCaching: true,
      config: {
        entry: [{ import: "./src/index.tsx", name: "index" }],
        output: {
          path: ".stress-nested-out",
          publicPath: "/preview/.stress-nested-out",
          clean: true,
        },
        cacheDirectory: "src/.nested-cache",
        nodePolyFill: true,
      },
      onUpdate: (res: { issues?: Array<{ severity?: string }> }) => {
        const fatal = (res.issues ?? []).filter(
          (i) => i.severity === "error" || i.severity === "fatal",
        );
        if (fatal.length > 0) return;
        updateCount += 1;
        if (updateCount === 1) resolveFirst();
        if (updateCount >= 2) resolveSecond();
      },
    });

    await firstDone;
    await project.writeFile(
      "src/components/CounterCard.tsx",
      `export function CounterCard() { return <div>NESTED_WATCH_OK</div>; }\n`,
      "utf8",
    );
    await Promise.race([
      secondDone,
      new Promise((_, reject) =>
        setTimeout(() => reject(new Error("dev watcher missed edit under src/")), 20_000),
      ),
    ]);
    const countRightAfterEdit = updateCount;
    // Wait long enough for the 1500ms debounced cache write into
    // src/.nested-cache/.cache/turbopack to run and ensure it does not trigger a feedback loop.
    await new Promise((r) => setTimeout(r, 2500));
    const countAfterPersist = updateCount;

    // Intentionally call project.dispose() WITHOUT session.close()
    await project.dispose();
    return { countRightAfterEdit, countAfterPersist };
  });

  const nestedSaved = await waitForConsoleMatch(
    consoleMessages,
    SAVED_LOG_PATTERN,
    nestedStart,
  );
  console.log("[STRESS CASE 4c nested cacheDirectory]", {
    ...nestedStats,
    savedLog: nestedSaved,
  });
  expect(nestedStats.countRightAfterEdit).toBeGreaterThanOrEqual(2);
  // Allow at most 1 trailing rebuild (e.g. from coalesce), never an infinite feedback loop.
  expect(nestedStats.countAfterPersist - nestedStats.countRightAfterEdit).toBeLessThanOrEqual(
    1,
  );

  // Reopen page to inspect OPFS files under src/.nested-cache/.cache/turbopack and verify NESTED_WATCH_OK
  await page.reload();
  await waitForProjectReady(page);
  const nestedCheckStart = consoleMessages.length;
  const nestedCheck = await runBuild(page, {
    persistentCaching: true,
    cacheDirectory: "src/.nested-cache",
    outputPath: ".stress-nested-verify",
  });
  const nestedCheckOpen = await waitForConsoleMatch(
    consoleMessages,
    OPEN_LOG_PATTERN,
    nestedCheckStart,
  );
  expect(nestedCheckOpen).toContain("hit=true");
  expect(nestedCheck.cacheMagic).toBe("UTOO_WASM_CACHE2");
  expect(nestedCheck.bundleJs).toContain("NESTED_WATCH_OK");

  // 4d. cacheDirectory: "cache" must NOT filter edits under src/cache/index.ts in dev() watcher
  await page.reload();
  await waitForProjectReady(page);
  const cacheDirStart = consoleMessages.length;
  const cacheDirStats = await page.evaluate(async () => {
    const project = (window as any).project;
    const outDir = ".stress-cache-dir-out";
    await project.mkdir("src/cache", { recursive: true });
    await project.writeFile(
      "src/cache/index.ts",
      `export const CACHE_LABEL = "CACHE_WATCH_V1";\n`,
      "utf8",
    );
    await project.writeFile(
      "src/App.tsx",
      `import { CACHE_LABEL } from "./cache";\nexport function App() { return <div>{CACHE_LABEL}</div>; }\n`,
      "utf8",
    );

    const readOutJs = async () => {
      let combined = "";
      const walk = async (dir: string) => {
        let entries: Array<{ name: string; isDirectory: () => boolean }> = [];
        try {
          entries = await project.readdir(dir);
        } catch {
          return;
        }
        for (const entry of entries) {
          const full = `${dir}/${entry.name}`;
          if (entry.isDirectory()) {
            await walk(full);
          } else if (entry.name.endsWith(".js")) {
            combined += `\n${await project.readFile(full, "utf8")}`;
          }
        }
      };
      await walk(outDir);
      return combined;
    };

    let updateCount = 0;
    let baselineCount = -1;
    let resolveFirst!: () => void;
    let resolveEdit!: () => void;
    const firstDone = new Promise<void>((r) => {
      resolveFirst = r;
    });
    const editDone = new Promise<void>((r) => {
      resolveEdit = r;
    });

    await project.dev({
      persistentCaching: true,
      config: {
        entry: [{ import: "./src/index.tsx", name: "index" }],
        output: {
          path: outDir,
          publicPath: `/preview/${outDir}`,
          clean: true,
        },
        cacheDirectory: "cache",
        nodePolyFill: true,
      },
      onUpdate: (res: { issues?: Array<{ severity?: string }> }) => {
        const fatal = (res.issues ?? []).filter(
          (i) => i.severity === "error" || i.severity === "fatal",
        );
        if (fatal.length > 0) return;
        updateCount += 1;
        if (updateCount === 1) resolveFirst();
        if (baselineCount >= 0 && updateCount > baselineCount) resolveEdit();
      },
    });

    await firstDone;
    const initialJs = await readOutJs();
    // Wait long enough for the 1500ms debounced cache write into cache/.cache/turbopack to finish.
    await new Promise((r) => setTimeout(r, 2500));
    const countAfterPersist = updateCount;
    baselineCount = updateCount;

    await project.writeFile(
      "src/cache/index.ts",
      `export const CACHE_LABEL = "CACHE_WATCH_V2";\n`,
      "utf8",
    );
    await Promise.race([
      editDone,
      new Promise((_, reject) =>
        setTimeout(
          () => reject(new Error("dev watcher missed edit under src/cache/index.ts")),
          20_000,
        ),
      ),
    ]);
    const updatedJs = await readOutJs();
    const countRightAfterEdit = updateCount;
    await new Promise((r) => setTimeout(r, 2500));
    const countAfterSecondPersist = updateCount;
    await project.dispose();
    return {
      initialHasV1: initialJs.includes("CACHE_WATCH_V1"),
      updatedHasV2: updatedJs.includes("CACHE_WATCH_V2"),
      countAfterPersist,
      countRightAfterEdit,
      countAfterSecondPersist,
    };
  });

  const cacheDirSaved = await waitForConsoleMatch(
    consoleMessages,
    SAVED_LOG_PATTERN,
    cacheDirStart,
  );
  await page.reload();
  await waitForProjectReady(page);
  const cacheDirCheck = await page.evaluate(async () => {
    const project = (window as any).project;
    const rootEntries = await project.readdir("cache/.cache/turbopack");
    const versions = rootEntries
      .filter((e: { isDirectory: () => boolean }) => e.isDirectory())
      .map((e: { name: string }) => e.name);
    if (versions.length === 0) {
      return { versions, magic: "" };
    }
    const versionDir = `cache/.cache/turbopack/${versions[0]}`;
    const manifest = JSON.parse(await project.readFile(`${versionDir}/manifest.json`, "utf8")) as {
      activeSlot: "a" | "b";
    };
    const bytes: Uint8Array = await project.readFile(`${versionDir}/slot-${manifest.activeSlot}.bin`);
    return {
      versions,
      magic: String.fromCharCode(...bytes.slice(0, 16)),
    };
  });
  console.log("[STRESS CASE 4d cacheDirectory=cache vs src/cache/index.ts]", {
    ...cacheDirStats,
    savedLog: cacheDirSaved,
    cacheDirCheck,
  });
  expect(cacheDirStats.initialHasV1).toBe(true);
  expect(cacheDirStats.updatedHasV2).toBe(true);
  expect(cacheDirStats.countRightAfterEdit).toBeGreaterThan(cacheDirStats.countAfterPersist);
  expect(
    cacheDirStats.countAfterSecondPersist - cacheDirStats.countRightAfterEdit,
  ).toBeLessThanOrEqual(1);
  expect(cacheDirCheck.versions).toHaveLength(1);
  expect(cacheDirCheck.magic).toBe("UTOO_WASM_CACHE2");

  assertNoUnexpectedErrors(consoleMessages, pageErrors);
});

// ============================================================================
// Case 5: Config & mode switching matrix on shared persistent cache
// ============================================================================
test("@stress case 5: config, define, eviction, and mode switching matrix", async ({
  page,
}) => {
  test.setTimeout(5 * 60 * 1000);
  const consoleMessages = collectConsoleMessages(page);
  const pageErrors: string[] = [];
  page.on("pageerror", (err) => pageErrors.push(err.message));

  await setupFreshProject(page, {
    "package.json": REACT_PKG_JSON,
    "tsconfig.json": COMMON_TSCONFIG,
    "src/index.tsx": INDEX_TSX,
    "src/styles.css": "body { margin: 0; }\n",
    "src/App.tsx": `declare const __APP_ENV__: string;
export function App() { return <div data-env={__APP_ENV__}>{__APP_ENV__}</div>; }
`,
  });

  // 5a. production + PROD_A + eviction full
  const s1Start = consoleMessages.length;
  const s1 = await runBuild(page, {
    persistentCaching: true,
    mode: "production",
    define: { __APP_ENV__: '"PROD_A"' },
    turbopackMemoryEviction: "full",
  });
  await waitForConsoleMatch(consoleMessages, SAVED_LOG_PATTERN, s1Start);
  expect(s1.fatalIssues).toEqual([]);
  expect(s1.bundleJs).toContain("PROD_A");

  // 5b. development + DEV_B + eviction false + gc false
  await page.reload();
  await waitForProjectReady(page);
  const s2Start = consoleMessages.length;
  const s2 = await runBuild(page, {
    persistentCaching: true,
    mode: "development",
    define: { __APP_ENV__: '"DEV_B"' },
    turbopackMemoryEviction: false,
    turbopackGc: false,
  });
  const s2Open = await waitForConsoleMatch(consoleMessages, OPEN_LOG_PATTERN, s2Start);
  await waitForConsoleMatch(consoleMessages, SAVED_LOG_PATTERN, s2Start);
  expect(s2Open).toContain("hit=true");
  expect(s2.fatalIssues).toEqual([]);
  expect(s2.bundleJs).toContain("DEV_B");
  expect(s2.bundleJs).not.toContain("PROD_A");

  // 5c. production + PROD_C + invalid eviction mode (must warn & fallback) + output.clean: false
  // Use a separate outputPath so we inspect only freshly emitted files rather than stale DEV_B chunks.
  await page.reload();
  await waitForProjectReady(page);
  const s3Start = consoleMessages.length;
  const s3 = await runBuild(page, {
    persistentCaching: true,
    mode: "production",
    define: { __APP_ENV__: '"PROD_C"' },
    turbopackMemoryEviction: "invalid-mode",
    outputClean: false,
    outputPath: ".stress-dist-s3",
  });
  const s3Open = await waitForConsoleMatch(consoleMessages, OPEN_LOG_PATTERN, s3Start);
  const s3Warn = await waitForConsoleMatch(
    consoleMessages,
    INVALID_EVICTION_WARN_PATTERN,
    s3Start,
  );
  console.log("[STRESS CASE 5 matrix]", {
    s2Open,
    s3Open,
    s3Warn,
  });
  expect(s3Open).toContain("hit=true");
  expect(s3.fatalIssues).toEqual([]);
  expect(s3Warn).toContain("invalid-mode");
  expect(s3.bundleJs).toContain("PROD_C");
  expect(s3.bundleJs).not.toContain("DEV_B");
  expect(s3.bundleJs).not.toContain("PROD_A");

  assertNoUnexpectedErrors(consoleMessages, pageErrors);
});

// ============================================================================
// Case 6: 120-module graph & 6-reload churn stability
// ============================================================================
test("@stress case 6: 120-module graph and 6-reload churn stability", async ({
  page,
}) => {
  test.setTimeout(8 * 60 * 1000);
  const consoleMessages = collectConsoleMessages(page);
  const pageErrors: string[] = [];
  page.on("pageerror", (err) => pageErrors.push(err.message));

  const files: Record<string, string> = {
    "package.json": REACT_PKG_JSON,
    "tsconfig.json": COMMON_TSCONFIG,
    "src/index.tsx": INDEX_TSX,
    "src/styles.css": `body { margin: 0; --accent: #0055ff; /* CSS_V0 */ }\n`,
    "src/utils/util0.ts": `export const u0 = (n: number) => "U0_V0_" + n;\n`,
    "src/utils/util1.ts": `export const u1 = (n: number) => "U1_V0_" + (n * 2);\n`,
    "src/utils/util2.ts": `export const u2 = (s: string) => "U2_V0_" + s.toUpperCase();\n`,
    "src/utils/util3.ts": `export const u3 = (s: string) => "U3_V0_" + s.length;\n`,
  };

  // ~120 KB data table module
  const tableRows: string[] = [];
  for (let i = 0; i < 1200; i += 1) {
    tableRows.push(
      `  { id: ${i}, code: "ROW_${i}", payload: "${"x".repeat(64)}_${i}" },`,
    );
  }
  files["src/data/bigTable.ts"] =
    `export const TABLE_TAG = "TABLE_V0";\nexport const BIG_TABLE = [\n${tableRows.join("\n")}\n];\n`;

  // 100 leaf components grouped under 15 aggregators (100 + 15 + 4 + 1 = 120 TS modules)
  for (let i = 0; i < 100; i += 1) {
    const pad = String(i).padStart(3, "0");
    const utilIdx = i % 4;
    const tag = i === 42 ? "LEAF42_V0" : `L${pad}`;
    files[`src/leaves/Leaf${pad}.tsx`] =
      `import { u${utilIdx} } from "../utils/util${utilIdx}";
export function Leaf${pad}() { return <span>{u${utilIdx}(${utilIdx < 2 ? i : `"${tag}"`})} ${tag}</span>; }
`;
  }

  for (let g = 0; g < 15; g += 1) {
    const members: number[] = [];
    for (let i = 0; i < 100; i += 1) {
      if (i % 15 === g) members.push(i);
    }
    const imports = members
      .map((i) => {
        const pad = String(i).padStart(3, "0");
        return `import { Leaf${pad} } from "../leaves/Leaf${pad}";`;
      })
      .join("\n");
    const body = members
      .map((i) => `<Leaf${String(i).padStart(3, "0")} />`)
      .join("");
    const tag = g === 3 ? "GROUP3_V0" : `G${g}`;
    files[`src/groups/Group${g}.tsx`] = `${imports}
export function Group${g}() { return <section data-g="${tag}">${body}</section>; }
`;
  }

  const groupImports = Array.from(
    { length: 15 },
    (_, g) => `import { Group${g} } from "./groups/Group${g}";`,
  ).join("\n");
  const groupBody = Array.from({ length: 15 }, (_, g) => `<Group${g} />`).join("");
  files["src/App.tsx"] = `import { BIG_TABLE, TABLE_TAG } from "./data/bigTable";
${groupImports}
export function App() {
  return <div><header>{TABLE_TAG}:{BIG_TABLE.length}</header>${groupBody}</div>;
}
`;

  await setupFreshProject(page, files);

  const metrics: Array<Record<string, unknown>> = [];
  const recordRound = async (
    round: string,
    startIndex: number,
    res: BuildInspectResult,
  ) => {
    const openLog = await waitForConsoleMatch(
      consoleMessages,
      OPEN_LOG_PATTERN,
      startIndex,
    );
    const buildLog = await waitForConsoleMatch(
      consoleMessages,
      BUILD_LOG_PATTERN,
      startIndex,
    );
    const savedLog = await waitForConsoleMatch(
      consoleMessages,
      SAVED_LOG_PATTERN,
      startIndex,
    );
    const openKv = parseKv(openLog);
    const savedKv = parseKv(savedLog);
    const row = {
      round,
      elapsedMs: res.elapsedMs,
      buildMs: buildLog.replace(/.*build finished in /, "").trim(),
      hit: openKv.hit,
      readDecodeMs: openKv.read_decode_ms,
      hydrateMs: openKv.hydrate_ms,
      hadNewData: savedKv.had_new_data,
      skippedWrite: savedKv.skipped_write,
      slot: res.manifest?.activeSlot,
      generation: res.manifest?.generation,
      rawBytes: Number(savedKv.raw || openKv.raw || 0),
      compressedBytes: Number(savedKv.compressed || openKv.compressed || 0),
      snapshotMs: savedKv.snapshot_ms,
      compressMs: savedKv.compress_ms,
      writeMs: savedKv.write_ms,
    };
    metrics.push(row);
    console.log(`[STRESS CASE 6 ${round}]`, row);
    return row;
  };

  // Cold build #1
  const r0Start = consoleMessages.length;
  const r0 = await runBuild(page, { persistentCaching: true });
  expect(r0.fatalIssues).toEqual([]);
  expect(r0.slotFiles).toEqual(["slot-a.bin"]);
  const m0 = await recordRound("cold", r0Start, r0);
  const baselineRaw = m0.rawBytes;

  const mutations: Array<{
    name: string;
    patch: Record<string, string>;
    expectContains: string[];
    expectMissing: string[];
    expectSkipWrite?: boolean;
  }> = [
    {
      name: "r1-leaf",
      patch: {
        "src/leaves/Leaf042.tsx": `import { u2 } from "../utils/util2";
export function Leaf042() { return <span>{u2("LEAF42_V1")} LEAF42_V1</span>; }
`,
      },
      expectContains: ["LEAF42_V1"],
      expectMissing: ["LEAF42_V0"],
    },
    {
      name: "r2-group",
      patch: {
        "src/groups/Group3.tsx": files["src/groups/Group3.tsx"].replace(
          "GROUP3_V0",
          "GROUP3_V1",
        ),
      },
      expectContains: ["GROUP3_V1"],
      expectMissing: ["GROUP3_V0"],
    },
    {
      name: "r3-shared-util",
      patch: {
        "src/utils/util0.ts": `export const u0 = (n: number) => "U0_V1_" + n;\n`,
      },
      expectContains: ["U0_V1_"],
      expectMissing: ["U0_V0_"],
    },
    {
      name: "r4-big-table",
      patch: {
        "src/data/bigTable.ts": files["src/data/bigTable.ts"].replace(
          "TABLE_V0",
          "TABLE_V1",
        ),
      },
      expectContains: ["TABLE_V1"],
      expectMissing: ["TABLE_V0"],
    },
    {
      name: "r5-css",
      patch: {
        "src/styles.css": `body { margin: 0; --accent: #ff5500; /* CSS_V1 */ }\n`,
      },
      expectContains: ["TABLE_V1", "U0_V1_", "GROUP3_V1", "LEAF42_V1"],
      expectMissing: ["TABLE_V0"],
    },
    {
      name: "r6-noop",
      patch: {},
      expectContains: ["TABLE_V1", "U0_V1_", "GROUP3_V1", "LEAF42_V1"],
      expectMissing: ["TABLE_V0"],
      expectSkipWrite: true,
    },
  ];

  let lastRaw = baselineRaw;
  for (const step of mutations) {
    if (Object.keys(step.patch).length > 0) {
      await writeFiles(page, step.patch);
    }
    await page.reload();
    await waitForProjectReady(page);
    const start = consoleMessages.length;
    const res = await runBuild(page, { persistentCaching: true });
    expect(res.fatalIssues).toEqual([]);
    expect(res.slotFiles).toEqual([res.activeSlotFile]);
    for (const needle of step.expectContains) {
      expect(res.bundleJs).toContain(needle);
    }
    for (const needle of step.expectMissing) {
      expect(res.bundleJs).not.toContain(needle);
    }
    const row = await recordRound(step.name, start, res);
    expect(row.hit).toBe("true");
    if (step.expectSkipWrite) {
      expect(row.skippedWrite).toBe("true");
    } else {
      expect(row.skippedWrite).toBe("false");
    }
    if (row.rawBytes > 0) {
      lastRaw = row.rawBytes;
    }
  }

  console.log("[STRESS CASE 6 raw growth ratio]", {
    baselineRaw,
    lastRaw,
    ratio: baselineRaw > 0 ? Number((lastRaw / baselineRaw).toFixed(3)) : 0,
  });
  expect(lastRaw).toBeLessThanOrEqual(baselineRaw * 1.35);

  assertNoUnexpectedErrors(consoleMessages, pageErrors);
});

// ============================================================================
// Case 7: Dirty / leftover / incomplete cache self-healing & crash-guard recovery
// ============================================================================
test("@stress case 7: dirty/leftover/incomplete cache self-healing and crash-guard recovery", async ({
  page,
}) => {
  test.setTimeout(6 * 60 * 1000);
  const consoleMessages = collectConsoleMessages(page);
  const pageErrors: string[] = [];
  page.on("pageerror", (err) => pageErrors.push(err.message));

  const appV1 = `export function App() { return <div>HEAL_V1</div>; }\n`;
  const appV2 = `export function App() { return <div>HEAL_V2</div>; }\n`;
  await setupFreshProject(page, {
    "package.json": REACT_PKG_JSON,
    "tsconfig.json": COMMON_TSCONFIG,
    "src/index.tsx": INDEX_TSX,
    "src/styles.css": "body { margin: 0; }\n",
    "src/App.tsx": appV1,
  });

  // Seed slot-a.bin (gen=1)
  const seedStart = consoleMessages.length;
  const seed = await runBuild(page, { persistentCaching: true });
  await waitForConsoleMatch(consoleMessages, SAVED_LOG_PATTERN, seedStart);
  expect(seed.fatalIssues).toEqual([]);
  expect(seed.activeSlotFile).toBe("slot-a.bin");
  expect(seed.versionEntries).toEqual(["manifest.json", "slot-a.bin"]);
  const versionDir = `.turbopack/.cache/turbopack/${seed.cacheVersion}`;

  // 7a. Normal reload hit AND syntax-error build leave zero sentinel files & emit 16-char hex checksum
  await page.reload();
  await waitForProjectReady(page);
  const h7aStart = consoleMessages.length;
  const h7a = await runBuild(page, { persistentCaching: true });
  const h7aOpen = await waitForConsoleMatch(consoleMessages, OPEN_LOG_PATTERN, h7aStart);
  expect(h7aOpen).toContain("hit=true");
  expect(h7a.versionEntries).toEqual(["manifest.json", h7a.activeSlotFile]);
  expect(String(h7a.manifest?.checksum)).toMatch(/^[0-9a-f]{16}$/);

  await writeFiles(page, { "src/App.tsx": "export const broken = (" });
  const h7aErr = await runBuild(page, { persistentCaching: true });
  expect(h7aErr.fatalIssues.length).toBeGreaterThan(0);
  expect(h7aErr.versionEntries).toEqual(["manifest.json", h7aErr.activeSlotFile]);
  await writeFiles(page, { "src/App.tsx": appV1 });

  // 7b. Root-level __turbo_tasks_invalidated_db marker written directly by main thread OPFS API
  // (matching Project.ts crash fallback path) with multiple dirty dirs (Node-aligned cleanup)
  await page.evaluate(async () => {
    const project = (window as any).project;
    await project.mkdir(".turbopack/.cache/turbopack/0.0.0-dirty-a", { recursive: true });
    await project.writeFile(".turbopack/.cache/turbopack/0.0.0-dirty-a/junk.bin", new Uint8Array([1, 2]));
    let dir = await navigator.storage.getDirectory();
    const cwdParts = String(project.cwd)
      .split("/")
      .filter((part) => part.length > 0 && part !== ".");
    for (const segment of [...cwdParts, ".turbopack", ".cache", "turbopack"]) {
      dir = await dir.getDirectoryHandle(segment, { create: true });
    }
    const markerHandle = await dir.getFileHandle("__turbo_tasks_invalidated_db", {
      create: true,
    });
    const writable = await markerHandle.createWritable();
    await writable.write(
      JSON.stringify({
        reason_code:
          "turbo_tasks_backend::database::db_invalidation::invalidation_reasons::PANIC",
      }),
    );
    await writable.close();
  });
  await page.reload();
  await waitForProjectReady(page);
  const h7bStart = consoleMessages.length;
  const h7b = await runBuild(page, { persistentCaching: true });
  const h7bOpen = await waitForConsoleMatch(consoleMessages, OPEN_LOG_PATTERN, h7bStart);
  const h7bWarn = await waitForConsoleMatch(
    consoleMessages,
    INVALIDATED_WARN_PATTERN,
    h7bStart,
  );
  const h7bRoot = await page.evaluate(async () => {
    const entries = await (window as any).project.readdir(".turbopack/.cache/turbopack");
    return entries.map((e: { name: string }) => e.name).sort();
  });
  console.log("[STRESS CASE 7b root marker recovery]", {
    openLog: h7bOpen,
    warnLog: h7bWarn,
    rootEntries: h7bRoot,
    entries: h7b.versionEntries,
  });
  expect(h7b.fatalIssues).toEqual([]);
  expect(h7bOpen).toContain("hit=false");
  expect(h7bOpen).toContain("state=invalidated");
  expect(h7bWarn).toContain("internal error in Turbopack");
  expect(h7bRoot).toEqual([h7b.cacheVersion]);
  expect(h7b.versionEntries).toEqual(["manifest.json", h7b.activeSlotFile]);
  expect(h7b.cacheMagic).toBe("UTOO_WASM_CACHE2");

  // 7c. P1 #3 regression: failed ignorePersistentCache build on another outputPath must NOT
  // silence a live dev() session sharing the same cache_dir via stale epoch.
  await page.reload();
  await waitForProjectReady(page);
  const h7cStart = consoleMessages.length;
  await page.evaluate(async () => {
    const project = (window as any).project;
    let updateCount = 0;
    let resolveFirst!: () => void;
    let resolveSecond!: () => void;
    const firstDone = new Promise<void>((r) => {
      resolveFirst = r;
    });
    const secondDone = new Promise<void>((r) => {
      resolveSecond = r;
    });
    const session = await project.dev({
      persistentCaching: true,
      config: {
        entry: [{ import: "./src/index.tsx", name: "index" }],
        output: { path: ".stress-dev-epoch", publicPath: "/preview/.stress-dev-epoch", clean: true },
        nodePolyFill: true,
      },
      onUpdate: (res: { issues?: Array<{ severity?: string }> }) => {
        const fatal = (res.issues ?? []).filter(
          (i) => i.severity === "error" || i.severity === "fatal",
        );
        if (fatal.length > 0) return;
        updateCount += 1;
        if (updateCount === 1) resolveFirst();
        if (updateCount >= 2) resolveSecond();
      },
    });
    await firstDone;

    // Trigger a failing ignorePersistentCache build against a different outputPath.
    await project.writeFile("src/App.tsx", "export const broken = (", "utf8");
    await project.build({
      persistentCaching: true,
      ignorePersistentCache: true,
      config: {
        entry: [{ import: "./src/index.tsx", name: "index" }],
        output: { path: ".stress-failed-cold", publicPath: "/preview/.stress-failed-cold", clean: true },
        nodePolyFill: true,
      },
    });

    // Now restore source with HEAL_V2; the live dev() MUST still save its snapshot on close()!
    await project.writeFile(
      "src/App.tsx",
      `export function App() { return <div>HEAL_V2</div>; }\n`,
      "utf8",
    );
    await Promise.race([
      secondDone,
      new Promise((_, reject) =>
        setTimeout(() => reject(new Error("live dev() did not emit HEAL_V2")), 20_000),
      ),
    ]);
    await session.close();
  });
  const h7cSaved = await waitForConsoleMatch(consoleMessages, SAVED_LOG_PATTERN, h7cStart);
  console.log("[STRESS CASE 7c epoch isolation]", { savedLog: h7cSaved });
  await page.reload();
  await waitForProjectReady(page);
  const h7cVerify = await runBuild(page, { persistentCaching: true });
  expect(h7cVerify.fatalIssues).toEqual([]);
  expect(h7cVerify.bundleJs).toContain("HEAL_V2");

  // 7c2. P1 #5 regression: ignorePersistentCache with corrupt manifest.json must scan existing
  // slot and atomically write to the OPPOSITE slot instead of overwriting in place.
  const prevSlot = h7cVerify.activeSlotFile;
  const expectedNextSlot = prevSlot === "slot-a.bin" ? "slot-b.bin" : "slot-a.bin";
  await page.evaluate(async (dir) => {
    await (window as any).project.writeFile(`${dir}/manifest.json`, "{corrupt-manifest", "utf8");
  }, versionDir);
  await page.reload();
  await waitForProjectReady(page);
  const h7c2Start = consoleMessages.length;
  const h7c2 = await runBuild(page, {
    persistentCaching: true,
    ignorePersistentCache: true,
  });
  const h7c2Open = await waitForConsoleMatch(consoleMessages, OPEN_LOG_PATTERN, h7c2Start);
  console.log("[STRESS CASE 7c2 corrupt-manifest cold swap]", {
    prevSlot,
    newSlot: h7c2.activeSlotFile,
    openLog: h7c2Open,
  });
  expect(h7c2.fatalIssues).toEqual([]);
  expect(h7c2Open).toContain("hit=false");
  expect(h7c2Open).toContain("state=invalidated");
  expect(h7c2.activeSlotFile).toBe(expectedNextSlot);
  expect(h7c2.versionEntries).toEqual(["manifest.json", expectedNextSlot]);

  // 7d. Leftover half-written opposite slot (manifest points to valid slot, opposite slot is 50% truncated)
  await page.evaluate(async (dir) => {
    const project = (window as any).project;
    const m = JSON.parse(await project.readFile(`${dir}/manifest.json`, "utf8"));
    const goodBytes: Uint8Array = await project.readFile(`${dir}/slot-${m.activeSlot}.bin`);
    const other = m.activeSlot === "a" ? "b" : "a";
    await project.writeFile(
      `${dir}/slot-${other}.bin`,
      goodBytes.slice(0, Math.floor(goodBytes.byteLength / 2)),
    );
  }, versionDir);
  await page.reload();
  await waitForProjectReady(page);
  const h7dStart = consoleMessages.length;
  const h7d = await runBuild(page, { persistentCaching: true });
  const h7dOpen = await waitForConsoleMatch(consoleMessages, OPEN_LOG_PATTERN, h7dStart);
  expect(h7d.fatalIssues).toEqual([]);
  expect(h7dOpen).toContain("hit=true");
  expect(h7d.versionEntries).toEqual(["manifest.json", h7d.activeSlotFile]);

  // 7e. Both valid slots coexist while manifest already points to the active one (crash before removing old slot)
  await page.evaluate(async (dir) => {
    const project = (window as any).project;
    const m = JSON.parse(await project.readFile(`${dir}/manifest.json`, "utf8"));
    const goodBytes: Uint8Array = await project.readFile(`${dir}/slot-${m.activeSlot}.bin`);
    const other = m.activeSlot === "a" ? "b" : "a";
    await project.writeFile(`${dir}/slot-${other}.bin`, goodBytes);
  }, versionDir);
  await page.reload();
  await waitForProjectReady(page);
  const h7eStart = consoleMessages.length;
  const h7e = await runBuild(page, { persistentCaching: true });
  const h7eOpen = await waitForConsoleMatch(consoleMessages, OPEN_LOG_PATTERN, h7eStart);
  expect(h7e.fatalIssues).toEqual([]);
  expect(h7eOpen).toContain("hit=true");
  expect(h7e.versionEntries).toEqual(["manifest.json", h7e.activeSlotFile]);

  // 7f. Truncated manifest.json + two valid slots (different generations) -> picks higher gen & cleans old
  const gen1Bytes = await page.evaluate(async (dir) => {
    const project = (window as any).project;
    const m = JSON.parse(await project.readFile(`${dir}/manifest.json`, "utf8"));
    const bytes: Uint8Array = await project.readFile(`${dir}/slot-${m.activeSlot}.bin`);
    return { active: m.activeSlot, gen: m.generation, bytes: Array.from(bytes) };
  }, versionDir);
  await writeFiles(page, { "src/App.tsx": `export function App() { return <div>HEAL_V3</div>; }\n` });
  await page.reload();
  await waitForProjectReady(page);
  const h7fSeedStart = consoleMessages.length;
  const h7fSeed = await runBuild(page, { persistentCaching: true });
  await waitForConsoleMatch(consoleMessages, SAVED_LOG_PATTERN, h7fSeedStart);
  expect(h7fSeed.bundleJs).toContain("HEAL_V3");
  await page.evaluate(
    async ({ dir, older }) => {
      const project = (window as any).project;
      const m = JSON.parse(await project.readFile(`${dir}/manifest.json`, "utf8"));
      const oldSlot = m.activeSlot === "a" ? "b" : "a";
      await project.writeFile(`${dir}/slot-${oldSlot}.bin`, new Uint8Array(older.bytes));
      await project.writeFile(`${dir}/manifest.json`, `{"activeSlot":"${m.activeSlot}","gen`, "utf8");
    },
    { dir: versionDir, older: gen1Bytes },
  );
  await page.reload();
  await waitForProjectReady(page);
  const h7fStart = consoleMessages.length;
  const h7f = await runBuild(page, { persistentCaching: true });
  const h7fOpen = await waitForConsoleMatch(consoleMessages, OPEN_LOG_PATTERN, h7fStart);
  expect(h7f.fatalIssues).toEqual([]);
  expect(h7fOpen).toContain("hit=true");
  expect(h7f.bundleJs).toContain("HEAL_V3");
  expect(h7f.versionEntries).toEqual(["manifest.json", h7f.activeSlotFile]);

  // 7g. Truncated manifest.json + valid active slot + truncated 50% opposite slot
  await page.evaluate(async (dir) => {
    const project = (window as any).project;
    const m = JSON.parse(await project.readFile(`${dir}/manifest.json`, "utf8"));
    const goodBytes: Uint8Array = await project.readFile(`${dir}/slot-${m.activeSlot}.bin`);
    const other = m.activeSlot === "a" ? "b" : "a";
    await project.writeFile(
      `${dir}/slot-${other}.bin`,
      goodBytes.slice(0, Math.floor(goodBytes.byteLength / 2)),
    );
    await project.writeFile(`${dir}/manifest.json`, "{truncated", "utf8");
  }, versionDir);
  await page.reload();
  await waitForProjectReady(page);
  const h7gStart = consoleMessages.length;
  const h7g = await runBuild(page, { persistentCaching: true });
  const h7gOpen = await waitForConsoleMatch(consoleMessages, OPEN_LOG_PATTERN, h7gStart);
  expect(h7g.fatalIssues).toEqual([]);
  expect(h7gOpen).toContain("hit=true");
  expect(h7g.versionEntries).toEqual(["manifest.json", h7g.activeSlotFile]);

  // 7h. Multiple stale version dirs + stray root file in .turbopack/.cache/turbopack/
  await page.evaluate(async () => {
    const project = (window as any).project;
    await project.mkdir(".turbopack/.cache/turbopack/0.0.0-old-1", { recursive: true });
    await project.writeFile(".turbopack/.cache/turbopack/0.0.0-old-1/slot-a.bin", new Uint8Array([1, 2]));
    await project.mkdir(".turbopack/.cache/turbopack/0.0.0-old-2", { recursive: true });
    await project.writeFile(".turbopack/.cache/turbopack/0.0.0-old-2/manifest.json", "{}", "utf8");
    await project.writeFile(".turbopack/.cache/turbopack/stray.tmp", "junk", "utf8");
  });
  await page.reload();
  await waitForProjectReady(page);
  const h7h = await runBuild(page, { persistentCaching: true });
  expect(h7h.fatalIssues).toEqual([]);
  const rootEntries = await page.evaluate(async () => {
    const entries = await (window as any).project.readdir(".turbopack/.cache/turbopack");
    return entries.map((e: { name: string }) => e.name);
  });
  expect(rootEntries).toEqual([h7h.cacheVersion]);

  // 7i. Header tampering: fingerprint mismatch (offset 20..28) and format_version mismatch (offset 16..20)
  for (const [label, offset] of [
    ["fingerprint", 20],
    ["format_version", 16],
  ] as const) {
    await page.evaluate(
      async ({ dir, byteOffset }) => {
        const project = (window as any).project;
        const m = JSON.parse(await project.readFile(`${dir}/manifest.json`, "utf8"));
        const raw: Uint8Array = await project.readFile(`${dir}/slot-${m.activeSlot}.bin`);
        const tampered = raw.slice();
        tampered[byteOffset] ^= 0x01;
        await project.writeFile(`${dir}/slot-${m.activeSlot}.bin`, tampered);
      },
      { dir: versionDir, byteOffset: offset },
    );
    await page.reload();
    await waitForProjectReady(page);
    const tStart = consoleMessages.length;
    const tRes = await runBuild(page, { persistentCaching: true });
    const tOpen = await waitForConsoleMatch(consoleMessages, OPEN_LOG_PATTERN, tStart);
    console.log(`[STRESS CASE 7i ${label}]`, { openLog: tOpen, entries: tRes.versionEntries });
    expect(tRes.fatalIssues).toEqual([]);
    expect(tOpen).toContain("hit=false");
    expect(tOpen).toContain("state=invalidated");
    expect(tRes.cacheMagic).toBe("UTOO_WASM_CACHE2");
    expect(tRes.versionEntries).toEqual(["manifest.json", tRes.activeSlotFile]);
  }

  // 7j. Output directory deleted while persistent cache is valid + output.clean: false
  await page.evaluate(async () => {
    await (window as any).project.rm(".stress-dist", { recursive: true });
  });
  await page.reload();
  await waitForProjectReady(page);
  const h7jStart = consoleMessages.length;
  const h7j = await runBuild(page, {
    persistentCaching: true,
    outputClean: false,
  });
  const h7jOpen = await waitForConsoleMatch(consoleMessages, OPEN_LOG_PATTERN, h7jStart);
  console.log("[STRESS CASE 7j deleted dist]", {
    openLog: h7jOpen,
    jsFiles: h7j.jsFiles,
    hasHealV3: h7j.bundleJs.includes("HEAL_V3"),
  });
  expect(h7j.fatalIssues).toEqual([]);
  expect(h7jOpen).toContain("hit=true");
  expect(h7j.jsFiles.length).toBeGreaterThan(0);
  expect(h7j.bundleJs).toContain("HEAL_V3");

  assertNoUnexpectedErrors(consoleMessages, pageErrors, [
    /CounterCard\.tsx|App\.tsx[\s\S]*export const broken = \(/,
  ]);
});

test("@stress case 8: dev session.close() concurrent with project.dispose() flushes snapshot and respects custom byte limits", async ({
  page,
}) => {
  test.setTimeout(5 * 60 * 1000);
  const consoleMessages = collectConsoleMessages(page);
  const pageErrors: string[] = [];
  page.on("pageerror", (error) => pageErrors.push(error.message));

  await setupFreshProject(page, {
    "package.json": REACT_PKG_JSON,
    "tsconfig.json": COMMON_TSCONFIG,
    "src/index.tsx": INDEX_TSX,
    "src/styles.css": "body { margin: 0; }\n",
    "src/App.tsx": `export function App() { return <div>CLOSE_DISPOSE_V1</div>; }\n`,
  });

  // 8a. Tight custom limit opens budget circuit without failing the build; raising it commits.
  const tightStart = consoleMessages.length;
  const tightRes = await page.evaluate(async () => {
    const project = (window as any).project;
    return await project.build({
      persistentCaching: true,
      persistentCacheMaxRawBytes: 512 * 1024,
      persistentCacheMaxCompressedBytes: 16 * 1024 * 1024,
      config: {
        entry: [{ import: "./src/index.tsx", name: "index" }],
        output: { path: ".stress-limit-dist", publicPath: "/preview/.stress-limit-dist", clean: true },
        nodePolyFill: true,
      },
    });
  });
  expect(
    (tightRes.issues ?? []).filter((i: { severity?: string }) => i.severity === "error" || i.severity === "fatal"),
  ).toEqual([]);
  await waitForConsoleMatch(
    consoleMessages,
    /circuit opened \(budget exceeded\)/,
    tightStart,
    30 * 1000,
  );

  const raisedStart = consoleMessages.length;
  const raisedRes = await page.evaluate(async () => {
    const project = (window as any).project;
    return await project.build({
      persistentCaching: true,
      persistentCacheMaxRawBytes: 32 * 1024 * 1024,
      persistentCacheMaxCompressedBytes: 16 * 1024 * 1024,
      config: {
        entry: [{ import: "./src/index.tsx", name: "index" }],
        output: { path: ".stress-limit-dist", publicPath: "/preview/.stress-limit-dist", clean: true },
        nodePolyFill: true,
      },
    });
  });
  expect(
    (raisedRes.issues ?? []).filter((i: { severity?: string }) => i.severity === "error" || i.severity === "fatal"),
  ).toEqual([]);
  const raisedSaved = await waitForConsoleMatch(
    consoleMessages,
    SAVED_LOG_PATTERN,
    raisedStart,
    30 * 1000,
  );
  expect(raisedSaved).toContain("skipped_write=false");

  // 8b. Start dev() on a clean cache, fire session.close() and project.dispose() concurrently right
  // after the first update, and verify the snapshot is flushed before disposal completes.
  await page.reload();
  await waitForProjectReady(page);
  await page.evaluate(async () => {
    try {
      await (window as any).project.rm(".turbopack", { recursive: true });
    } catch {
      // ignore if missing
    }
  });
  const raceStart = consoleMessages.length;
  await page.evaluate(async () => {
    const project = (window as any).project;
    let sessionRef: { close: () => Promise<void> } | undefined;
    const startPromise = project.dev({
      persistentCaching: true,
      config: {
        entry: [{ import: "./src/index.tsx", name: "index" }],
        output: { path: ".stress-dev-dist", publicPath: "/preview/.stress-dev-dist", clean: true },
        nodePolyFill: true,
      },
      onUpdate: (res: { issues?: Array<{ severity?: string }> }) => {
        const fatal = (res.issues ?? []).filter(
          (i) => i.severity === "error" || i.severity === "fatal",
        );
        if (fatal.length > 0) {
          (window as any).__case8Reject?.(new Error(JSON.stringify(fatal)));
          return;
        }
        (window as any).__case8Resolve?.();
      },
    });
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("case 8 dev timed out")), 60_000);
      (window as any).__case8Resolve = () => {
        clearTimeout(timer);
        resolve();
      };
      (window as any).__case8Reject = (err: Error) => {
        clearTimeout(timer);
        reject(err);
      };
      startPromise
        .then((s: { close: () => Promise<void> }) => {
          sessionRef = s;
        })
        .catch((err: unknown) => {
          clearTimeout(timer);
          reject(err);
        });
    });
    sessionRef ??= await startPromise;
    await Promise.all([sessionRef.close(), project.dispose()]);
  });
  const raceSaved = await waitForConsoleMatch(
    consoleMessages,
    SAVED_LOG_PATTERN,
    raceStart,
    30 * 1000,
  );
  expect(raceSaved).toContain("skipped_write=false");

  // Reload and confirm the flushed dev snapshot is hydrated cleanly on the next startup.
  await page.reload();
  await waitForProjectReady(page);
  const reopenStart = consoleMessages.length;
  const reopen = await runBuild(page, { persistentCaching: true });
  expect(reopen.fatalIssues).toEqual([]);
  const reopenOpen = await waitForConsoleMatch(
    consoleMessages,
    OPEN_LOG_PATTERN,
    reopenStart,
    30 * 1000,
  );
  expect(reopenOpen).toContain("hit=true");
  expect(reopenOpen).toContain("state=cached");

  assertNoUnexpectedErrors(consoleMessages, pageErrors);
});

test("case 9: virtual project root relocates persistent cache across OPFS directories with rebuild and dev HMR", async ({
  page,
}) => {
  test.setTimeout(240_000);
  const consoleMessages = collectConsoleMessages(page);
  const pageErrors: string[] = [];
  page.on("pageerror", (error) => pageErrors.push(error.message));

  const dirA = "/reloc-dir-a";
  const dirB = "/reloc-dir-b";
  const makeAppTsx = (marker: string) => `import { useState } from "react";

export function App() {
  const [count, setCount] = useState(0);
  return (
    <main data-marker="${marker}">
      <h1>Relocation ${marker}</h1>
      <button onClick={() => setCount((c) => c + 1)}>{count}</button>
    </main>
  );
}
`;

  // 1. Seed and cold-build inside /reloc-dir-a.
  await page.goto(`/?e2eEmptyProject=1&e2eCwd=${encodeURIComponent(dirA)}`);
  await waitForProjectReady(page);
  await cleanProjectRoot(page);
  await writeFiles(page, {
    "package.json": REACT_PKG_JSON,
    "tsconfig.json": COMMON_TSCONFIG,
    "src/index.tsx": INDEX_TSX,
    "src/styles.css": "body { margin: 0; font-family: sans-serif; }\n",
    "src/App.tsx": makeAppTsx("RELOC_MARKER_V1"),
  });
  await installDeps(page);

  const coldStart = consoleMessages.length;
  const cold = await runBuild(page, { persistentCaching: true });
  expect(cold.fatalIssues).toEqual([]);
  expect(cold.bundleJs).toContain("RELOC_MARKER_V1");
  const coldSaved = await waitForConsoleMatch(
    consoleMessages,
    SAVED_LOG_PATTERN,
    coldStart,
    30_000,
  );
  expect(coldSaved).toContain("skipped_write=false");

  // 2. Copy the entire directory (excluding build output) from /reloc-dir-a to /reloc-dir-b
  // via raw OPFS, then delete /reloc-dir-a so /reloc-dir-b cannot accidentally read the old root.
  await page.evaluate(
    async ({ fromName, toName }) => {
      const opfsRoot = await navigator.storage.getDirectory();
      const removeIfExists = async (
        parent: FileSystemDirectoryHandle,
        name: string,
      ) => {
        try {
          await parent.removeEntry(name, { recursive: true });
        } catch {
          // ignore if absent
        }
      };
      const copyDir = async (
        src: FileSystemDirectoryHandle,
        dst: FileSystemDirectoryHandle,
        skipTopLevel: Set<string>,
        depth = 0,
      ) => {
        for await (const [name, handle] of (src as any).entries()) {
          if (depth === 0 && skipTopLevel.has(name)) continue;
          if (handle.kind === "directory") {
            const subDst = await dst.getDirectoryHandle(name, { create: true });
            await copyDir(
              handle as FileSystemDirectoryHandle,
              subDst,
              skipTopLevel,
              depth + 1,
            );
          } else {
            const file = await (handle as FileSystemFileHandle).getFile();
            const dstFile = await dst.getFileHandle(name, { create: true });
            const writable = await dstFile.createWritable();
            await writable.write(file);
            await writable.close();
          }
        }
      };

      const srcDir = await opfsRoot.getDirectoryHandle(fromName);
      await removeIfExists(opfsRoot, toName);
      const dstDir = await opfsRoot.getDirectoryHandle(toName, {
        create: true,
      });
      await copyDir(srcDir, dstDir, new Set([".stress-dist"]));
      await opfsRoot.removeEntry(fromName, { recursive: true });
    },
    { fromName: dirA.slice(1), toName: dirB.slice(1) },
  );

  // 3. Boot a fresh worker at /reloc-dir-b and verify cache hit + emitted output in the new root.
  await page.goto(`/?e2eEmptyProject=1&e2eCwd=${encodeURIComponent(dirB)}`);
  await waitForProjectReady(page);
  const relocatedStart = consoleMessages.length;
  const relocated = await runBuild(page, { persistentCaching: true });
  expect(relocated.fatalIssues).toEqual([]);
  expect(relocated.bundleJs).toContain("RELOC_MARKER_V1");
  const relocatedOpen = await waitForConsoleMatch(
    consoleMessages,
    OPEN_LOG_PATTERN,
    relocatedStart,
    30_000,
  );
  expect(relocatedOpen).toContain("hit=true");
  expect(relocatedOpen).toContain("state=cached");
  const afterRelocLogs = consoleMessages.slice(relocatedStart).map(stripAnsi);
  expect(
    afterRelocLogs.some((line) => INVALIDATED_WARN_PATTERN.test(line)),
  ).toBe(false);

  // 4. Edit src/App.tsx in /reloc-dir-b and verify incremental rebuild picks up the change.
  await writeFiles(page, { "src/App.tsx": makeAppTsx("RELOC_MARKER_V2") });
  const warmStart = consoleMessages.length;
  const warm = await runBuild(page, { persistentCaching: true });
  expect(warm.fatalIssues).toEqual([]);
  expect(warm.bundleJs).toContain("RELOC_MARKER_V2");
  expect(warm.bundleJs).not.toContain("RELOC_MARKER_V1");
  await waitForConsoleMatch(
    consoleMessages,
    SAVED_LOG_PATTERN,
    warmStart,
    30_000,
  );

  // 5. Start dev() in /reloc-dir-b and verify OPFS watcher event path remapping triggers HMR.
  const devResult = await page.evaluate(async (markerV3) => {
    const project = (window as any).project;
    let updateCount = 0;
    let resolveInitial!: () => void;
    let resolveUpdated!: () => void;
    let rejectDev!: (err: Error) => void;

    const initialDone = new Promise<void>((res, rej) => {
      resolveInitial = res;
      rejectDev = rej;
    });
    const updatedDone = new Promise<void>((res) => {
      resolveUpdated = res;
    });

    const timer = setTimeout(
      () => rejectDev(new Error("case 9 dev HMR timed out")),
      60_000,
    );

    const session = await project.dev({
      persistentCaching: true,
      config: {
        entry: [{ import: "./src/index.tsx", name: "index" }],
        output: {
          path: ".stress-dev-dist",
          publicPath: "/preview/.stress-dev-dist",
          clean: true,
        },
        nodePolyFill: true,
      },
      onUpdate: (res: { issues?: Array<{ severity?: string }> }) => {
        const fatal = (res.issues ?? []).filter(
          (i) => i.severity === "error" || i.severity === "fatal",
        );
        if (fatal.length > 0) {
          clearTimeout(timer);
          rejectDev(new Error(JSON.stringify(fatal)));
          return;
        }
        updateCount += 1;
        if (updateCount === 1) {
          resolveInitial();
        } else {
          resolveUpdated();
        }
      },
    });

    try {
      await initialDone;
      const nextApp = `import { useState } from "react";

export function App() {
  const [count, setCount] = useState(0);
  return (
    <main data-marker="${markerV3}">
      <h1>Relocation ${markerV3}</h1>
      <button onClick={() => setCount((c) => c + 1)}>{count}</button>
    </main>
  );
}
`;
      await project.writeFile("src/App.tsx", nextApp, "utf8");
      await Promise.race([
        updatedDone,
        new Promise<never>((_, rej) =>
          setTimeout(() => rej(new Error("HMR update timed out")), 30_000),
        ),
      ]);

      const readBundle = async (dir: string): Promise<string> => {
        let out = "";
        let entries: Array<{ name: string; isDirectory: () => boolean }> = [];
        try {
          entries = await project.readdir(dir);
        } catch {
          return out;
        }
        for (const entry of entries) {
          const full = `${dir}/${entry.name}`;
          if (entry.isDirectory()) {
            out += await readBundle(full);
          } else if (entry.name.endsWith(".js")) {
            out += await project.readFile(full, "utf8");
          }
        }
        return out;
      };

      const devBundle = await readBundle(".stress-dev-dist");
      return { updateCount, devBundle };
    } finally {
      clearTimeout(timer);
      await session.close();
    }
  }, "RELOC_MARKER_V3");

  expect(devResult.updateCount).toBeGreaterThanOrEqual(2);
  expect(devResult.devBundle).toContain("RELOC_MARKER_V3");

  // 6. Verify development source maps do not leak file:// or virtual project root.
  const devMapResult = await page.evaluate(async () => {
    const project = (window as any).project;
    const outDir = ".stress-dev-sourcemap-dist";
    const res = await project.build({
      persistentCaching: false,
      config: {
        mode: "development",
        sourceMaps: true,
        entry: [{ import: "./src/index.tsx", name: "index" }],
        output: {
          path: outDir,
          publicPath: `/preview/${outDir}`,
          clean: true,
        },
        nodePolyFill: true,
      },
    });
    const fatalIssues = (Array.isArray(res?.issues) ? res.issues : []).filter(
      (i: { severity?: string }) =>
        i.severity === "error" || i.severity === "fatal" || i.severity === "bug",
    );

    const mapFiles: string[] = [];
    const allSources: string[] = [];
    const walkMaps = async (dir: string): Promise<void> => {
      let entries: Array<{ name: string; isDirectory: () => boolean }> = [];
      try {
        entries = await project.readdir(dir);
      } catch {
        return;
      }
      for (const entry of entries) {
        const full = `${dir}/${entry.name}`;
        if (entry.isDirectory()) {
          await walkMaps(full);
        } else if (entry.name.endsWith(".map")) {
          mapFiles.push(full);
          const parsed = JSON.parse(await project.readFile(full, "utf8"));
          const collectSources = (map: any): void => {
            if (!map || typeof map !== "object") return;
            if (Array.isArray(map.sources)) {
              for (const src of map.sources) {
                if (typeof src === "string") {
                  allSources.push(src);
                }
              }
            }
            if (Array.isArray(map.sections)) {
              for (const section of map.sections) {
                collectSources(section?.map);
              }
            }
          };
          collectSources(parsed);
        }
      }
    };
    await walkMaps(outDir);
    return { fatalIssues, mapFiles, allSources };
  });

  expect(devMapResult.fatalIssues).toEqual([]);
  expect(devMapResult.mapFiles.length).toBeGreaterThan(0);
  expect(devMapResult.allSources.length).toBeGreaterThan(0);
  expect(
    devMapResult.allSources.some(
      (s) => s.includes("src/App.tsx") || s.includes("src/index.tsx"),
    ),
  ).toBe(true);
  expect(
    devMapResult.allSources.filter(
      (s) => s.includes("__utoo_project__") || s.startsWith("file://"),
    ),
  ).toEqual([]);

  // 7. Verify outbound issues and JsError do not leak virtual project root while
  //    leaving literal occurrences in source.content verbatim.
  const virtualRootLiteral = "/__utoo_project__/literal-in-source";
  await writeFiles(page, {
    "src/App.tsx": `import { Missing } from "./missing/DoesNotExist";
export const SENTINEL = "${virtualRootLiteral}";
export function App() {
  return <Missing data-s={SENTINEL} />;
}
`,
  });

  const issueCheck = await page.evaluate(async () => {
    const project = (window as any).project;
    let issues: any[] = [];
    let errorMessage = "";
    try {
      const res = await project.build({
        persistentCaching: false,
        config: {
          mode: "development",
          entry: [{ import: "./src/index.tsx", name: "index" }],
          output: {
            path: ".stress-err-dist",
            publicPath: "/preview/.stress-err-dist",
            clean: true,
          },
          nodePolyFill: true,
        },
      });
      issues = Array.isArray(res?.issues) ? res.issues : [];
    } catch (err) {
      errorMessage = err instanceof Error ? err.message : String(err);
    }
    return { issues, errorMessage };
  });

  expect(issueCheck.errorMessage).not.toContain("/__utoo_project__");
  const fatalDiagIssues = issueCheck.issues.filter(
    (i) => i?.severity === "error" || i?.severity === "fatal",
  );
  expect(fatalDiagIssues.length).toBeGreaterThan(0);
  const serializedDiagnostics = issueCheck.issues.map((issue) => {
    const clone = structuredClone(issue);
    if (clone?.source?.source) {
      delete clone.source.source.content;
    }
    delete clone?.documentationLink;
    return JSON.stringify(clone);
  });
  for (const serialized of serializedDiagnostics) {
    expect(serialized).not.toContain("/__utoo_project__");
  }
  expect(
    issueCheck.issues.some((issue) =>
      typeof issue?.source?.source?.content === "string"
        ? issue.source.source.content.includes(virtualRootLiteral)
        : false,
    ),
  ).toBe(true);

  const absEntryCheck = await page.evaluate(async (missingEntry) => {
    const project = (window as any).project;
    let issues: any[] = [];
    let errorMessage = "";
    try {
      const res = await project.build({
        persistentCaching: false,
        config: {
          mode: "development",
          entry: [{ import: missingEntry, name: "index" }],
          output: {
            path: ".stress-err-entry-dist",
            publicPath: "/preview/.stress-err-entry-dist",
            clean: true,
          },
          nodePolyFill: true,
        },
      });
      issues = Array.isArray(res?.issues) ? res.issues : [];
    } catch (err) {
      errorMessage = err instanceof Error ? err.message : String(err);
    }
    return { issues, errorMessage };
  }, `${dirB}/src/missing-entry-sentinel.tsx`);

  expect(
    absEntryCheck.issues.length > 0 || absEntryCheck.errorMessage.length > 0,
  ).toBe(true);
  expect(absEntryCheck.errorMessage).not.toContain("/__utoo_project__");
  for (const issue of absEntryCheck.issues) {
    const clone = structuredClone(issue);
    if (clone?.source?.source) {
      delete clone.source.source.content;
    }
    delete clone?.documentationLink;
    expect(JSON.stringify(clone)).not.toContain("/__utoo_project__");
  }

  // Clean up relocated directory.
  await page.evaluate(async (name) => {
    const opfsRoot = await navigator.storage.getDirectory();
    await opfsRoot.removeEntry(name, { recursive: true });
  }, dirB.slice(1));

  assertNoUnexpectedErrors(consoleMessages, pageErrors);
});
