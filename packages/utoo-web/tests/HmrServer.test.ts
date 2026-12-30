import {
  type BrowserLogMethod,
  type BrowserLogsMessage,
  type BrowserToTerminal,
  HMR_ACTIONS_SENT_TO_BROWSER,
} from "@utoo/pack-shared";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  HMR_CLIENT_MESSAGE_MAX_BYTES,
  HmrServer,
  isBrowserLogsMessage,
  parseHmrClientMessage,
} from "../src/hmr/HmrServer";

const openPorts: MessagePort[] = [];

function createMockIframe(initialConnected = true) {
  let clientPort!: MessagePort;
  const received: any[] = [];
  const state = { isConnected: initialConnected };
  const iframe = {
    get isConnected() {
      return state.isConnected;
    },
    contentWindow: {
      postMessage: (
        _msg: unknown,
        _origin: string,
        transfer?: Transferable[],
      ) => {
        clientPort = transfer![0] as MessagePort;
        openPorts.push(clientPort);
        clientPort.onmessage = (event) => {
          received.push(JSON.parse(String(event.data)));
        };
      },
    },
  } as unknown as HTMLIFrameElement;

  return {
    iframe,
    state,
    received,
    send: (payload: unknown) => {
      clientPort.postMessage(
        typeof payload === "string" ||
          payload instanceof ArrayBuffer ||
          ArrayBuffer.isView(payload)
          ? payload
          : JSON.stringify(payload),
      );
    },
  };
}

afterEach(() => {
  while (openPorts.length > 0) {
    openPorts.pop()?.close();
  }
});

