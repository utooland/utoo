import { getEventListeners } from "node:events";
import * as comlink from "comlink";
import {
  afterEach,
  assert,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { SWMessageType } from "../src/message";
import { Project } from "../src/project/Project";
import { installServiceWorker } from "../src/serviceWorker/install";
import type { ServiceWorkerOptions } from "../src/types";

class MockWorker extends EventTarget {
  static instances: MockWorker[] = [];
  static dispose = async () => {};
  static devCalls: Array<{
    config: unknown;
    onUpdate: unknown;
    watchOptions: unknown;
    persistentCaching: unknown;
    ignorePersistentCache: unknown;
    persistentCacheMaxRawBytes: unknown;
    persistentCacheMaxCompressedBytes: unknown;
    onPersistentCacheSave: unknown;
  }> = [];
  static stopDevCalls: Array<number | undefined> = [];
  static buildCalls: Array<{ options: unknown }> = [];
  static depsCalls: Array<unknown> = [];
  static hmrSubscribeCalls: Array<{
    subscriptionId: number;
    connectionIndex: number;
    identifier: string;
    callback: (update: unknown) => void;
    expectedVersion?: string;
  }> = [];
  static hmrUnsubscribeCalls: number[] = [];
  static updateInfoSubscribeCalls: Array<{
    subscriberId: number;
    aggregationMs: number;
    callback: (message: unknown) => void;
  }> = [];
  static updateInfoUnsubscribeCalls: number[] = [];
  static nextConnectionIndex = 0;
  static nextSubscriptionId = 0;
  static nextUpdateSubscriberId = 0;
  static buildImpl: (options: unknown) => Promise<unknown> = () =>
    new Promise<void>(() => {});
  static devImpl?: (
    config: unknown,
    onUpdate: unknown,
    watchOptions: unknown,
    persistentCaching: unknown,
    ignorePersistentCache: unknown,
    persistentCacheMaxRawBytes: unknown,
    persistentCacheMaxCompressedBytes: unknown,
    onPersistentCacheSave: unknown,
  ) => Promise<{ sessionId: number }>;
  static stopDevImpl?: (sessionId?: number) => Promise<void>;
  static hmrSubscribeImpl?: (
    identifier: string,
    callback: (update: unknown) => void,
    expectedVersion?: string,
  ) => Promise<number | undefined>;
  static updateInfoSubscribeImpl?: (
    aggregationMs: number,
    callback: (message: unknown) => void,
  ) => Promise<number>;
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
            persistentCaching: unknown,
            ignorePersistentCache: unknown,
            persistentCacheMaxRawBytes: unknown,
            persistentCacheMaxCompressedBytes: unknown,
            onPersistentCacheSave: unknown,
          ) => {
            MockWorker.devCalls.push({
              config,
              onUpdate,
              watchOptions,
              persistentCaching,
              ignorePersistentCache,
              persistentCacheMaxRawBytes,
              persistentCacheMaxCompressedBytes,
              onPersistentCacheSave,
            });
            if (MockWorker.devImpl) {
              return MockWorker.devImpl(
                config,
                onUpdate,
                watchOptions,
                persistentCaching,
                ignorePersistentCache,
                persistentCacheMaxRawBytes,
                persistentCacheMaxCompressedBytes,
                onPersistentCacheSave,
              );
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
            expectedVersion?: string,
          ) => {
            if (MockWorker.hmrSubscribeImpl) {
              return MockWorker.hmrSubscribeImpl(
                identifier,
                callback,
                expectedVersion,
              );
            }
            const subscriptionId = ++MockWorker.nextSubscriptionId;
            MockWorker.hmrSubscribeCalls.push({
              subscriptionId,
              connectionIndex,
              identifier,
              callback,
              expectedVersion,
            });
            return subscriptionId;
          },
          hmrUnsubscribe: async (subscriptionId: number) => {
            MockWorker.hmrUnsubscribeCalls.push(subscriptionId);
            return true;
          },
          updateInfoSubscribe: async (
            aggregationMs: number,
            callback: (message: unknown) => void,
          ) => {
            if (MockWorker.updateInfoSubscribeImpl) {
              return MockWorker.updateInfoSubscribeImpl(
                aggregationMs,
                callback,
              );
            }
            const subscriberId = ++MockWorker.nextUpdateSubscriberId;
            MockWorker.updateInfoSubscribeCalls.push({
              subscriberId,
              aggregationMs,
              callback,
            });
            return subscriberId;
          },
          updateInfoUnsubscribe: async (subscriberId: number) => {
            MockWorker.updateInfoUnsubscribeCalls.push(subscriberId);
            return true;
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

function createProject(serviceWorker?: ServiceWorkerOptions): Project {
  return new Project({
    cwd: "/project",
    workerUrl: "/worker.js",
    threadWorkerUrl: "/thread-worker.js",
    serviceWorker,
  });
}

let project: Project | undefined;

function createMockOpfs(initialFiles: Record<string, string>) {
  const files = new Map<string, string>(
    Object.entries(initialFiles).map(([path, content]) => [
      path.replace(/\/+/g, "/").replace(/\/$/, ""),
      content,
    ]),
  );
  const dirs = new Set<string>(["/"]);
  const registerParents = (fullPath: string) => {
    const parts = fullPath.split("/").filter(Boolean);
    let current = "";
    for (let i = 0; i < parts.length - 1; i++) {
      current += `/${parts[i]}`;
      dirs.add(current);
    }
  };
  for (const fullPath of files.keys()) {
    registerParents(fullPath);
  }

  const makeDirHandle = (dirPath: string): FileSystemDirectoryHandle =>
    ({
      kind: "directory",
      name: dirPath.split("/").pop() || "",
      async getDirectoryHandle(name: string, opts?: { create?: boolean }) {
        const nextPath = dirPath === "/" ? `/${name}` : `${dirPath}/${name}`;
        if (!dirs.has(nextPath)) {
          if (!opts?.create) {
            throw new DOMException(
              `Directory not found: ${nextPath}`,
              "NotFoundError",
            );
          }
          dirs.add(nextPath);
        }
        return makeDirHandle(nextPath);
      },
      async getFileHandle(name: string, opts?: { create?: boolean }) {
        const nextPath = dirPath === "/" ? `/${name}` : `${dirPath}/${name}`;
        if (!files.has(nextPath)) {
          if (!opts?.create) {
            throw new DOMException(
              `File not found: ${nextPath}`,
              "NotFoundError",
            );
          }
          files.set(nextPath, "");
          registerParents(nextPath);
        }
        return {
          kind: "file",
          name,
          async getFile() {
            return {
              async text() {
                return files.get(nextPath) ?? "";
              },
            };
          },
          async createWritable() {
            let pending = "";
            return {
              async write(data: string | Uint8Array) {
                pending =
                  typeof data === "string"
                    ? data
                    : new TextDecoder().decode(data);
              },
              async close() {
                files.set(nextPath, pending);
              },
            };
          },
        } as unknown as FileSystemFileHandle;
      },
    }) as unknown as FileSystemDirectoryHandle;

  const install = () => {
    vi.stubGlobal("navigator", {
      storage: {
        getDirectory: async () => makeDirHandle("/"),
      },
    });
  };

  return { files, install };
}

beforeEach(() => {
  MockWorker.instances = [];
  MockWorker.dispose = async () => {};
  MockWorker.devCalls = [];
  MockWorker.stopDevCalls = [];
  MockWorker.buildCalls = [];
  MockWorker.depsCalls = [];
  MockWorker.hmrSubscribeCalls = [];
  MockWorker.hmrUnsubscribeCalls = [];
  MockWorker.updateInfoSubscribeCalls = [];
  MockWorker.updateInfoUnsubscribeCalls = [];
  MockWorker.nextConnectionIndex = 0;
  MockWorker.nextSubscriptionId = 0;
  MockWorker.nextUpdateSubscriberId = 0;
  MockWorker.buildImpl = () => new Promise<void>(() => {});
  MockWorker.devImpl = undefined;
  MockWorker.stopDevImpl = undefined;
  MockWorker.hmrSubscribeImpl = undefined;
  MockWorker.updateInfoSubscribeImpl = undefined;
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
  it("cancels a pending mount without calling uninitialized WASM", async () => {
    const dispose = vi.fn(async () => {});
    MockWorker.dispose = dispose;
    project = createProject();
    const mounting = project.mount();
    const closing = project.dispose();
    await expect(mounting).rejects.toMatchObject({ name: "AbortError" });
    await closing;
    await project.dispose();
    expect(dispose).not.toHaveBeenCalled();
    expect(MockWorker.instances[0].terminateCalls).toBe(1);
  });

  it("rejects a queued build without invalidating an untouched cache", async () => {
    const opfs = createMockOpfs({});
    opfs.install();
    const getDirectory = vi.spyOn(navigator.storage, "getDirectory");
    project = createProject();
    const build = project.build({ persistentCaching: true });
    MockWorker.instances[0].dispatchEvent(new Event("error"));
    await expect(build).rejects.toThrow(/Worker.*worker\.js/);
    expect(getDirectory).not.toHaveBeenCalled();
    expect(MockWorker.buildCalls).toHaveLength(0);
  });

  it("rejects pending and subsequent calls on worker failure, then remounts", async () => {
    project = createProject();
    await project.mount();
    const worker = MockWorker.instances[0];
    const build = project.build();
    await vi.waitFor(() => expect(MockWorker.buildCalls).toHaveLength(1));
    const event = Object.assign(new Event("error"), {
      message: "importScripts failed",
    });
    worker.dispatchEvent(event);
    await expect(build).rejects.toThrow(/Worker.*importScripts failed/);
    await expect(project.mount()).rejects.toThrow(/importScripts failed/);
    await project.dispose();
    expect(worker.terminateCalls).toBe(1);

    project = createProject();
    await project.mount();
    await expect(project.deps()).resolves.toBe("{}");
  });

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

describe("Project preview heartbeat", () => {
  const { HandShake, HeartbeatPing } = SWMessageType;
  const options = { url: "/sw.js", scope: "/preview" };
  let sent: number[];
  let registration: EventTarget & {
    active?: unknown;
    installing?: unknown;
    waiting?: unknown;
  };

  const createServiceWorker = (state: string) =>
    Object.assign(new EventTarget(), {
      state,
      postMessage: (message: object) =>
        sent.push(Number(Object.keys(message)[0])),
    });

  function startUpdate() {
    const worker = createServiceWorker("installing");
    registration.installing = worker;
    registration.dispatchEvent(new Event("updatefound"));
    return () => {
      worker.state = "activated";
      worker.dispatchEvent(new Event("statechange"));
    };
  }

  function messagesInOneInterval() {
    sent = [];
    vi.advanceTimersByTime(10_000);
    return sent;
  }

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "Date"] });
    sent = [];
    registration = Object.assign(new EventTarget(), {
      active: createServiceWorker("activated"),
    });
    const container = Object.assign(new EventTarget(), {
      register: async () => registration,
    });
    vi.stubGlobal("navigator", { serviceWorker: container });
    Object.assign(window, { location: { href: "http://localhost/" } });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("stops with the project, even during a Service Worker update", async () => {
    project = createProject(options);
    await project.installServiceWorker();
    expect(messagesInOneInterval()).toEqual([HeartbeatPing]);

    const finishUpdate = startUpdate();
    await project.dispose();
    expect(messagesInOneInterval()).toEqual([]);

    finishUpdate();
    expect(sent).toEqual([]);
    expect(getEventListeners(registration, "updatefound")).toEqual([]);
    expect(
      getEventListeners(registration.installing as EventTarget, "statechange"),
    ).toEqual([]);
    expect(getEventListeners(navigator.serviceWorker, "message")).toEqual([]);

    startUpdate()();
    expect(sent).toEqual([]);
    expect(messagesInOneInterval()).toEqual([]);
  });

  it("settles an install that is aborted before activation", async () => {
    registration.active = undefined;
    const controller = new AbortController();
    const install = installServiceWorker(
      options.url,
      options.scope,
      undefined,
      controller.signal,
    );
    await new Promise((resolve) => setTimeout(resolve));

    controller.abort();
    await install;
  });

  it("keeps one heartbeat across reinstalls and updates", async () => {
    project = createProject(options);
    await project.installServiceWorker();
    await project.installServiceWorker();
    expect(messagesInOneInterval()).toEqual([HeartbeatPing]);

    sent = [];
    startUpdate()();
    expect(sent).toEqual([HandShake]);
    expect(messagesInOneInterval()).toEqual([HeartbeatPing]);
  });

  it("connects overlapping first installs once the worker is active", async () => {
    project = createProject(options);
    registration.active = undefined;
    const activate = startUpdate();
    const connected = vi.fn();
    const installs = [
      project.installServiceWorker().then(connected),
      project.installServiceWorker().then(connected),
    ];
    await new Promise((resolve) => setTimeout(resolve));
    registration.dispatchEvent(new Event("updatefound"));
    expect(connected).not.toHaveBeenCalled();

    activate();
    await Promise.all(installs);
    expect(sent).toEqual([HandShake]);
  });

  it("connects a pending update once after a reinstall", async () => {
    project = createProject(options);
    await project.installServiceWorker();

    for (const state of ["installing", "waiting"] as const) {
      const finishUpdate = startUpdate();
      const worker = registration.installing;
      registration.installing = undefined;
      registration[state] = worker;
      await project.installServiceWorker();
      sent = [];
      finishUpdate();
      expect(sent).toEqual([HandShake]);
    }
  });

  it("does not start when disposed during registration", async () => {
    project = createProject(options);
    const install = project.installServiceWorker();
    const disposal = project.dispose();

    await expect(install).rejects.toMatchObject({ name: "AbortError" });
    await disposal;
    expect(sent).toEqual([]);
  });
});

describe("Project DevSession, coexistence, watchOptions, and deps.packageJson", () => {
  it("propagates async onUpdate and cache.onSave errors back to the worker through Comlink", async () => {
    project = createProject();
    const session = await project.dev({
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

    const { onUpdate, onPersistentCacheSave } = MockWorker.devCalls[0];
    assert(typeof onUpdate === "function");
    assert(typeof onPersistentCacheSave === "function");
    const update = () => onUpdate({ issues: [] });
    const save = () => onPersistentCacheSave({ saveStatus: "written" });
    await Promise.all([
      expect(update()).rejects.toThrow("async update failed"),
      expect(save()).rejects.toThrow("async save failed"),
    ]);

    await session.close();
    await expect(update()).resolves.toBeUndefined();
    await expect(save()).resolves.toBeUndefined();
  });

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

  it("maintains per-client HMR subscriptions per DevSession and isolates same-origin projects", async () => {
    const projectA = createProject();
    const projectB = createProject();
    try {
      const sessionA = await projectA.dev();
      const sessionB = await projectB.dev();

      const makeIframe = () => {
        let port!: MessagePort;
        const received: unknown[] = [];
        const iframe = {
          isConnected: true,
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
          subscribe: (path: string, version?: string) =>
            port.postMessage(
              JSON.stringify({ type: "turbopack-subscribe", path, version }),
            ),
          unsubscribe: (path: string) =>
            port.postMessage(
              JSON.stringify({ type: "turbopack-unsubscribe", path }),
            ),
        };
      };

      const frameA1 = makeIframe();
      const frameA2 = makeIframe();
      const frameB = makeIframe();

      const clientA1 = sessionA.connectHmrIframe(frameA1.iframe)!;
      const clientA2 = sessionA.connectHmrIframe(frameA2.iframe)!;
      sessionB.connectHmrIframe(frameB.iframe);

      frameA1.subscribe("main.js", "ver-a1");
      frameA2.subscribe("main.js", "ver-a2");
      frameB.subscribe("main.js", "ver-b");

      await vi.waitFor(() =>
        expect(MockWorker.hmrSubscribeCalls).toHaveLength(3),
      );
      const conn0Subs = MockWorker.hmrSubscribeCalls.filter(
        (c) => c.connectionIndex === 0,
      );
      const conn1Subs = MockWorker.hmrSubscribeCalls.filter(
        (c) => c.connectionIndex === 1,
      );
      expect(conn0Subs).toHaveLength(2);
      expect(conn0Subs.map((c) => c.expectedVersion).sort()).toEqual([
        "ver-a1",
        "ver-a2",
      ]);
      expect(conn1Subs).toHaveLength(1);
      expect(conn1Subs[0].expectedVersion).toBe("ver-b");

      const subA1 = conn0Subs.find((c) => c.expectedVersion === "ver-a1")!;
      const subA2 = conn0Subs.find((c) => c.expectedVersion === "ver-a2")!;
      await subA1.callback({ type: "partial", instruction: { tag: "a1" } });
      await clientA1.ready;

      await vi.waitFor(() => {
        expect(
          frameA1.received.filter((m: any) => m.action === "turbopack-message"),
        ).toHaveLength(1);
      });
      // Second client on the same DevSession has its own baseline and does not receive A1's update.
      expect(
        frameA2.received.filter((m: any) => m.action === "turbopack-message"),
      ).toHaveLength(0);

      await subA2.callback({ type: "partial", instruction: { tag: "a2" } });
      await clientA2.ready;
      await vi.waitFor(() => {
        expect(
          frameA2.received.filter((m: any) => m.action === "turbopack-message"),
        ).toHaveLength(1);
      });

      // Project B's iframe never receives updates emitted by Project A.
      expect(
        frameB.received.filter((m: any) => m.action === "turbopack-message"),
      ).toHaveLength(0);

      // Reconnecting the same iframe closes the old client and unsubscribes its WASM RootTask.
      sessionA.connectHmrIframe(frameA1.iframe);
      await vi.waitFor(() =>
        expect(MockWorker.hmrUnsubscribeCalls).toContain(subA1.subscriptionId),
      );

      // Explicit turbopack-unsubscribe also releases the Worker HMR RootTask.
      frameA2.unsubscribe("main.js");
      await vi.waitFor(() =>
        expect(MockWorker.hmrUnsubscribeCalls).toContain(subA2.subscriptionId),
      );

      await sessionA.close();
      await sessionB.close();
    } finally {
      await projectA.dispose();
      await projectB.dispose();
    }
  });

  it("delivers dev onUpdate issues and broadcasts BUILT without process global", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const handler = comlink.transferHandlers.get("proxy")!;
    const serialize = handler.serialize.bind(handler);
    // Hide process only for the synchronous part of the host callback.
    // Vitest needs it while waiting for messages on the Comlink port.
    const serializeSpy = vi
      .spyOn(handler, "serialize")
      .mockImplementationOnce((callback) => {
        assert(typeof callback === "function");
        return serialize((...args: unknown[]) => {
          const descriptor = Object.getOwnPropertyDescriptor(
            globalThis,
            "process",
          )!;
          try {
            Reflect.deleteProperty(globalThis, "process");
            return callback(...args);
          } finally {
            Object.defineProperty(globalThis, "process", descriptor);
          }
        });
      });

    try {
      project = createProject();
      const onUpdate = vi.fn(() => typeof process);
      const session = await project.dev({ onUpdate });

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
            port.onmessage = (event) => {
              received.push(JSON.parse(String(event.data)));
            };
          },
        },
      } as unknown as HTMLIFrameElement;

      session.connectHmrIframe(iframe);

      const syntaxIssue = {
        severity: "error",
        stage: "parse",
        filePath: "[project]/src/App.tsx",
        title: { type: "text", value: "Parsing failed" },
        documentationLink: "",
        source: {
          source: {
            ident: "[project]/src/App.tsx",
            content: "const broken = ;\n",
          },
          range: {
            start: { line: 0, column: 15 },
            end: { line: 0, column: 16 },
          },
        },
      };

      const workerOnUpdate = MockWorker.devCalls[0].onUpdate;
      assert(typeof workerOnUpdate === "function");
      await workerOnUpdate({ issues: [syntaxIssue] });
      expect(onUpdate).toHaveBeenCalledTimes(1);
      expect(onUpdate).toHaveBeenCalledWith({ issues: [syntaxIssue] });
      expect(onUpdate).toHaveReturnedWith("undefined");

      await vi.waitFor(() => {
        expect(received.some((m) => m.action === "built")).toBe(true);
      });

      const builtMsg = received.find((m) => m.action === "built");
      expect(builtMsg.errors).toHaveLength(1);
      expect(builtMsg.errors[0].message).toContain("const broken = ;");

      await session.close();
      port.close();
    } finally {
      serializeSpy.mockRestore();
      errorSpy.mockRestore();
    }
  });

  it("returns an unsubscribe handle from updateInfoSubscribe", async () => {
    project = createProject();
    await project.mount();

    const events: unknown[] = [];
    const unsubscribe = project.updateInfoSubscribe(30, (msg) =>
      events.push(msg),
    );

    await vi.waitFor(() =>
      expect(MockWorker.updateInfoSubscribeCalls).toHaveLength(1),
    );
    const subCall = MockWorker.updateInfoSubscribeCalls[0];
    expect(subCall.aggregationMs).toBe(30);

    subCall.callback({ updateType: "start", value: null });
    await vi.waitFor(() => expect(events).toHaveLength(1));

    // Queue the message across the real Comlink port, then unsubscribe in
    // this turn, before the message can reach the subscribing thread.
    const queued = subCall.callback({ updateType: "end", value: null });
    unsubscribe();
    unsubscribe();
    await queued;
    expect(events).toEqual([{ updateType: "start", value: null }]);
    await vi.waitFor(() =>
      expect(MockWorker.updateInfoUnsubscribeCalls).toEqual([
        subCall.subscriberId,
      ]),
    );
  });

  it("disposes late in-flight subscriptions on early unsubscribe and isolates HMR subscription errors per client", async () => {
    let resolveLateUpdateSub!: (id: number) => void;
    MockWorker.updateInfoSubscribeImpl = () =>
      new Promise<number>((resolve) => {
        resolveLateUpdateSub = resolve;
      });

    let resolveLateHmrSub!: (id: number) => void;
    MockWorker.hmrSubscribeImpl = async (
      identifier,
      callback,
      expectedVersion,
    ) => {
      if (identifier === "broken.js") {
        throw new Error("outdated session");
      }
      if (identifier === "slow.js") {
        return await new Promise<number>((resolve) => {
          resolveLateHmrSub = resolve;
        });
      }
      const subscriptionId = ++MockWorker.nextSubscriptionId;
      MockWorker.hmrSubscribeCalls.push({
        subscriptionId,
        connectionIndex: 0,
        identifier,
        callback,
        expectedVersion,
      });
      return subscriptionId;
    };

    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      project = createProject();
      await project.mount();

      // 1. Cancel updateInfoSubscribe BEFORE Worker registration resolves.
      const unsubUpdate = project.updateInfoSubscribe(25, () => {});
      await vi.waitFor(() => expect(resolveLateUpdateSub).toBeDefined());
      unsubUpdate();
      resolveLateUpdateSub(777);
      await vi.waitFor(() =>
        expect(MockWorker.updateInfoUnsubscribeCalls).toEqual([777]),
      );

      // 2. Start dev session with two clients: one hits a subscription error, one cancels in-flight + stays healthy.
      const session = await project.dev();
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
              port.onmessage = (event) => {
                received.push(JSON.parse(String(event.data)));
              };
            },
          },
        } as unknown as HTMLIFrameElement;
        return {
          iframe,
          received,
          send: (msg: unknown) => port.postMessage(JSON.stringify(msg)),
        };
      };

      const failingFrame = makeFrame();
      const healthyFrame = makeFrame();
      const failingClient = session.connectHmrIframe(failingFrame.iframe)!;
      session.connectHmrIframe(healthyFrame.iframe);

      // Healthy client subscribes to slow.js then unsubscribes before Worker resolves.
      healthyFrame.send({ type: "turbopack-subscribe", path: "slow.js" });
      await vi.waitFor(() => expect(resolveLateHmrSub).toBeDefined());
      healthyFrame.send({ type: "turbopack-unsubscribe", path: "slow.js" });
      resolveLateHmrSub(888);
      await vi.waitFor(() =>
        expect(MockWorker.hmrUnsubscribeCalls).toContain(888),
      );

      // Failing client subscribes to broken.js -> receives isolated `reload` action and closes;
      // healthy client receives no reload and remains connected for ok.js updates.
      failingFrame.send({ type: "turbopack-subscribe", path: "broken.js" });
      await failingClient.ready;
      await vi.waitFor(() => {
        expect(
          failingFrame.received.some((m) => m.action === "reload"),
        ).toBe(true);
      });
      expect(
        healthyFrame.received.some((m) => m.action === "reload"),
      ).toBe(false);

      healthyFrame.send({ type: "turbopack-subscribe", path: "ok.js" });
      await vi.waitFor(() =>
        expect(MockWorker.hmrSubscribeCalls).toHaveLength(1),
      );
      await MockWorker.hmrSubscribeCalls[0].callback({
        type: "partial",
        resource: { path: "ok.js" },
      });
      await vi.waitFor(() => {
        expect(
          healthyFrame.received.some((m) => m.action === "turbopack-message"),
        ).toBe(true);
      });

      await session.close();
    } finally {
      errorSpy.mockRestore();
    }
  });

  it("ignores late callbacks from a replaced subscription and tears down direct DevSession.hmrSubscribe handles on close()", async () => {
    project = createProject();
    const session = await project.dev();

    let port!: MessagePort;
    const received: any[] = [];
    const client = session.connectHmrIframe({
      isConnected: true,
      contentWindow: {
        postMessage: (_m: unknown, _o: string, transfer?: Transferable[]) => {
          port = transfer![0] as MessagePort;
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
    await vi.waitFor(() => expect(MockWorker.hmrSubscribeCalls).toHaveLength(1));
    port.postMessage(
      JSON.stringify({ type: "turbopack-subscribe", path: "entry.js", version: "v1" }),
    );
    await vi.waitFor(() => expect(MockWorker.hmrSubscribeCalls).toHaveLength(2));

    // Late callback from retired subscription #0 must not deliver or settle ready.
    await MockWorker.hmrSubscribeCalls[0].callback({
      type: "restart",
      resource: { path: "entry.js" },
      issues: [],
    });
    expect(received).toEqual([]);
    expect(readySettled).toBe(false);

    // Active subscription #1 delivers baseline and settles ready.
    await MockWorker.hmrSubscribeCalls[1].callback({
      type: "issues",
      resource: { path: "entry.js" },
      issues: [],
    });
    await client.ready;
    expect(readySettled).toBe(true);
    expect(received).toHaveLength(1);

    // Direct `session.hmrSubscribe` listener is unsubscribed and muted once `session.close()` runs.
    const directEvents: unknown[] = [];
    await session.hmrSubscribe("direct.js", (u) => directEvents.push(u));
    expect(MockWorker.hmrSubscribeCalls).toHaveLength(3);
    const directSubCall = MockWorker.hmrSubscribeCalls[2];

    await session.close();
    expect(MockWorker.hmrUnsubscribeCalls).toContain(
      directSubCall.subscriptionId,
    );
    await directSubCall.callback({ type: "partial" });
    expect(directEvents).toEqual([]);
    port.close();
  });
});

describe("Project persistent cache crash invalidation", () => {
  it("forwards nested cache options (with precedence over deprecated flags) and gates cache.onSave on close", async () => {
    MockWorker.buildImpl = async () => ({ issues: [] });
    project = createProject();

    const saveEvents: unknown[] = [];
    const session = await project.dev({
      config: { mode: "development" } as any,
      watchOptions: { ignored: [".cache-tmp"] },
      cache: {
        enabled: true,
        ignore: true,
        maxRawBytes: 192 * 1024 * 1024,
        maxCompressedBytes: 96 * 1024 * 1024,
        onSave: (event) => saveEvents.push(event),
      },
      // Deprecated top-level fields should be ignored when cache.* is present.
      persistentCaching: false,
      ignorePersistentCache: false,
      persistentCacheMaxRawBytes: 1,
      persistentCacheMaxCompressedBytes: 1,
    });

    expect(MockWorker.devCalls).toHaveLength(1);
    const devCall = MockWorker.devCalls[0];
    expect(devCall.config).toEqual({ mode: "development" });
    expect(devCall.watchOptions).toEqual({ ignored: [".cache-tmp"] });
    expect(devCall.persistentCaching).toBe(true);
    expect(devCall.ignorePersistentCache).toBe(true);
    expect(devCall.persistentCacheMaxRawBytes).toBe(192 * 1024 * 1024);
    expect(devCall.persistentCacheMaxCompressedBytes).toBe(96 * 1024 * 1024);
    expect(typeof devCall.onPersistentCacheSave).toBe("function");

    await (devCall.onPersistentCacheSave as (e: unknown) => Promise<void>)({
      saveStatus: "written",
      slot: "a",
      generation: 1,
    });
    await vi.waitFor(() => {
      expect(saveEvents).toEqual([
        { saveStatus: "written", slot: "a", generation: 1 },
      ]);
    });

    await session.close();
    await (devCall.onPersistentCacheSave as (e: unknown) => Promise<void>)({
      saveStatus: "skipped",
    });
    expect(saveEvents).toHaveLength(1);

    const buildCache = {
      enabled: true,
      ignore: true,
      maxRawBytes: 256 * 1024 * 1024,
      maxCompressedBytes: 128 * 1024 * 1024,
    };
    await project.build({
      config: { mode: "production" } as any,
      cache: buildCache,
    });

    expect(MockWorker.buildCalls).toEqual([
      {
        options: {
          config: { mode: "production" },
          cache: buildCache,
        },
      },
    ]);
  });

  it("strips non-cloneable cache.onSave when build() receives a shared DevPersistentCacheOptions object", async () => {
    MockWorker.buildImpl = async () => ({ issues: [] });
    project = createProject();

    await project.build({
      config: { mode: "production" } as any,
      cache: {
        enabled: true,
        ignore: true,
        maxRawBytes: 128 * 1024 * 1024,
        onSave: () => {},
      } as any,
    });

    expect(MockWorker.buildCalls).toEqual([
      {
        options: {
          config: { mode: "production" },
          cache: {
            enabled: true,
            ignore: true,
            maxRawBytes: 128 * 1024 * 1024,
          },
        },
      },
    ]);
  });

  it("tracks persistent cache directory from cache.enabled on crash invalidation", async () => {
    const opfs = createMockOpfs({});
    opfs.install();
    MockWorker.buildImpl = async () => {
      throw new WebAssembly.RuntimeError("unreachable");
    };

    project = createProject();
    await expect(
      project.build({
        config: { cacheDirectory: ".nested-cache" } as any,
        cache: { enabled: true },
      }),
    ).rejects.toThrow(/unreachable/);

    const markerPath =
      "/project/.nested-cache/.cache/turbopack/__turbo_tasks_invalidated_db";
    expect(opfs.files.get(markerPath)).toBeDefined();
  });

  it("reads persistentCaching and cacheDirectory from utoopack.json when build() omits config", async () => {
    const opfs = createMockOpfs({
      "/project/utoopack.json": JSON.stringify({
        persistentCaching: true,
        cacheDirectory: ".custom-cache",
      }),
    });
    opfs.install();
    MockWorker.buildImpl = async () => {
      throw new WebAssembly.RuntimeError("unreachable");
    };

    project = createProject();
    await expect(project.build()).rejects.toThrow(/unreachable/);

    const markerPath =
      "/project/.custom-cache/.cache/turbopack/__turbo_tasks_invalidated_db";
    const markerRaw = opfs.files.get(markerPath);
    expect(markerRaw).toBeDefined();
    expect(JSON.parse(markerRaw!).reason_code).toContain("PANIC");
  });

  it("uses cacheDirectory from utoopack.json when build() forces persistentCaching: true", async () => {
    const opfs = createMockOpfs({
      "/project/utoopack.json": JSON.stringify({
        cacheDirectory: ".override-cache",
      }),
    });
    opfs.install();
    MockWorker.buildImpl = async () => {
      throw new WebAssembly.RuntimeError("unreachable");
    };

    project = createProject();
    await expect(project.build({ persistentCaching: true })).rejects.toThrow(
      /unreachable/,
    );

    const markerPath =
      "/project/.override-cache/.cache/turbopack/__turbo_tasks_invalidated_db";
    const markerRaw = opfs.files.get(markerPath);
    expect(markerRaw).toBeDefined();
    expect(JSON.parse(markerRaw!).reason_code).toContain("PANIC");
  });

  it("does not write an invalidation marker when utoopack.json does not enable persistentCaching", async () => {
    const opfs = createMockOpfs({
      "/project/utoopack.json": JSON.stringify({
        cacheDirectory: ".disabled-cache",
      }),
    });
    opfs.install();
    MockWorker.buildImpl = async () => {
      throw new WebAssembly.RuntimeError("unreachable");
    };

    project = createProject();
    await expect(project.build()).rejects.toThrow(/unreachable/);

    expect(
      opfs.files.has(
        "/project/.disabled-cache/.cache/turbopack/__turbo_tasks_invalidated_db",
      ),
    ).toBe(false);
    expect(
      opfs.files.has(
        "/project/.turbopack/.cache/turbopack/__turbo_tasks_invalidated_db",
      ),
    ).toBe(false);
  });

  it("does not write an invalidation marker when build() explicitly passes persistentCaching: false", async () => {
    const opfs = createMockOpfs({
      "/project/utoopack.json": JSON.stringify({
        persistentCaching: true,
      }),
    });
    opfs.install();
    MockWorker.buildImpl = async () => {
      throw new WebAssembly.RuntimeError("unreachable");
    };

    project = createProject();
    await expect(project.build({ persistentCaching: false })).rejects.toThrow(
      /unreachable/,
    );

    expect(
      opfs.files.has(
        "/project/.turbopack/.cache/turbopack/__turbo_tasks_invalidated_db",
      ),
    ).toBe(false);
  });

  it("writes invalidation marker on worker error after configless dev() using utoopack.json", async () => {
    const opfs = createMockOpfs({
      "/project/utoopack.json": JSON.stringify({
        persistentCaching: true,
        cacheDirectory: ".dev-cache",
      }),
    });
    opfs.install();

    project = createProject();
    await project.dev();
    MockWorker.instances[0].dispatchEvent(new Event("error"));

    const markerPath =
      "/project/.dev-cache/.cache/turbopack/__turbo_tasks_invalidated_db";
    await vi.waitFor(() => {
      expect(opfs.files.has(markerPath)).toBe(true);
    });
    expect(JSON.parse(opfs.files.get(markerPath)!).reason_code).toContain(
      "PANIC",
    );
  });

  it("normalizes Windows-style backslashes in cacheDirectory when writing crash marker", async () => {
    const opfs = createMockOpfs({
      "/project/utoopack.json": JSON.stringify({
        persistentCaching: true,
        cacheDirectory: ".cache\\custom",
      }),
    });
    opfs.install();
    MockWorker.buildImpl = async () => {
      throw new WebAssembly.RuntimeError("unreachable");
    };

    project = createProject();
    await expect(project.build()).rejects.toThrow(/unreachable/);

    const markerPath =
      "/project/.cache/custom/.cache/turbopack/__turbo_tasks_invalidated_db";
    const markerRaw = opfs.files.get(markerPath);
    expect(markerRaw).toBeDefined();
    expect(JSON.parse(markerRaw!).reason_code).toContain("PANIC");
  });
});
