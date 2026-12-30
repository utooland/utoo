import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const testState = await vi.hoisted(async () => {
  const { default: nodePath } = await import("node:path");
  (globalThis as Record<string, unknown>).self = globalThis;

  const rawFiles = new Map<string, string>();
  let mutationVersion = 1;
  let customMutationVersion: (() => number | undefined) | undefined;

  const files = {
    get: (key: string) => rawFiles.get(key),
    has: (key: string) => rawFiles.has(key),
    set(key: string, value: string) {
      mutationVersion += 1;
      rawFiles.set(key, value);
      return this;
    },
    delete(key: string) {
      const removed = rawFiles.delete(key);
      if (removed) {
        mutationVersion += 1;
      }
      return removed;
    },
    clear() {
      if (rawFiles.size > 0) {
        mutationVersion += 1;
      }
      rawFiles.clear();
    },
  };
  const cwd = "/project";

  const resetFiles = () => {
    rawFiles.clear();
    mutationVersion = 1;
    customMutationVersion = undefined;
  };

  const nodeModulePaths = (directory: string): string[] => {
    const paths: string[] = [];
    let current = directory;
    while (true) {
      if (nodePath.posix.basename(current) !== "node_modules") {
        const modules = nodePath.posix.join(current, "node_modules");
        if (!paths.includes(modules)) paths.push(modules);
      }
      const parent = nodePath.posix.dirname(current);
      if (parent === current) return paths;
      current = parent;
    }
  };

  const fs = {
    getMutationVersion() {
      return customMutationVersion
        ? customMutationVersion()
        : mutationVersion;
    },
    readFileSync(filePath: string) {
      const content = rawFiles.get(filePath);
      if (content === undefined) {
        const err = new Error(`ENOENT: ${filePath}`) as Error & {
          code: string;
        };
        err.code = "ENOENT";
        throw err;
      }
      return content;
    },
  };

  const pathPolyfill = {
    ...nodePath.posix,
    resolve: (...args: string[]) => nodePath.posix.resolve(cwd, ...args),
  };

  const processPolyfill = {
    cwd: () => cwd,
    env: {},
    versions: { node: "24.0.0" },
  };

  const mockPolyfills = {
    fs,
    path: pathPolyfill,
    process: processPolyfill,
    buffer: { Buffer },
    module: {
      createRequire(filename: string | URL) {
        return (globalThis as any).createRequire(filename);
      },
      wrap(source: string) {
        return `(function (exports, require, module, __filename, __dirname) { ${source}\n});`;
      },
    },
  };

  return {
    files,
    resetFiles,
    setCustomMutationVersion(fn?: () => number | undefined) {
      customMutationVersion = fn;
    },
    nodeModulePaths,
    mockPolyfills,
  };
});

vi.mock("../src/webpackLoaders/polyfills/nodePolyFills", () => ({
  default: testState.mockPolyfills,
  nodeModulePaths: testState.nodeModulePaths,
}));

import { cjs } from "../src/webpackLoaders/cjs";

function parseLineInfo(
  stack: string | undefined,
  filePath: string,
): { line: number; column: number } | undefined {
  if (!stack) return undefined;
  const escaped = filePath.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = stack.match(new RegExp(`${escaped}:(\\d+):(\\d+)`, "u"));
  if (!match) return undefined;
  return { line: Number(match[1]), column: Number(match[2]) };
}