describe("HmrServer", () => {
  it("withholds partial updates while blocking issues exist and flushes merged array on recovery", async () => {
    const subscribed: Array<{ path: string; version?: string }> = [];
    const server = new HmrServer({
      sessionId: 42,
      onSubscribe: (path, _client, version) => {
        subscribed.push({ path, version });
      },
    });

    const mock = createMockIframe();
    const client = server.connectIframe(mock.iframe)!;
    mock.send({
      type: "turbopack-subscribe",
      path: "entry.js",
      version: "base-v1",
    });

    await vi.waitFor(() => {
      expect(subscribed).toEqual([{ path: "entry.js", version: "base-v1" }]);
    });

    // 1. Emit partial update carrying a blocking syntax error (e.g. MODULE_UNPARSABLE stub).
    server.sendClientUpdate(client, "entry.js", {
      type: "partial",
      resource: { path: "entry.js" },
      instruction: { type: "ChunkListUpdate", merged: [{ broken: true }] },
      issues: [
        {
          severity: "error",
          stage: "parse",
          filePath: "[project]/src/App.tsx",
          title: "Syntax error",
        },
      ],
    });
    await client.ready;

    await vi.waitFor(() => {
      const messages = mock.received.filter(
        (m) => m.action === HMR_ACTIONS_SENT_TO_BROWSER.TURBOPACK_MESSAGE,
      );
      expect(messages).toHaveLength(1);
      expect(messages[0].data.type).toBe("issues");
      expect(messages[0].data.issues).toHaveLength(1);
    });

    // 2. Fix syntax error -> clean partial update arrives; both queued + recovery partials flush together.
    server.sendClientUpdate(client, "entry.js", {
      type: "partial",
      resource: { path: "entry.js" },
      instruction: { type: "ChunkListUpdate", merged: [{ fixed: true }] },
      issues: [],
    });

    await vi.waitFor(() => {
      const messages = mock.received.filter(
        (m) => m.action === HMR_ACTIONS_SENT_TO_BROWSER.TURBOPACK_MESSAGE,
      );
      expect(messages).toHaveLength(2);
      expect(Array.isArray(messages[1].data)).toBe(true);
      expect(messages[1].data).toHaveLength(2);
      expect(messages[1].data[0].type).toBe("partial");
      expect(messages[1].data[0].issues).toEqual([]);
      expect(messages[1].data[1].type).toBe("partial");
    });

    // 3. Warnings do not block partial updates.
    server.sendClientUpdate(client, "entry.js", {
      type: "partial",
      resource: { path: "entry.js" },
      instruction: { type: "ChunkListUpdate", merged: [{ warnOnly: true }] },
      issues: [
        {
          severity: "warning",
          stage: "analysis",
          filePath: "[project]/src/App.tsx",
          title: "Minor warning",
        },
      ],
    });

    await vi.waitFor(() => {
      const messages = mock.received.filter(
        (m) => m.action === HMR_ACTIONS_SENT_TO_BROWSER.TURBOPACK_MESSAGE,
      );
      expect(messages).toHaveLength(3);
      expect(messages[2].data.type).toBe("partial");
    });

    server.close();
  });

  it("closes previous connection on same-iframe reconnect, prunes detached iframes, and forwards browser logs", async () => {
    const unsubscribed: string[] = [];
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const server = new HmrServer({
      sessionId: 99,
      browserToTerminal: "warn",
      onUnsubscribe: (path, client) => {
        unsubscribed.push(`${client.id}:${path}`);
      },
    });

    try {
      const frame1 = createMockIframe();
      const firstClient = server.connectIframe(frame1.iframe)!;
      frame1.send({ type: "turbopack-subscribe", path: "app.js" });

      await vi.waitFor(() => {
        expect(server.getSubscribedPaths()).toEqual(["app.js"]);
      });

      // Reconnecting the exact same iframe element (e.g. after location.reload()) replaces the old client.
      const secondClient = server.connectIframe(frame1.iframe)!;
      expect(secondClient.id).not.toBe(firstClient.id);
      expect(server.clientCount).toBe(1);
      expect(unsubscribed).toEqual([`${firstClient.id}:app.js`]);
      await firstClient.ready;

      // Connected payload includes browserToTerminal configuration.
      await vi.waitFor(() => {
        const connected = frame1.received.find(
          (m) => m.action === HMR_ACTIONS_SENT_TO_BROWSER.TURBOPACK_CONNECTED,
        );
        expect(connected?.data?.browserToTerminal).toBe("warn");
      });

      frame1.send({
        event: "browser-logs",
        entries: [
          { kind: "console", method: "log", args: ["ignored-info"] },
          { kind: "console", method: "warn", args: ["forwarded-warn"] },
          { kind: "console", method: "error", args: ["forwarded-error"] },
        ],
      });

      await vi.waitFor(() => {
        expect(warnSpy).toHaveBeenCalledWith("[Browser] forwarded-warn");
        expect(errorSpy).toHaveBeenCalledWith("[Browser] forwarded-error");
      });

      // Detaching the iframe from DOM causes clientCount / broadcasts to prune it automatically.
      frame1.state.isConnected = false;
      expect(server.clientCount).toBe(0);
    } finally {
      server.close();
      errorSpy.mockRestore();
      warnSpy.mockRestore();
    }
  });

  it("keeps handshake sessionId stable within an HmrServer and isolates stale client restarts", async () => {
    const server1 = new HmrServer({
      onSubscribe: (path, client, version) => {
        if (version === "stale-version") {
          server1.sendClientUpdate(client, path, {
            type: "restart",
            resource: { path },
            issues: [],
          });
        } else {
          server1.sendClientUpdate(client, path, {
            type: "issues",
            resource: { path },
            issues: [],
          });
        }
      },
    });
    const server2 = new HmrServer();

    try {
      const staleFrame = createMockIframe();
      const healthyFrame = createMockIframe();
      const replacementFrame = createMockIframe();

      server1.connectIframe(staleFrame.iframe);
      server1.connectIframe(healthyFrame.iframe);
      server2.connectIframe(replacementFrame.iframe);

      await vi.waitFor(() => {
        expect(staleFrame.received.length).toBeGreaterThanOrEqual(2);
        expect(healthyFrame.received.length).toBeGreaterThanOrEqual(2);
        expect(replacementFrame.received.length).toBeGreaterThanOrEqual(2);
      });

      const sid1 = staleFrame.received.find(
        (m) => m.action === HMR_ACTIONS_SENT_TO_BROWSER.TURBOPACK_CONNECTED,
      )?.data?.sessionId;
      const sid2 = healthyFrame.received.find(
        (m) => m.action === HMR_ACTIONS_SENT_TO_BROWSER.TURBOPACK_CONNECTED,
      )?.data?.sessionId;
      const sidReplacement = replacementFrame.received.find(
        (m) => m.action === HMR_ACTIONS_SENT_TO_BROWSER.TURBOPACK_CONNECTED,
      )?.data?.sessionId;

      expect(typeof sid1).toBe("number");
      expect(sid2).toBe(sid1);
      expect(sidReplacement).not.toBe(sid1);

      staleFrame.received.length = 0;
      healthyFrame.received.length = 0;

      staleFrame.send({
        type: "turbopack-subscribe",
        path: "entry.js",
        version: "stale-version",
      });

      await vi.waitFor(() => {
        expect(staleFrame.received).toContainEqual({
          action: HMR_ACTIONS_SENT_TO_BROWSER.TURBOPACK_MESSAGE,
          data: expect.objectContaining({ type: "restart" }),
        });
      });
      // Healthy client receives no spurious restart or reload broadcast.
      expect(healthyFrame.received).toEqual([]);
    } finally {
      server1.close();
      server2.close();
    }
  });
});

