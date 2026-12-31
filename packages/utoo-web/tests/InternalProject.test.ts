import { compatOptionsFromWebpack } from "@utoo/pack-shared";
import * as comlink from "comlink";
import { describe, expect, it, vi } from "vitest";
import {
  DevTaskTracker,
  releaseComlinkProxy,
} from "../src/project/devTaskTracker";
import { serializeConfigForWasm } from "../src/project/serializeConfig";

const installSpy = vi.hoisted(() => vi.fn(async () => {}));
const disposeSpy = vi.hoisted(() => vi.fn(async () => {}));
const registerWorkerSchedulerSpy = vi.hoisted(() => vi.fn());

vi.mock("../src/utoo", () => ({
  default: vi.fn(async () => {}),
  BuildOptions: class {},
  DirEntryType: {},
  Fs: {},
  initLogFilter: vi.fn(),
  getWasmMemory: vi.fn(() => ({})),
  getWasmModule: vi.fn(() => ({})),
  registerWorkerScheduler: registerWorkerSchedulerSpy,
  Project: {
    install: installSpy,
    dispose: disposeSpy,
  },
}));

import { InternalEndpoint, internalEndpoint } from "../src/project/InternalProject";
import * as loaderWorkerPool from "../src/webpackLoaders/loaderWorkerPool";

