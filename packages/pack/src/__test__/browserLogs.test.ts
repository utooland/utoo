import fs from "fs";
import os from "os";
import path from "path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  serializeValue,
  shouldForward,
} from "../../../../crates/pack-core/js/src/hmr/browser-logs";
import { forwardBrowserLogs, isBrowserLogsMessage } from "../core/browserLogs";
import type { Project } from "../core/types";

const CONSOLE_METHODS = [
  "assert",
  "log",
  "info",
  "warn",
  "error",
  "debug",
  "table",
  "trace",
  "dir",
  "dirxml",
  "group",
  "groupCollapsed",
  "groupEnd",
] as const;

type ConsoleMethod = (typeof CONSOLE_METHODS)[number];
type BrowserToTerminal = boolean | "error" | "warn";
type ConnectedEvent = {
  type: string;
  browserToTerminal?: BrowserToTerminal;
};
type BrowserLogMessage = {
  event: "browser-logs";
  entries: Array<{
    method: ConsoleMethod;
    kind: "console" | "uncaught-error" | "unhandled-rejection";
    args: string[];
    stack?: string;
  }>;
};

async function createBrowserHarness(
  sendResults: boolean[] = [true],
  browserToTerminal?: BrowserToTerminal,
) {
  vi.resetModules();

  const consoleSpies = Object.fromEntries(
    CONSOLE_METHODS.map((method) => [method, vi.fn()]),
  ) as Record<ConsoleMethod, ReturnType<typeof vi.fn>>;
  const originalConsoleSpies = { ...consoleSpies };
  const eventListeners = new Map<string, Array<(event: unknown) => void>>();
  const animationFrames: FrameRequestCallback[] = [];
  let messageListener: ((event: ConnectedEvent) => void) | undefined;
  const sentMessages: BrowserLogMessage[] = [];

  vi.stubGlobal("console", consoleSpies);
  vi.stubGlobal("window", {
    addEventListener: vi.fn(
      (type: string, listener: (event: unknown) => void) => {
        const listeners = eventListeners.get(type) ?? [];
        listeners.push(listener);
        eventListeners.set(type, listeners);
      },
    ),
    removeEventListener: vi.fn(
      (type: string, listener: (event: unknown) => void) => {
        const listeners = eventListeners.get(type) ?? [];
        eventListeners.set(
          type,
          listeners.filter((registered) => registered !== listener),
        );
      },
    ),
  });
  vi.stubGlobal(
    "requestAnimationFrame",
    vi.fn((callback: FrameRequestCallback) => {
      animationFrames.push(callback);
      return animationFrames.length;
    }),
  );

  const sendMessage = vi.fn((message: BrowserLogMessage) => {
    sentMessages.push(message);
    return sendResults.shift() ?? true;
  });
  const { initializeBrowserLogForwarding } = await import(
    "../../../../crates/pack-core/js/src/hmr/browser-logs"
  );
  initializeBrowserLogForwarding({
    browserToTerminal,
    addMessageListener(listener) {
      messageListener = listener;
    },
    sendMessage,
  });

  return {
    consoleSpies,
    originalConsoleSpies,
    sentMessages,
    sendMessage,
    connect(browserToTerminal?: BrowserToTerminal) {
      if (!messageListener) throw new Error("message listener was not added");
      messageListener({ type: "turbopack-connected", browserToTerminal });
    },
    dispatch(type: string, event: unknown) {
      for (const listener of eventListeners.get(type) ?? []) listener(event);
    },
    flushAnimationFrame() {
      const callback = animationFrames.shift();
      if (!callback) throw new Error("animation frame was not scheduled");
      callback(0);
    },
    get pendingAnimationFrames() {
      return animationFrames.length;
    },
  };
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("browser log forwarding", () => {
  it("preserves the original console methods before receiving configuration", async () => {
    const harness = await createBrowserHarness();

    for (const method of CONSOLE_METHODS) {
      expect(harness.consoleSpies[method], method).toBe(
        harness.originalConsoleSpies[method],
      );
    }
    harness.consoleSpies.log("before configuration");
    expect(window.addEventListener).not.toHaveBeenCalled();
    expect(harness.pendingAnimationFrames).toBe(0);

    harness.connect(true);
    harness.consoleSpies.log("after configuration");
    harness.flushAnimationFrame();

    expect(harness.sentMessages[0].entries.map(({ args }) => args)).toEqual([
      ["after configuration"],
    ]);
  });

  it.each([false, undefined] as const)(
    "leaves console and error listeners untouched when forwarding is %s",
    async (level) => {
      const harness = await createBrowserHarness([true], level);
      for (const method of CONSOLE_METHODS) {
        expect(harness.consoleSpies[method], method).toBe(
          harness.originalConsoleSpies[method],
        );
      }
      expect(window.addEventListener).not.toHaveBeenCalled();
      harness.connect(level);

      for (const method of CONSOLE_METHODS) {
        expect(harness.consoleSpies[method], method).toBe(
          harness.originalConsoleSpies[method],
        );
        harness.consoleSpies[method]("local only");
        expect(
          harness.originalConsoleSpies[method],
          method,
        ).toHaveBeenCalledWith("local only");
      }
      expect(window.addEventListener).not.toHaveBeenCalled();
      harness.dispatch("error", { message: "local error" });
      harness.dispatch("unhandledrejection", { reason: "local rejection" });
      expect(harness.pendingAnimationFrames).toBe(0);
      expect(harness.sendMessage).not.toHaveBeenCalled();
    },
  );

  it.each([
    [true, ["startup error", "startup warning", "startup log"]],
    ["warn", ["startup error", "startup warning"]],
    ["error", ["startup error"]],
  ] as const)(
    "captures startup logs and bound loggers before the %s handshake",
    async (level, expectedConsoleArgs) => {
      const harness = await createBrowserHarness([true], level);
      const startupError = new TypeError("startup failure");
      const startupRejection = new Error("startup rejection");
      const boundError = harness.consoleSpies.error.bind(harness.consoleSpies);

      harness.consoleSpies.error("startup error");
      harness.consoleSpies.warn("startup warning");
      harness.consoleSpies.log("startup log");
      harness.dispatch("error", {
        error: startupError,
        message: startupError.message,
      });
      harness.dispatch("unhandledrejection", { reason: startupRejection });

      expect(harness.pendingAnimationFrames).toBe(0);
      expect(harness.sendMessage).not.toHaveBeenCalled();

      harness.connect(level);
      boundError("bound startup logger");
      harness.flushAnimationFrame();

      expect(harness.sendMessage).toHaveBeenCalledTimes(1);
      expect(harness.sentMessages[0].entries).toEqual([
        ...expectedConsoleArgs.map((arg) =>
          expect.objectContaining({ kind: "console", args: [arg] }),
        ),
        expect.objectContaining({
          kind: "uncaught-error",
          args: ["Uncaught TypeError: startup failure"],
          stack: startupError.stack,
        }),
        expect.objectContaining({
          kind: "unhandled-rejection",
          args: ["Unhandled Promise rejection: Error: startup rejection"],
          stack: startupRejection.stack,
        }),
        expect.objectContaining({
          kind: "console",
          args: ["bound startup logger"],
        }),
      ]);
      expect(harness.originalConsoleSpies.error).toHaveBeenCalledTimes(2);
    },
  );

  it("keeps one console wrapper and error listener across reconnects", async () => {
    const harness = await createBrowserHarness();
    harness.connect("warn");
    const wrappedConsole = { ...harness.consoleSpies };

    harness.connect();
    harness.connect("warn");
    for (const method of CONSOLE_METHODS) {
      expect(harness.consoleSpies[method], method).toBe(wrappedConsole[method]);
    }
    harness.consoleSpies.warn("once");
    harness.dispatch("error", { message: "one error" });
    harness.dispatch("unhandledrejection", { reason: "one rejection" });
    harness.flushAnimationFrame();

    expect(harness.originalConsoleSpies.warn).toHaveBeenCalledTimes(1);
    expect(harness.sentMessages[0].entries.map(({ args }) => args)).toEqual([
      ["once"],
      ["Uncaught Error: one error"],
      ["Unhandled Promise rejection: one rejection"],
    ]);
  });

  it("restores console and removes error listeners when forwarding is disabled", async () => {
    const harness = await createBrowserHarness();
    harness.connect(true);
    harness.consoleSpies.log("discard pending log");

    harness.connect(false);
    for (const method of CONSOLE_METHODS) {
      expect(harness.consoleSpies[method], method).toBe(
        harness.originalConsoleSpies[method],
      );
    }
    harness.consoleSpies.log("local only");
    harness.dispatch("error", { message: "local error" });
    harness.dispatch("unhandledrejection", { reason: "local rejection" });
    expect(window.removeEventListener).toHaveBeenCalledWith(
      "error",
      expect.any(Function),
    );
    expect(window.removeEventListener).toHaveBeenCalledWith(
      "unhandledrejection",
      expect.any(Function),
    );
    harness.flushAnimationFrame();
    expect(harness.sendMessage).not.toHaveBeenCalled();

    harness.connect("error");
    harness.consoleSpies.error("forward again");
    harness.dispatch("error", { message: "one error" });
    harness.dispatch("unhandledrejection", { reason: "one rejection" });
    harness.flushAnimationFrame();

    expect(harness.sentMessages[0].entries.map(({ args }) => args)).toEqual([
      ["forward again"],
      ["Uncaught Error: one error"],
      ["Unhandled Promise rejection: one rejection"],
    ]);
  });

  it.each([
    ["error", ["assert", "error"]],
    ["warn", ["assert", "warn", "error"]],
  ] as const)(
    "forwards only matching console methods when configured as %s",
    async (level, expected) => {
      const harness = await createBrowserHarness();
      harness.connect(level);

      for (const method of CONSOLE_METHODS) {
        if (method === "assert") harness.consoleSpies.assert(false, method);
        else harness.consoleSpies[method](method);
      }
      harness.flushAnimationFrame();

      expect(
        harness.sentMessages[0].entries.map(({ method }) => method),
      ).toEqual(expected);
      for (const method of CONSOLE_METHODS) {
        expect(
          harness.originalConsoleSpies[method],
          method,
        ).toHaveBeenCalledTimes(1);
      }
    },
  );

  it.each([
    ["error", ["assert", "error"]],
    ["warn", ["assert", "error", "warn"]],
    [true, CONSOLE_METHODS],
    [false, []],
  ] as const)(
    "applies the %s forwarding threshold to every method",
    (level, expected) => {
      for (const method of CONSOLE_METHODS) {
        expect(shouldForward(level, method), method).toBe(
          expected.includes(method as never),
        );
      }
    },
  );

  it("serializes primitive and built-in browser values", () => {
    function namedFunction() {}

    expect(serializeValue("text")).toBe("text");
    expect(serializeValue(undefined)).toBe("undefined");
    expect(serializeValue(null)).toBe("null");
    expect(serializeValue(42)).toBe("42");
    expect(serializeValue(true)).toBe("true");
    expect(serializeValue(42n)).toBe("42n");
    expect(serializeValue(Symbol("token"))).toBe("Symbol(token)");
    expect(serializeValue(namedFunction)).toBe("[Function namedFunction]");
    expect(serializeValue(() => undefined)).toBe("[Function anonymous]");
    expect(serializeValue(new Error("broken"))).toBe("Error: broken");
    expect(serializeValue(new Date("2026-08-20T00:00:00.000Z"))).toBe(
      "2026-08-20T00:00:00.000Z",
    );
    expect(serializeValue(/utoo/gi)).toBe("/utoo/gi");
  });

  it("bounds strings, collection breadth, and nesting depth", () => {
    const longString = "x".repeat(10_001);
    const longArray = Array.from({ length: 101 }, (_, index) => index);
    const wideObject = Object.fromEntries(
      Array.from({ length: 101 }, (_, index) => [`key${index}`, index]),
    );
    const nestedObject = {
      one: { two: { three: { four: { five: { value: "hidden" } } } } },
    };
    const nestedArray = [[[[[["hidden"]]]]]];

    expect(serializeValue(longString)).toBe(`${"x".repeat(10_000)}…`);
    expect(serializeValue(longArray)).toContain("99, … 1 more]");
    expect(serializeValue(wideObject)).toContain("key99: 99, … 1 more }");
    expect(serializeValue(nestedObject)).toBe(
      "{ one: { two: { three: { four: { five: [Object] } } } } }",
    );
    expect(serializeValue(nestedArray)).toBe("[[[[[[Array]]]]]]");
  });

  it("serializes cycles and accessors without invoking user code", () => {
    const value: Record<string, unknown> = { count: 1, missing: undefined };
    value.self = value;
    Object.defineProperty(value, "secret", {
      enumerable: true,
      get() {
        throw new Error("getter must not run");
      },
    });

    expect(serializeValue(value)).toBe(
      "{ count: 1, missing: undefined, self: [Circular], secret: [Getter] }",
    );
    expect(
      serializeValue(
        new Proxy(
          {},
          {
            ownKeys() {
              throw new Error("cannot inspect");
            },
          },
        ),
      ),
    ).toBe("[Unserializable]");
  });

  it("forwards every console method in one animation-frame batch", async () => {
    const harness = await createBrowserHarness();
    harness.connect(true);

    for (const method of CONSOLE_METHODS) {
      if (method === "assert") harness.consoleSpies.assert(false, "assertion");
      else harness.consoleSpies[method](method);
    }
    harness.consoleSpies.assert(true, "must stay local");
    harness.consoleSpies.log("[HMR] internal update");

    expect(harness.pendingAnimationFrames).toBe(1);
    harness.flushAnimationFrame();

    expect(harness.sendMessage).toHaveBeenCalledTimes(1);
    expect(harness.sentMessages[0].entries.map(({ method }) => method)).toEqual(
      CONSOLE_METHODS,
    );
    expect(harness.sentMessages[0].entries[0].args).toEqual(["assertion"]);
    expect(harness.sentMessages[0].entries).not.toContainEqual(
      expect.objectContaining({ args: ["must stay local"] }),
    );
    expect(harness.sentMessages[0].entries).not.toContainEqual(
      expect.objectContaining({ args: ["[HMR] internal update"] }),
    );
    for (const method of CONSOLE_METHODS) {
      expect(harness.originalConsoleSpies[method], method).toHaveBeenCalled();
    }
  });

  it("queues startup logs and caps the pending queue before the handshake", async () => {
    const harness = await createBrowserHarness([true], "warn");

    for (let index = 0; index < 1_001; index++) {
      harness.consoleSpies.warn(index);
    }

    expect(harness.pendingAnimationFrames).toBe(0);
    expect(harness.sendMessage).not.toHaveBeenCalled();

    harness.connect("warn");
    expect(harness.pendingAnimationFrames).toBe(1);
    harness.flushAnimationFrame();

    expect(harness.sendMessage).toHaveBeenCalledTimes(1);
    expect(harness.sentMessages[0].entries).toHaveLength(1_000);
    expect(harness.sentMessages[0].entries[0].args).toEqual(["1"]);
    expect(harness.sentMessages[0].entries.at(-1)?.args).toEqual(["1000"]);
  });

  it("retries a failed send after the HMR connection is re-established", async () => {
    const harness = await createBrowserHarness([false, true]);
    harness.connect("error");
    harness.consoleSpies.error("retry me");
    harness.flushAnimationFrame();

    expect(harness.sendMessage).toHaveBeenCalledTimes(1);
    expect(harness.sentMessages[0].entries[0].args).toEqual(["retry me"]);
    expect(harness.pendingAnimationFrames).toBe(0);

    harness.connect("error");
    expect(harness.pendingAnimationFrames).toBe(1);
    harness.flushAnimationFrame();

    expect(harness.sendMessage).toHaveBeenCalledTimes(2);
    expect(harness.sentMessages[1]).toEqual(harness.sentMessages[0]);
  });

  it("forwards window errors and unhandled rejections", async () => {
    const harness = await createBrowserHarness();
    harness.connect("error");
    const uncaught = new TypeError("uncaught failure");
    const rejection = new Error("async failure");

    harness.dispatch("error", { error: uncaught, message: uncaught.message });
    harness.dispatch("error", { error: null, message: "script failure" });
    harness.dispatch("unhandledrejection", { reason: rejection });
    harness.dispatch("unhandledrejection", { reason: { code: 503 } });

    expect(harness.pendingAnimationFrames).toBe(1);
    harness.flushAnimationFrame();

    expect(harness.sentMessages[0].entries).toEqual([
      expect.objectContaining({
        method: "error",
        kind: "uncaught-error",
        args: ["Uncaught TypeError: uncaught failure"],
        stack: uncaught.stack,
      }),
      expect.objectContaining({
        method: "error",
        kind: "uncaught-error",
        args: ["Uncaught Error: script failure"],
      }),
      expect.objectContaining({
        method: "error",
        kind: "unhandled-rejection",
        args: ["Unhandled Promise rejection: Error: async failure"],
        stack: rejection.stack,
      }),
      expect.objectContaining({
        method: "error",
        kind: "unhandled-rejection",
        args: ["Unhandled Promise rejection: { code: 503 }"],
      }),
    ]);
  });

  it("validates, filters, source maps, and prints browser messages", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const project = {
      traceSource: vi.fn(async () => ({
        isServer: false,
        file: "file:///project/src/app.ts",
        originalFile: "file:///project/src/app.ts",
        line: 7,
        column: 4,
      })),
    } as unknown as Project;
    const message = {
      event: "browser-logs" as const,
      entries: [
        {
          method: "log" as const,
          kind: "console" as const,
          args: ["ignored"],
        },
        {
          method: "warn" as const,
          kind: "console" as const,
          args: ["caution"],
          stack: "render@http://localhost:3000/main.js:10:2",
        },
      ],
    };

    expect(isBrowserLogsMessage(message)).toBe(true);
    await forwardBrowserLogs(
      message,
      "warn",
      project,
      "/project",
      "/project/dist",
    );

    expect(log).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledWith("[browser] caution (src/app.ts:7:4)");
    warn.mockRestore();
    log.mockRestore();
  });

  it("falls back to emitted source maps for browser asset URLs", async () => {
    const projectPath = fs.mkdtempSync(
      path.join(os.tmpdir(), "utoo-browser-logs-"),
    );
    const outputPath = path.join(projectPath, "dist");
    fs.mkdirSync(outputPath);
    fs.writeFileSync(
      path.join(outputPath, "bundle.js.map"),
      JSON.stringify({
        version: 3,
        sources: ["../src/input.js"],
        names: [],
        mappings: "AAAA",
      }),
    );
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const project = {
      traceSource: vi.fn(async () => null),
    } as unknown as Project;

    try {
      await forwardBrowserLogs(
        {
          event: "browser-logs",
          entries: [
            {
              method: "warn",
              kind: "console",
              args: ["mapped"],
              stack: "    at run (http://localhost:3000/bundle.js:1:1)",
            },
          ],
        },
        "warn",
        project,
        projectPath,
        outputPath,
      );

      expect(warn).toHaveBeenCalledWith("[browser] mapped (src/input.js:1:1)");
    } finally {
      warn.mockRestore();
      fs.rmSync(projectPath, { recursive: true, force: true });
    }
  });

  it("rejects malformed browser log payloads", () => {
    expect(
      isBrowserLogsMessage({
        event: "browser-logs",
        entries: [{ method: "fatal", kind: "console", args: [] }],
      }),
    ).toBe(false);
  });

  it("splits >1 MB log bursts by UTF-8 JSON size, preserves unsent tail batches in order on mid-flush failure, and bounds escaped/surrogate entries", async () => {
    const { MAX_BATCH_JSON_BYTES, MAX_ENTRY_JSON_BYTES, boundBrowserLogEntry } =
      await import("../../../../crates/pack-core/js/src/hmr/browser-logs");

    // Batch 1 succeeds (`true`), Batch 2 fails (`false` -> e.g. transient disconnect),
    // then reconnect succeeds (`true`, `true`).
    const harness = await createBrowserHarness([true, false, true, true]);
    harness.connect(true);

    for (let i = 0; i < 40; i++) {
      harness.consoleSpies.log(
        `${String(i).padStart(2, "0")}:${"界".repeat(9_000)}`,
      );
    }
    harness.flushAnimationFrame();

    // First batch delivered (< 1 MB), second batch failed -> remaining entries stay queued in order.
    expect(harness.sentMessages).toHaveLength(2);
    const firstBatchCount = harness.sentMessages[0].entries.length;
    expect(firstBatchCount).toBeGreaterThan(0);
    expect(firstBatchCount).toBeLessThan(40);
    for (const msg of harness.sentMessages) {
      expect(isBrowserLogsMessage(msg)).toBe(true);
      expect(
        Buffer.byteLength(JSON.stringify(msg), "utf8"),
      ).toBeLessThanOrEqual(MAX_BATCH_JSON_BYTES);
      expect(Buffer.byteLength(JSON.stringify(msg), "utf8")).toBeLessThan(
        1_000_000,
      );
    }

    // Enqueue one more log while disconnected, then reconnect and flush remaining batches.
    harness.consoleSpies.log("40:tail-after-failure");
    harness.connect(true);
    harness.flushAnimationFrame();

    const deliveredIndices: string[] = [
      ...harness.sentMessages[0].entries.map((e) => e.args[0].slice(0, 2)),
      ...harness.sentMessages
        .slice(2)
        .flatMap((m) => m.entries.map((e) => e.args[0].slice(0, 2))),
    ];
    expect(deliveredIndices).toEqual(
      Array.from({ length: 41 }, (_, idx) => String(idx).padStart(2, "0")),
    );

    // Control-char 6x JSON escape (`\u0000`), 100 args, and surrogate pairs stay valid and bounded.
    const emojiSerialized = serializeValue("a" + "🚀".repeat(6_000));
    expect(JSON.stringify(emojiSerialized)).not.toMatch(
      /\\ud[89ab][0-9a-f]{2}/i,
    );

    const controlBounded = boundBrowserLogEntry({
      method: "error",
      kind: "uncaught-error",
      args: Array.from({ length: 25 }, () => "\u0000".repeat(10_000)),
      stack: "at crash (app.js:1:1)\n".repeat(10_000),
    });
    expect(
      isBrowserLogsMessage({
        event: "browser-logs",
        entries: [controlBounded],
      }),
    ).toBe(true);
    expect(
      Buffer.byteLength(JSON.stringify(controlBounded), "utf8"),
    ).toBeLessThanOrEqual(MAX_ENTRY_JSON_BYTES);
  });
});
