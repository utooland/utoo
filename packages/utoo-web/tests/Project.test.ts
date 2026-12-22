import * as comlink from "comlink";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Project } from "../src/project/Project";

class MockWorker extends EventTarget {
  static instances: MockWorker[] = [];
  static dispose = async () => {};
  static devCalls: Array<{
    config: unknown;
    onUpdate: unknown;
    watchOptions: unknown;
  }> = [];
  static stopDevCalls: Array<number | undefined> = [];
  static buildCalls: Array<{ options: unknown }> = [];
  static depsCalls: Array<unknown> = [];
  static hmrSubscribeCalls: Array<{
    connectionIndex: number;
    identifier: string;
    callback: (update: unknown) => void;
  }> = [];
  static nextConnectionIndex = 0;
  static buildImpl: (options: unknown) => Promise<unknown> = () =>
    new Promise<void>(() => {});
  static devImpl?: (
    config: unknown,
    onUpdate: unknown,
    watchOptions: unknown,
  ) => Promise<{ sessionId: number }>;
  static stopDevImpl?: (sessionId?: number) => Promise<void>;
  static nextSessionId = 0;

  readonly messages: unknown[] = [];
  terminateCalls = 0;

  constructor(_url: string | URL, _options?: WorkerOptions) {
    super();
    MockWorker.instances.push(this);
  }

  postMessage(message: unknown, transfer?: Transferable[]): void {
    this.messages.push(message);

    const connectionIndex = MockWorker.nextConnectionIndex++;
    const port = transfer?.[0];
    if (port instanceof MessagePort) {
      comlink.expose(
        {
          mount: async () => {},
          install: () => new Promise<void>(() => {}),
          build: (options: unknown) => {
            MockWorker.buildCalls.push({ options });
            return MockWorker.buildImpl(options);
          },
          deps: async (options: unknown) => {
            MockWorker.depsCalls.push(options);
            return "{}";
          },
          dev: async (
            config: unknown,
            onUpdate: unknown,
            watchOptions: unknown,
          ) => {
            MockWorker.devCalls.push({ config, onUpdate, watchOptions });
            if (MockWorker.devImpl) {
              return MockWorker.devImpl(config, onUpdate, watchOptions);
            }
            return { sessionId: ++MockWorker.nextSessionId };
          },
          stopDev: async (sessionId?: number) => {
            MockWorker.stopDevCalls.push(sessionId);
            if (MockWorker.stopDevImpl) {
              return MockWorker.stopDevImpl(sessionId);
            }
          },
          hmrSubscribe: async (
            identifier: string,
            callback: (update: unknown) => void,
          ) => {
            MockWorker.hmrSubscribeCalls.push({
              connectionIndex,
              identifier,
              callback,
            });
          },
          dispose: () => MockWorker.dispose(),
        },
        port,
      );
    }
  }

  terminate(): void {
    this.terminateCalls += 1;
  }
}

function createProject(): Project {
  return new Project({
    cwd: "/project",
    workerUrl: "/worker.js",
    threadWorkerUrl: "/thread-worker.js",
  });
}

let project: Project | undefined;

beforeEach(() => {
  MockWorker.instances = [];
  MockWorker.dispose = async () => {};
  MockWorker.devCalls = [];
  MockWorker.stopDevCalls = [];
  MockWorker.buildCalls = [];
  MockWorker.depsCalls = [];
  MockWorker.hmrSubscribeCalls = [];
  MockWorker.nextConnectionIndex = 0;
  MockWorker.buildImpl = () => new Promise<void>(() => {});
  MockWorker.devImpl = undefined;
  MockWorker.stopDevImpl = undefined;
  MockWorker.nextSessionId = 0;
  vi.stubGlobal("Worker", MockWorker);
  vi.stubGlobal("window", new EventTarget());
});

afterEach(async () => {
  await project?.dispose();
  project = undefined;
  vi.unstubAllGlobals();
});

describe("Project.dispose", () => {
  it("aborts active install and build calls", async () => {
    project = createProject();
    await project.mount();

    const install = project.install("{}");
    const build = project.build();
    const disposal = project.dispose();

    await expect(install).rejects.toMatchObject({ name: "AbortError" });
    await expect(build).rejects.toMatchObject({ name: "AbortError" });
    await disposal;
    expect(MockWorker.instances[0].terminateCalls).toBe(1);
  });

  it("is idempotent and starts a fresh worker for the next project", async () => {
    project = createProject();
    const firstWorker = MockWorker.instances[0];

    await Promise.all([project.dispose(), project.dispose()]);

    expect(firstWorker.terminateCalls).toBe(1);
    await expect(project.mount()).rejects.toMatchObject({ name: "AbortError" });

    project = createProject();
    expect(MockWorker.instances).toHaveLength(2);
    expect(MockWorker.instances[1]).not.toBe(firstWorker);
  });

  it("waits for Rust disposal before terminating the worker", async () => {
    let finishRustDisposal: (() => void) | undefined;
    MockWorker.dispose = () =>
      new Promise<void>((resolve) => {
        finishRustDisposal = resolve;
      });
    project = createProject();
    await project.mount();

    const disposal = project.dispose();
    await vi.waitFor(() => expect(finishRustDisposal).toBeDefined());

    expect(MockWorker.instances[0].terminateCalls).toBe(0);
    finishRustDisposal!();
    await disposal;
    expect(MockWorker.instances[0].terminateCalls).toBe(1);
  });
});

