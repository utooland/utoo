import * as comlink from "comlink";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ForkedProject } from "../src/project/ForkedProject";
import type { BuildOutput, RemoteDevArgs } from "../src/types";

const portsToClose: MessagePort[] = [];

function createForkedPair(endpoint: Record<string, unknown>) {
  const { port1, port2 } = new MessageChannel();
  portsToClose.push(port1, port2);
  comlink.expose(endpoint, port2);
  return new ForkedProject(port1);
}

afterEach(() => {
  while (portsToClose.length > 0) {
    portsToClose.pop()?.close();
  }
});

describe("ForkedProject.readdir", () => {
  it("restores recursive dirents after the worker transfer", async () => {
    const readdir = vi.fn(async () => [
      { name: "nested", parentPath: "src", type: "directory" },
      { name: "view.js", parentPath: "src/nested", type: "file" },
    ]);
    const forked = createForkedPair({ readdir });
    const [directory, file] = await forked.readdir("src", { recursive: true });

    expect(readdir).toHaveBeenCalledWith("src", { recursive: true });
    expect(directory.isDirectory()).toBe(true);
    expect(file.isFile()).toBe(true);
    expect(file.name).toBe("view.js");
    expect(file.parentPath).toBe("src/nested");
  });
});

describe("ForkedProject", () => {
  it("forwards build options including nested cache and deprecated flat flags", async () => {
    const buildOutput: BuildOutput = { issues: [] };
    const build = vi.fn(async () => buildOutput);
    const forked = createForkedPair({ build });

    const options = {
      config: { mode: "production" as const } as any,
      cleanup: true,
      cache: {
        enabled: true,
        ignore: true,
        maxRawBytes: 192 * 1024 * 1024,
        maxCompressedBytes: 96 * 1024 * 1024,
      },
      persistentCaching: false,
    };
    const result = await forked.build(options);

    expect(result).toEqual(buildOutput);
    expect(build).toHaveBeenCalledTimes(1);
    expect(build).toHaveBeenCalledWith(options);
  });

  it("forwards all 8 positional dev arguments and proxies onUpdate and cache.onSave", async () => {
    const dev = vi.fn(async (...args: RemoteDevArgs) => {
      await args[1]?.({ issues: [] });
      await args[7]?.({
        saveStatus: "budget-exceeded",
        attemptedRawBytes: 256,
        budgetLimitBytes: 128,
        saveReason: "snapshot raw size (256 bytes) exceeds limit (128 bytes)",
      });
      return { sessionId: 7 };
    });
    const forked = createForkedPair({ dev, stopDev: async () => {} });

    const receivedUpdates: BuildOutput[] = [];
    const receivedSaves: unknown[] = [];
    const onUpdate = vi.fn((result: BuildOutput) => {
      receivedUpdates.push(result);
    });
    const onSave = vi.fn((event: unknown) => {
      receivedSaves.push(event);
    });
    const config = { mode: "development" as const } as any;
    const watchOptions = { ignored: [".tmp-watch"] };

    const session = await forked.dev({
      config,
      onUpdate,
      watchOptions,
      cache: {
        enabled: true,
        ignore: true,
        maxRawBytes: 200 * 1024 * 1024,
        maxCompressedBytes: 100 * 1024 * 1024,
        onSave,
      },
      // Deprecated flat flags must be overridden by `cache.*`.
      persistentCaching: false,
      ignorePersistentCache: false,
      persistentCacheMaxRawBytes: 1,
      persistentCacheMaxCompressedBytes: 1,
    });

    const capturedArgs = dev.mock.calls[0];
    expect(capturedArgs).toHaveLength(8);
    expect(capturedArgs?.[0]).toEqual(config);
    expect(typeof capturedArgs?.[1]).toBe("function");
    expect(capturedArgs?.[2]).toEqual(watchOptions);
    expect(capturedArgs?.[3]).toBe(true);
    expect(capturedArgs?.[4]).toBe(true);
    expect(capturedArgs?.[5]).toBe(200 * 1024 * 1024);
    expect(capturedArgs?.[6]).toBe(100 * 1024 * 1024);
    expect(typeof capturedArgs?.[7]).toBe("function");
    expect(receivedUpdates).toEqual([{ issues: [] }]);
    expect(receivedSaves).toEqual([
      {
        saveStatus: "budget-exceeded",
        attemptedRawBytes: 256,
        budgetLimitBytes: 128,
        saveReason: "snapshot raw size (256 bytes) exceeds limit (128 bytes)",
      },
    ]);
    await session.close();
  });

  it("propagates rejected dev callbacks through Comlink and ignores late calls after close", async () => {
    const dev = vi.fn(async (..._args: RemoteDevArgs) => ({ sessionId: 1 }));
    const hmrSubscribe = vi.fn(
      async (_id: string, _callback: (update: unknown) => void) => 1,
    );
    const forked = createForkedPair({
      dev,
      stopDev: async () => {},
      hmrSubscribe,
      hmrUnsubscribe: async () => true,
    });
    const session = await forked.dev({
      async onUpdate() {
        throw new Error("async update failed");
      },
      cache: {
        enabled: true,
        async onSave() {
          throw new Error("async save failed");
        },
      },
    });
    await session.hmrSubscribe("entry.js", async () => {
      throw new Error("async HMR failed");
    });

    const args = dev.mock.calls[0];
    const update = () => args[1]!({ issues: [] });
    const save = () => args[7]!({ saveStatus: "written" });
    const hmr = () => hmrSubscribe.mock.calls[0][1]({ type: "issues" });
    await Promise.all([
      expect(update()).rejects.toThrow("async update failed"),
      expect(save()).rejects.toThrow("async save failed"),
      expect(hmr()).rejects.toThrow("async HMR failed"),
    ]);

    await session.close();
    await expect(update()).resolves.toBeUndefined();
    await expect(save()).resolves.toBeUndefined();
    await expect(hmr()).resolves.toBeUndefined();
  });

  it("strips non-cloneable cache.onSave when sharing DevPersistentCacheOptions with build()", async () => {
    const buildOutput: BuildOutput = { issues: [] };
    const build = vi.fn(async () => buildOutput);
    const forked = createForkedPair({ build });

    const sharedCache = {
      enabled: true,
      maxRawBytes: 64 * 1024 * 1024,
      onSave: vi.fn(),
    };
    const result = await forked.build({
      config: { mode: "production" as const } as any,
      cache: sharedCache,
    });

    expect(result).toEqual(buildOutput);
    expect(build).toHaveBeenCalledTimes(1);
    expect(build).toHaveBeenCalledWith({
      config: { mode: "production" },
      cache: {
        enabled: true,
        maxRawBytes: 64 * 1024 * 1024,
      },
    });
  });

  it("always installs an internal onUpdate bridge for BUILT status and forwards explicit persistentCaching: false in dev()", async () => {
    let capturedArgs: unknown[] | undefined;
    let resolveCalled!: () => void;
    const called = new Promise<void>((resolve) => {
      resolveCalled = resolve;
    });
    const dev = vi.fn(async (...args: unknown[]) => {
      capturedArgs = args;
      resolveCalled();
      return { sessionId: 8 };
    });
    const stopDev = vi.fn(async () => {});
    const forked = createForkedPair({ dev, stopDev });

    const sessionPromise = forked.dev({ persistentCaching: false });
    await called;

    expect(capturedArgs).toHaveLength(8);
    expect(capturedArgs?.[0]).toBeUndefined();
    expect(typeof capturedArgs?.[1]).toBe("function");
    expect(capturedArgs?.[2]).toBeUndefined();
    expect(capturedArgs?.[3]).toBe(false);
    expect(capturedArgs?.[4]).toBeUndefined();
    expect(capturedArgs?.[5]).toBeUndefined();
    expect(capturedArgs?.[6]).toBeUndefined();
    expect(capturedArgs?.[7]).toBeUndefined();

    const session = await sessionPromise;
    let clientPort!: MessagePort;
    const received: any[] = [];
    const iframe = {
      isConnected: true,
      contentWindow: {
        postMessage: (
          _msg: unknown,
          _origin: string,
          transfer?: Transferable[],
        ) => {
          clientPort = transfer![0] as MessagePort;
          portsToClose.push(clientPort);
          clientPort.onmessage = (e) => {
            received.push(JSON.parse(String(e.data)));
          };
        },
      },
    } as unknown as HTMLIFrameElement;

    session.connectHmrIframe(iframe);
    await vi.waitFor(() =>
      expect(received.some((m) => m.action === "sync")).toBe(true),
    );

    // Simulate valid edit (0 errors) -> syntax error (1 error) -> repair (0 errors) without user `onUpdate`.
    const bridge = capturedArgs?.[1] as (result: BuildOutput) => Promise<void>;
    await bridge({ issues: [] });
    await bridge({
      issues: [
        {
          severity: "error",
          filePath: "src/app.ts",
          title: { type: "text", value: "Unexpected token" },
        } as any,
      ],
    });
    await bridge({ issues: [] });

    await vi.waitFor(() => {
      const built = received.filter((m) => m.action === "built");
      expect(built.map((m) => m.errors.length)).toEqual([0, 1, 0]);
    });

    await session.close();
  });

  it("forwards install options including omit", async () => {
    const install = vi.fn(async () => undefined);
    const forked = createForkedPair({ install });

    await forked.install("{}", { maxConcurrentDownloads: 4, omit: ["dev"] });
    expect(install).toHaveBeenCalledWith("{}", {
      maxConcurrentDownloads: 4,
      omit: ["dev"],
    });

    await forked.install("{}", { omit: ["dev", "optional"] });
    expect(install).toHaveBeenLastCalledWith("{}", {
      maxConcurrentDownloads: undefined,
      omit: ["dev", "optional"],
    });

    await forked.install("{}");
    expect(install).toHaveBeenLastCalledWith("{}", {
      maxConcurrentDownloads: undefined,
      omit: undefined,
    });
  });

  it("returns a DevSession that wires HMR version subscriptions and stopDev", async () => {
    const dev = vi.fn(async () => ({ sessionId: 19 }));
    const stopDev = vi.fn(async () => {});
    const hmrSubscribe = vi.fn(
      async (
        _identifier: string,
        callback: (update: unknown) => void,
        _expectedVersion?: string,
      ) => {
        await callback({
          type: "partial",
          resource: { path: "app.js" },
          instruction: { type: "ChunkListUpdate" },
          issues: [],
        });
        return 301;
      },
    );
    const hmrUnsubscribe = vi.fn(async () => true);

    const forked = createForkedPair({
      dev,
      stopDev,
      hmrSubscribe,
      hmrUnsubscribe,
    });

    const session = await forked.dev();
    expect(session.closed).toBe(false);

    let clientPort!: MessagePort;
    const received: any[] = [];
    const iframe = {
      isConnected: true,
      contentWindow: {
        postMessage: (
          _msg: unknown,
          _origin: string,
          transfer?: Transferable[],
        ) => {
          clientPort = transfer![0] as MessagePort;
          portsToClose.push(clientPort);
          clientPort.onmessage = (e) => {
            received.push(JSON.parse(String(e.data)));
          };
        },
      },
    } as unknown as HTMLIFrameElement;

    const client = session.connectHmrIframe(iframe)!;
    clientPort.postMessage(
      JSON.stringify({
        type: "turbopack-subscribe",
        path: "app.js",
        version: "ver-0",
      }),
    );

    await client.ready;
    await vi.waitFor(() => {
      expect(hmrSubscribe).toHaveBeenCalledTimes(1);
      expect(
        received.some((m) => m.action === "turbopack-message"),
      ).toBe(true);
    });
    expect(hmrSubscribe.mock.calls[0]?.[0]).toBe("app.js");
    expect(hmrSubscribe.mock.calls[0]?.[2]).toBe("ver-0");

    await session.close();
    expect(session.closed).toBe(true);
    expect(stopDev).toHaveBeenCalledWith(19);
    await vi.waitFor(() => {
      expect(hmrUnsubscribe).toHaveBeenCalledWith(301);
    });
  });

  it("retires the previous DevSession, closes its ports, and serializes replacement dev() startup", async () => {
    let nextSessionId = 0;
    const activeListeners = new Map<number, (update: unknown) => void>();
    let nextSubId = 100;
    let inFlightDevs = 0;
    let maxConcurrentDevs = 0;

    const dev = vi.fn(async () => {
      inFlightDevs += 1;
      maxConcurrentDevs = Math.max(maxConcurrentDevs, inFlightDevs);
      await new Promise((r) => setTimeout(r, 20));
      inFlightDevs -= 1;
      return { sessionId: ++nextSessionId };
    });
    const stopDev = vi.fn(async () => {
      await new Promise((r) => setTimeout(r, 10));
    });
    const hmrSubscribe = vi.fn(
      async (_id: string, cb: (update: unknown) => void) => {
        const subId = ++nextSubId;
        activeListeners.set(subId, cb);
        return subId;
      },
    );
    const hmrUnsubscribe = vi.fn(async (subId: number) => {
      activeListeners.delete(subId);
      return true;
    });

    const forked = createForkedPair({
      dev,
      stopDev,
      hmrSubscribe,
      hmrUnsubscribe,
    });

    const makeFrame = () => {
      let port!: MessagePort;
      const received: any[] = [];
      const iframe = {
        isConnected: true,
        contentWindow: {
          postMessage: (
            _msg: unknown,
            _origin: string,
            transfer?: Transferable[],
          ) => {
            port = transfer![0] as MessagePort;
            portsToClose.push(port);
            port.onmessage = (e) => received.push(JSON.parse(String(e.data)));
          },
        },
      } as unknown as HTMLIFrameElement;
      return { iframe, getPort: () => port, received };
    };

    const session1 = await forked.dev();
    const frame1 = makeFrame();
    session1.connectHmrIframe(frame1.iframe);
    frame1.getPort().postMessage(
      JSON.stringify({ type: "turbopack-subscribe", path: "entry.js", version: "v1" }),
    );
    await vi.waitFor(() => expect(hmrSubscribe).toHaveBeenCalledTimes(1));

    // Starting a second session immediately marks session1 closed and retires its server/ports.
    const session2Promise = forked.dev();
    expect(session1.closed).toBe(true);
    expect(session1.connectHmrIframe(makeFrame().iframe)).toBeNull();
    await expect(
      session1.hmrSubscribe("entry.js", () => {}),
    ).rejects.toThrow("DevSession is closed");

    const session2 = await session2Promise;
    expect(session2.closed).toBe(false);
    expect(stopDev).toHaveBeenCalledWith(1);
    expect(maxConcurrentDevs).toBe(1);

    // Late attempts to subscribe through frame1's retired port must not register on session2,
    // and updates emitted in session2 must never reach frame1.
    frame1.received.length = 0;
    frame1.getPort().postMessage(
      JSON.stringify({ type: "turbopack-subscribe", path: "late.js", version: "v2" }),
    );
    await new Promise((r) => setTimeout(r, 25));
    expect(hmrSubscribe).toHaveBeenCalledTimes(1);

    const frame2 = makeFrame();
    session2.connectHmrIframe(frame2.iframe);
    frame2.getPort().postMessage(
      JSON.stringify({ type: "turbopack-subscribe", path: "entry.js", version: "v2" }),
    );
    await vi.waitFor(() => expect(hmrSubscribe).toHaveBeenCalledTimes(2));

    for (const cb of activeListeners.values()) {
      await cb({
        type: "partial",
        resource: { path: "entry.js" },
        instruction: { type: "ChunkListUpdate" },
        issues: [],
      });
    }
    await vi.waitFor(() =>
      expect(
        frame2.received.some((m) => m.action === "turbopack-message"),
      ).toBe(true),
    );
    expect(frame1.received).toEqual([]);

    // Concurrent calls `forked.dev()` + `forked.dev()` also serialize cleanly without overlapping dev().
    const [concurrent1, concurrent2] = await Promise.allSettled([
      forked.dev(),
      forked.dev(),
    ]);
    expect(concurrent1.status).toBe("rejected");
    expect(concurrent2.status).toBe("fulfilled");
    expect(maxConcurrentDevs).toBe(1);
    if (concurrent2.status === "fulfilled") {
      await concurrent2.value.close();
    }
  });

  it("drops queued update info callbacks after unsubscribe", async () => {
    let deliver!: (message: unknown) => Promise<void>;
    const updateInfoUnsubscribe = vi.fn();
    const forked = createForkedPair({
      updateInfoSubscribe: (_ms: number, callback: typeof deliver) => {
        deliver = callback;
        return 17;
      },
      updateInfoUnsubscribe,
    });
    const received = vi.fn();
    const unsubscribe = forked.updateInfoSubscribe(30, received);
    await vi.waitFor(() => expect(deliver).toBeTypeOf("function"));
    await deliver({ updateType: "start", value: null });
    const queued = deliver({ updateType: "end", value: null });
    unsubscribe();
    unsubscribe();
    await queued;
    expect(received).toHaveBeenCalledTimes(1);
    await vi.waitFor(() =>
      expect(updateInfoUnsubscribe).toHaveBeenCalledWith(17),
    );
    expect(updateInfoUnsubscribe).toHaveBeenCalledTimes(1);
  });

  it("ignores late update callbacks from a replaced subscription before the new baseline settles", async () => {
    const callbacks: Array<(u: unknown) => void> = [];
    let subSeq = 0;
    const forked = createForkedPair({
      dev: async () => ({ sessionId: 1 }),
      stopDev: async () => {},
      hmrSubscribe: async (_id: string, cb: (u: unknown) => void) => {
        callbacks.push(cb);
        return ++subSeq;
      },
      hmrUnsubscribe: async () => true,
    });

    const session = await forked.dev();
    let port!: MessagePort;
    const received: any[] = [];
    const client = session.connectHmrIframe({
      isConnected: true,
      contentWindow: {
        postMessage: (_m: unknown, _o: string, transfer?: Transferable[]) => {
          port = transfer![0] as MessagePort;
          portsToClose.push(port);
          port.onmessage = (e) => received.push(JSON.parse(String(e.data)));
        },
      },
    } as unknown as HTMLIFrameElement)!;

    let readySettled = false;
    void client.ready?.then(() => {
      readySettled = true;
    });
    await vi.waitFor(() => expect(received.length).toBeGreaterThanOrEqual(2));
    received.length = 0;

    port.postMessage(
      JSON.stringify({ type: "turbopack-subscribe", path: "entry.js", version: "unknown" }),
    );
    await vi.waitFor(() => expect(callbacks.length).toBe(1));
    port.postMessage(
      JSON.stringify({ type: "turbopack-subscribe", path: "entry.js", version: "current-v1" }),
    );
    await vi.waitFor(() => expect(callbacks.length).toBe(2));

    // Late retired `restart` callback from subscription #0 must be dropped without resolving ready.
    await callbacks[0]!({
      type: "restart",
      resource: { path: "entry.js" },
      issues: [],
    });
    await new Promise((r) => setTimeout(r, 25));
    expect(received).toEqual([]);
    expect(readySettled).toBe(false);

    // Current baseline callback from subscription #1 delivers normally and resolves ready.
    await callbacks[1]!({
      type: "issues",
      resource: { path: "entry.js" },
      issues: [],
    });
    await client.ready;
    expect(readySettled).toBe(true);
    expect(received).toHaveLength(1);
    expect(received[0].data.type).toBe("issues");

    await session.close();
  });
});
