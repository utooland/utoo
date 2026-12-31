import { afterEach, describe, expect, it, vi } from "vitest";
import { SWMessageType } from "../src/message";
import {
  buildProjectResponseHeaders,
  resolveMimeType,
  resolveScopedProjectPath,
} from "../src/serviceWorker/index";
import { installServiceWorker } from "../src/serviceWorker/install";

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("ServiceWorker MIME and scope path resolution", () => {
  it("resolves standard web asset MIME types and strips query/hash suffixes", () => {
    expect(resolveMimeType("./dist/logo.svg")).toBe("image/svg+xml");
    expect(resolveMimeType("./dist/logo.SVG?v=123#icon")).toBe("image/svg+xml");
    expect(resolveMimeType("./dist/chunk.mjs")).toBe("application/javascript");
    expect(resolveMimeType("./dist/runtime.wasm")).toBe("application/wasm");
    expect(resolveMimeType("./dist/font.woff2")).toBe("font/woff2");
    expect(resolveMimeType("./dist/banner.png")).toBe("image/png");
    expect(resolveMimeType("./dist/styles.css?hmr=1")).toBe("text/css");
    expect(resolveMimeType("./dist/index.html")).toBe("text/html");
    expect(resolveMimeType("./dist/README")).toBe("application/octet-stream");
  });

  it("normalizes trailing slashes on scope and targetDirToCwd and enforces path boundaries", () => {
    expect(
      resolveScopedProjectPath("/preview/index.html", "/preview", "dist"),
    ).toBe("dist/index.html");
    expect(
      resolveScopedProjectPath("/preview/index.html", "/preview/", "dist/"),
    ).toBe("dist/index.html");
    expect(resolveScopedProjectPath("/preview", "/preview/", "dist/")).toBe(
      "dist/index.html",
    );
    expect(resolveScopedProjectPath("/preview/", "/preview/", "dist/")).toBe(
      "dist/index.html",
    );
    expect(resolveScopedProjectPath("/preview/", "/preview", "dist")).toBe(
      "dist/index.html",
    );
    expect(resolveScopedProjectPath("/", "/", "dist")).toBe("dist/index.html");
    expect(resolveScopedProjectPath("/", "/")).toBe("./index.html");
    expect(
      resolveScopedProjectPath("/preview-other/index.html", "/preview", "dist"),
    ).toBeNull();
    expect(
      resolveScopedProjectPath("/preview-other/", "/preview/", "dist"),
    ).toBeNull();
    expect(resolveScopedProjectPath("/assets/app.js", "/", "./dist/")).toBe(
      "./dist/assets/app.js",
    );
    expect(resolveScopedProjectPath("/main.js", "/")).toBe("./main.js");
  });

  it("disables HTTP caching on ServiceWorker project asset responses", () => {
    expect(buildProjectResponseHeaders("application/javascript")).toEqual({
      "Cache-Control": "no-store",
      "Content-Type": "application/javascript",
    });
    expect(buildProjectResponseHeaders("text/html")).toEqual({
      "Cache-Control": "no-store",
      "Content-Type": "text/html",
      "Cross-Origin-Embedder-Policy": "credentialless",
    });
  });
});

