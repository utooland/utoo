import { HMR_ACTIONS_SENT_TO_BROWSER } from "@utoo/pack-shared";
import { afterEach, describe, expect, it, vi } from "vitest";
import { HmrServer } from "../src/hmr/HmrServer";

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
      clientPort.postMessage(JSON.stringify(payload));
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
          { method: "log", args: ["ignored-info"] },
          { method: "warn", args: ["forwarded-warn"] },
          { method: "error", args: ["forwarded-error"] },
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
});
