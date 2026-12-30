import fs from "node:fs";
import Module, { createRequire } from "node:module";
import path from "node:path";
import stdLibBrowser from "node-stdlib-browser";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";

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

// Use the same implementation that cli/umd.js aliases into the loader worker.
// Only intercept the first lazy require("vm"), then restore Node's module loader.
beforeAll(() => {
  const browserVm = createRequire(import.meta.url)(stdLibBrowser.vm);
  const loader = Module as unknown as {
    _load: (id: string, parent: unknown, isMain: boolean) => unknown;
  };
  const load = loader._load;
  const spy = vi.spyOn(loader, "_load").mockImplementation((id, parent, isMain) =>
    id === "vm" ? browserVm : load(id, parent, isMain),
  );
  try {
    void nodePolyFills.vm;
  } finally {
    spy.mockRestore();
  }
});

afterEach(() => {
  delete (globalThis as Record<string, unknown>).createRequire;
});

describe("webpackLoaders/polyfills/nodePolyFills", () => {
  it("recognizes module namespaces during loader dependency tracing", () => {
    const types = nodePolyFills.util.types;
    expect(nodePolyFills["node:util"].types).toBe(types);
    expect(nodePolyFills["util/types"]).toBe(types);
    expect(nodePolyFills["node:util/types"]).toBe(types);
    const namespace = Object.create(null, {
      [Symbol.toStringTag]: { value: "Module" },
    });
    expect(types.isModuleNamespaceObject(namespace)).toBe(true);
    for (const value of [null, undefined, {}, { __esModule: true }, () => {}]) {
      expect(types.isModuleNamespaceObject(value)).toBe(false);
    }
  });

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

  it("preserves Script subclasses with and without a filename", () => {
    const { Script } = nodePolyFills.vm;
    class Derived extends Script {
      constructor(code: string, options?: { filename: string }) {
        super(code, options);
      }

      run() {
        return this.runInThisContext();
      }
    }

    for (const options of [undefined, { filename: "/project/derived.js" }]) {
      const script = new Derived("21 * 2", options);
      expect(script).toBeInstanceOf(Derived);
      expect(script).toBeInstanceOf(Script);
      expect(script.run()).toBe(42);
    }
  });

  it("retains the public constructor and reads filename once when called without new", () => {
    const { Script, createScript } = nodePolyFills.vm;
    const filename = vi.fn(() => "/project/config.js");
    const options = {
      get filename() {
        return filename();
      },
    };
    const script = Script("new Error().stack", options);
    expect(filename).toHaveBeenCalledTimes(1);
    expect(script.runInThisContext()).toContain("/project/config.js:1:");
    expect(script.constructor).toBe(Script);
    expect(createScript("42").constructor).toBe(Script);
  });

  it("keeps a config's own sourceURL inside the Module.wrap used by jiti", () => {
    const wrapped = nodePolyFills.module.wrap(
      "return new Error().stack;\n//# sourceURL=/original/config.ts",
    );
    const run = nodePolyFills.vm.runInThisContext(wrapped, {
      filename: "/project/tailwind.config.js",
    });
    expect(run().split("\n")[1]).toContain("/original/config.ts:1:");
  });

  it.each([
    ["\r//# sourceURL=/original.js", "/original.js"],
    ["\n//@ sourceURL=/original.js\n// close */", "/original.js"],
    ["\n//#  sourceURL=/invalid.js", "/fallback.js"],
    ["\n//# sourceURL= /original.js \t", "/original.js"],
    ["\n//# sourceURL=/original.js\n//# sourceURL=", "/fallback.js"],
  ])("resolves sourceURL in %j like V8", (suffix, expected) => {
    const stack = nodePolyFills.vm.runInThisContext(
      "new Error().stack;" + suffix,
      "/fallback.js",
    );
    expect(stack.split("\n")[1]).toContain(expected + ":1:");
  });

  it("preserves vm filename in stack traces without altering line 1", () => {
    expect(nodePolyFills.vm).toBe(nodePolyFills["node:vm"]);

    const filename = "/project/tailwind.config.js";
    const captureStack = (run: () => unknown): string => {
      try {
        run();
      } catch (error) {
        return error instanceof Error ? (error.stack ?? "") : String(error);
      }
      throw new Error("Expected ReferenceError");
    };

    const objStack = captureStack(() =>
      nodePolyFills.vm.runInThisContext("void __missing_vm_obj__;", {
        filename,
      }),
    );
    expect(objStack.split("\n")[1]).toContain(`${filename}:1:`);

    const strStack = captureStack(() =>
      nodePolyFills.vm.runInThisContext("void __missing_vm_str__;", filename),
    );
    expect(strStack.split("\n")[1]).toContain(`${filename}:1:`);

    const newScriptStack = captureStack(() =>
      new nodePolyFills.vm.Script("void __missing_new_script__;", {
        filename,
      }).runInThisContext(),
    );
    expect(newScriptStack.split("\n")[1]).toContain(`${filename}:1:`);

    const callScriptStack = captureStack(() =>
      nodePolyFills.vm
        .Script("void __missing_call_script__;", { filename })
        .runInThisContext(),
    );
    expect(callScriptStack.split("\n")[1]).toContain(`${filename}:1:`);

    const createScriptStack = captureStack(() =>
      nodePolyFills.vm
        .createScript("void __missing_create_script__;", { filename })
        .runInThisContext(),
    );
    expect(createScriptStack.split("\n")[1]).toContain(`${filename}:1:`);

    expect(nodePolyFills.vm.Script.createContext({ ok: true })).toEqual({
      ok: true,
    });
    const staticScriptStack = captureStack(() =>
      nodePolyFills.vm.Script.runInThisContext(
        "void __missing_static_script__;",
        { filename },
      ),
    );
    expect(staticScriptStack.split("\n")[1]).toContain(`${filename}:1:`);
  });

  it("keeps existing sourceURL, sanitizes newlines, and leaves unnamed vm code anonymous", () => {
    const captureStack = (run: () => unknown): string => {
      try {
        run();
      } catch (error) {
        return error instanceof Error ? (error.stack ?? "") : String(error);
      }
      throw new Error("Expected ReferenceError");
    };

    const existingUrlStack = captureStack(() =>
      nodePolyFills.vm.runInThisContext(
        "void __missing_existing_url__;\n//# sourceURL=/custom/origin.js\n//# sourceMappingURL=origin.js.map\n",
        { filename: "/project/ignored.js" },
      ),
    );
    expect(existingUrlStack).toContain("/custom/origin.js:1:");
    expect(existingUrlStack).not.toContain("/project/ignored.js");

    const fakeStringUrlStack = captureStack(() =>
      nodePolyFills.vm.runInThisContext(
        'const hint = "//# sourceURL=/fake/string.js"; void __missing_string_url__;',
        { filename: "/project/real-string.js" },
      ),
    );
    expect(fakeStringUrlStack).toContain("/project/real-string.js:1:");
    expect(fakeStringUrlStack).not.toContain("/fake/string.js");

    const fakeTemplateUrlStack = captureStack(() =>
      nodePolyFills.vm.runInThisContext(
        "const hint = `\n//# sourceURL=/fake/template.js\n`; void __missing_template_url__;",
        { filename: "/project/real-template.js" },
      ),
    );
    expect(fakeTemplateUrlStack).toContain("/project/real-template.js:3:");
    expect(fakeTemplateUrlStack).not.toContain("/fake/template.js");

    const fakeBlockCommentStack = captureStack(() =>
      nodePolyFills.vm.runInThisContext(
        "/*\n//# sourceURL=/fake/comment.js\n*/ void __missing_comment_url__;",
        { filename: "/project/real-comment.js" },
      ),
    );
    expect(fakeBlockCommentStack).toContain("/project/real-comment.js:3:");
    expect(fakeBlockCommentStack).not.toContain("/fake/comment.js");

    const sanitizedStack = captureStack(() =>
      nodePolyFills.vm.runInThisContext("void __missing_sanitized__;", {
        filename: "/project/tailwind\r\n.config.js",
      }),
    );
    expect(sanitizedStack).toContain("/project/tailwind.config.js:1:");

    const spacedPathStack = captureStack(() =>
      nodePolyFills.vm.runInThisContext("void __missing_spaced__;", {
        filename: "/dir with space/tailwind.config.js",
      }),
    );
    expect(spacedPathStack).toContain(
      "/dir%20with%20space/tailwind.config.js:1:",
    );

    const tabbedPathStack = captureStack(() =>
      nodePolyFills.vm.runInThisContext("void __missing_tabbed__;", {
        filename: "/dir\twith\ttab/config.js",
      }),
    );
    expect(tabbedPathStack).toContain("/dir%09with%09tab/config.js:1:");

    const blankFilenameStack = captureStack(() =>
      nodePolyFills.vm.runInThisContext("void __missing_blank__;", {
        filename: "   \t  ",
      }),
    );
    expect(blankFilenameStack).not.toContain("sourceURL");
    expect(blankFilenameStack).not.toContain("%20");

    const blockSuffixStack = captureStack(() =>
      nodePolyFills.vm.runInThisContext(
        "void __missing_block_suffix__;/*\n//# sourceURL=/fake.js*/",
        { filename: "/project/real-block-suffix.js" },
      ),
    );
    expect(blockSuffixStack).toContain("/project/real-block-suffix.js:1:");
    expect(blockSuffixStack).not.toContain("/fake.js");

    const blockNextlineStack = captureStack(() =>
      nodePolyFills.vm.runInThisContext(
        "void __missing_block_nextline__;/*\n//# sourceURL=/fake.js\n// close */",
        { filename: "/project/real-block-nextline.js" },
      ),
    );
    expect(blockNextlineStack).toContain("/project/real-block-nextline.js:1:");
    expect(blockNextlineStack).not.toContain("/fake.js");

    const unnamedStack = captureStack(() =>
      nodePolyFills.vm.runInThisContext("void __missing_unnamed__;"),
    );
    expect(unnamedStack).not.toContain("sourceURL");
    expect(unnamedStack).not.toContain("tailwind.config.js");
  });
});