describe("installServiceWorker heartbeat lifecycle", () => {
  it("restores only the active host and its live frames without starting another heartbeat", async () => {
    vi.useFakeTimers();
    const active = { state: "activated", postMessage: vi.fn() };
    const container = Object.assign(new EventTarget(), {
      register: vi.fn(async () => ({
        active,
        addEventListener: vi.fn(),
      })),
    });
    vi.stubGlobal("window", { location: { href: "https://example.test/" } });
    vi.stubGlobal("navigator", { serviceWorker: container });
    const controller = new AbortController();
    await installServiceWorker("/sw.js", "/app", "out", controller.signal);
    const send = (data: object, source: object = active) =>
      container.dispatchEvent(
        Object.assign(new Event("message"), { source, data }),
      );
    active.postMessage.mockClear();
    send({ [SWMessageType.PreviewClient]: "old" });
    send({ [SWMessageType.PreviewClient]: "live" });
    send({ [SWMessageType.PreviewClient]: "old", removed: true });
    send({ [SWMessageType.Reconnect]: true }, {});
    expect(active.postMessage).not.toHaveBeenCalled();
    send({ [SWMessageType.Reconnect]: true });
    expect(active.postMessage).toHaveBeenCalledWith({
      [SWMessageType.HandShake]: true,
      scope: "/app",
      targetDirToCwd: "out",
      clients: ["live"],
    });
    vi.advanceTimersByTime(10_000);
    expect(active.postMessage).toHaveBeenCalledTimes(2);
    controller.abort();
    active.postMessage.mockClear();
    send({ [SWMessageType.Reconnect]: true });
    vi.advanceTimersByTime(10_000);
    expect(active.postMessage).not.toHaveBeenCalled();
  });

  it("deduplicates heartbeat interval and container listener across repeated installs", async () => {
    vi.useFakeTimers();

    const swMessages: unknown[] = [];
    const activeWorker = {
      state: "activated",
      postMessage: vi.fn((msg: unknown) => {
        swMessages.push(msg);
      }),
      addEventListener: vi.fn(),
    } as unknown as ServiceWorker;

    const addListenerSpy = vi.fn();
    const removeListenerSpy = vi.fn();
    const registerSpy = vi.fn(async () => ({
      active: activeWorker,
      installing: null,
      addEventListener: vi.fn(),
    }));

    vi.stubGlobal("window", {
      location: { href: "https://example.test/app" },
    });
    vi.stubGlobal("navigator", {
      serviceWorker: {
        register: registerSpy,
        addEventListener: addListenerSpy,
        removeEventListener: removeListenerSpy,
      },
    });

    const controller = new AbortController();
    await installServiceWorker("/sw.js", "/preview/", "dist", controller.signal);
    await installServiceWorker("/sw.js", "/preview/", "dist", controller.signal);
    await installServiceWorker("/sw.js", "/preview/", "dist", controller.signal);

    // Clear initial handshake messages, then advance 1 heartbeat tick (10s):
    // exactly 1 ping must fire even though installServiceWorker was called 3 times.
    swMessages.length = 0;
    vi.advanceTimersByTime(10_000);
    expect(
      swMessages.filter(
        (m: any) => m && m[SWMessageType.HeartbeatPing] === true,
      ),
    ).toHaveLength(1);

    controller.abort();
    expect(removeListenerSpy).toHaveBeenCalled();

    swMessages.length = 0;
    vi.advanceTimersByTime(20_000);
    expect(swMessages).toHaveLength(0);
  });

  it("produces zero handshakes and zero pings when a Service Worker updates after repeated mount/dispose cycles", async () => {
    vi.useFakeTimers();

    const swMessages: unknown[] = [];
    let updateFoundListeners: Array<{ fn: () => void; signal?: AbortSignal }> =
      [];

    const initialWorker = {
      state: "activated",
      postMessage: vi.fn((msg: unknown) => {
        swMessages.push(msg);
      }),
      addEventListener: vi.fn(),
    } as unknown as ServiceWorker;

    const registration = {
      active: initialWorker,
      waiting: null,
      installing: null as ServiceWorker | null,
      addEventListener: vi.fn(
        (type: string, fn: () => void, opts?: { signal?: AbortSignal }) => {
          if (type === "updatefound") {
            updateFoundListeners.push({ fn, signal: opts?.signal });
            opts?.signal?.addEventListener("abort", () => {
              updateFoundListeners = updateFoundListeners.filter(
                (item) => item.fn !== fn,
              );
            });
          }
        },
      ),
    };

    const registerSpy = vi.fn(async () => registration);
    vi.stubGlobal("window", {
      location: { href: "https://example.test/app" },
    });
    vi.stubGlobal("navigator", {
      serviceWorker: {
        register: registerSpy,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      },
    });

    // Pre-aborted signal must not even call `navigator.serviceWorker.register`.
    const preAborted = new AbortController();
    preAborted.abort();
    await installServiceWorker(
      "/sw.js",
      "/preview/",
      "dist",
      preAborted.signal,
    );
    expect(registerSpy).not.toHaveBeenCalled();

    // Four mount -> install -> active heartbeat -> dispose cycles.
    for (let cycle = 0; cycle < 4; cycle++) {
      const controller = new AbortController();
      await installServiceWorker(
        "/sw.js",
        "/preview/",
        "dist",
        controller.signal,
      );
      swMessages.length = 0;
      vi.advanceTimersByTime(10_000);
      expect(
        swMessages.filter(
          (m: any) => m && m[SWMessageType.HeartbeatPing] === true,
        ),
      ).toHaveLength(1);
      controller.abort();
    }

    // Subsequent worker update after all projects disposed must produce 0 handshakes and 0 pings.
    swMessages.length = 0;
    const stateListeners: Array<{
      fn: (e: unknown) => void;
      signal?: AbortSignal;
    }> = [];
    const updatedWorker = {
      state: "installing",
      postMessage: vi.fn((msg: unknown) => {
        swMessages.push(msg);
      }),
      addEventListener: vi.fn(
        (
          type: string,
          fn: (e: unknown) => void,
          opts?: { signal?: AbortSignal },
        ) => {
          if (type === "statechange") {
            stateListeners.push({ fn, signal: opts?.signal });
          }
        },
      ),
    } as unknown as ServiceWorker;

    registration.installing = updatedWorker;
    for (const listener of [...updateFoundListeners]) {
      if (!listener.signal?.aborted) {
        listener.fn();
      }
    }
    (updatedWorker as any).state = "activated";
    for (const listener of [...stateListeners]) {
      if (!listener.signal?.aborted) {
        listener.fn({ target: updatedWorker });
      }
    }

    vi.advanceTimersByTime(10_000);
    expect(swMessages).toEqual([]);
  });

  it("isolates concurrent installServiceWorker callers with distinct AbortSignals while awaiting activation", async () => {
    vi.useFakeTimers();

    const swMessages: unknown[] = [];
    const stateListeners: Array<{
      fn: (e: unknown) => void;
      signal?: AbortSignal;
    }> = [];
    const installingWorker = {
      state: "installing",
      postMessage: vi.fn((msg: unknown) => {
        swMessages.push(msg);
      }),
      addEventListener: vi.fn(
        (
          type: string,
          fn: (e: unknown) => void,
          opts?: { signal?: AbortSignal },
        ) => {
          if (type === "statechange") {
            stateListeners.push({ fn, signal: opts?.signal });
          }
        },
      ),
    } as unknown as ServiceWorker;

    vi.stubGlobal("window", {
      location: { href: "https://example.test/app" },
    });
    vi.stubGlobal("navigator", {
      serviceWorker: {
        register: vi.fn(async () => ({
          active: null,
          waiting: null,
          installing: installingWorker,
          addEventListener: vi.fn(),
        })),
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      },
    });

    // Case 1: Earlier caller aborts while later caller stays alive.
    const ctrlA = new AbortController();
    const ctrlB = new AbortController();
    let resolvedA = false;
    let resolvedB = false;
    const pA = installServiceWorker("/sw.js", "/preview/", "dist", ctrlA.signal).then(() => {
      resolvedA = true;
    });
    const pB = installServiceWorker("/sw.js", "/preview/", "dist", ctrlB.signal).then(() => {
      resolvedB = true;
    });
    await Promise.resolve();
    await Promise.resolve();

    ctrlA.abort();
    await pA;
    expect(resolvedA).toBe(true);
    expect(resolvedB).toBe(false);

    (installingWorker as any).state = "activated";
    for (const listener of [...stateListeners]) {
      if (!listener.signal?.aborted) {
        listener.fn({ target: installingWorker });
      }
    }
    await pB;
    expect(resolvedB).toBe(true);
    expect(
      swMessages.filter((m: any) => m && m[SWMessageType.HandShake] === true),
    ).toHaveLength(1);
    ctrlB.abort();

    // Case 2: Later caller aborts while earlier caller stays alive -> earlier caller still gets handshake on activation.
    swMessages.length = 0;
    stateListeners.length = 0;
    (installingWorker as any).state = "installing";
    const ctrlC = new AbortController();
    const ctrlD = new AbortController();
    let resolvedC = false;
    const pC = installServiceWorker("/sw.js", "/preview/", "dist", ctrlC.signal).then(() => {
      resolvedC = true;
    });
    const pD = installServiceWorker("/sw.js", "/preview/", "dist", ctrlD.signal);
    await Promise.resolve();
    await Promise.resolve();

    ctrlD.abort();
    await pD;
    expect(resolvedC).toBe(false);
    expect(swMessages).toEqual([]);

    (installingWorker as any).state = "activated";
    for (const listener of [...stateListeners]) {
      if (!listener.signal?.aborted) {
        listener.fn({ target: installingWorker });
      }
    }
    await pC;
    expect(resolvedC).toBe(true);
    expect(
      swMessages.filter((m: any) => m && m[SWMessageType.HandShake] === true),
    ).toHaveLength(1);
    ctrlC.abort();
  });
});
