import fs from "node:fs";
import path from "node:path";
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

  it("exposes functional Buffer APIs on both self.Buffer and nodePolyFills.buffer.Buffer", () => {
    const globalBuffer = (globalThis as Record<string, unknown>)
      .Buffer as typeof Buffer;
    const polyfillBuffer = nodePolyFills.buffer.Buffer;

    for (const Buf of [globalBuffer, polyfillBuffer]) {
      const fromText = Buf.from("utoo-web", "utf8");
      const allocBuf = Buf.alloc(4, 0x2a);
      expect(Buf.isBuffer(fromText)).toBe(true);
      expect(fromText.toString("utf8")).toBe("utoo-web");
      expect(Buf.isBuffer(allocBuf)).toBe(true);
      expect(allocBuf.length).toBe(4);
    }
  });

  it("configures ProvidePlugin in cli/umd.js to inject the Buffer constructor", () => {
    const umdSource = fs.readFileSync(
      path.resolve(__dirname, "../cli/umd.js"),
      "utf8",
    );
    expect(umdSource).toContain("Buffer: [stdLibBrowser.buffer, 'Buffer']");
  });
});
