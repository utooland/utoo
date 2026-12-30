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
    expect(
      resolveScopedProjectPath("/preview-other/index.html", "/preview", "dist"),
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
});
