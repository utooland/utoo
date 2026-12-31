import "systemjs/dist/system.js";

import nodePolyFills, { nodeModulePaths } from "./polyfills/nodePolyFills";
import { appendSourceUrl } from "./sourceUrl";

const fs = nodePolyFills.fs;
const path = nodePolyFills.path;

interface ModuleNotFoundError extends Error {
  code: "MODULE_NOT_FOUND";
  requireStack: string[];
}

const pkgJsonCache: Record<string, any> = {};
const immutableResolutionCache: Record<string, string> = {};
const searchPathsCache: Record<string, string[]> = {};
const registeredSystemIds = new Set<string>();

// Workspace modules live in a single coherent epoch tied to `installedModules`:
// when WASM `FS_MUTATION_VERSION` advances (any FS mutation, install, build, or
// explicit `delete require.cache[id]`), the workspace generation is dropped while
// keeping immutable `node_modules` and `importMaps` packages cached.
const workspaceCachedIds = new Set<string>();
const workspaceResolutionCache = new Map<string, string>();
let workspaceCheckDepth = 0;
let workspaceEpoch = 0;
let lastValidatedFsVersion: number | undefined;
let validatedInTopLevelCall = false;
let readInstallVersion: (() => number) | undefined;
let installVersion: number | undefined;

const getCurrentFsVersion = (): number | undefined => {
  const fn = (fs as { getMutationVersion?: () => number | undefined })
    .getMutationVersion;
  return typeof fn === "function" ? fn() : undefined;
};

const isImmutableModule = (
  moduleId: string,
  importMaps: Record<string, string>,
): boolean =>
  moduleId.includes("node_modules") ||
  Object.prototype.hasOwnProperty.call(importMaps, moduleId);

const invalidateWorkspaceGeneration = (): void => {
  workspaceEpoch += 1;
  for (const id of [...workspaceCachedIds]) {
    if (installedModulesStore[id] && !installedModulesStore[id].loaded) {
      continue;
    }
    delete installedModulesStore[id];
    workspaceCachedIds.delete(id);
  }
  workspaceResolutionCache.clear();
};

const syncWorkspaceVersion = (): void => {
  if (validatedInTopLevelCall) {
    return;
  }
  const currentVersion = getCurrentFsVersion();
  if (
    currentVersion !== undefined &&
    lastValidatedFsVersion !== undefined &&
    currentVersion !== lastValidatedFsVersion
  ) {
    invalidateWorkspaceGeneration();
  }
  if (currentVersion !== undefined) {
    lastValidatedFsVersion = currentVersion;
  }
  validatedInTopLevelCall = true;
};

const evictModuleCache = (id: string): void => {
  let didEvict =
    Object.prototype.hasOwnProperty.call(installedModulesStore, id) ||
    workspaceCachedIds.has(id) ||
    registeredSystemIds.has(id) ||
    System.has(id);

  System.delete(id);
  registeredSystemIds.delete(id);
  workspaceCachedIds.delete(id);

  const isManifest = id === "package.json" || id.endsWith("/package.json");
  const manifestDir = isManifest ? path.dirname(id) : null;
  const manifestPrefix =
    manifestDir && manifestDir !== "/" ? `${manifestDir}/` : null;

  for (const [cacheKey, resolved] of Object.entries(immutableResolutionCache)) {
    if (
      resolved === id ||
      (manifestDir !== null &&
        (resolved === manifestDir ||
          (manifestPrefix !== null && resolved.startsWith(manifestPrefix))))
    ) {
      delete immutableResolutionCache[cacheKey];
      didEvict = true;
    }
  }

  for (const [cacheKey, resolved] of workspaceResolutionCache.entries()) {
    if (
      resolved === id ||
      (manifestDir !== null &&
        (resolved === manifestDir ||
          (manifestPrefix !== null && resolved.startsWith(manifestPrefix))))
    ) {
      workspaceResolutionCache.delete(cacheKey);
      didEvict = true;
    }
  }

  const directPkgPath = isManifest
    ? id
    : path.join(path.dirname(id), "package.json");
  if (Object.prototype.hasOwnProperty.call(pkgJsonCache, directPkgPath)) {
    delete pkgJsonCache[directPkgPath];
    didEvict = true;
  }
  for (const pkgPath of Object.keys(pkgJsonCache)) {
    const pkgDir = path.dirname(pkgPath);
    if (pkgDir && pkgDir !== "/" && id.startsWith(`${pkgDir}/`)) {
      delete pkgJsonCache[pkgPath];
      didEvict = true;
    }
  }

  if (didEvict) {
    // Propagate explicit `delete require.cache[id]` (both workspace helpers and
    // evicted node_modules packages) to any cached workspace consumers.
    invalidateWorkspaceGeneration();
  }
};

