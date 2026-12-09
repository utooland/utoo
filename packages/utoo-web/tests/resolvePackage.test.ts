import { describe, expect, it } from "vitest";
import {
  normalizeFilename,
  parsePackageSpecifier,
  resolvePackageExports,
} from "../src/webpackLoaders/resolvePackage";

describe("normalizeFilename", () => {
  it("keeps plain POSIX paths unchanged", () => {
    expect(normalizeFilename("/project/tailwind.config.js")).toBe(
      "/project/tailwind.config.js",
    );
  });

  it("converts file:// strings and URL instances to decoded POSIX paths", () => {
    expect(normalizeFilename("file:///project/my%20dir/config.cjs")).toBe(
      "/project/my dir/config.cjs",
    );
    expect(normalizeFilename(new URL("file:///project/sub/a.js"))).toBe(
      "/project/sub/a.js",
    );
  });

  it("preserves non-file URLs unchanged", () => {
    expect(normalizeFilename("https://example.com/loader.js")).toBe(
      "https://example.com/loader.js",
    );
  });
});

describe("parsePackageSpecifier", () => {
  it("parses unscoped and scoped packages with and without subpaths", () => {
    expect(parsePackageSpecifier("lodash")).toEqual({
      packageName: "lodash",
      subpath: ".",
    });
    expect(parsePackageSpecifier("lodash/debounce")).toEqual({
      packageName: "lodash",
      subpath: "./debounce",
    });
    expect(parsePackageSpecifier("@tailwindcss/line-clamp")).toEqual({
      packageName: "@tailwindcss/line-clamp",
      subpath: ".",
    });
    expect(parsePackageSpecifier("@scope/pkg/plugins/v2")).toEqual({
      packageName: "@scope/pkg",
      subpath: "./plugins/v2",
    });
  });

  it("rejects relative, absolute, malformed, and protocol specifiers", () => {
    expect(parsePackageSpecifier("")).toBeNull();
    expect(parsePackageSpecifier("./local.js")).toBeNull();
    expect(parsePackageSpecifier("../parent.js")).toBeNull();
    expect(parsePackageSpecifier("/abs/path.js")).toBeNull();
    expect(parsePackageSpecifier("@scope")).toBeNull();
    expect(parsePackageSpecifier("@scope/")).toBeNull();
    expect(parsePackageSpecifier("pkg/../escape")).toBeNull();
    expect(parsePackageSpecifier("node:fs")).toBeNull();
  });
});

describe("resolvePackageExports", () => {
  it("resolves string shorthand only for package root", () => {
    expect(resolvePackageExports("./dist/index.cjs", ".")).toBe(
      "./dist/index.cjs",
    );
    expect(resolvePackageExports("./dist/index.cjs", "./sub")).toBeUndefined();
  });

  it("resolves condition maps respecting object key order", () => {
    const exportsField = {
      import: "./dist/index.mjs",
      require: "./dist/index.cjs",
      default: "./dist/fallback.js",
    };
    expect(resolvePackageExports(exportsField, ".")).toBe("./dist/index.cjs");

    const defaultFirst = {
      default: "./dist/fallback.js",
      require: "./dist/index.cjs",
    };
    expect(resolvePackageExports(defaultFirst, ".")).toBe("./dist/fallback.js");
  });

  it("resolves subpath exact matches and longest-prefix wildcard patterns", () => {
    const exportsField = {
      ".": { require: "./dist/index.cjs" },
      "./features/*": { require: "./dist/features/*.cjs" },
      "./features/plugins/*": { require: "./dist/plugins/*.cjs" },
    };
    expect(resolvePackageExports(exportsField, ".")).toBe("./dist/index.cjs");
    expect(resolvePackageExports(exportsField, "./features/utils")).toBe(
      "./dist/features/utils.cjs",
    );
    expect(
      resolvePackageExports(exportsField, "./features/plugins/clamp"),
    ).toBe("./dist/plugins/clamp.cjs");
    expect(resolvePackageExports(exportsField, "./unmatched")).toBeUndefined();
  });

  it("handles array fallbacks and explicit null restrictions", () => {
    expect(
      resolvePackageExports(
        [{ import: "./esm.mjs" }, { require: "./cjs.cjs" }],
        ".",
      ),
    ).toBe("./cjs.cjs");
    expect(resolvePackageExports([null, "./cjs.cjs"], ".")).toBeNull();
    expect(resolvePackageExports(null, ".")).toBeNull();
    expect(
      resolvePackageExports({ ".": "./index.cjs", "./internal": null }, "./internal"),
    ).toBeNull();
    expect(
      resolvePackageExports({ require: null, default: "./fallback.js" }, "."),
    ).toBeNull();
  });

  it("blocks unsafe targets outside the package directory", () => {
    expect(resolvePackageExports("../outside.js", ".")).toBeNull();
    expect(resolvePackageExports("dist/index.js", ".")).toBeNull();
  });
});
