import * as comlink from "comlink";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ForkedProject } from "../src/project/ForkedProject";
import type { BuildOutput } from "../src/types";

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
  it("forwards build options including persistent cache flags", async () => {
    const buildOutput: BuildOutput = { issues: [] };
    const build = vi.fn(async () => buildOutput);
    const forked = createForkedPair({ build });

    const options = {
      config: { mode: "production" as const } as any,
      cleanup: true,
      persistentCaching: true,
      ignorePersistentCache: true,
      persistentCacheMaxRawBytes: 192 * 1024 * 1024,
      persistentCacheMaxCompressedBytes: 96 * 1024 * 1024,
    };
    const result = await forked.build(options);

    expect(result).toEqual(buildOutput);
    expect(build).toHaveBeenCalledTimes(1);
    expect(build).toHaveBeenCalledWith(options);
  });

  it("forwards all 7 positional dev arguments and proxies onUpdate", async () => {
    let capturedArgs: unknown[] | undefined;
    let resolveCalled!: () => void;
    const called = new Promise<void>((resolve) => {
      resolveCalled = resolve;
    });
    const dev = vi.fn(async (...args: unknown[]) => {
      capturedArgs = args;
      const onUpdate = args[1] as ((result: BuildOutput) => void) | undefined;
      await onUpdate?.({ issues: [] });
      resolveCalled();
      return { sessionId: 7 };
    });
    const forked = createForkedPair({ dev });

    const receivedUpdates: BuildOutput[] = [];
    const onUpdate = vi.fn((result: BuildOutput) => {
      receivedUpdates.push(result);
    });
    const config = { mode: "development" as const } as any;
    const watchOptions = { ignored: [".tmp-watch"] };

    forked.dev({
      config,
      onUpdate,
      watchOptions,
      persistentCaching: true,
      ignorePersistentCache: true,
      persistentCacheMaxRawBytes: 200 * 1024 * 1024,
      persistentCacheMaxCompressedBytes: 100 * 1024 * 1024,
    });

    await called;
    await vi.waitFor(() => {
      expect(onUpdate).toHaveBeenCalledTimes(1);
    });

    expect(capturedArgs).toHaveLength(7);
    expect(capturedArgs?.[0]).toEqual(config);
    expect(typeof capturedArgs?.[1]).toBe("function");
    expect(capturedArgs?.[2]).toEqual(watchOptions);
    expect(capturedArgs?.[3]).toBe(true);
    expect(capturedArgs?.[4]).toBe(true);
    expect(capturedArgs?.[5]).toBe(200 * 1024 * 1024);
    expect(capturedArgs?.[6]).toBe(100 * 1024 * 1024);
    expect(receivedUpdates).toEqual([{ issues: [] }]);
  });

  it("forwards undefined onUpdate and explicit persistentCaching: false in dev()", async () => {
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
    const forked = createForkedPair({ dev });

    forked.dev({ persistentCaching: false });
    await called;

    expect(capturedArgs).toEqual([
      undefined,
      undefined,
      undefined,
      false,
      undefined,
      undefined,
      undefined,
    ]);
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
});
