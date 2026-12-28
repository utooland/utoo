import fs from "node:fs";
import Module from "node:module";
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

// Mirror vm-browserify behavior for CJS require("vm"): options/filename are
// ignored and code runs via eval(), so stack fidelity depends on //# sourceURL=.
const originalModuleLoad = (
  Module as unknown as {
    _load: (request: string, parent: unknown, isMain: boolean) => unknown;
  }
)._load;
vi.spyOn(
  Module as unknown as {
    _load: (request: string, parent: unknown, isMain: boolean) => unknown;
  },
  "_load",
).mockImplementation((request: string, parent: unknown, isMain: boolean) => {
  if (request === "vm") {
    function BaseScript(this: { code: string }, code: string) {
      if (!(this instanceof BaseScript)) {
        return new (BaseScript as any)(code);
      }
      this.code = code;
    }
    BaseScript.prototype.runInThisContext = function (this: { code: string }) {
      return (0, eval)(this.code);
    };
    const createContext = (ctx: Record<string, unknown> = {}) => ({ ...ctx });
    const runInThisContext = (code: string) => (0, eval)(code);
    const runInContext = (code: string) => (0, eval)(code);
    const runInNewContext = (code: string) => (0, eval)(code);
    Object.assign(BaseScript, {
      createContext,
      runInThisContext,
      runInContext,
      runInNewContext,
    });
    return {
      Script: BaseScript,
      createScript: (code: string) => new (BaseScript as any)(code),
      runInThisContext,
      runInContext,
      runInNewContext,
      createContext,
      isContext: () => false,
    };
  }
  return originalModuleLoad(request, parent, isMain);
});

import nodePolyFills from "../src/webpackLoaders/polyfills/nodePolyFills";

afterEach(() => {
  delete (globalThis as Record<string, unknown>).createRequire;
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