const installedModulesStore: Record<string, { exports: any; loaded: boolean }> =
  {};
const installedModules = new Proxy<
  Record<string, { exports: any; loaded: boolean }>
>(installedModulesStore, {
  deleteProperty(cache, id) {
    // Transpilers invalidate require.cache when a config or its imports change.
    if (typeof id === "string") {
      evictModuleCache(id);
    }
    return Reflect.deleteProperty(cache, id);
  },
});

const RESOLUTION_EXTENSIONS = [
  "",
  ".js",
  ".cjs",
  ".json",
  "/index.js",
  "/index.cjs",
  "/index.json",
];

const tryReadFile = (p: string): string | null => {
  try {
    return fs.readFileSync(p, "utf8") as string;
  } catch {
    return null;
  }
};

const resolveWithExtensions = (
  p: string,
  skipIndexJsIfJs = false,
): { code: string; id: string } | null => {
  for (const ext of RESOLUTION_EXTENSIONS) {
    if (skipIndexJsIfJs && ext === "/index.js" && p.endsWith(".js")) continue;
    const candidate = p + ext;
    const code = tryReadFile(candidate);
    if (code !== null) return { code, id: candidate };
  }
  return null;
};

const resolveWorkspacePath = (
  id: string,
  context: string,
): { code: string; id: string } | null => {
  const candidate = id.startsWith(".") ? path.join(context, id) : id;
  return resolveWithExtensions(candidate, id.endsWith(".js"));
};

const resolveFromNodeModules = (
  id: string,
  context: string,
): { code: string; id: string } | null => {
  let searchPaths = searchPathsCache[context];
  if (!searchPaths) {
    searchPaths = nodeModulePaths(context);
    const cwdNm = path.join(nodePolyFills.process.cwd(), "node_modules");
    if (!searchPaths.includes(cwdNm)) searchPaths.push(cwdNm);
    searchPathsCache[context] = searchPaths;
  }

  for (const nodeModulesDir of searchPaths) {
    const nodeModulesPath = path.join(nodeModulesDir, id);
    const pkgPath = path.join(nodeModulesPath, "package.json");

    if (!pkgJsonCache[pkgPath]) {
      const json = tryReadFile(pkgPath);
      if (json) {
        try {
          const parsed = JSON.parse(json);
          if (parsed && typeof parsed === "object") {
            pkgJsonCache[pkgPath] = parsed;
          }
        } catch {}
      }
    }
    if (pkgJsonCache[pkgPath]?.main) {
      const pkgMain = path.resolve(nodeModulesPath, pkgJsonCache[pkgPath].main);
      const res = resolveWithExtensions(pkgMain, false);
      if (res) {
        return res;
      }
    }

    const res = resolveWithExtensions(nodeModulesPath, false);
    if (res) {
      return res;
    }
  }
  return null;
};

const normalizeFilename = (filename: string | URL): string => {
  if (filename instanceof URL) {
    return filename.protocol === "file:"
      ? decodeURIComponent(filename.pathname)
      : filename.toString();
  }
  if (filename.startsWith("file://")) {
    try {
      const parsed = new URL(filename);
      if (parsed.protocol === "file:") {
        return decodeURIComponent(parsed.pathname);
      }
    } catch {
      return filename;
    }
  }
  return filename;
};

const createModuleNotFoundError = (
  id: string,
  requireChain: readonly string[] = [],
): ModuleNotFoundError => {
  const requireStack = [...requireChain];
  const message =
    `Cannot find module '${id}'` +
    (requireStack.length > 0
      ? `\nRequire stack:\n${requireStack.map((item) => `- ${item}`).join("\n")}`
      : "");
  const error = new Error(message) as ModuleNotFoundError;
  error.code = "MODULE_NOT_FOUND";
  error.requireStack = requireStack;
  return error;
};

const createRequire = (
  filename: string | URL,
  importMaps: Record<string, string>,
  entrypoint: string,
  parentChain: readonly string[] = [],
) => {
  const issuer = normalizeFilename(filename);
  const requireChain =
    parentChain[0] === issuer
      ? parentChain
      : [issuer, ...parentChain.filter((entry) => entry !== issuer)];
  const context = path.dirname(issuer);
  const req = (id: string) =>
    loadModule(id, context, importMaps, entrypoint, false, requireChain);
  req.resolve = (id: string): string => {
    if (workspaceCheckDepth === 0 && readInstallVersion) {
      // The transform executor resolves each loader before running its chain.
      // Ordinary edits and identical installs keep the immutable modules hot.
      const current = readInstallVersion();
      if (current !== installVersion) {
        resetModuleCache();
        installVersion = current;
      }
      // Track the original request, including an absent import map entry that
      // may override an installed loader in a subsequent browser session.
      void nodePolyFills.process.env[`UTOO_WEB_LOADER_${id}`];
    }
    return loadModule(id, context, importMaps, entrypoint, true, requireChain);
  };
  req.cache = installedModules;
  return req;
};