const ALL_LOG_METHODS = [
  "assert",
  "debug",
  "dir",
  "dirxml",
  "error",
  "group",
  "groupCollapsed",
  "groupEnd",
  "info",
  "log",
  "table",
  "trace",
  "warn",
] as const satisfies readonly BrowserLogMethod[];

function makeBoundaryMessage(extraBytes = 0): string {
  const prefix = '{"event":"client-success","padding":"';
  const suffix = '"}';
  const encoder = new TextEncoder();
  const available =
    HMR_CLIENT_MESSAGE_MAX_BYTES -
    encoder.encode(prefix).byteLength -
    encoder.encode(suffix).byteLength +
    extraBytes;
  return `${prefix}${"界".repeat(Math.floor(available / 3))}${"x".repeat(available % 3)}${suffix}`;
}

describe("HmrServer browser logs and client message boundaries", () => {
  it("validates browser-logs methods, entry count, argument count, and stack types", () => {
    const entries = ALL_LOG_METHODS.map((method) => ({
      args: [],
      kind: "console" as const,
      method,
    }));
    expect(isBrowserLogsMessage({ event: "browser-logs", entries })).toBe(true);
    expect(
      isBrowserLogsMessage({
        event: "browser-logs",
        entries: Array.from({ length: 1_000 }, () => entries[0]),
      }),
    ).toBe(true);
    expect(
      isBrowserLogsMessage({
        event: "browser-logs",
        entries: Array.from({ length: 1_001 }, () => entries[0]),
      }),
    ).toBe(false);

    const baseEntry = {
      args: Array.from({ length: 100 }, () => "arg"),
      kind: "uncaught-error" as const,
      method: "error" as const,
      stack: "Error: boom",
    };
    expect(
      isBrowserLogsMessage({ event: "browser-logs", entries: [baseEntry] }),
    ).toBe(true);
    expect(
      isBrowserLogsMessage({
        event: "browser-logs",
        entries: [{ ...baseEntry, args: [...baseEntry.args, "overflow"] }],
      }),
    ).toBe(false);
    expect(
      isBrowserLogsMessage({
        event: "browser-logs",
        entries: [{ ...baseEntry, stack: null }],
      }),
    ).toBe(false);
  });

  it("filters browserToTerminal levels across false, error, warn, and true", async () => {
    const spies = new Map(
      ALL_LOG_METHODS.map((method) => [
        method,
        vi.spyOn(console, method).mockImplementation((() => {}) as never),
      ]),
    );
    const payload: BrowserLogsMessage = {
      event: "browser-logs",
      entries: ALL_LOG_METHODS.map((method) => ({
        args: [method],
        kind: "console",
        method,
      })),
    };

    try {
      const runForLevel = async (level: BrowserToTerminal) => {
        for (const spy of spies.values()) {
          spy.mockClear();
        }
        const server = new HmrServer({ browserToTerminal: level });
        const frame = createMockIframe();
        server.connectIframe(frame.iframe);
        frame.send(payload);
        // Send a follow-up subscribe so we deterministically know the message queue drained.
        let drained = false;
        const probeServer = new HmrServer({
          browserToTerminal: level,
          onSubscribe: () => {
            drained = true;
          },
        });
        server.close();

        const probeFrame = createMockIframe();
        probeServer.connectIframe(probeFrame.iframe);
        probeFrame.send(payload);
        probeFrame.send({ type: "turbopack-subscribe", path: "probe.js" });
        await vi.waitFor(() => expect(drained).toBe(true));
        probeServer.close();

        return Object.fromEntries(
          ALL_LOG_METHODS.map((m) => [m, spies.get(m)?.mock.calls.length ?? 0]),
        );
      };

      const calledMethods = (counts: Record<string, number>) =>
        Object.entries(counts)
          .filter(([, count]) => count > 0)
          .map(([method]) => method);

      expect(calledMethods(await runForLevel(false))).toEqual([]);
      expect(calledMethods(await runForLevel("error"))).toEqual([
        "assert",
        "error",
      ]);
      expect(calledMethods(await runForLevel("warn"))).toEqual([
        "assert",
        "error",
        "warn",
      ]);
      expect(await runForLevel(true)).toEqual({
        assert: 1,
        debug: 1,
        dir: 1,
        dirxml: 1,
        error: 1,
        group: 1,
        groupCollapsed: 1,
        groupEnd: 1,
        info: 1,
        log: 2,
        table: 1,
        trace: 0,
        warn: 1,
      });
    } finally {
      for (const spy of spies.values()) {
        spy.mockRestore();
      }
    }
  });

  it("enforces UTF-8 1 MB message size limit, normalizes binary views, and ignores malformed JSON without closing", async () => {
    const encoder = new TextEncoder();
    const exact = makeBoundaryMessage(0);
    expect(encoder.encode(exact).byteLength).toBe(HMR_CLIENT_MESSAGE_MAX_BYTES);
    expect(parseHmrClientMessage(exact).status).toBe("ok");

    const oversized = makeBoundaryMessage(1);
    expect(encoder.encode(oversized).byteLength).toBe(
      HMR_CLIENT_MESSAGE_MAX_BYTES + 1,
    );
    expect(parseHmrClientMessage(oversized)).toEqual({ status: "too-large" });

    const binaryBytes = encoder.encode(
      JSON.stringify({ event: "client-success" }),
    );
    expect(parseHmrClientMessage(binaryBytes)).toEqual({
      status: "ok",
      value: { event: "client-success" },
    });
    expect(
      parseHmrClientMessage(
        binaryBytes.buffer.slice(
          binaryBytes.byteOffset,
          binaryBytes.byteOffset + binaryBytes.byteLength,
        ),
      ),
    ).toEqual({
      status: "ok",
      value: { event: "client-success" },
    });

    const subscribed: string[] = [];
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const server = new HmrServer({
      onSubscribe: (path) => {
        subscribed.push(path);
      },
    });

    try {
      const frame = createMockIframe();
      server.connectIframe(frame.iframe);
      expect(server.clientCount).toBe(1);

      // Malformed JSON and non-object JSON must be ignored without closing the client.
      frame.send("{");
      frame.send("[1,2,3]");
      frame.send({
        event: "client-full-reload",
        hadRuntimeError: true,
        dependencyChain: ["[project]/src/Widget.tsx [client] (ecmascript)"],
      });
      frame.send(
        encoder.encode(
          JSON.stringify({ type: "turbopack-subscribe", path: "ok.js" }),
        ),
      );

      await vi.waitFor(() => {
        expect(subscribed).toEqual(["ok.js"]);
      });
      expect(server.clientCount).toBe(1);
      expect(warnSpy).toHaveBeenCalledWith(
        "[HmrServer] Fast Refresh had to perform a full reload when ./src/Widget.tsx changed.",
      );

      // Oversized (> 1 MB) payload immediately closes the offending client connection.
      frame.send(oversized);
      await vi.waitFor(() => {
        expect(server.clientCount).toBe(0);
      });
    } finally {
      server.close();
      warnSpy.mockRestore();
    }
  });
});
