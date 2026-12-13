import { afterEach, describe, expect, it, vi } from "vitest";

vi.hoisted(() => {
  (globalThis as Record<string, unknown>).self = globalThis;
});

vi.mock("../src/webpackLoaders/polyfills/fsPolyfill", () => ({
  promises: {},
}));

vi.mock("../src/webpackLoaders/polyfills/workerThreadsPolyfill", () => ({
  workerData: { cwd: "/project", threadId: 1 },
}));

import nodePolyFills from "../src/webpackLoaders/polyfills/nodePolyFills";

afterEach(() => {
  delete (globalThis as Record<string, unknown>).createRequire;
  vi.restoreAllMocks();
});

describe("webpackLoaders/polyfills/nodePolyFills", () => {
  it("wraps source without a leading newline so line 1 stays aligned", () => {
    const wrapped = nodePolyFills.module.wrap("throw new Error()");
    expect(wrapped.split("\n")[0]).toContain("throw new Error()");
  });

  it("forwards both string and URL filenames in Module.createRequire", () => {
    const stubRequire = vi.fn();
    const createRequireSpy = vi.fn(() => stubRequire);
    (globalThis as Record<string, unknown>).createRequire = createRequireSpy;

    const url = new URL("file:///project/tailwind.config.js");
    expect(
      nodePolyFills.module.createRequire("/project/postcss.config.js"),
    ).toBe(stubRequire);
    expect(nodePolyFills.module.createRequire(url)).toBe(stubRequire);

    expect(createRequireSpy).toHaveBeenNthCalledWith(
      1,
      "/project/postcss.config.js",
    );
    expect(createRequireSpy).toHaveBeenNthCalledWith(2, url);
  });
});
