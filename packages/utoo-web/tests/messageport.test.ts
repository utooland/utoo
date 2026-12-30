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
