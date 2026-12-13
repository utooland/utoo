import "systemjs/dist/system.js";

import nodePolyFills, { nodeModulePaths } from "./polyfills/nodePolyFills";

const fs = nodePolyFills.fs;
const path = nodePolyFills.path;

interface ModuleNotFoundError extends Error {
  code: "MODULE_NOT_FOUND";
  requireStack: string[];
}

const pkgJsonCache: Record<string, any> = {};
const resolutionCache: Record<string, string> = {};
const searchPathsCache: Record<string, string[]> = {};
const registeredSystemIds = new Set<string>();
const workspaceModuleSources = new Map<string, string>();
const workspaceModuleDeps = new Map<string, Set<string>>();
const workspaceResolvedDeps = new Map<
  string,
  Map<string, { context: string; id: string; resolvedId: string }>
>();
const workspaceDirtyModules = new Set<string>();
const workspaceFailedResolutions = new Map<
  string,
  Map<string, { context: string; id: string }>
>();
const activeWorkspaceExecStack: string[] = [];

const isImmutableModule = (
  moduleId: string,
  importMaps: Record<string, string>,
): boolean =>
  moduleId.includes("node_modules") ||
  Object.prototype.hasOwnProperty.call(importMaps, moduleId);

const getDependencyOwners = (
  directParentId: string | undefined,
  importMaps: Record<string, string>,
): string[] => {
  const owners: string[] = [];
  if (activeWorkspaceExecStack.length > 0) {
    owners.push(activeWorkspaceExecStack[activeWorkspaceExecStack.length - 1]);
  }
  if (
    directParentId &&
    !isImmutableModule(directParentId, importMaps) &&
    !owners.includes(directParentId)
  ) {
    owners.push(directParentId);
  }
  return owners;
};

const recordModuleAccess = (
  owners: readonly string[],
  context: string,
  id: string,
  targetId: string,
  resolveOnly: boolean,
  importMaps: Record<string, string>,
): void => {
  for (const ownerId of owners) {
    recordWorkspaceResolution(ownerId, context, id, targetId, importMaps);
    if (!resolveOnly) {
      recordWorkspaceDependency(ownerId, targetId, importMaps);
    }
  }
};

const recordFailedResolution = (
  owners: readonly string[],
  cacheKey: string,
  context: string,
  id: string,
  importMaps: Record<string, string>,
): void => {
  for (const ownerId of owners) {
    if (isImmutableModule(ownerId, importMaps)) {
      continue;
    }
    let failed = workspaceFailedResolutions.get(ownerId);
    if (!failed) {
      failed = new Map();
      workspaceFailedResolutions.set(ownerId, failed);
    }
    failed.set(cacheKey, { context, id });
  }
};

const evictModuleCache = (id: string): void => {
  for (const depParent of collectReverseDependents([id])) {
    if (depParent !== id && installedModules[depParent]) {
      workspaceDirtyModules.add(depParent);
    }
  }
  System.delete(id);
  registeredSystemIds.delete(id);
  workspaceModuleSources.delete(id);
  workspaceModuleDeps.delete(id);
  workspaceResolvedDeps.delete(id);
  workspaceDirtyModules.delete(id);
  workspaceFailedResolutions.delete(id);

  const isManifest = id === "package.json" || id.endsWith("/package.json");
  const manifestDir = isManifest ? path.dirname(id) : null;
  const manifestPrefix =
    manifestDir && manifestDir !== "/" ? `${manifestDir}/` : null;

  for (const [cacheKey, resolved] of Object.entries(resolutionCache)) {
    if (
      resolved === id ||
      (manifestDir !== null &&
        (resolved === manifestDir ||
          (manifestPrefix !== null && resolved.startsWith(manifestPrefix))))
    ) {
      delete resolutionCache[cacheKey];
    }
  }

  const directPkgPath = isManifest
    ? id
    : path.join(path.dirname(id), "package.json");
  delete pkgJsonCache[directPkgPath];
  for (const pkgPath of Object.keys(pkgJsonCache)) {
    const pkgDir = path.dirname(pkgPath);
    if (pkgDir && pkgDir !== "/" && id.startsWith(`${pkgDir}/`)) {
      delete pkgJsonCache[pkgPath];
    }
  }
};

