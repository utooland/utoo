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
    let capturedArgs: unknown[] | undefined;
    let resolveCalled!: () => void;
    const called = new Promise<void>((resolve) => {
      resolveCalled = resolve;
    });
    const dev = vi.fn(async (...args: unknown[]) => {
      capturedArgs = args;
      const onUpdate = args[1] as ((result: BuildOutput) => void) | undefined;
      const onSave = args[7] as ((event: any) => void) | undefined;
      await onUpdate?.({ issues: [] });
      await onSave?.({
        saveStatus: "budget-exceeded",
        attemptedRawBytes: 256,
        budgetLimitBytes: 128,
        saveReason: "snapshot raw size (256 bytes) exceeds limit (128 bytes)",
      });
      resolveCalled();
      return { sessionId: 7 };
    });
    const forked = createForkedPair({ dev });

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

    forked.dev({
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

    await called;
    await vi.waitFor(() => {
      expect(onUpdate).toHaveBeenCalledTimes(1);
      expect(onSave).toHaveBeenCalledTimes(1);
    });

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

  it("forwards undefined callbacks and falls back to deprecated persistentCaching: false in dev()", async () => {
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
});
