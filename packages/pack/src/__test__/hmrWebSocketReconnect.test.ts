import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

class FakeWebSocket {
  static instances: FakeWebSocket[] = [];

  readonly OPEN = 1;
  readyState = 0;
  onopen: (() => void) | null = null;
  onerror: ((event: { target: FakeWebSocket }) => void) | null = null;
  onclose: ((event: { target: FakeWebSocket }) => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;

  constructor(readonly url: string) {
    FakeWebSocket.instances.push(this);
  }

  open(sessionId?: number) {
    this.readyState = this.OPEN;
    this.onopen?.();
    if (sessionId !== undefined) {
      this.onmessage?.({
        data: JSON.stringify({
          action: "turbopack-connected",
          data: { sessionId },
        }),
      });
    }
  }

  close() {
    this.readyState = 3;
    this.onclose?.({ target: this });
  }
}

async function connectHmr() {
  const { connectHMR } = await import(
    "../../../../crates/pack-core/js/src/hmr/websocket"
  );
  connectHMR({ path: "/turbopack-hmr" });
  return FakeWebSocket.instances[0];
}

describe("HMR WebSocket reconnect", () => {
  const reload = vi.fn();

  beforeEach(() => {
    vi.useFakeTimers();
    vi.resetModules();
    FakeWebSocket.instances = [];
    reload.mockClear();
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.stubGlobal("WebSocket", FakeWebSocket);
    vi.stubGlobal("location", {
      hostname: "localhost",
      port: "3000",
      protocol: "http:",
    });
    vi.stubGlobal("window", {
      console: { log: vi.fn(), warn: vi.fn() },
      location: { reload },
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("does not retry a socket that never connected", async () => {
    const socket = await connectHmr();
    socket.onerror?.({ target: socket });
    await vi.advanceTimersByTimeAsync(60_000);

    expect(FakeWebSocket.instances).toHaveLength(1);
  });

  it("does not retry a socket that opened without an HMR handshake", async () => {
    const socket = await connectHmr();
    socket.open();
    socket.close();
    await vi.advanceTimersByTimeAsync(60_000);

    expect(FakeWebSocket.instances).toHaveLength(1);
  });

  it("reconnects to the same session without reloading, then reloads for a new session", async () => {
    const socket = await connectHmr();
    socket.open(1);
    socket.close();
    await vi.advanceTimersByTimeAsync(999);
    expect(FakeWebSocket.instances).toHaveLength(1);

    await vi.advanceTimersByTimeAsync(1);
    expect(FakeWebSocket.instances).toHaveLength(2);
    const sameSession = FakeWebSocket.instances[1];
    expect(sameSession.url).toBe("ws://localhost:3000/turbopack-hmr");
    sameSession.open(1);
    expect(reload).not.toHaveBeenCalled();

    sameSession.close();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(FakeWebSocket.instances).toHaveLength(3);
    const newSession = FakeWebSocket.instances[2];
    newSession.open(2);
    expect(reload).toHaveBeenCalledOnce();

    newSession.close();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(FakeWebSocket.instances).toHaveLength(3);
  });

  it("stops retrying when the new sockets open without completing the HMR handshake", async () => {
    const socket = await connectHmr();
    socket.open(1);
    socket.close();

    for (const delay of [1_000, 2_000, 5_000, 10_000, 30_000]) {
      await vi.advanceTimersByTimeAsync(delay);
      const retry = FakeWebSocket.instances.at(-1);
      retry?.open();
      retry?.close();
    }

    await vi.advanceTimersByTimeAsync(60_000);
    expect(FakeWebSocket.instances).toHaveLength(6);
  });
});