describe("Project DevSession, coexistence, watchOptions, and deps.packageJson", () => {
  it("returns a DevSession handle that closes idempotently without terminating the worker", async () => {
    project = createProject();
    const session = await project.dev({
      config: { mode: "development" } as any,
      watchOptions: { ignored: [".muse-browser"] },
    });

    expect(session.closed).toBe(false);
    expect(MockWorker.devCalls).toHaveLength(1);
    expect(MockWorker.devCalls[0].watchOptions).toEqual({
      ignored: [".muse-browser"],
    });

    await session.close();
    await session.close();
    await session[Symbol.asyncDispose]();

    expect(session.closed).toBe(true);
    expect(MockWorker.stopDevCalls).toEqual([1]);
    expect(MockWorker.instances[0].terminateCalls).toBe(0);
  });

  it("closes an active session before starting a second dev session and isolates stale close calls", async () => {
    project = createProject();
    const first = await project.dev();
    const second = await project.dev();

    expect(first.closed).toBe(true);
    expect(second.closed).toBe(false);
    expect(MockWorker.stopDevCalls).toEqual([1]);
    expect(MockWorker.devCalls).toHaveLength(2);

    // Closing the stale handle again must not touch session 2.
    await first.close();
    expect(second.closed).toBe(false);
    expect(MockWorker.stopDevCalls).toEqual([1]);

    await second.close();
    expect(second.closed).toBe(true);
    expect(MockWorker.stopDevCalls).toEqual([1, 2]);
  });

  it("reuses the same worker when restarting dev() with new config after closing a session", async () => {
    project = createProject();
    const first = await project.dev({
      config: { output: { path: "dist-v1" } } as any,
    });
    await first.close();

    const second = await project.dev({
      config: { output: { path: "dist-v2" } } as any,
      watchOptions: { ignored: [".cache"] },
    });

    expect(first.closed).toBe(true);
    expect(second.closed).toBe(false);
    expect(MockWorker.instances).toHaveLength(1);
    expect(MockWorker.instances[0].terminateCalls).toBe(0);
    expect(MockWorker.stopDevCalls).toEqual([1]);
    expect(MockWorker.devCalls.map((call) => call.config)).toEqual([
      { output: { path: "dist-v1" } },
      { output: { path: "dist-v2" } },
    ]);
  });

  it("closes the DevSession when AbortSignal aborts", async () => {
    project = createProject();
    const controller = new AbortController();
    const session = await project.dev({ signal: controller.signal });

    controller.abort();
    await vi.waitFor(() => expect(MockWorker.stopDevCalls).toEqual([1]));
    expect(session.closed).toBe(true);
  });

  it("stops the remote dev session and rejects when AbortSignal aborts during startup", async () => {
    let resolveStart!: (value: { sessionId: number }) => void;
    MockWorker.devImpl = () =>
      new Promise<{ sessionId: number }>((resolve) => {
        resolveStart = resolve;
      });
    project = createProject();
    const controller = new AbortController();
    const pendingDev = project.dev({ signal: controller.signal });

    await vi.waitFor(() => expect(resolveStart).toBeDefined());
    controller.abort();
    resolveStart({ sessionId: 42 });

    await expect(pendingDev).rejects.toMatchObject({ name: "AbortError" });
    expect(MockWorker.stopDevCalls).toEqual([42]);
  });

  it("serializes replacement dev() startup until an aborted pending startup finishes stopping", async () => {
    let resolveFirstStart!: (value: { sessionId: number }) => void;
    let resolveFirstStop!: () => void;
    const events: string[] = [];

    MockWorker.devImpl = () => {
      const callIndex = MockWorker.devCalls.length;
      if (callIndex === 1) {
        events.push("dev1-start");
        return new Promise<{ sessionId: number }>((resolve) => {
          resolveFirstStart = resolve;
        });
      }
      events.push("dev2-start");
      return Promise.resolve({ sessionId: 2 });
    };

    MockWorker.stopDevImpl = async (sessionId?: number) => {
      if (sessionId === 1) {
        events.push("stop1-start");
        await new Promise<void>((resolve) => {
          resolveFirstStop = resolve;
        });
        events.push("stop1-done");
      }
    };

    project = createProject();
    const controller = new AbortController();
    const firstPending = project.dev({ signal: controller.signal });
    await vi.waitFor(() => expect(resolveFirstStart).toBeDefined());

    controller.abort();
    const secondPending = project.dev();
    await Promise.resolve();

    // Replacement startup must not begin before first startup resolves and stopDev finishes.
    expect(MockWorker.devCalls).toHaveLength(1);
    expect(events).toEqual(["dev1-start"]);

    resolveFirstStart({ sessionId: 1 });
    await vi.waitFor(() => expect(resolveFirstStop).toBeDefined());
    expect(MockWorker.devCalls).toHaveLength(1);
    expect(events).toEqual(["dev1-start", "stop1-start"]);

    resolveFirstStop();
    await expect(firstPending).rejects.toMatchObject({ name: "AbortError" });
    const secondSession = await secondPending;

    expect(secondSession.closed).toBe(false);
    expect(events).toEqual([
      "dev1-start",
      "stop1-start",
      "stop1-done",
      "dev2-start",
    ]);
    expect(MockWorker.stopDevCalls).toEqual([1]);
  });

  it("forwards explicit devServer.hot: false and build mode: development unchanged", async () => {
    MockWorker.buildImpl = async () => ({ issues: [] });
    project = createProject();

    const session = await project.dev({
      config: {
        mode: "development",
        devServer: { hot: false },
        output: { path: "dist-dev-no-hot" },
      } as any,
    });
    await session.close();

    await project.build({
      config: {
        mode: "development",
        output: { path: "dist-preview" },
      } as any,
    });

    expect(MockWorker.devCalls[0].config).toEqual({
      mode: "development",
      devServer: { hot: false },
      output: { path: "dist-dev-no-hot" },
    });
    expect(MockWorker.buildCalls[0].options).toEqual({
      config: {
        mode: "development",
        output: { path: "dist-preview" },
      },
    });
  });

  it("allows build() with watchOptions while a DevSession remains active", async () => {
    MockWorker.buildImpl = async () => ({ issues: [] });
    project = createProject();
    const session = await project.dev();

    const buildOutput = await project.build({
      config: { output: { path: "prod-dist", clean: true } } as any,
      watchOptions: { ignored: [".muse-browser"] },
    });

    expect(buildOutput).toEqual({ issues: [] });
    expect(session.closed).toBe(false);
    expect(MockWorker.stopDevCalls).toEqual([]);
    expect(MockWorker.buildCalls).toEqual([
      {
        options: {
          config: { output: { path: "prod-dist", clean: true } },
          watchOptions: { ignored: [".muse-browser"] },
        },
      },
    ]);
  });

  it("forwards in-memory packageJson in project.deps", async () => {
    project = createProject();
    const manifest = JSON.stringify({ name: "virtual-app", version: "1.0.0" });
    await project.deps({
      registry: "https://registry.npmmirror.com",
      packageJson: manifest,
    });

    expect(MockWorker.depsCalls).toEqual([
      {
        registry: "https://registry.npmmirror.com",
        packageJson: manifest,
      },
    ]);
  });

  it("deduplicates HmrServer forwarding per DevSession and isolates same-origin projects", async () => {
    const projectA = createProject();
    const projectB = createProject();
    try {
      const sessionA = await projectA.dev();
      const sessionB = await projectB.dev();

      const makeIframe = () => {
        let port!: MessagePort;
        const received: unknown[] = [];
        const iframe = {
          contentWindow: {
            postMessage: (
              _msg: unknown,
              _origin: string,
              transfer?: Transferable[],
            ) => {
              port = transfer![0] as MessagePort;
              port.onmessage = (event) => {
                received.push(JSON.parse(String(event.data)));
              };
            },
          },
        } as unknown as HTMLIFrameElement;
        return {
          iframe,
          received,
          subscribe: (path: string) =>
            port.postMessage(
              JSON.stringify({ type: "turbopack-subscribe", path }),
            ),
        };
      };

      const frameA1 = makeIframe();
      const frameA2 = makeIframe();
      const frameB = makeIframe();

      sessionA.connectHmrIframe(frameA1.iframe);
      sessionA.connectHmrIframe(frameA2.iframe);
      sessionB.connectHmrIframe(frameB.iframe);

      frameA1.subscribe("main.js");
      frameA2.subscribe("main.js");
      frameB.subscribe("main.js");

      await vi.waitFor(() =>
        expect(MockWorker.hmrSubscribeCalls).toHaveLength(2),
      );
      expect(
        MockWorker.hmrSubscribeCalls.map((c) => c.connectionIndex).sort(),
      ).toEqual([0, 1]);

      const observerAUpdates: unknown[] = [];
      await sessionA.hmrSubscribe("main.js", (u) => observerAUpdates.push(u));

      const conn0Sub = MockWorker.hmrSubscribeCalls.find(
        (c) => c.connectionIndex === 0,
      )!;
      await conn0Sub.callback({ type: "partial", hash: "A1" });

      await vi.waitFor(() => {
        expect(
          frameA1.received.filter((m: any) => m.action === "turbopack-message"),
        ).toHaveLength(1);
        expect(
          frameA2.received.filter((m: any) => m.action === "turbopack-message"),
        ).toHaveLength(1);
      });
      // Project B's iframe never receives updates emitted by Project A.
      expect(
        frameB.received.filter((m: any) => m.action === "turbopack-message"),
      ).toHaveLength(0);

      await sessionA.close();
      await sessionB.close();
    } finally {
      await projectA.dispose();
      await projectB.dispose();
    }
  });
});
