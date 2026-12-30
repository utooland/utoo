import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const openPorts: MessagePort[] = [];

function createWindowMock(inIframe = true) {
  const target = new EventTarget();
  const reload = vi.fn();
  const parentMessages: unknown[] = [];
  const win: Record<string, unknown> = {
    addEventListener: target.addEventListener.bind(target),
    removeEventListener: target.removeEventListener.bind(target),
    dispatchEvent: target.dispatchEvent.bind(target),
    location: { reload },
  };
  win.parent = inIframe
    ? {
        postMessage: vi.fn((msg: unknown) => {
          parentMessages.push(msg);
        }),
      }
    : win;

  const deliverPort = () => {
    const { port1, port2 } = new MessageChannel();
    openPorts.push(port1, port2);
    const event = Object.assign(new Event("message"), {
      data: { type: "hmr-connect" },
      ports: [port2],
    });
    target.dispatchEvent(event);
    return port1;
  };

  return { win, reload, parentMessages, deliverPort };
}

async function importMessagePortTransport() {
  return await import(
    "../../../crates/pack-core/js/src/hmr/messageport"
  );
}

describe("HMR MessagePort client transport", () => {
  beforeEach(() => {
    vi.resetModules();
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
  });

  afterEach(() => {
    while (openPorts.length > 0) {
      openPorts.pop()?.close();
    }
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("posts hmr-ready only inside an iframe and reports sendMessage availability", async () => {
    const topLevel = createWindowMock(false);
    vi.stubGlobal("window", topLevel.win);

    const modTop = await importMessagePortTransport();
    expect(modTop.isConnected()).toBe(false);
    expect(modTop.sendMessage({ type: "turbopack-subscribe", path: "a.js" })).toBe(
      false,
    );
    modTop.connectHMR();
    expect(topLevel.parentMessages).toEqual([]);
    modTop.disconnect();

    vi.resetModules();
    const child = createWindowMock(true);
    vi.stubGlobal("window", child.win);

    const modChild = await importMessagePortTransport();
    modChild.connectHMR();
    expect(child.parentMessages).toEqual([{ type: "hmr-ready" }]);

    const serverPort = child.deliverPort();
    const receivedByServer: unknown[] = [];
    serverPort.onmessage = (e) => {
      receivedByServer.push(JSON.parse(String(e.data)));
    };

    expect(modChild.isConnected()).toBe(true);
    expect(
      modChild.sendMessage({
        type: "turbopack-subscribe",
        path: "entry.js",
        version: "v1",
      }),
    ).toBe(true);

    await vi.waitFor(() => {
      expect(receivedByServer).toEqual([
        { type: "turbopack-subscribe", path: "entry.js", version: "v1" },
      ]);
    });

    modChild.disconnect();
    expect(modChild.isConnected()).toBe(false);
    expect(modChild.sendMessage({ event: "client-success" })).toBe(false);
  });

  it("reconnects to the same session without reloading, then reloads once for a new session", async () => {
    const env = createWindowMock(true);
    vi.stubGlobal("window", env.win);

    const transport = await importMessagePortTransport();
    const events: unknown[] = [];
    transport.addMessageListener((event) => {
      events.push(event);
    });
    transport.connectHMR();

    const firstServerPort = env.deliverPort();
    firstServerPort.postMessage(
      JSON.stringify({
        action: "turbopack-connected",
        data: { sessionId: 101, browserToTerminal: "warn" },
      }),
    );

    await vi.waitFor(() => {
      expect(events).toEqual([
        { type: "turbopack-connected", browserToTerminal: "warn" },
      ]);
    });
    expect(env.reload).not.toHaveBeenCalled();

    // Reconnecting with the exact same sessionId preserves the page without reloading.
    const secondServerPort = env.deliverPort();
    secondServerPort.postMessage(
      JSON.stringify({
        action: "turbopack-connected",
        data: { sessionId: 101, browserToTerminal: "error" },
      }),
    );

    await vi.waitFor(() => {
      expect(events).toHaveLength(2);
    });
    expect(env.reload).not.toHaveBeenCalled();

    // Connecting to a replaced DevSession (different sessionId) reloads once and suppresses later messages.
    const thirdServerPort = env.deliverPort();
    thirdServerPort.postMessage(
      JSON.stringify({
        action: "turbopack-connected",
        data: { sessionId: 202 },
      }),
    );

    await vi.waitFor(() => {
      expect(env.reload).toHaveBeenCalledTimes(1);
    });

    thirdServerPort.postMessage(
      JSON.stringify({
        action: "turbopack-message",
        data: { type: "partial", resource: { path: "entry.js" } },
      }),
    );
    await new Promise((r) => setTimeout(r, 30));
    expect(events).toHaveLength(2);

    transport.disconnect();
  });

  it("dispatches single and batched turbopack-message payloads, ignores malformed JSON, and handles explicit reload action", async () => {
    const env = createWindowMock(true);
    vi.stubGlobal("window", env.win);

    const transport = await importMessagePortTransport();
    const events: unknown[] = [];
    transport.addMessageListener((event) => {
      events.push(event);
    });
    transport.connectHMR();

    const serverPort = env.deliverPort();

    // Malformed JSON must not throw or poison subsequent valid messages.
    serverPort.postMessage("{broken-json");

    // Batched array payload (flushed after blocking syntax errors recover).
    serverPort.postMessage(
      JSON.stringify({
        action: "turbopack-message",
        data: [
          { type: "partial", resource: { path: "a.js" } },
          { type: "partial", resource: { path: "a.js" } },
        ],
      }),
    );

    // Direct dev-server update format.
    serverPort.postMessage(
      JSON.stringify({
        type: "restart",
        resource: { path: "a.js" },
      }),
    );

    await vi.waitFor(() => {
      expect(events).toEqual([
        {
          type: "turbopack-message",
          data: [
            { type: "partial", resource: { path: "a.js" } },
            { type: "partial", resource: { path: "a.js" } },
          ],
        },
        {
          type: "turbopack-message",
          data: { type: "restart", resource: { path: "a.js" } },
        },
      ]);
    });

    // Explicit server reload action triggers window.location.reload() once.
    serverPort.postMessage(
      JSON.stringify({
        action: "reload",
        data: "subscription out of date",
      }),
    );
    await vi.waitFor(() => {
      expect(env.reload).toHaveBeenCalledTimes(1);
    });

    transport.disconnect();
  });
});

describe("browser-logs UTF-8 batching, entry bounding, and PACK_SHARED_SHIM parity", () => {
  it("splits multi-megabyte log bursts below 1 MB, bounds individual entries, and avoids lone surrogates", async () => {
    const {
      MAX_BATCH_JSON_BYTES,
      MAX_ENTRY_JSON_BYTES,
      boundBrowserLogEntry,
      initializeBrowserLogForwarding,
      serializeValue,
      splitBrowserLogBatches,
      truncateStringToJsonUtf8Bytes,
      utf8ByteLength,
    } = await import("../../../crates/pack-core/js/src/hmr/browser-logs");
    const { HMR_CLIENT_MESSAGE_MAX_BYTES, HmrServer } = await import(
      "../src/hmr/HmrServer"
    );

    // Surrogate-pair safety on both character truncation and JSON UTF-8 byte truncation.
    const emojiValue = serializeValue("a" + "🚀".repeat(6_000));
    expect(JSON.stringify(emojiValue)).not.toMatch(/\\ud[89ab][0-9a-f]{2}/i);
    const byteTruncated = truncateStringToJsonUtf8Bytes(
      "a" + "🚀".repeat(50),
      35,
    );
    expect(utf8ByteLength(JSON.stringify(byteTruncated))).toBeLessThanOrEqual(
      35,
    );
    expect(JSON.stringify(byteTruncated)).not.toMatch(/\\ud[89ab][0-9a-f]{2}/i);

    // Single entry with 100 x 10k CJK args or 20 x 10k NUL chars (`\u0000` -> 6x JSON escape) stays bounded.
    const hugeArgsEntry = boundBrowserLogEntry({
      method: "log",
      kind: "console",
      args: Array.from({ length: 100 }, () => "界".repeat(10_000)),
      stack: "at fn (app.js:1:1)\n".repeat(10_000),
    });
    expect(
      Buffer.byteLength(JSON.stringify(hugeArgsEntry), "utf8"),
    ).toBeLessThanOrEqual(MAX_ENTRY_JSON_BYTES);

    const escapedNullEntry = boundBrowserLogEntry({
      method: "error",
      kind: "uncaught-error",
      args: Array.from({ length: 20 }, () => "\u0000".repeat(10_000)),
    });
    expect(
      Buffer.byteLength(JSON.stringify(escapedNullEntry), "utf8"),
    ).toBeLessThanOrEqual(MAX_ENTRY_JSON_BYTES);

    // Batching 40 x `"界".repeat(9000)` produces multiple batches, each strictly <= MAX_BATCH_JSON_BYTES < 1 MB.
    const fortyEntries = Array.from({ length: 40 }, () => ({
      method: "log" as const,
      kind: "console" as const,
      args: ["界".repeat(9_000)],
    }));
    const batches = splitBrowserLogBatches(fortyEntries);
    expect(batches.length).toBeGreaterThan(1);
    expect(batches.reduce((n, b) => n + b.length, 0)).toBe(40);
    for (const batch of batches) {
      const wireBytes = Buffer.byteLength(
        JSON.stringify({ event: "browser-logs", entries: batch }),
        "utf8",
      );
      expect(wireBytes).toBeLessThanOrEqual(MAX_BATCH_JSON_BYTES);
      expect(wireBytes).toBeLessThan(HMR_CLIENT_MESSAGE_MAX_BYTES);
    }

    // End-to-end over HmrServer MessagePort: 40 x `"界".repeat(9000)` + huge Error does NOT disconnect HMR!
    vi.resetModules();
    const freshLogs = await import(
      "../../../crates/pack-core/js/src/hmr/browser-logs"
    );
    const server = new HmrServer({ browserToTerminal: "error" });
    const { clientPort } = server.createConnection();
    const winListeners = new Map<string, (e: any) => void>();
    const rafCallbacks: Array<() => void> = [];
    const hmrListeners: Array<(e: any) => void> = [];
    let allowSend = true;

    vi.stubGlobal("window", {
      addEventListener: (t: string, cb: (e: any) => void) =>
        winListeners.set(t, cb),
      removeEventListener: (t: string) => winListeners.delete(t),
    });
    vi.stubGlobal("requestAnimationFrame", (cb: () => void) => {
      rafCallbacks.push(cb);
      return rafCallbacks.length;
    });

    const origLog = console.log;
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    console.log = () => {};

    try {
      freshLogs.initializeBrowserLogForwarding({
        browserToTerminal: true,
        addMessageListener: (cb) => hmrListeners.push(cb),
        sendMessage: (data) => {
          if (!allowSend) return false;
          clientPort.postMessage(JSON.stringify(data));
          return true;
        },
      });
      for (const l of hmrListeners) {
        l({ type: "turbopack-connected", browserToTerminal: true });
      }

      // First test failed send re-queue preservation:
      allowSend = false;
      console.log("queued-first");
      for (const cb of rafCallbacks.splice(0)) cb();

      allowSend = true;
      for (let i = 0; i < 40; i++) {
        console.log("界".repeat(9_000));
      }
      const hugeErr = new Error("界".repeat(400_000));
      winListeners.get("error")?.({ error: hugeErr, message: hugeErr.message });
      for (const cb of rafCallbacks.splice(0)) cb();

      await new Promise((r) => setTimeout(r, 40));
      expect(server.clientCount).toBe(1);
    } finally {
      console.log = origLog;
      errorSpy.mockRestore();
      clientPort.close();
      server.close();
    }
  });

  it("keeps PACK_SHARED_SHIM exports in sync with @utoo/pack-shared runtime exports", async () => {
    const packShared = await import("@utoo/pack-shared");
    const { PACK_SHARED_SHIM } = await import(
      "../../../e2e/utoo-web/pm-tar-fixture"
    );
    const dataUrl = `data:text/javascript;base64,${Buffer.from(PACK_SHARED_SHIM, "utf8").toString("base64")}`;
    const shimModule = await import(/* @vite-ignore */ dataUrl);

    for (const key of Object.keys(packShared)) {
      expect(shimModule).toHaveProperty(key);
    }
    expect(shimModule.HMR_ACTIONS_SENT_TO_BROWSER).toEqual(
      packShared.HMR_ACTIONS_SENT_TO_BROWSER,
    );

    // `handleIssues(issues, false)` must log rather than throw (matching `Project.ts` usage).
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      expect(() =>
        shimModule.handleIssues(
          [{ severity: "error", filePath: "a.ts", title: { type: "text", value: "boom" } }],
          false,
        ),
      ).not.toThrow();
      expect(errSpy).toHaveBeenCalledTimes(1);
    } finally {
      errSpy.mockRestore();
    }
  });
});
