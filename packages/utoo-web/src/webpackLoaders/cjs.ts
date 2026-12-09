import "systemjs/dist/system.js";

import nodePolyFills, { nodeModulePaths } from "./polyfills/nodePolyFills";
import {
  normalizeFilename,
  parsePackageSpecifier,
  resolvePackageExports,
} from "./resolvePackage";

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

const installedModules = new Proxy<
  Record<string, { exports: any; loaded: boolean }>
>(
  {},
  {
    deleteProperty(cache, id) {
      // Transpilers invalidate require.cache when a config or its imports change.
      if (typeof id === "string") {
        System.delete(id);
        registeredSystemIds.delete(id);
        for (const [cacheKey, resolved] of Object.entries(resolutionCache)) {
          if (resolved === id) {
            delete resolutionCache[cacheKey];
          }
        }
        const directPkgPath =
          id === "package.json" || id.endsWith("/package.json")
            ? id
            : path.join(path.dirname(id), "package.json");
        delete pkgJsonCache[directPkgPath];
        for (const pkgPath of Object.keys(pkgJsonCache)) {
          const pkgDir = path.dirname(pkgPath);
          if (pkgDir && id.startsWith(`${pkgDir}/`)) {
            delete pkgJsonCache[pkgPath];
          }
        }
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

const createModuleNotFoundError = (
  id: string,
  issuer?: string,
): ModuleNotFoundError => {
  const requireStack = issuer ? [issuer] : [];
  const message =
    `Cannot find module '${id}'` +
    (issuer ? `\nRequire stack:\n- ${issuer}` : "");
  const error = new Error(message) as ModuleNotFoundError;
  error.code = "MODULE_NOT_FOUND";
  error.requireStack = requireStack;
  return error;
};

const appendRequireStack = (error: unknown, moduleId: string): void => {
  if (!(error instanceof Error)) return;
  const candidate = error as Partial<ModuleNotFoundError>;
  if (
    candidate.code !== "MODULE_NOT_FOUND" ||
    !Array.isArray(candidate.requireStack)
  ) {
    return;
  }
  if (candidate.requireStack[candidate.requireStack.length - 1] === moduleId) {
    return;
  }
  candidate.requireStack.push(moduleId);
  if (error.message.includes("\nRequire stack:")) {
    error.message = `${error.message}\n- ${moduleId}`;
  } else {
    error.message = `${error.message}\nRequire stack:\n- ${moduleId}`;
  }
};

const createRequire = (
  filename: string | URL,
  importMaps: Record<string, string>,
  entrypoint: string,
) => {
  const issuer = normalizeFilename(filename);
  const context = path.dirname(issuer);
  const req = (id: string) =>
    loadModule(id, context, importMaps, entrypoint, false, issuer);
  req.resolve = (id: string): string =>
    loadModule(id, context, importMaps, entrypoint, true, issuer);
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

const executeModule = (
  moduleId: string,
  moduleCode: string,
  importMaps: Record<string, string>,
  entrypoint: string,
) => {
  if (installedModules[moduleId]) {
    return installedModules[moduleId].exports;
  }

  const context = path.dirname(moduleId);
  let finalExports = {};

  const moduleRequire = createRequire(moduleId, importMaps, entrypoint);

  const module = {
    exports: finalExports,
    require: moduleRequire,
    loaded: false,
  };
  if (moduleId.includes("node_modules") || moduleId in importMaps) {
    installedModules[moduleId] = module;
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
      const compiled = (0, eval)(wrapped) as (
        require: typeof moduleRequire,
        exports: any,
        moduleObj: typeof module,
        filename: string,
        dirname: string,
        proc: typeof nodePolyFills.process,
      ) => void;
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
    appendRequireStack(e, moduleId);
    throw e;
  }

  try {
    System.set(moduleId, { default: finalExports });
    registeredSystemIds.add(moduleId);
  } catch {
    // ignore
  }
  return finalExports;
};

const loadModule = (
  id: string,
  context: string,
  importMaps: Record<string, string>,
  entrypoint: string,
  resolveOnly = false,
  issuer?: string,
): any => {
  const cacheKey = `${context}:${id}`;
  if (resolutionCache[cacheKey]) {
    const cachedId = resolutionCache[cacheKey];
    if (installedModules[cachedId]) {
      return resolveOnly ? cachedId : installedModules[cachedId].exports;
    }
  }

  // 1. Resolve
  let resolvedId = id.startsWith(".") ? path.join(context, id) : id;

  // 2. Check Cache (SystemJS)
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
  let moduleCode = importMaps[id];
  let moduleId = moduleCode ? id : resolvedId;

  // Fallback: Try resolving from node_modules
  if (!moduleCode && !id.startsWith(".") && !id.startsWith("/")) {
    let searchPaths = searchPathsCache[context];
    if (!searchPaths) {
      searchPaths = nodeModulePaths(context);
      const cwdNm = path.join(nodePolyFills.process.cwd(), "node_modules");
      if (!searchPaths.includes(cwdNm)) searchPaths.push(cwdNm);
      searchPathsCache[context] = searchPaths;
    }

    const parsedSpecifier = parsePackageSpecifier(id);

    for (const nodeModulesDir of searchPaths) {
      const packageDir = parsedSpecifier
        ? path.join(nodeModulesDir, parsedSpecifier.packageName)
        : path.join(nodeModulesDir, id);
      const pkgPath = path.join(packageDir, "package.json");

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

      const pkgJson = pkgJsonCache[pkgPath];
      let exportsBlocked = false;

      if (pkgJson && "exports" in pkgJson && parsedSpecifier) {
        const exportTarget = resolvePackageExports(
          pkgJson.exports,
          parsedSpecifier.subpath,
        );
        if (exportTarget === null) {
          exportsBlocked = true;
        } else if (typeof exportTarget === "string") {
          const targetPath = path.resolve(packageDir, exportTarget);
          const res = resolveWithExtensions(targetPath);
          if (res) {
            moduleCode = res.code;
            moduleId = res.id;
            break;
          }
        }
      }

      if (
        !exportsBlocked &&
        (!parsedSpecifier || parsedSpecifier.subpath === ".") &&
        pkgJson?.main
      ) {
        const pkgMain = path.resolve(packageDir, pkgJson.main);
        const res = resolveWithExtensions(pkgMain);
        if (res) {
          moduleCode = res.code;
          moduleId = res.id;
          break;
        }
      }

      if (!exportsBlocked) {
        const nodeModulesPath = path.join(nodeModulesDir, id);
        const res = resolveWithExtensions(nodeModulesPath);
        if (res) {
          moduleCode = res.code;
          moduleId = res.id;
          break;
        }
      }
    }
  }

  // Fallback: Try resolving absolute or relative path
  if (!moduleCode && (id.startsWith("/") || id.startsWith("."))) {
    const res = resolveWithExtensions(resolvedId, id.endsWith(".js"));
    if (res) {
      moduleCode = res.code;
      moduleId = res.id;
    }
  }

  if (moduleCode) {
    resolutionCache[`${context}:${id}`] = moduleId;
    if (resolveOnly) return moduleId;
    return executeModule(moduleId, moduleCode, importMaps, entrypoint);
  }

  console.debug?.(
    `Worker: Dependency ${id} (resolved: ${moduleId}) not found. Context: ${context}. ` +
      `ImportMaps count: ${Object.keys(importMaps).length}. CWD: ${nodePolyFills.process.cwd()}.`,
  );
  throw createModuleNotFoundError(id, issuer);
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
    createRequire(filename, importMaps, normalizedEntrypoint);

  loadModule(
    normalizedEntrypoint,
    path.dirname(normalizedEntrypoint),
    importMaps,
    normalizedEntrypoint,
  );
}