describe("DevTaskTracker lifecycle", () => {
  it("frees a delayed HMR RootTask that resolves after stopSession() and preserves the newer session", () => {
    const tracker = new DevTaskTracker();
    const firstRootTask = { free: vi.fn() };
    const staleHmrTask = { free: vi.fn() };
    const nextRootTask = { free: vi.fn() };
    const nextHmrTask = { free: vi.fn() };

    const gen1 = tracker.beginDev();
    const session1 = tracker.commitDev(gen1, firstRootTask);
    const pendingCapture = tracker.captureHmrSubscription();
    expect(pendingCapture).not.toBeNull();

    tracker.stopSession(session1);
    expect(firstRootTask.free).toHaveBeenCalledTimes(1);

    const gen2 = tracker.beginDev();
    const session2 = tracker.commitDev(gen2, nextRootTask);
    const activeCapture = tracker.captureHmrSubscription();
    expect(activeCapture).not.toBeNull();
    expect(
      tracker.commitHmrSubscription(
        activeCapture!,
        "./src/index.tsx",
        nextHmrTask,
      ),
    ).toBe(true);

    // Delayed HMR subscription from session 1 finishes after session 2 subscribed.
    expect(
      tracker.commitHmrSubscription(
        pendingCapture!,
        "./src/index.tsx",
        staleHmrTask,
      ),
    ).toBe(false);
    expect(staleHmrTask.free).toHaveBeenCalledTimes(1);
    expect(nextHmrTask.free).not.toHaveBeenCalled();

    // Closing session 2 still frees session 2's active HMR task cleanly.
    tracker.stopSession(session2);
    expect(nextRootTask.free).toHaveBeenCalledTimes(1);
    expect(nextHmrTask.free).toHaveBeenCalledTimes(1);
  });

  it("returns null capture when no dev session is active and frees stale dev startup tasks", () => {
    const tracker = new DevTaskTracker();
    expect(tracker.captureHmrSubscription()).toBeNull();

    const gen = tracker.beginDev();
    tracker.freeAll();

    const staleRootTask = { free: vi.fn() };
    expect(() => tracker.commitDev(gen, staleRootTask)).toThrow(/AbortError/);
    expect(staleRootTask.free).toHaveBeenCalledTimes(1);
  });

  it("fans out updates to multiple listeners for the same identifier without evicting earlier subscribers", async () => {
    const tracker = new DevTaskTracker();
    const sessionGen = tracker.beginDev();
    const sessionId = tracker.commitDev(sessionGen, { free: vi.fn() });
    const captured = tracker.captureHmrSubscription()!;
    expect(captured).toEqual({ sessionId, generation: sessionGen });

    const iframeUpdates: unknown[] = [];
    const observerUpdates: unknown[] = [];
    const throwingListener = vi.fn(() => {
      throw new Error("observer boom");
    });
    const iframeProxyRelease = vi.fn();
    const observerProxyRelease = vi.fn();

    const iframeListener = Object.assign(
      (u: unknown) => iframeUpdates.push(u),
      { [comlink.releaseProxy]: iframeProxyRelease },
    );
    const observerListener = Object.assign(
      (u: unknown) => observerUpdates.push(u),
      { [comlink.releaseProxy]: observerProxyRelease },
    );

    const firstReg = tracker.registerHmrListener(
      captured,
      "main.js",
      iframeListener,
    );
    expect(firstReg).toEqual({ kind: "start" });

    let resolvePending!: () => void;
    const pending = new Promise<void>((resolve) => {
      resolvePending = resolve;
    });
    tracker.setHmrPending(captured, "main.js", pending);

    // Concurrent second subscription before rootTask commits attaches cleanly.
    const secondReg = tracker.registerHmrListener(
      captured,
      "main.js",
      observerListener,
    );
    expect(secondReg).toEqual({ kind: "attached", pending });

    const hmrTask = { free: vi.fn() };
    expect(tracker.commitHmrSubscription(captured, "main.js", hmrTask)).toBe(
      true,
    );
    resolvePending();
    await pending;

    // Adding a third throwing listener still delivers to all others.
    const thirdReg = tracker.registerHmrListener(
      captured,
      "main.js",
      throwingListener,
    );
    expect(thirdReg).toEqual({ kind: "attached", pending: undefined });
    expect(hmrTask.free).not.toHaveBeenCalled();

    const consoleErrorSpy = vi
      .spyOn(console, "error")
      .mockImplementation(() => {});
    try {
      tracker.dispatchHmrUpdate(captured, "main.js", { hash: "v1" });
    } finally {
      consoleErrorSpy.mockRestore();
    }

    expect(iframeUpdates).toEqual([{ hash: "v1" }]);
    expect(observerUpdates).toEqual([{ hash: "v1" }]);
    expect(throwingListener).toHaveBeenCalledWith({ hash: "v1" });

    tracker.stopSession(sessionId);
    expect(hmrTask.free).toHaveBeenCalledTimes(1);
    expect(iframeProxyRelease).toHaveBeenCalledTimes(1);
    expect(observerProxyRelease).toHaveBeenCalledTimes(1);
  });

  it("isolates identical HMR identifiers across separate DevTaskTracker instances", () => {
    const trackerA = new DevTaskTracker();
    const trackerB = new DevTaskTracker();

    const genA = trackerA.beginDev();
    trackerA.commitDev(genA, { free: vi.fn() });
    const capA = trackerA.captureHmrSubscription()!;

    const genB = trackerB.beginDev();
    trackerB.commitDev(genB, { free: vi.fn() });
    const capB = trackerB.captureHmrSubscription()!;

    const updatesA: unknown[] = [];
    const updatesB: unknown[] = [];
    trackerA.registerHmrListener(capA, "main.js", (u) => updatesA.push(u));
    trackerA.commitHmrSubscription(capA, "main.js", { free: vi.fn() });

    trackerB.registerHmrListener(capB, "main.js", (u) => updatesB.push(u));
    trackerB.commitHmrSubscription(capB, "main.js", { free: vi.fn() });

    trackerA.dispatchHmrUpdate(capA, "main.js", "only-A");
    expect(updatesA).toEqual(["only-A"]);
    expect(updatesB).toEqual([]);

    trackerA.stopSession(capA.sessionId);
    trackerB.dispatchHmrUpdate(capB, "main.js", "still-B");
    expect(updatesB).toEqual(["still-B"]);
  });

  it("cleans up listeners and releases proxies when HMR subscription setup fails", () => {
    const tracker = new DevTaskTracker();
    const gen = tracker.beginDev();
    tracker.commitDev(gen, { free: vi.fn() });
    const cap = tracker.captureHmrSubscription()!;
    const release = vi.fn();
    const listener = Object.assign(() => {}, {
      [comlink.releaseProxy]: release,
    });

    expect(tracker.registerHmrListener(cap, "main.js", listener)).toEqual({
      kind: "start",
    });
    tracker.failHmrSubscription(cap, "main.js");

    expect(release).toHaveBeenCalledTimes(1);
    // Subsequent retry starts a clean channel.
    expect(tracker.registerHmrListener(cap, "main.js", () => {})).toEqual({
      kind: "start",
    });
  });

  it("fences and releases onPersistentCacheSave proxies across sessions", () => {
    const tracker = new DevTaskTracker();
    const saveRelease1 = vi.fn();
    const saveRelease2 = vi.fn();
    const save1 = vi.fn();
    const save2 = vi.fn();
    const cb1 = Object.assign(save1, { [comlink.releaseProxy]: saveRelease1 });
    const cb2 = Object.assign(save2, { [comlink.releaseProxy]: saveRelease2 });

    const gen1 = tracker.beginDev();
    const session1 = tracker.commitDev(gen1, { free: vi.fn() }, undefined, cb1);
    tracker.dispatchPersistentCacheSave(gen1, {
      saveStatus: "written",
      slot: "a",
      generation: 1,
    });
    expect(save1).toHaveBeenCalledTimes(1);

    tracker.stopSession(session1);
    expect(saveRelease1).toHaveBeenCalledTimes(1);

    const gen2 = tracker.beginDev();
    tracker.commitDev(gen2, { free: vi.fn() }, undefined, cb2);
    // Stale event from gen1 is dropped.
    tracker.dispatchPersistentCacheSave(gen1, { saveStatus: "skipped" });
    expect(save1).toHaveBeenCalledTimes(1);
    expect(save2).not.toHaveBeenCalled();

    tracker.dispatchPersistentCacheSave(gen2, {
      saveStatus: "budget-exceeded",
      attemptedRawBytes: 512,
      budgetLimitBytes: 128,
    });
    expect(save2).toHaveBeenCalledTimes(1);

    tracker.freeAll();
    expect(saveRelease2).toHaveBeenCalledTimes(1);

    // Late commitDev after freeAll releases the cache save proxy immediately.
    const staleRelease = vi.fn();
    const staleCb = Object.assign(vi.fn(), {
      [comlink.releaseProxy]: staleRelease,
    });
    expect(() =>
      tracker.commitDev(gen2, { free: vi.fn() }, undefined, staleCb),
    ).toThrow(/AbortError/);
    expect(staleRelease).toHaveBeenCalledTimes(1);
  });

  it("allows local update and save callbacks to be reused in a new session", () => {
    const tracker = new DevTaskTracker();
    const onUpdate = vi.fn();
    const onSave = vi.fn();
    for (let i = 1; i <= 2; i++) {
      const gen = tracker.beginDev(onUpdate, onSave);
      const session = tracker.commitDev(gen, { free: vi.fn() });
      tracker.dispatchDevUpdate(gen, {});
      tracker.dispatchPersistentCacheSave(gen, { saveStatus: "written" });
      tracker.stopSession(session);
      tracker.dispatchDevUpdate(gen, {});
      tracker.dispatchPersistentCacheSave(gen, { saveStatus: "skipped" });
      expect(onUpdate).toHaveBeenCalledTimes(i);
      expect(onSave).toHaveBeenCalledTimes(i);
    }
  });

  it("releases proxies idempotently across repeated releaseComlinkProxy calls", () => {
    const release = vi.fn();
    const proxyFn = Object.assign(() => {}, {
      [comlink.releaseProxy]: release,
    });

    releaseComlinkProxy(proxyFn);
    releaseComlinkProxy(proxyFn);

    expect(release).toHaveBeenCalledTimes(1);
  });

  it("catches both sync throws and async rejections from onUpdate and onPersistentCacheSave", async () => {
    const tracker = new DevTaskTracker();
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on("unhandledRejection", onUnhandled);
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    try {
      const gen1 = tracker.beginDev(
        () => {
          throw new Error("sync update boom");
        },
        () => {
          throw new Error("sync save boom");
        },
      );
      tracker.commitDev(gen1, { free: vi.fn() });
      tracker.dispatchDevUpdate(gen1, { issues: [] });
      tracker.dispatchPersistentCacheSave(gen1, { saveStatus: "written" });

      const gen2 = tracker.beginDev(
        async () => {
          throw new Error("async update boom");
        },
        async () => {
          throw new Error("async save boom");
        },
      );
      tracker.commitDev(gen2, { free: vi.fn() });
      tracker.dispatchDevUpdate(gen2, { issues: [] });
      tracker.dispatchPersistentCacheSave(gen2, { saveStatus: "failed" });
      await new Promise((r) => setTimeout(r, 20));

      expect(unhandled).toEqual([]);
      expect(errorSpy).toHaveBeenCalledTimes(4);
    } finally {
      errorSpy.mockRestore();
      process.off("unhandledRejection", onUnhandled);
    }
  });

  it("transfers callback ownership in beginDev(), releases on abortDev(), and keeps stale abortDev() isolated", () => {
    const tracker = new DevTaskTracker();
    const updateRelease1 = vi.fn();
    const saveRelease1 = vi.fn();
    const update1 = Object.assign(vi.fn(), {
      [comlink.releaseProxy]: updateRelease1,
    });
    const save1 = Object.assign(vi.fn(), {
      [comlink.releaseProxy]: saveRelease1,
    });

    const gen1 = tracker.beginDev(update1, save1);
    tracker.abortDev(gen1);
    expect(updateRelease1).toHaveBeenCalledTimes(1);
    expect(saveRelease1).toHaveBeenCalledTimes(1);

    // Calling abortDev again or after a newer session starts is a safe no-op.
    const updateRelease2 = vi.fn();
    const saveRelease2 = vi.fn();
    const update2 = Object.assign(vi.fn(), {
      [comlink.releaseProxy]: updateRelease2,
    });
    const save2 = Object.assign(vi.fn(), {
      [comlink.releaseProxy]: saveRelease2,
    });

    const gen2 = tracker.beginDev(update2, save2);
    tracker.abortDev(gen1);
    expect(updateRelease1).toHaveBeenCalledTimes(1);
    expect(saveRelease1).toHaveBeenCalledTimes(1);
    expect(updateRelease2).not.toHaveBeenCalled();
    expect(saveRelease2).not.toHaveBeenCalled();

    // Stale commitDev after freeAll throws AbortError without double-releasing.
    tracker.freeAll();
    expect(updateRelease2).toHaveBeenCalledTimes(1);
    expect(saveRelease2).toHaveBeenCalledTimes(1);
    expect(() =>
      tracker.commitDev(gen2, { free: vi.fn() }, update2, save2),
    ).toThrow(/AbortError/);
    expect(updateRelease2).toHaveBeenCalledTimes(1);
    expect(saveRelease2).toHaveBeenCalledTimes(1);
  });

  it("catches rejected dedicated HMR callbacks and keeps the subscription active", async () => {
    const tracker = new DevTaskTracker();
    const generation = tracker.beginDev();
    const sessionId = tracker.commitDev(generation, { free: vi.fn() });
    const cap = tracker.captureHmrSubscription()!;
    const error = new Error("async HMR failed");
    const listener = vi.fn(async () => {}).mockRejectedValueOnce(error);
    const reg = tracker.createDedicatedHmrSubscription(
      cap,
      "entry.js",
      listener,
    );
    if (reg.kind !== "start") {
      throw new Error("expected a dedicated subscription");
    }

    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      tracker.dispatchDedicatedHmrUpdate(cap, reg.subscriptionId, { v: 1 });
      await vi.waitFor(() =>
        expect(log).toHaveBeenCalledWith(
          expect.stringContaining("entry.js"),
          error,
        ),
      );
      tracker.dispatchDedicatedHmrUpdate(cap, reg.subscriptionId, { v: 2 });
      expect(listener).toHaveBeenLastCalledWith({ v: 2 });
    } finally {
      log.mockRestore();
      tracker.stopSession(sessionId);
    }
  });

  it("manages isolated dedicated HMR subscriptions and frees late tasks on early unsubscribe", () => {
    const tracker = new DevTaskTracker();
    const gen = tracker.beginDev();
    const sessionId = tracker.commitDev(gen, { free: vi.fn() });
    const cap = tracker.captureHmrSubscription()!;

    const updates1: unknown[] = [];
    const updates2: unknown[] = [];
    const release1 = vi.fn();
    const release2 = vi.fn();
    const listener1 = Object.assign((u: unknown) => updates1.push(u), {
      [comlink.releaseProxy]: release1,
    });
    const listener2 = Object.assign((u: unknown) => updates2.push(u), {
      [comlink.releaseProxy]: release2,
    });

    const reg1 = tracker.createDedicatedHmrSubscription(
      cap,
      "entry.js",
      listener1,
    );
    const reg2 = tracker.createDedicatedHmrSubscription(
      cap,
      "entry.js",
      listener2,
    );
    expect(reg1.kind).toBe("start");
    expect(reg2.kind).toBe("start");
    if (reg1.kind !== "start" || reg2.kind !== "start") {
      throw new Error("expected start registrations");
    }
    expect(reg1.subscriptionId).not.toBe(reg2.subscriptionId);

    const task1 = { free: vi.fn() };
    const task2 = { free: vi.fn() };
    expect(
      tracker.commitDedicatedHmrSubscription(cap, reg1.subscriptionId, task1),
    ).toBe(true);

    // Unsubscribe reg2 BEFORE its RootTask finishes initializing in WASM.
    expect(tracker.disposeDedicatedHmrSubscription(reg2.subscriptionId)).toBe(
      true,
    );
    expect(release2).toHaveBeenCalledTimes(1);
    expect(
      tracker.commitDedicatedHmrSubscription(cap, reg2.subscriptionId, task2),
    ).toBe(false);
    expect(task2.free).toHaveBeenCalledTimes(1);

    tracker.dispatchDedicatedHmrUpdate(cap, reg1.subscriptionId, { v: 1 });
    tracker.dispatchDedicatedHmrUpdate(cap, reg2.subscriptionId, { v: 2 });
    expect(updates1).toEqual([{ v: 1 }]);
    expect(updates2).toEqual([]);

    // Active unsubscribe frees task1 and releases its Comlink proxy without touching session.
    expect(tracker.disposeDedicatedHmrSubscription(reg1.subscriptionId)).toBe(
      true,
    );
    expect(task1.free).toHaveBeenCalledTimes(1);
    expect(release1).toHaveBeenCalledTimes(1);
    expect(tracker.disposeDedicatedHmrSubscription(reg1.subscriptionId)).toBe(
      false,
    );

    tracker.stopSession(sessionId);
  });
});

