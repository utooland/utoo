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

  it("drops queued partial and restart updates on unsubscribe or replacement while preserving unrelated active subscriptions", async () => {
    for (const staleKind of ["partial", "restart"] as const) {
      const server = new HmrServer();
      const { clientPort, client } = server.createConnection();
      const received: any[] = [];
      clientPort.onmessage = (event) => {
        received.push(JSON.parse(String(event.data)));
      };

      try {
        await vi.waitFor(() => expect(received.length).toBeGreaterThanOrEqual(2));
        received.length = 0;

        clientPort.postMessage(
          JSON.stringify({
            type: "turbopack-subscribe",
            path: "entry.js",
            version: "v1",
          }),
        );
        clientPort.postMessage(
          JSON.stringify({
            type: "turbopack-subscribe",
            path: "other.js",
            version: "v1",
          }),
        );
        await vi.waitFor(() => {
          expect(server.getSubscribedPaths().sort()).toEqual([
            "entry.js",
            "other.js",
          ]);
        });

        // Queue a healthy update on `other.js` behind a blocking error + code update on `entry.js@v1`.
        server.sendClientUpdate(
          client,
          "entry.js",
          staleKind === "partial"
            ? ({
                type: "partial",
                resource: { path: "entry.js" },
                instruction: {
                  type: "ChunkListUpdate",
                  merged: [{ code: "STALE_V1_ENTRY" }],
                },
                issues: [{ severity: "error", title: "v1 syntax error" }],
              } as any)
            : ({
                type: "restart",
                resource: { path: "entry.js" },
                issues: [{ severity: "error", title: "v1 syntax error" }],
              } as any),
        );
        server.sendClientUpdate(client, "other.js", {
          type: "partial",
          resource: { path: "other.js" },
          instruction: {
            type: "ChunkListUpdate",
            merged: [{ code: "HEALTHY_OTHER_UPDATE" }],
          },
          issues: [],
        } as any);

        await vi.waitFor(() => expect(received).toHaveLength(2));
        expect(received.every((m) => m.data.type === "issues")).toBe(true);

        // Replace `entry.js@v1` with `entry.js@v2` (via unsubscribe -> subscribe),
        // then send only a healthy empty-issues baseline for `entry.js@v2`.
        clientPort.postMessage(
          JSON.stringify({ type: "turbopack-unsubscribe", path: "entry.js" }),
        );
        // Note: unsubscribing `entry.js` removes the last blocking path and immediately
        // flushes `other.js`'s healthy partial update!
        await vi.waitFor(() => expect(received).toHaveLength(3));
        expect(received[2].data).toMatchObject({
          type: "partial",
          resource: { path: "other.js" },
        });

        received.length = 0;
        clientPort.postMessage(
          JSON.stringify({
            type: "turbopack-subscribe",
            path: "entry.js",
            version: "v2",
          }),
        );
        await new Promise((r) => setTimeout(r, 15));

        server.sendClientUpdate(client, "entry.js", {
          type: "issues",
          resource: { path: "entry.js" },
          issues: [],
        } as any);
        await vi.waitFor(() => expect(received).toHaveLength(1));

        // Healthy v2 baseline must deliver ONLY empty issues — no stale v1 partial or restart!
        expect(received).toEqual([
          {
            action: "turbopack-message",
            data: {
              type: "issues",
              resource: { path: "entry.js" },
              issues: [],
            },
          },
        ]);
      } finally {
        clientPort.close();
        server.close();
      }
    }
  });

  it("preserves unrelated queued updates across same-path version replacement and non-blocking notFound", async () => {
    const server = new HmrServer();
    const subscribedTokens: Array<{ path: string; version?: string; id?: number }> = [];
    const serverWithTokens = new HmrServer({
      onSubscribe: (path, _client, version, subscriptionId) => {
        subscribedTokens.push({ path, version, id: subscriptionId });
      },
    });
    server.close();

    const { clientPort, client } = serverWithTokens.createConnection();
    const received: any[] = [];
    clientPort.onmessage = (event) => {
      received.push(JSON.parse(String(event.data)));
    };

    try {
      await vi.waitFor(() => expect(received.length).toBeGreaterThanOrEqual(2));
      received.length = 0;

      clientPort.postMessage(
        JSON.stringify({ type: "turbopack-subscribe", path: "lazy.js", version: "v1" }),
      );
      clientPort.postMessage(
        JSON.stringify({ type: "turbopack-subscribe", path: "main.js", version: "v1" }),
      );
      await vi.waitFor(() => expect(subscribedTokens).toHaveLength(2));
      const oldLazyToken = subscribedTokens[0]!.id!;

      // `lazy.js@v1` has a blocking error and queued partial; `main.js@v1` queues a healthy partial.
      serverWithTokens.sendClientUpdate(
        client,
        "lazy.js",
        {
          type: "partial",
          resource: { path: "lazy.js" },
          instruction: { type: "ChunkListUpdate", merged: [{ code: "STALE_LAZY_V1" }] },
          issues: [{ severity: "error", title: "lazy err" }],
        } as any,
        oldLazyToken,
      );
      serverWithTokens.sendClientUpdate(client, "main.js", {
        type: "partial",
        resource: { path: "main.js" },
        instruction: { type: "ChunkListUpdate", merged: [{ code: "HEALTHY_MAIN_V2" }] },
        issues: [],
      } as any);
      await vi.waitFor(() => expect(received).toHaveLength(2));
      expect(received.every((m) => m.data.type === "issues")).toBe(true);
      received.length = 0;

      // Replace `lazy.js` directly with `v2` (without separate unsubscribe):
      // `main.js` must NOT flush during replacement before `v2` baseline arrives,
      // and a late callback carrying `oldLazyToken` must be ignored.
      clientPort.postMessage(
        JSON.stringify({ type: "turbopack-subscribe", path: "lazy.js", version: "v2" }),
      );
      await vi.waitFor(() => expect(subscribedTokens).toHaveLength(3));
      expect(received).toEqual([]);

      serverWithTokens.sendClientUpdate(
        client,
        "lazy.js",
        {
          type: "restart",
          resource: { path: "lazy.js" },
          issues: [],
        } as any,
        oldLazyToken,
      );
      expect(received).toEqual([]);

      // Now `lazy.js@v2` emits a non-blocking `notFound` (dynamic import removed):
      // both `main.js`'s queued healthy partial AND `lazy.js`'s `notFound` must flush,
      // without `STALE_LAZY_V1`!
      const newLazyToken = subscribedTokens[2]!.id!;
      serverWithTokens.sendClientUpdate(
        client,
        "lazy.js",
        {
          type: "notFound",
          resource: { path: "lazy.js" },
          issues: [],
        } as any,
        newLazyToken,
      );
      await vi.waitFor(() => expect(received).toHaveLength(1));
      expect(received[0].data).toEqual([
        {
          type: "partial",
          resource: { path: "main.js" },
          instruction: {
            type: "ChunkListUpdate",
            merged: [{ code: "HEALTHY_MAIN_V2" }],
          },
          issues: [],
        },
        {
          type: "notFound",
          resource: { path: "lazy.js" },
          issues: [],
        },
      ]);
    } finally {
      clientPort.close();
      serverWithTokens.close();
    }
  });

  it("rolls back failed sync and async onSubscribe calls so same-version retries succeed and settle ready", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const onUnsubscribe = vi.fn();
    let callCount = 0;

    const server = new HmrServer({
      onSubscribe: (path, client, version, subscriptionId) => {
        callCount += 1;
        if (callCount === 1) {
          throw new Error("sync subscribe failure");
        }
        if (callCount === 2) {
          return Promise.reject(new Error("async subscribe failure"));
        }
        server.sendClientUpdate(
          client,
          path,
          {
            type: "issues",
            resource: { path },
            issues: version ? [] : [],
          } as any,
          subscriptionId,
        );
      },
      onUnsubscribe,
    });

    const { clientPort, client } = server.createConnection();
    let readySettled = false;
    void client.ready?.then(() => {
      readySettled = true;
    });

    try {
      // Attempt 1: synchronous throw in onSubscribe -> caught & rolled back; ready stays pending.
      clientPort.postMessage({
        type: "turbopack-subscribe",
        path: "entry.js",
        version: "v1",
      });
      await vi.waitFor(() => expect(callCount).toBe(1));
      expect(server.getSubscribedPaths()).toEqual([]);
      expect(readySettled).toBe(false);
      expect(onUnsubscribe).not.toHaveBeenCalled();

      // Attempt 2: same version retry triggers async rejection -> rolled back; ready stays pending.
      clientPort.postMessage({
        type: "turbopack-subscribe",
        path: "entry.js",
        version: "v1",
      });
      await vi.waitFor(() => expect(callCount).toBe(2));
      await vi.waitFor(() => expect(server.getSubscribedPaths()).toEqual([]));
      expect(readySettled).toBe(false);
      expect(onUnsubscribe).not.toHaveBeenCalled();

      // Attempt 3: same version retry succeeds (using null-prototype structured object!) and settles ready.
      const nullProtoMsg = Object.assign(Object.create(null), {
        type: "turbopack-subscribe",
        path: "entry.js",
        version: "v1",
      });
      clientPort.postMessage(nullProtoMsg);
      await vi.waitFor(() => expect(callCount).toBe(3));
      await client.ready;
      expect(readySettled).toBe(true);
      expect(server.getSubscribedPaths()).toEqual(["entry.js"]);
    } finally {
      clientPort.close();
      server.close();
      errorSpy.mockRestore();
    }
  });

  it("accepts structured plain objects on MessagePort while enforcing 1 MB limit and ignoring non-plain objects", async () => {
    const subscribed: Array<{ path: string; version?: string }> = [];
    const server = new HmrServer({
      onSubscribe: (path, _client, version) => {
        subscribed.push({ path, version });
      },
    });
    const { clientPort } = server.createConnection();

    try {
      // Non-plain objects (Date, Array) are ignored without closing connection.
      clientPort.postMessage(new Date());
      clientPort.postMessage(["not-an-object"]);
      clientPort.postMessage({
        type: "turbopack-subscribe",
        path: "structured.js",
        version: "v42",
      });

      await vi.waitFor(() => {
        expect(subscribed).toEqual([{ path: "structured.js", version: "v42" }]);
      });
      expect(server.clientCount).toBe(1);

      // Oversized structured object (> 1 MB) closes the connection.
      clientPort.postMessage({
        type: "turbopack-subscribe",
        path: "x".repeat(1_050_000),
      });
      await vi.waitFor(() => {
        expect(server.clientCount).toBe(0);
      });
    } finally {
      clientPort.close();
      server.close();
    }
  });
});
