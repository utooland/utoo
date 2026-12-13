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
  static updateDevConfigCalls: Array<{
    sessionId: number;
    config: unknown;
    watchOptions: unknown;
  }> = [];
  static buildCalls: Array<{ options: unknown }> = [];
  static depsCalls: Array<unknown> = [];
  static buildImpl: (options: unknown) => Promise<unknown> = () =>
    new Promise<void>(() => {});
  static nextSessionId = 0;

  readonly messages: unknown[] = [];
  terminateCalls = 0;

  constructor(_url: string | URL, _options?: WorkerOptions) {
    super();
    MockWorker.instances.push(this);
  }

  postMessage(message: unknown, transfer?: Transferable[]): void {
    this.messages.push(message);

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
            return { sessionId: ++MockWorker.nextSessionId };
          },
          stopDev: async (sessionId?: number) => {
            MockWorker.stopDevCalls.push(sessionId);
          },
          updateDevConfig: async (
            sessionId: number,
            config: unknown,
            watchOptions: unknown,
          ) => {
            MockWorker.updateDevConfigCalls.push({
              sessionId,
              config,
              watchOptions,
            });
          },
          hmrSubscribe: async () => {},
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
  MockWorker.updateDevConfigCalls = [];
  MockWorker.buildCalls = [];
  MockWorker.depsCalls = [];
  MockWorker.buildImpl = () => new Promise<void>(() => {});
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

    await project.stopDev();
    expect(second.closed).toBe(true);
    expect(MockWorker.stopDevCalls).toEqual([1, 2]);
  });

  it("forwards session.updateConfig and rejects after session close", async () => {
    project = createProject();
    const session = await project.dev();

    await session.updateConfig(
      { output: { path: "live-dist" } } as any,
      { watchOptions: { ignored: [".cache"] } },
    );
    expect(MockWorker.updateDevConfigCalls).toEqual([
      {
        sessionId: 1,
        config: { output: { path: "live-dist" } },
        watchOptions: { ignored: [".cache"] },
      },
    ]);

    await session.close();
    await expect(
      session.updateConfig({ output: { path: "live-dist" } } as any),
    ).rejects.toThrow("DevSession is closed");
  });

  it("closes the DevSession when AbortSignal aborts", async () => {
    project = createProject();
    const controller = new AbortController();
    const session = await project.dev({ signal: controller.signal });

    controller.abort();
    await vi.waitFor(() => expect(MockWorker.stopDevCalls).toEqual([1]));
    expect(session.closed).toBe(true);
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
});