describe("InternalEndpoint.install", () => {
  it("forwards maxConcurrentDownloads and omit options to wasm Project.install", async () => {
    installSpy.mockClear();
    const prevWasmInit = internalEndpoint.wasmInit;
    internalEndpoint.wasmInit = Promise.resolve({} as never);

    try {
      await internalEndpoint.install("{}", {
        maxConcurrentDownloads: 6,
        omit: ["dev"],
      });
      expect(installSpy).toHaveBeenCalledWith("{}", 6, ["dev"]);

      await internalEndpoint.install("{}", { omit: ["dev", "optional"] });
      expect(installSpy).toHaveBeenLastCalledWith("{}", undefined, [
        "dev",
        "optional",
      ]);

      await internalEndpoint.install("{}");
      expect(installSpy).toHaveBeenLastCalledWith("{}", undefined, undefined);
    } finally {
      internalEndpoint.wasmInit = prevWasmInit;
    }
  });
});

describe("InternalEndpoint.dispose and loaderWorkerPool lifecycle", () => {
  it("disposes Rust project before terminating loader workers and stops dev session first", async () => {
    const order: string[] = [];
    const endpoint = new InternalEndpoint();
    endpoint.wasmInit = Promise.resolve({} as never);
    endpoint.loaderWorkerPoolInitialized = true;
    endpoint.options = {
      cwd: "/project",
      threadWorkerUrl: "",
    };

    const devTasks = (endpoint as unknown as { devTasks: DevTaskTracker })
      .devTasks;
    const stopSessionSpy = vi
      .spyOn(devTasks, "stopSession")
      .mockImplementation(() => {
        order.push("stopSession");
        return true;
      });
    disposeSpy.mockImplementationOnce(async () => {
      order.push("ProjectInternal.dispose");
    });
    const disposePoolSpy = vi
      .spyOn(loaderWorkerPool, "disposeLoaderWorkerPool")
      .mockImplementation(() => {
        order.push("disposeLoaderWorkerPool");
      });

    try {
      await endpoint.dispose();
      expect(order).toEqual([
        "stopSession",
        "ProjectInternal.dispose",
        "disposeLoaderWorkerPool",
      ]);
      expect(endpoint.loaderWorkerPoolInitialized).toBe(false);
      expect(endpoint.options).toBeUndefined();
    } finally {
      stopSessionSpy.mockRestore();
      disposePoolSpy.mockRestore();
    }
  });

  it("still terminates loader workers in finally when ProjectInternal.dispose rejects", async () => {
    const endpoint = new InternalEndpoint();
    endpoint.wasmInit = Promise.resolve({} as never);
    endpoint.loaderWorkerPoolInitialized = true;
    disposeSpy.mockRejectedValueOnce(new Error("dispose boom"));
    const disposePoolSpy = vi
      .spyOn(loaderWorkerPool, "disposeLoaderWorkerPool")
      .mockImplementation(() => {});

    try {
      await expect(endpoint.dispose()).rejects.toThrow("dispose boom");
      expect(disposePoolSpy).toHaveBeenCalledTimes(1);
      expect(endpoint.loaderWorkerPoolInitialized).toBe(false);
      expect(endpoint.options).toBeUndefined();
    } finally {
      disposePoolSpy.mockRestore();
    }
  });

  it("skips ProjectInternal.dispose when called before mount or after rejected wasmInit", async () => {
    disposeSpy.mockClear();
    const disposePoolSpy = vi
      .spyOn(loaderWorkerPool, "disposeLoaderWorkerPool")
      .mockImplementation(() => {});

    try {
      const unmounted = new InternalEndpoint();
      await unmounted.dispose();
      expect(disposeSpy).not.toHaveBeenCalled();
      expect(disposePoolSpy).toHaveBeenCalledTimes(1);

      const failedMount = new InternalEndpoint();
      failedMount.wasmInit = Promise.reject(new Error("wasm failed"));
      await failedMount.dispose();
      expect(disposeSpy).not.toHaveBeenCalled();
      expect(disposePoolSpy).toHaveBeenCalledTimes(2);
    } finally {
      disposePoolSpy.mockRestore();
    }
  });

  it("blocks creation immediately but keeps existing workers alive until Rust finishes disposing", async () => {
    const endpoint = new InternalEndpoint();
    endpoint.wasmInit = Promise.resolve({} as never);
    const worker = { postMessage: vi.fn(), terminate: vi.fn() };
    const Worker = vi.fn(() => worker);
    vi.stubGlobal("Worker", Worker);
    let finish!: () => void;
    const pending = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const started = new Promise<void>((resolve) => {
      disposeSpy.mockImplementationOnce(() => {
        resolve();
        return pending;
      });
    });
    try {
      await loaderWorkerPool.runLoaderWorkerPool("/project", "/worker.js");
      endpoint.loaderWorkerPoolInitialized = true;
      const create = registerWorkerSchedulerSpy.mock.lastCall![0];
      const request = { options: { filename: "loader.js", cwd: "." } };
      create(request);

      const disposal = endpoint.dispose();
      expect(() => create(request)).toThrow(/disposed/);
      await started;
      expect(() => create(request)).toThrow(/disposed/);
      expect(Worker).toHaveBeenCalledTimes(1);
      expect(worker.postMessage).toHaveBeenCalledTimes(1);
      expect(worker.terminate).not.toHaveBeenCalled();

      finish();
      await disposal;
      expect(worker.terminate).toHaveBeenCalledTimes(1);
    } finally {
      finish();
      vi.unstubAllGlobals();
    }
  });

  it("throws synchronously from the worker creator after disposeLoaderWorkerPool()", async () => {
    registerWorkerSchedulerSpy.mockClear();
    await loaderWorkerPool.runLoaderWorkerPool(
      "/project",
      "data:text/javascript,",
    );
    expect(registerWorkerSchedulerSpy).toHaveBeenCalledTimes(1);
    const creator = registerWorkerSchedulerSpy.mock.calls[0][0] as (
      creation: unknown,
    ) => unknown;

    loaderWorkerPool.disposeLoaderWorkerPool();

    expect(() =>
      creator({ options: { filename: "loader.js", cwd: "." } }),
    ).toThrow(/Loader worker pool has been disposed/);
  });
});