const stripShebang = (code: string): string =>
  code.startsWith("#!") ? code.replace(/^#![^\r\n]*/, "") : code;

const executeModule = (
  moduleId: string,
  moduleCode: string,
  importMaps: Record<string, string>,
  entrypoint: string,
  parentChain: readonly string[] = [],
) => {
  if (installedModules[moduleId]) {
    return installedModules[moduleId].exports;
  }

  const context = path.dirname(moduleId);
  let finalExports = {};

  const moduleRequire = createRequire(
    moduleId,
    importMaps,
    entrypoint,
    parentChain,
  );

  const module = {
    exports: finalExports,
    require: moduleRequire,
    loaded: false,
  };
  const immutable = isImmutableModule(moduleId, importMaps);
  const startEpoch = workspaceEpoch;
  installedModules[moduleId] = module;
  if (!immutable) {
    workspaceCachedIds.add(moduleId);
  }

  try {
    if (moduleId === entrypoint) {
      (self as any).Buffer = moduleRequire("buffer").Buffer;
    }

    if (moduleId.endsWith(".json")) {
      try {
        finalExports = JSON.parse(moduleCode);
        module.exports = finalExports;
      } catch (err) {
        if (err instanceof SyntaxError) {
          err.message = `${moduleId}: ${err.message}`;
        }
        throw err;
      }
    } else {
      const normalizedCode = appendSourceUrl(
        stripShebang(moduleCode),
        moduleId,
      );
      const wrapped = `(function(require,exports,module,__filename,__dirname,process){${normalizedCode}\n})`;
      let compiled: (
        require: typeof moduleRequire,
        exports: any,
        moduleObj: typeof module,
        filename: string,
        dirname: string,
        proc: typeof nodePolyFills.process,
      ) => void;
      try {
        compiled = (0, eval)(wrapped);
      } catch (compileErr) {
        if (
          compileErr instanceof SyntaxError &&
          !compileErr.message.includes(moduleId)
        ) {
          compileErr.message = `${moduleId}: ${compileErr.message}`;
        }
        throw compileErr;
      }
      compiled(
        moduleRequire,
        module.exports,
        module,
        moduleId,
        context,
        nodePolyFills.process,
      );
      finalExports = module.exports;
    }
    module.loaded = true;
    if (!immutable) {
      if (workspaceEpoch !== startEpoch) {
        // Eviction happened mid-evaluation; do not promote into the newer epoch cache.
        delete installedModulesStore[moduleId];
        workspaceCachedIds.delete(moduleId);
      } else {
        workspaceCachedIds.add(moduleId);
      }
    }
  } catch (e: unknown) {
    delete installedModulesStore[moduleId];
    workspaceCachedIds.delete(moduleId);
    throw e;
  }

  if (immutable) {
    try {
      System.set(moduleId, { default: finalExports });
      registeredSystemIds.add(moduleId);
    } catch {
      // ignore
    }
  }
  return finalExports;
};

const loadModule = (
  id: string,
  context: string,
  importMaps: Record<string, string>,
  entrypoint: string,
  resolveOnly = false,
  requireChain: readonly string[] = [],
): any => {
  if (workspaceCheckDepth === 0) {
    validatedInTopLevelCall = false;
  }

  workspaceCheckDepth++;
  try {
    const resolvedId = id.startsWith(".") ? path.join(context, id) : id;

    // Fast-path Node built-ins without consulting workspace observations.
    if (id in nodePolyFills) {
      return resolveOnly ? id : (nodePolyFills as any)[id];
    }
    if (
      !id.startsWith("/") &&
      !id.startsWith(".") &&
      resolvedId in nodePolyFills
    ) {
      return resolveOnly ? resolvedId : (nodePolyFills as any)[resolvedId];
    }

    const cacheKey = `${context}:${id}`;

    // Fast-path immutable resolution cache hits (node_modules / importMaps).
    const immutableCachedId = immutableResolutionCache[cacheKey];
    if (immutableCachedId && installedModules[immutableCachedId]) {
      return resolveOnly
        ? immutableCachedId
        : installedModules[immutableCachedId].exports;
    }

    // Fast-path SystemJS (immutable modules / external SystemJS registrations).
    const resolvedDef = System.get(resolvedId);
    const sysDef = resolvedDef || (id !== resolvedId && System.get(id));
    if (sysDef) {
      return resolveOnly ? (resolvedDef ? resolvedId : id) : sysDef.default;
    }

    // Check explicit importMaps before any cached workspace hit check.
    let moduleCode: string | undefined = Object.prototype.hasOwnProperty.call(
      importMaps,
      id,
    )
      ? importMaps[id]
      : undefined;
    if (moduleCode !== undefined && installedModules[id]) {
      return resolveOnly ? id : installedModules[id].exports;
    }

    // Sync workspace generation once per top-level non-immutable lookup.
    syncWorkspaceVersion();

    const wsCachedId = workspaceResolutionCache.get(cacheKey);
    if (wsCachedId) {
      if (resolveOnly) {
        return wsCachedId;
      }
      if (installedModules[wsCachedId]) {
        return installedModules[wsCachedId].exports;
      }
    }

    if (installedModules[resolvedId]) {
      return resolveOnly ? resolvedId : installedModules[resolvedId].exports;
    }

    let moduleId = moduleCode !== undefined ? id : resolvedId;

    // Fallback: Try resolving from node_modules
    if (
      moduleCode === undefined &&
      !id.startsWith(".") &&
      !id.startsWith("/")
    ) {
      const res = resolveFromNodeModules(id, context);
      if (res) {
        moduleCode = res.code;
        moduleId = res.id;
      }
    }

    // Fallback: Try resolving absolute or relative path
    if (
      moduleCode === undefined &&
      (id.startsWith("/") || id.startsWith("."))
    ) {
      const res = resolveWorkspacePath(id, context);
      if (res) {
        moduleCode = res.code;
        moduleId = res.id;
      }
    }

    if (moduleCode !== undefined) {
      if (isImmutableModule(moduleId, importMaps)) {
        immutableResolutionCache[cacheKey] = moduleId;
      } else if (id.startsWith("/") || id.startsWith(".")) {
        workspaceResolutionCache.set(cacheKey, moduleId);
      }
      if (resolveOnly) {
        return moduleId;
      }
      return executeModule(
        moduleId,
        moduleCode,
        importMaps,
        entrypoint,
        requireChain,
      );
    }

    console.debug?.(
      `Worker: Dependency ${id} (resolved: ${moduleId}) not found. Context: ${context}. ` +
        `ImportMaps count: ${Object.keys(importMaps).length}. CWD: ${nodePolyFills.process.cwd()}.`,
    );
    throw createModuleNotFoundError(id, requireChain);
  } finally {
    workspaceCheckDepth--;
    if (workspaceCheckDepth === 0) {
      validatedInTopLevelCall = false;
    }
  }
};

function resetModuleCache() {
  for (const id of Object.keys(installedModulesStore)) {
    delete installedModulesStore[id];
  }
  for (const id of registeredSystemIds) {
    System.delete(id);
  }
  registeredSystemIds.clear();
  workspaceCachedIds.clear();
  workspaceResolutionCache.clear();
  workspaceCheckDepth = 0;
  workspaceEpoch = 0;
  lastValidatedFsVersion = undefined;
  validatedInTopLevelCall = false;
  [pkgJsonCache, immutableResolutionCache, searchPathsCache].forEach((c) => {
    for (const key in c) delete c[key];
  });
}

export async function cjs(
  entrypoint: string,
  importMaps: Record<string, string>,
  getInstallVersion?: () => number,
) {
  resetModuleCache();
  readInstallVersion = getInstallVersion;
  installVersion = readInstallVersion?.();

  await Promise.all(
    Object.entries(importMaps).map(async ([k, v]) => {
      if (v.startsWith("https://")) {
        try {
          const response = await fetch(v);
          if (response.ok) {
            importMaps[k] = await response.text();
          } else {
            console.error(`Failed to fetch loader '${k}': ${response.status}`);
            delete importMaps[k];
          }
        } catch (error) {
          console.error(`Error fetching loader '${k}':`, error);
          delete importMaps[k];
        }
      }
    }),
  );

  // Suppress SystemJS W3 warnings during module loading
  const originalWarn = console.warn;
  console.warn = (...args: any[]) => {
    const msg = args[0]?.toString() || "";
    if (!msg.includes("(SystemJS Error#W3")) {
      originalWarn.apply(console, args);
    }
  };

  const normalizedEntrypoint = normalizeFilename(entrypoint);

  // @ts-ignore
  self.__systemjs_require__ = createRequire(
    normalizedEntrypoint,
    importMaps,
    normalizedEntrypoint,
  );

  // @ts-ignore
  self.createRequire = (filename: string | URL) =>
    createRequire(filename, importMaps, normalizedEntrypoint, [
      normalizedEntrypoint,
    ]);

  loadModule(
    normalizedEntrypoint,
    path.dirname(normalizedEntrypoint),
    importMaps,
    normalizedEntrypoint,
  );
}