beforeEach(() => {
  testState.resetFiles();
  (globalThis as Record<string, unknown>).self = globalThis;
  delete (globalThis as Record<string, unknown>).__testResult;
  delete (globalThis as Record<string, unknown>).__sharedExecCount;
  delete (globalThis as Record<string, unknown>).__counterRuns;
  delete (globalThis as Record<string, unknown>).__systemjs_require__;
  delete (globalThis as Record<string, unknown>).createRequire;
  vi.spyOn(console, "debug").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("webpackLoaders/cjs runtime fidelity", () => {
  it("keeps the internal schema validator separate from workspace packages", async () => {
    testState.files.set(
      "/project/node_modules/schema-utils/index.js",
      'module.exports = "workspace";',
    );
    testState.files.set(
      "/project/validate.js",
      `const { validate } = require("@utoo/pack/schema-utils");
       validate({ type: "string" }, "");
       self.__testResult = require("schema-utils");`,
    );
    await cjs("/project/validate.js", {});
    expect((globalThis as any).__testResult).toBe("workspace");
  });

  it("throws standard MODULE_NOT_FOUND with requireStack and without internal noise", async () => {
    testState.files.set(
      "/project/loader.js",
      `module.exports = require("./tailwind.config.js");`,
    );
    testState.files.set(
      "/project/tailwind.config.js",
      `module.exports = { plugins: [require("non-existent-pkg")] };`,
    );

    let caught: any;
    try {
      await cjs("/project/loader.js", {});
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(Error);
    expect(caught.code).toBe("MODULE_NOT_FOUND");
    expect(caught.requireStack).toEqual([
      "/project/tailwind.config.js",
      "/project/loader.js",
    ]);
    expect(caught.message).toContain("Cannot find module 'non-existent-pkg'");
    expect(caught.message).toContain("- /project/tailwind.config.js");
    expect(caught.message).toContain("- /project/loader.js");
    expect(caught.message).not.toContain("Worker:");
    expect(caught.message).not.toContain("ImportMaps");
    expect(caught.message).not.toContain("CWD:");
    expect(caught.message).not.toContain("Failed to load dependency");
  });

  it("includes full requireStack when error is caught inside child module or thrown from exported callback", async () => {
    testState.files.set(
      "/project/loader.js",
      `
const child = require("./child.js");
self.__testResult = {
  caughtInsideChild: child.caughtStack,
  deferred: child.loadLater(),
};
`,
    );
    testState.files.set(
      "/project/child.js",
      `
let caughtStack;
try {
  require("missing-in-try");
} catch (err) {
  caughtStack = err.requireStack;
}
module.exports = {
  caughtStack,
  loadLater() {
    try {
      require("missing-later");
    } catch (err) {
      return { code: err.code, requireStack: err.requireStack };
    }
  },
};
`,
    );

    await cjs("/project/loader.js", {});
    expect((globalThis as any).__testResult).toEqual({
      caughtInsideChild: ["/project/child.js", "/project/loader.js"],
      deferred: {
        code: "MODULE_NOT_FOUND",
        requireStack: ["/project/child.js", "/project/loader.js"],
      },
    });
  });

  it("supports optional dependencies caught by MODULE_NOT_FOUND", async () => {
    testState.files.set(
      "/project/entry.js",
      `
let resolved;
try {
  resolved = require("optional-missing-plugin");
} catch (err) {
  resolved = err.code === "MODULE_NOT_FOUND" ? "fallback-ok" : "wrong-code";
}
self.__testResult = resolved;
`,
    );

    await cjs("/project/entry.js", {});
    expect((globalThis as any).__testResult).toBe("fallback-ok");
  });

  it("preserves exact 1:1 line numbers and //# sourceURL for direct and shebang files", async () => {
    testState.files.set("/project/entry.js", `require("./line-check.js");`);
    testState.files.set(
      "/project/line-check.js",
      [
        "#!/usr/bin/env node",
        '"use strict";',
        "const ok = 1;",
        "function boom() {",
        "  throw new ReferenceError('line-5-error');",
        "}",
        "boom();",
      ].join("\n"),
    );

    let caught: any;
    try {
      await cjs("/project/entry.js", {});
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(ReferenceError);
    expect(caught.message).toBe("line-5-error");
    const frame = parseLineInfo(caught.stack, "/project/line-check.js");
    expect(frame?.line).toBe(5);
  });

  it("keeps an inline sourceURL on the same line as CJS code", async () => {
    testState.files.set(
      "/project/entry.js",
      "self.__testResult = new Error().stack; //# sourceURL=/original/entry.ts",
    );
    await cjs("/project/entry.js", {});
    const frame = parseLineInfo(
      (globalThis as any).__testResult,
      "/original/entry.ts",
    );
    expect(frame?.line).toBe(1);
  });

  it("preserves line 1 errors without wrapper line shifts", async () => {
    testState.files.set(
      "/project/line1.js",
      `throw new Error("boom-on-line-1");`,
    );

    let caught: any;
    try {
      await cjs("/project/line1.js", {});
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(Error);
    expect(caught.message).toBe("boom-on-line-1");
    const frame = parseLineInfo(caught.stack, "/project/line1.js");
    expect(frame?.line).toBe(1);
  });

  it("retains moduleId when JavaScript fails to parse during evaluation", async () => {
    testState.files.set("/project/entry.js", `require("./broken-syntax.js");`);
    testState.files.set(
      "/project/broken-syntax.js",
      `const broken = ;`,
    );

    let caught: any;
    try {
      await cjs("/project/entry.js", {});
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(SyntaxError);
    expect(caught.message).toMatch(/^\/project\/broken-syntax\.js:/);
  });

  it("attaches file path to malformed JSON SyntaxError without wrapping", async () => {
    testState.files.set("/project/entry.js", `require("./broken.json");`);
    testState.files.set("/project/broken.json", `{ invalid json `);

    let caught: any;
    try {
      await cjs("/project/entry.js", {});
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(SyntaxError);
    expect(caught.message).toMatch(/^\/project\/broken\.json:/);
  });

  it("preserves nested subpath package.json main and top-level exports: null fallback", async () => {
    testState.files.set(
      "/project/node_modules/styled-components/macro/package.json",
      JSON.stringify({ main: "./dist/macro.cjs.js" }),
    );
    testState.files.set(
      "/project/node_modules/styled-components/macro/dist/macro.cjs.js",
      `module.exports = "macro-ok";`,
    );
    testState.files.set(
      "/project/node_modules/null-exports-pkg/package.json",
      JSON.stringify({
        name: "null-exports-pkg",
        exports: null,
        main: "./entry.cjs",
      }),
    );
    testState.files.set(
      "/project/node_modules/null-exports-pkg/entry.cjs",
      `module.exports = "null-exports-ok";`,
    );
    testState.files.set(
      "/project/entry.js",
      `
const req = self.createRequire(new URL("file:///project/sub%20dir/config.js"));
self.__testResult = {
  macro: require("styled-components/macro"),
  nullExports: req("null-exports-pkg"),
};
`,
    );

    await cjs("/project/entry.js", {});
    expect((globalThis as any).__testResult).toEqual({
      macro: "macro-ok",
      nullExports: "null-exports-ok",
    });
  });

  it("invalidates resolutionCache aliases when deleting either entry or manifest cache", async () => {
    testState.files.set(
      "/project/node_modules/live-pkg/package.json",
      JSON.stringify({ name: "live-pkg", main: "./v1.js" }),
    );
    testState.files.set(
      "/project/node_modules/live-pkg/v1.js",
      `module.exports = "v1";`,
    );
    testState.files.set(
      "/project/node_modules/live-pkg/v2.js",
      `module.exports = "v2";`,
    );
    testState.files.set(
      "/project/node_modules/live-pkg/v3.js",
      `module.exports = "v3";`,
    );
    testState.files.set(
      "/project/entry.js",
      `
const first = require("live-pkg");
const resolvedFirst = require.resolve("live-pkg");
self.__testResult = { first, resolvedFirst };
`,
    );

    await cjs("/project/entry.js", {});
    expect((globalThis as any).__testResult).toEqual({
      first: "v1",
      resolvedFirst: "/project/node_modules/live-pkg/v1.js",
    });

    const req = (globalThis as any).__systemjs_require__;

    // Evicting the loaded entry file clears alias + manifest cache.
    testState.files.set(
      "/project/node_modules/live-pkg/package.json",
      JSON.stringify({ name: "live-pkg", main: "./v2.js" }),
    );
    delete req.cache["/project/node_modules/live-pkg/v1.js"];
    expect(req("live-pkg")).toBe("v2");
    expect(req.resolve("live-pkg")).toBe("/project/node_modules/live-pkg/v2.js");

    // Evicting only the manifest (without deleting v2.js from cache) also invalidates the alias.
    testState.files.set(
      "/project/node_modules/live-pkg/package.json",
      JSON.stringify({ name: "live-pkg", main: "./v3.js" }),
    );
    delete req.cache[req.resolve("live-pkg/package.json")];
    expect(req("live-pkg")).toBe("v3");
    expect(req.resolve("live-pkg")).toBe("/project/node_modules/live-pkg/v3.js");
  });

  it("does not negative-cache missing package.json within the same worker", async () => {
    testState.files.set(
      "/project/entry.js",
      `self.__systemjs_require__ = require;`,
    );

    await cjs("/project/entry.js", {});
    const req = (globalThis as any).__systemjs_require__;

    expect(() => req("late-pkg")).toThrow(/Cannot find module 'late-pkg'/);

    testState.files.set(
      "/project/node_modules/late-pkg/package.json",
      JSON.stringify({ name: "late-pkg", main: "./dist/index.cjs" }),
    );
    testState.files.set(
      "/project/node_modules/late-pkg/dist/index.cjs",
      `module.exports = "installed-after-miss";`,
    );

    expect(req("late-pkg")).toBe("installed-after-miss");
  });

  it("re-evaluates workspace config and dynamically required helper after disk update", async () => {
    testState.files.set(
      "/project/loader.js",
      `self.__systemjs_require__ = require;`,
    );
    testState.files.set(
      "/project/tailwind.config.js",
      `
const target = "./theme.js";
module.exports = require(target);
`,
    );
    testState.files.set(
      "/project/theme.js",
      `module.exports = { color: "red", version: 1 };`,
    );

    await cjs("/project/loader.js", {});
    const req = (globalThis as any).__systemjs_require__;

    expect(req("./tailwind.config.js")).toEqual({ color: "red", version: 1 });

    // Mutate only the dynamically required helper; both theme.js and tailwind.config.js must refresh.
    testState.files.set(
      "/project/theme.js",
      `module.exports = { color: "blue", version: 2 };`,
    );
    expect(req("./tailwind.config.js")).toEqual({ color: "blue", version: 2 });
  });

  it("reuses cached exports when workspace modules are unchanged", async () => {
    testState.files.set(
      "/project/loader.js",
      `self.__systemjs_require__ = require;`,
    );
    testState.files.set(
      "/project/shared.js",
      `
globalThis.__sharedExecCount = (globalThis.__sharedExecCount || 0) + 1;
module.exports = { count: globalThis.__sharedExecCount };
`,
    );

    await cjs("/project/loader.js", {});
    const req = (globalThis as any).__systemjs_require__;

    const first = req("./shared.js");
    const second = req("./shared.js");
    expect(first).toBe(second);
    expect(first).toEqual({ count: 1 });
  });

  it("handles circular dependencies between workspace modules without stack overflow", async () => {
    testState.files.set(
      "/project/loader.js",
      `self.__systemjs_require__ = require;`,
    );
    testState.files.set(
      "/project/a.js",
      `
exports.done = false;
const b = require("./b.js");
exports.bWasDone = b.done;
exports.done = true;
`,
    );
    testState.files.set(
      "/project/b.js",
      `
exports.done = false;
const a = require("./a.js");
exports.aWasDone = a.done;
exports.done = true;
`,
    );

    await cjs("/project/loader.js", {});
    const req = (globalThis as any).__systemjs_require__;

    expect(req("./a.js")).toEqual({
      done: true,
      bWasDone: true,
    });
    expect(req("./b.js")).toEqual({
      done: true,
      aWasDone: false,
    });
  });

  it("re-resolves cleanly when a workspace file is deleted and replaced by an index file", async () => {
    testState.files.set(
      "/project/loader.js",
      `self.__systemjs_require__ = require;`,
    );
    testState.files.set(
      "/project/theme.js",
      `module.exports = "single-file";`,
    );

    await cjs("/project/loader.js", {});
    const req = (globalThis as any).__systemjs_require__;

    expect(req("./theme")).toBe("single-file");
    expect(req.resolve("./theme")).toBe("/project/theme.js");

    testState.files.delete("/project/theme.js");
    testState.files.set(
      "/project/theme/index.js",
      `module.exports = "dir-index";`,
    );

    expect(req("./theme")).toBe("dir-index");
    expect(req.resolve("./theme")).toBe("/project/theme/index.js");
  });

  it("exposes workspace modules in require.cache and honors explicit cache deletion", async () => {
    testState.files.set(
      "/project/loader.js",
      `self.__systemjs_require__ = require;`,
    );
    testState.files.set(
      "/project/counter.js",
      `
globalThis.__counterRuns = (globalThis.__counterRuns || 0) + 1;
module.exports = globalThis.__counterRuns;
`,
    );

    await cjs("/project/loader.js", {});
    const req = (globalThis as any).__systemjs_require__;

    expect(req("./counter.js")).toBe(1);
    expect(Object.keys(req.cache)).toContain("/project/counter.js");

    delete req.cache["/project/counter.js"];
    expect(req("./counter.js")).toBe(2);
  });

  it("keeps node_modules cached even if underlying file content changes without cache deletion", async () => {
    testState.files.set(
      "/project/loader.js",
      `self.__systemjs_require__ = require;`,
    );
    testState.files.set(
      "/project/node_modules/stable-pkg/package.json",
      JSON.stringify({ name: "stable-pkg", main: "./index.js" }),
    );
    testState.files.set(
      "/project/node_modules/stable-pkg/index.js",
      `module.exports = "v1";`,
    );

    await cjs("/project/loader.js", {});
    const req = (globalThis as any).__systemjs_require__;

    expect(req("stable-pkg")).toBe("v1");
    testState.files.set(
      "/project/node_modules/stable-pkg/index.js",
      `module.exports = "v2";`,
    );
    expect(req("stable-pkg")).toBe("v1");
  });

  it("invalidates all sibling configs sharing a modified workspace helper", async () => {
    testState.files.set(
      "/project/loader.js",
      `self.__systemjs_require__ = require;`,
    );
    testState.files.set("/project/shared.js", `module.exports = 1;`);
    testState.files.set(
      "/project/configA.js",
      `module.exports = require("./shared");`,
    );
    testState.files.set(
      "/project/configB.js",
      `module.exports = require("./shared");`,
    );

    await cjs("/project/loader.js", {});
    const req = (globalThis as any).__systemjs_require__;

    expect([req("./configA"), req("./configB")]).toEqual([1, 1]);

    testState.files.set("/project/shared.js", `module.exports = 2;`);
    expect([req("./configA"), req("./configB")]).toEqual([2, 2]);
  });

  it("checks staleness using the final resolved extension filename on resolution-cache misses", async () => {
    testState.files.set(
      "/project/loader.js",
      `self.__systemjs_require__ = require;`,
    );
    testState.files.set(
      "/project/config.js",
      `module.exports = { version: 1 };`,
    );

    await cjs("/project/loader.js", {});
    const req = (globalThis as any).__systemjs_require__;

    expect(req("./config")).toEqual({ version: 1 });

    testState.files.set(
      "/project/config.js",
      `module.exports = { version: 2 };`,
    );

    const subReq = (globalThis as any).createRequire("/project/sub/issuer.js");
    expect(subReq("../config")).toEqual({ version: 2 });
  });

  it("recovers caught workspace helper evaluation failures once the helper is repaired", async () => {
    testState.files.set(
      "/project/loader.js",
      `self.__systemjs_require__ = require;`,
    );
    testState.files.set("/project/helper.js", `module.exports = 1;`);
    testState.files.set(
      "/project/config.js",
      `
try {
  module.exports = require("./helper");
} catch {
  module.exports = "fallback";
}
`,
    );

    await cjs("/project/loader.js", {});
    const req = (globalThis as any).__systemjs_require__;

    const first = req("./config");

    testState.files.set(
      "/project/helper.js",
      `throw new Error("broken helper");`,
    );
    const broken = req("./config");

    testState.files.set("/project/helper.js", `module.exports = 2;`);
    const recovered = req("./config");

    expect([first, broken, recovered]).toEqual([1, "fallback", 2]);
  });

  it("recovers caught missing workspace helper resolutions once the helper file is restored", async () => {
    testState.files.set(
      "/project/loader.js",
      `self.__systemjs_require__ = require;`,
    );
    testState.files.set("/project/helper.js", `module.exports = 1;`);
    testState.files.set(
      "/project/config.js",
      `
try {
  module.exports = require("./helper");
} catch {
  module.exports = "fallback";
}
`,
    );

    await cjs("/project/loader.js", {});
    const req = (globalThis as any).__systemjs_require__;

    const first = req("./config");

    testState.files.delete("/project/helper.js");
    const missing = req("./config");

    testState.files.set("/project/helper.js", `module.exports = 2;`);
    const restored = req("./config");

    expect([first, missing, restored]).toEqual([1, "fallback", 2]);
  });

  it("preserves cached exports for workspace modules that only call require.resolve", async () => {
    testState.files.set(
      "/project/loader.js",
      `self.__systemjs_require__ = require;`,
    );
    testState.files.set("/project/shared.js", `module.exports = { v: 1 };`);
    testState.files.set(
      "/project/config.js",
      `module.exports = { path: require.resolve("./shared") };`,
    );

    await cjs("/project/loader.js", {});
    const req = (globalThis as any).__systemjs_require__;

    const first = req("./config.js");
    const second = req("./config.js");
    expect(first).toBe(second);
    expect(first).toEqual({ path: "/project/shared.js" });

    // Editing the resolved file's contents should still preserve the resolved path.
    testState.files.set("/project/shared.js", `module.exports = { v: 2 };`);
    expect(req("./config.js")).toEqual({ path: "/project/shared.js" });

    // Changing where require.resolve("./shared") points must invalidate config.js.
    testState.files.delete("/project/shared.js");
    testState.files.set(
      "/project/shared/index.js",
      `module.exports = { v: 3 };`,
    );
    const reResolved = req("./config.js");
    expect(reResolved).not.toBe(first);
    expect(reResolved).toEqual({ path: "/project/shared/index.js" });
  });

  it("marks cached reverse dependents dirty when deleting a workspace helper from require.cache", async () => {
    testState.files.set(
      "/project/loader.js",
      `self.__systemjs_require__ = require;`,
    );
    testState.files.set("/project/helper.js", `module.exports = { value: 1 };`);
    testState.files.set(
      "/project/config.js",
      `module.exports = { value: require("./helper").value };`,
    );

    await cjs("/project/loader.js", {});
    const req = (globalThis as any).__systemjs_require__;

    const initial = req("./config.js");

    delete req.cache["/project/helper.js"];
    testState.files.set("/project/helper.js", `module.exports = { value: 2 };`);
    const reloadedHelper = req("./helper.js");
    const reloadedConfig = req("./config.js");

    expect([
      initial.value,
      reloadedHelper.value,
      reloadedConfig.value,
    ]).toEqual([1, 2, 2]);
    expect(req("./config.js")).toBe(reloadedConfig);
  });

  it("invalidates cached workspace modules when a higher-priority extension file shadows an index module", async () => {
    testState.files.set(
      "/project/loader.js",
      `self.__systemjs_require__ = require;`,
    );
    testState.files.set("/project/helper/index.js", `module.exports = 1;`);
    testState.files.set(
      "/project/config.js",
      `module.exports = require("./helper");`,
    );

    await cjs("/project/loader.js", {});
    const req = (globalThis as any).__systemjs_require__;

    expect(req("./config")).toBe(1);
    expect(req("./helper")).toBe(1);

    testState.files.set("/project/helper.js", `module.exports = 2;`);
    expect(req("./config")).toBe(2);
    expect(req("./helper")).toBe(2);

    testState.files.delete("/project/helper.js");
    expect(req("./config")).toBe(1);
  });

  it("re-evaluates workspace config after a previously missing bare package is installed", async () => {
    testState.files.set(
      "/project/loader.js",
      `self.__systemjs_require__ = require;`,
    );
    testState.files.set(
      "/project/config.js",
      `
try {
  module.exports = require("optional-plugin");
} catch {
  module.exports = "fallback";
}
`,
    );

    await cjs("/project/loader.js", {});
    const req = (globalThis as any).__systemjs_require__;

    expect(req("./config")).toBe("fallback");
    expect(req("./config")).toBe("fallback");

    testState.files.set(
      "/project/node_modules/optional-plugin/package.json",
      JSON.stringify({ name: "optional-plugin", main: "./index.js" }),
    );
    testState.files.set(
      "/project/node_modules/optional-plugin/index.js",
      `module.exports = "installed-plugin";`,
    );

    expect(req("./config")).toBe("installed-plugin");
  });

  it("tracks workspace dependencies loaded through an immutable node_modules helper", async () => {
    testState.files.set(
      "/project/loader.js",
      `self.__systemjs_require__ = require;`,
    );
    testState.files.set(
      "/project/node_modules/proxy-loader/package.json",
      JSON.stringify({ name: "proxy-loader", main: "./index.js" }),
    );
    testState.files.set(
      "/project/node_modules/proxy-loader/index.js",
      `module.exports = (p) => require(p);`,
    );
    testState.files.set("/project/shared.js", `module.exports = { v: 1 };`);
    testState.files.set(
      "/project/config.js",
      `module.exports = require("proxy-loader")("/project/shared");`,
    );

    await cjs("/project/loader.js", {});
    const req = (globalThis as any).__systemjs_require__;

    expect(req("./config")).toEqual({ v: 1 });

    testState.files.set("/project/shared.js", `module.exports = { v: 2 };`);
    const refreshed = req("./config");
    expect(refreshed).toEqual({ v: 2 });
    expect(req("./config")).toBe(refreshed);
  });

  it("attributes workspace dependencies to the active config when sharing a cached node_modules helper", async () => {
    testState.files.set(
      "/project/loader.js",
      `self.__systemjs_require__ = require;`,
    );
    testState.files.set(
      "/project/node_modules/proxy-loader/package.json",
      JSON.stringify({ name: "proxy-loader", main: "./index.js" }),
    );
    testState.files.set(
      "/project/node_modules/proxy-loader/index.js",
      `module.exports = (p) => require(p);`,
    );
    testState.files.set("/project/sharedA.js", `module.exports = { a: 1 };`);
    testState.files.set("/project/sharedB.js", `module.exports = { b: 10 };`);
    testState.files.set(
      "/project/configA.js",
      `module.exports = require("proxy-loader")("/project/sharedA");`,
    );
    testState.files.set(
      "/project/configB.js",
      `module.exports = require("proxy-loader")("/project/sharedB");`,
    );

    await cjs("/project/loader.js", {});
    const req = (globalThis as any).__systemjs_require__;

    const initialA = req("./configA");
    const initialB = req("./configB");
    expect(initialA).toEqual({ a: 1 });
    expect(initialB).toEqual({ b: 10 });
    expect(req("./configA")).toBe(initialA);

    testState.files.set("/project/sharedB.js", `module.exports = { b: 20 };`);
    expect(req("./configB")).toEqual({ b: 20 });
    expect(req("./configA")).toEqual({ a: 1 });
  });

  it("evicts mutable workspace helper closures when their lazily required workspace dependency changes", async () => {
    testState.files.set(
      "/project/loader.js",
      `self.__systemjs_require__ = require;`,
    );
    testState.files.set("/project/shared.js", `module.exports = 1;`);
    testState.files.set(
      "/project/proxy.js",
      `
let cached;
module.exports = () => {
  if (cached === undefined) {
    cached = require("./shared");
  }
  return cached;
};
`,
    );
    testState.files.set(
      "/project/config.js",
      `module.exports = require("./proxy")();`,
    );

    await cjs("/project/loader.js", {});
    const req = (globalThis as any).__systemjs_require__;

    const initial = req("./config");
    testState.files.set("/project/shared.js", `module.exports = 2;`);
    const refreshed = req("./config");

    expect([initial, refreshed]).toEqual([1, 2]);
  });

  it("propagates explicit require.cache deletion of a node_modules package to cached workspace consumers", async () => {
    testState.files.set(
      "/project/loader.js",
      `self.__systemjs_require__ = require;`,
    );
    testState.files.set(
      "/project/node_modules/plugin/package.json",
      JSON.stringify({ name: "plugin", main: "./index.js" }),
    );
    testState.files.set(
      "/project/node_modules/plugin/index.js",
      `module.exports = { version: 1 };`,
    );
    testState.files.set(
      "/project/config.js",
      `module.exports = require("plugin");`,
    );

    await cjs("/project/loader.js", {});
    const req = (globalThis as any).__systemjs_require__;

    const initialConfig = req("./config");
    testState.files.set(
      "/project/node_modules/plugin/index.js",
      `module.exports = { version: 2 };`,
    );
    delete req.cache[req.resolve("plugin")];

    const reloadedPlugin = req("plugin");
    const reloadedConfig = req("./config");

    expect([
      initialConfig.version,
      reloadedPlugin.version,
      reloadedConfig.version,
    ]).toEqual([1, 2, 2]);
    expect(req("./config")).toBe(reloadedConfig);
  });

  it("does not cache workspace configs whose generation was invalidated mid-evaluation", async () => {
    testState.files.set(
      "/project/loader.js",
      `self.__systemjs_require__ = require;`,
    );
    testState.files.set("/project/shared.js", `module.exports = 1;`);
    testState.files.set(
      "/project/config.js",
      `
const value = require("./shared");
delete require.cache[require.resolve("./shared")];
module.exports = value;
`,
    );

    await cjs("/project/loader.js", {});
    const req = (globalThis as any).__systemjs_require__;

    const initial = req("./config");
    testState.files.set("/project/shared.js", `module.exports = 2;`);
    const updated = req("./config");

    expect([initial, updated]).toEqual([1, 2]);
  });

  it("does not rescan workspace modules when loading distinct files or requiring built-ins", async () => {
    testState.files.set(
      "/project/loader.js",
      `self.__systemjs_require__ = require;`,
    );
    for (let i = 0; i < 100; i += 1) {
      testState.files.set(`/project/mod${i}.js`, `module.exports = ${i};`);
    }

    await cjs("/project/loader.js", {});
    const req = (globalThis as any).__systemjs_require__;
    const readSpy = vi.spyOn(testState.mockPolyfills.fs, "readFileSync");
    try {
      for (let i = 0; i < 100; i += 1) {
        expect(req(`./mod${i}.js`)).toBe(i);
      }
      expect(readSpy).toHaveBeenCalledTimes(100);

      for (let i = 0; i < 100; i += 1) {
        expect(req("path")).toBe(testState.mockPolyfills.path);
      }
      expect(readSpy).toHaveBeenCalledTimes(100);
    } finally {
      readSpy.mockRestore();
    }
  });

  it("skips workspace observation scans when fs.getMutationVersion is unchanged and invalidates on bump", async () => {
    testState.files.set(
      "/project/loader.js",
      `self.__systemjs_require__ = require;`,
    );
    testState.files.set("/project/config.js", `module.exports = { v: 1 };`);

    let fsVersion = 1;
    testState.setCustomMutationVersion(() => fsVersion);
    const readSpy = vi.spyOn(testState.mockPolyfills.fs, "readFileSync");
    try {
      await cjs("/project/loader.js", {});
      const req = (globalThis as any).__systemjs_require__;

      expect(req("./config.js")).toEqual({ v: 1 });
      readSpy.mockClear();

      testState.files.set("/project/config.js", `module.exports = { v: 2 };`);
      expect(req("./config.js")).toEqual({ v: 1 });
      expect(readSpy).toHaveBeenCalledTimes(0);

      fsVersion = 2;
      expect(req("./config.js")).toEqual({ v: 2 });
      expect(readSpy.mock.calls.length).toBeGreaterThan(0);
    } finally {
      readSpy.mockRestore();
      testState.setCustomMutationVersion(undefined);
    }
  });

  it("does not invalidate unrelated workspace modules when deleting a missing key from require.cache", async () => {
    testState.files.set(
      "/project/loader.js",
      `self.__systemjs_require__ = require;`,
    );
    testState.files.set(
      "/project/singleton.js",
      `module.exports = { id: Math.random() };`,
    );
    testState.files.set(
      "/project/node_modules/pkg/package.json",
      JSON.stringify({ name: "pkg", main: "index.js" }),
    );
    testState.files.set(
      "/project/node_modules/pkg/index.js",
      `module.exports = "v1";`,
    );
    testState.files.set(
      "/project/node_modules/pkg/v2.js",
      `module.exports = "v2";`,
    );

    await cjs("/project/loader.js", {});
    const req = (globalThis as any).__systemjs_require__;

    const first = req("./singleton.js");
    expect(req("pkg")).toBe("v1");

    delete req.cache["/project/non-existent.js"];
    expect(req("./singleton.js")).toBe(first);

    testState.files.set(
      "/project/node_modules/pkg/package.json",
      JSON.stringify({ name: "pkg", main: "v2.js" }),
    );
    delete req.cache["/project/node_modules/pkg/package.json"];
    expect(req("pkg")).toBe("v2");
  });

  it("invalidates cached dependents when require.resolve() runs before reloading after a shadowing file is added", async () => {
    testState.files.set(
      "/project/loader.js",
      `self.__systemjs_require__ = require;`,
    );
    testState.files.set(
      "/project/helper/index.js",
      `module.exports = "from-index";`,
    );
    testState.files.set(
      "/project/config.js",
      `module.exports = require.resolve("./helper");`,
    );

    await cjs("/project/loader.js", {});
    const req = (globalThis as any).__systemjs_require__;

    expect(req("./config")).toBe("/project/helper/index.js");

    testState.files.set("/project/helper.js", `module.exports = "from-file";`);
    expect(req.resolve("./helper")).toBe("/project/helper.js");
    expect(req("./config")).toBe("/project/helper.js");
  });

  it("invalidates caught failure dependents when repaired helper is first loaded through a different issuer alias", async () => {
    testState.files.set(
      "/project/loader.js",
      `self.__systemjs_require__ = require;`,
    );
    testState.files.set(
      "/project/helper.js",
      `throw new Error("broken helper");`,
    );
    testState.files.set(
      "/project/config.js",
      `
try {
  module.exports = require("./helper");
} catch {
  module.exports = "fallback";
}
`,
    );

    await cjs("/project/loader.js", {});
    const req = (globalThis as any).__systemjs_require__;
    const subReq = (globalThis as any).createRequire("/project/sub/issuer.js");

    const initial = req("./config");
    testState.files.set("/project/helper.js", `module.exports = 2;`);
    const retriedViaAlias = subReq("../helper");
    const reloadedConfig = req("./config");

    expect([initial, retriedViaAlias, reloadedConfig]).toEqual([
      "fallback",
      2,
      2,
    ]);
  });

  it("follows standard require.cache semantics when fs.getMutationVersion is unavailable", async () => {
    testState.files.set(
      "/project/loader.js",
      `self.__systemjs_require__ = require;`,
    );
    testState.files.set("/project/config.js", `module.exports = { v: 1 };`);

    testState.setCustomMutationVersion(() => undefined);
    try {
      await cjs("/project/loader.js", {});
      const req = (globalThis as any).__systemjs_require__;

      expect(req("./config.js")).toEqual({ v: 1 });

      testState.files.set("/project/config.js", `module.exports = { v: 2 };`);
      expect(req("./config.js")).toEqual({ v: 1 });

      delete req.cache["/project/config.js"];
      expect(req("./config.js")).toEqual({ v: 2 });
    } finally {
      testState.setCustomMutationVersion(undefined);
    }
  });
});