describe("serializeConfigForWasm", () => {
  it("returns undefined or configs without module.rules unchanged", () => {
    expect(serializeConfigForWasm(undefined)).toBeUndefined();

    const simpleConfig = { entry: [], mode: "development" as const };
    expect(serializeConfigForWasm(simpleConfig)).toBe(simpleConfig);
  });

  it("serializes module.rules[].condition including compatOptionsFromWebpack() without mutating caller config", () => {
    const { config: compat } = compatOptionsFromWebpack({
      webpackMode: true,
      module: {
        rules: [
          {
            test: /\.svg$/i,
            exclude: /node_modules/,
            use: ["raw-loader"],
          },
        ],
      },
    });
    const callerConfig = {
      entry: [{ import: "./src/main.tsx" }],
      module: {
        rules: {
          "*.tsx": {
            condition: {
              all: [
                { not: "foreign" as const },
                { path: "./src/main.tsx" },
                { path: /\.tsx$/ },
                { content: /foo/i },
              ],
            },
            loaders: [{ loader: "probe-loader" }],
          },
          ...compat.module!.rules!,
        },
      },
    };

    const serialized = serializeConfigForWasm(callerConfig);
    expect(serialized).toEqual({
      entry: [{ import: "./src/main.tsx" }],
      module: {
        rules: {
          "*.tsx": {
            condition: {
              all: [
                { not: "foreign" },
                { path: { type: "glob", value: "./src/main.tsx" } },
                {
                  path: {
                    type: "regex",
                    value: { source: "\\.tsx$", flags: "" },
                  },
                },
                { content: { source: "foo", flags: "i" } },
              ],
            },
            loaders: [{ loader: "probe-loader" }],
          },
          "*.svg": {
            as: "*.js",
            condition: {
              all: [
                {
                  path: {
                    type: "regex",
                    value: { source: "\\.svg$", flags: "i" },
                  },
                },
                {
                  not: {
                    path: {
                      type: "regex",
                      value: { source: "node_modules", flags: "" },
                    },
                  },
                },
              ],
            },
            loaders: [{ loader: "raw-loader", options: {} }],
          },
        },
      },
    });

    // Idempotent when called again on already-serialized output.
    expect(serializeConfigForWasm(serialized)).toEqual(serialized);

    // Caller object must remain unmutated.
    expect(callerConfig.module.rules["*.tsx"].condition).toEqual({
      all: [
        { not: "foreign" },
        { path: "./src/main.tsx" },
        { path: /\.tsx$/ },
        { content: /foo/i },
      ],
    });
  });

  it("clears activeSessionId in beginDev so a stale stopSession(prevId) cannot abort an in-flight replacement dev()", () => {
    const tracker = new DevTaskTracker();
    const task1 = { free: vi.fn() };
    const task2 = { free: vi.fn() };

    const gen1 = tracker.beginDev();
    const session1Id = tracker.commitDev(gen1, task1);
    expect(tracker.activeSessionId).toBe(session1Id);

    // Replacement dev() begins startup in WASM before commitDev runs.
    const gen2 = tracker.beginDev();
    expect(task1.free).toHaveBeenCalledTimes(1);
    expect(tracker.activeSessionId).toBeNull();
    expect(tracker.captureHmrSubscription()).toBeNull();

    // Late stopDev(session1Id) from the retired session must no-op and leave gen2 intact.
    expect(tracker.stopSession(session1Id)).toBe(false);

    const session2Id = tracker.commitDev(gen2, task2);
    expect(session2Id).toBeGreaterThan(session1Id);
    expect(tracker.activeSessionId).toBe(session2Id);
    expect(task2.free).not.toHaveBeenCalled();
  });
});