const installedModules = new Proxy<
  Record<string, { exports: any; loaded: boolean }>
>(
  {},
  {
    deleteProperty(cache, id) {
      // Transpilers invalidate require.cache when a config or its imports change.
      if (typeof id === "string") {
        evictModuleCache(id);
      }
      return Reflect.deleteProperty(cache, id);
    },
  },
);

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
      const res = resolveWithExtensions(pkgMain);
      if (res) {
        return res;
      }
    }

    const res = resolveWithExtensions(nodeModulesPath);
    if (res) {
      return res;
    }
  }
  return null;
};

const resolveModuleFromFs = (
  id: string,
  context: string,
): { code: string; id: string } | null =>
  id.startsWith("/") || id.startsWith(".")
    ? resolveWorkspacePath(id, context)
    : resolveFromNodeModules(id, context);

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
  req.resolve = (id: string): string =>
    loadModule(id, context, importMaps, entrypoint, true, requireChain);
  req.cache = installedModules;
  return req;
};

const stripShebang = (code: string): string =>
  code.startsWith("#!") ? code.replace(/^#![^\r\n]*/, "") : code;

const appendSourceUrl = (code: string, moduleId: string): string => {
  if (/\/\/[#@]\s*sourceURL\s*=/u.test(code)) {
    return code;
  }
  const safeId = moduleId.replace(/[\r\n]+/g, "");
  return `${code}\n//# sourceURL=${safeId}`;
};

const recordWorkspaceDependency = (
  parentId: string | undefined,
  childId: string,
  importMaps: Record<string, string>,
): void => {
  if (
    !parentId ||
    parentId === childId ||
    isImmutableModule(parentId, importMaps) ||
    isImmutableModule(childId, importMaps)
  ) {
    return;
  }
  let deps = workspaceModuleDeps.get(parentId);
  if (!deps) {
    deps = new Set<string>();
    workspaceModuleDeps.set(parentId, deps);
  }
  deps.add(childId);
};

const recordWorkspaceResolution = (
  parentId: string | undefined,
  context: string,
  id: string,
  resolvedId: string,
  importMaps: Record<string, string>,
): void => {
  if (
    !parentId ||
    parentId === resolvedId ||
    isImmutableModule(parentId, importMaps) ||
    isImmutableModule(resolvedId, importMaps) ||
    !(id.startsWith("/") || id.startsWith("."))
  ) {
    return;
  }
  let resolvedMap = workspaceResolvedDeps.get(parentId);
  if (!resolvedMap) {
    resolvedMap = new Map();
    workspaceResolvedDeps.set(parentId, resolvedMap);
  }
  resolvedMap.set(`${context}:${id}`, { context, id, resolvedId });
};

const isWorkspaceModuleStale = (
  moduleId: string,
  visited = new Set<string>(),
): boolean => {
  if (visited.has(moduleId)) {
    return false;
  }
  visited.add(moduleId);

  if (workspaceDirtyModules.has(moduleId)) {
    return true;
  }

  const cachedSource = workspaceModuleSources.get(moduleId);
  if (cachedSource === undefined) {
    return true;
  }
  const currentSource = tryReadFile(moduleId);
  if (currentSource === null || currentSource !== cachedSource) {
    return true;
  }

  const deps = workspaceModuleDeps.get(moduleId);
  if (deps) {
    for (const depId of deps) {
      if (isWorkspaceModuleStale(depId, visited)) {
        return true;
      }
    }
  }

  const resolvedDeps = workspaceResolvedDeps.get(moduleId);
  if (resolvedDeps) {
    for (const {
      context: reqContext,
      id: reqId,
      resolvedId,
    } of resolvedDeps.values()) {
      const resolved = resolveWorkspacePath(reqId, reqContext);
      if (!resolved || resolved.id !== resolvedId) {
        return true;
      }
    }
  }

  const failedResolutions = workspaceFailedResolutions.get(moduleId);
  if (failedResolutions) {
    for (const {
      context: reqContext,
      id: reqId,
    } of failedResolutions.values()) {
      if (resolveModuleFromFs(reqId, reqContext) !== null) {
        return true;
      }
    }
  }
  return false;
};

const collectReverseDependents = (seeds: Iterable<string>): Set<string> => {
  const result = new Set<string>();
  const stack: string[] = [];
  for (const seed of seeds) {
    if (!result.has(seed)) {
      result.add(seed);
      stack.push(seed);
    }
  }
  while (stack.length > 0) {
    const target = stack.pop()!;
    for (const [parentId, deps] of workspaceModuleDeps.entries()) {
      if (deps.has(target) && !result.has(parentId)) {
        result.add(parentId);
        stack.push(parentId);
      }
    }
  }
  return result;
};

const evictStaleWorkspaceTree = (rootId: string): void => {
  const reachable = new Set<string>();
  const stack = [rootId];
  while (stack.length > 0) {
    const current = stack.pop()!;
    if (reachable.has(current)) {
      continue;
    }
    reachable.add(current);
    const deps = workspaceModuleDeps.get(current);
    if (deps) {
      for (const depId of deps) {
        if (!reachable.has(depId)) {
          stack.push(depId);
        }
      }
    }
  }

  // Evaluate staleness and expand to all cached reverse dependents (e.g. sibling
  // configs sharing the modified helper) before evicting any entries.
  const staleSeeds = [...reachable].filter((id) => isWorkspaceModuleStale(id));
  const toEvict = collectReverseDependents(staleSeeds);
  for (const id of toEvict) {
    delete installedModules[id];
  }
};

export const clearWorkspaceModuleCache = (): void => {
  for (const id of [...workspaceModuleSources.keys()]) {
    delete installedModules[id];
  }
};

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
  installedModules[moduleId] = module;
  if (!immutable) {
    workspaceDirtyModules.delete(moduleId);
    workspaceModuleSources.set(moduleId, moduleCode);
    activeWorkspaceExecStack.push(moduleId);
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
  } catch (e: unknown) {
    delete installedModules[moduleId];
    throw e;
  } finally {
    if (!immutable) {
      activeWorkspaceExecStack.pop();
    }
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
  const owners = getDependencyOwners(requireChain[0], importMaps);
  const cacheKey = `${context}:${id}`;
  if (resolutionCache[cacheKey]) {
    const cachedId = resolutionCache[cacheKey];
    const cachedMod = installedModules[cachedId];
    if (cachedMod) {
      if (isImmutableModule(cachedId, importMaps) || !cachedMod.loaded) {
        recordModuleAccess(
          owners,
          context,
          id,
          cachedId,
          resolveOnly,
          importMaps,
        );
        return resolveOnly ? cachedId : cachedMod.exports;
      }
      const isPathRequest = id.startsWith(".") || id.startsWith("/");
      const currentResolution = isPathRequest
        ? resolveWorkspacePath(id, context)
        : null;
      const resolutionChanged =
        isPathRequest &&
        (!currentResolution || currentResolution.id !== cachedId);
      const stale = isWorkspaceModuleStale(cachedId);
      if (!resolutionChanged && !stale) {
        recordModuleAccess(
          owners,
          context,
          id,
          cachedId,
          resolveOnly,
          importMaps,
        );
        return resolveOnly ? cachedId : cachedMod.exports;
      }
      if (stale) {
        evictStaleWorkspaceTree(cachedId);
      }
      delete resolutionCache[cacheKey];
    }
  }

  // 1. Resolve
  let resolvedId = id.startsWith(".") ? path.join(context, id) : id;

  // 1b. Check live installedModules for workspace/immutable modules before SystemJS
  const resolvedInstalled = installedModules[resolvedId];
  if (resolvedInstalled) {
    if (
      isImmutableModule(resolvedId, importMaps) ||
      !resolvedInstalled.loaded ||
      !isWorkspaceModuleStale(resolvedId)
    ) {
      recordModuleAccess(
        owners,
        context,
        id,
        resolvedId,
        resolveOnly,
        importMaps,
      );
      return resolveOnly ? resolvedId : resolvedInstalled.exports;
    }
    evictStaleWorkspaceTree(resolvedId);
  }

  // 2. Check Cache (SystemJS) - immutable modules / external SystemJS registrations only
  const resolvedDef = System.get(resolvedId);
  const sysDef = resolvedDef || (id !== resolvedId && System.get(id));
  if (sysDef) {
    return resolveOnly ? (resolvedDef ? resolvedId : id) : sysDef.default;
  }

  // 3. Check Node Polyfills
  if (id in nodePolyFills) return resolveOnly ? id : (nodePolyFills as any)[id];
  if (resolvedId in nodePolyFills) {
    return resolveOnly ? resolvedId : (nodePolyFills as any)[resolvedId];
  }

  // 4. Check importMaps
  let moduleCode: string | undefined = Object.prototype.hasOwnProperty.call(
    importMaps,
    id,
  )
    ? importMaps[id]
    : undefined;
  let moduleId = moduleCode !== undefined ? id : resolvedId;

  // Fallback: Try resolving from node_modules
  if (moduleCode === undefined && !id.startsWith(".") && !id.startsWith("/")) {
    const res = resolveFromNodeModules(id, context);
    if (res) {
      moduleCode = res.code;
      moduleId = res.id;
    }
  }

  // Fallback: Try resolving absolute or relative path
  if (moduleCode === undefined && (id.startsWith("/") || id.startsWith("."))) {
    const res = resolveWorkspacePath(id, context);
    if (res) {
      moduleCode = res.code;
      moduleId = res.id;
    }
  }

  if (moduleCode !== undefined) {
    const existing = installedModules[moduleId];
    const shouldReuse =
      existing &&
      (isImmutableModule(moduleId, importMaps) ||
        !existing.loaded ||
        !isWorkspaceModuleStale(moduleId));

    if (existing && !shouldReuse) {
      evictStaleWorkspaceTree(moduleId);
    }

    resolutionCache[`${context}:${id}`] = moduleId;
    recordModuleAccess(owners, context, id, moduleId, resolveOnly, importMaps);
    if (resolveOnly) {
      return moduleId;
    }
    if (shouldReuse) return existing.exports;

    return executeModule(
      moduleId,
      moduleCode,
      importMaps,
      entrypoint,
      requireChain,
    );
  }

  recordFailedResolution(owners, cacheKey, context, id, importMaps);

  console.debug?.(
    `Worker: Dependency ${id} (resolved: ${moduleId}) not found. Context: ${context}. ` +
      `ImportMaps count: ${Object.keys(importMaps).length}. CWD: ${nodePolyFills.process.cwd()}.`,
  );
  throw createModuleNotFoundError(id, requireChain);
};

export async function cjs(
  entrypoint: string,
  importMaps: Record<string, string>,
) {
  for (const id of Object.keys(installedModules)) {
    delete installedModules[id];
  }
  for (const id of registeredSystemIds) {
    System.delete(id);
  }
  registeredSystemIds.clear();
  workspaceModuleSources.clear();
  workspaceModuleDeps.clear();
  workspaceResolvedDeps.clear();
  workspaceDirtyModules.clear();
  workspaceFailedResolutions.clear();
  activeWorkspaceExecStack.length = 0;
  [pkgJsonCache, resolutionCache, searchPathsCache].forEach((c) => {
    for (const key in c) delete c[key];
  });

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
