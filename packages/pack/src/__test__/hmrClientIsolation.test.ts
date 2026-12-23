import { once } from "events";
import fs from "fs";
import { createServer } from "http";
import type { AddressInfo } from "net";
import os from "os";
import path from "path";
import { afterEach, describe, expect, it, vi } from "vitest";
import WebSocket from "ws";

const projectMocks = vi.hoisted(() => {
  const restart = {
    issues: [],
    resource: { headers: null, path: "entry.js" },
    type: "restart",
  };
  const project = {
    entrypointsSubscribe: () =>
      (async function* () {
        yield { apps: [], issues: [], libraries: [] };
      })(),
    hmrEvents: vi.fn(() =>
      (async function* () {
        yield restart;
      })(),
    ),
    onExit: vi.fn(async () => {}),
    shutdown: vi.fn(async () => {}),
    updateInfoSubscribe: () => (async function* () {})(),
    getCompletedTaskCount: vi.fn(() => 0),
  };

  return {
    project,
    projectFactory: vi.fn(() => async () => project),
  };
});

vi.mock("../core/project", () => ({
  projectFactory: projectMocks.projectFactory,
}));

import {
  createHotReloader,
  type HotReloaderInterface,
  type WSLike,
} from "../core/hmr";

type TestClient = WSLike & {
  messages: unknown[];
};

const tempDirs: string[] = [];
let hotReloader: HotReloaderInterface | undefined;

function createClient(): TestClient {
  const messages: unknown[] = [];
  return {
    close: vi.fn(),
    messages,
    send(data) {
      messages.push(JSON.parse(data));
    },
  };
}

afterEach(async () => {
  await hotReloader?.close();
  hotReloader = undefined;
  for (const dir of tempDirs) {
    fs.rmSync(dir, { force: true, recursive: true });
  }
  tempDirs.length = 0;
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

function createTestReloader(persistentCaching?: boolean) {
  const projectPath = fs.mkdtempSync(
    path.join(os.tmpdir(), "utoo-hmr-client-"),
  );
  tempDirs.push(projectPath);
  return createHotReloader(
    {
      config: {
        entry: [],
        output: { clean: true, path: "./dist" },
        persistentCaching,
      },
    } as never,
    projectPath,
    projectPath,
  );
}

describe("HMR client isolation", () => {
  it("validates the origin before upgrading legacy HMR clients", async () => {
    const reloader = await createTestReloader();
    hotReloader = reloader;
    const onUpgrade = vi.fn();
    const server = createServer();
    server.on("upgrade", (req, socket, head) => {
      reloader.onHMR(req, socket, head, onUpgrade);
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const host = `127.0.0.1:${(server.address() as AddressInfo).port}`;
    const url = `ws://${host}/turbopack-hmr`;
    try {
      const blocked = new WebSocket(url, { origin: "http://other.test" });
      await expect(once(blocked, "open")).rejects.toThrow(
        "Unexpected server response: 403",
      );
      expect(onUpgrade).not.toHaveBeenCalled();

      const allowed = new WebSocket(url, { origin: `http://${host}` });
      try {
        await once(allowed, "open");
        expect(onUpgrade).toHaveBeenCalledTimes(1);
      } finally {
        allowed.terminate();
      }
    } finally {
      server.close();
    }
  });

  it("changes the handshake session only when the reloader is replaced", async () => {
    function register(reloader: HotReloaderInterface) {
      const client = createClient();
      reloader.registerClient(client);
      expect(client.messages[0]).toMatchObject({
        action: "turbopack-connected",
        data: { sessionId: expect.any(Number) },
      });
      return (client.messages[0] as { data: { sessionId: number } }).data
        .sessionId;
    }
    hotReloader = await createTestReloader();
    const first = register(hotReloader);
    expect(register(hotReloader)).toBe(first);
    await hotReloader.close();
    hotReloader = await createTestReloader();
    expect(register(hotReloader)).not.toBe(first);
  });

  it("sends a stale subscription restart only to its client", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    hotReloader = await createTestReloader();

    const staleClient = createClient();
    const healthyClient = createClient();
    hotReloader.registerClient(staleClient);
    hotReloader.registerClient(healthyClient);
    staleClient.messages.length = 0;
    healthyClient.messages.length = 0;

    hotReloader.handleClientMessage(
      staleClient,
      JSON.stringify({
        path: "entry.js",
        type: "turbopack-subscribe",
        version: "stale-version",
      }),
    );

    await vi.waitFor(() => {
      expect(staleClient.messages).toContainEqual({
        action: "turbopack-message",
        data: [expect.objectContaining({ type: "restart" })],
      });
    });
    expect(healthyClient.messages).toEqual([]);
  });
});

describe("HMR project shutdown", () => {
  it.each([
    [false, false, "shutdown"],
    [false, true, "onExit"],
    [true, false, "shutdown"],
    [true, true, "shutdown"],
  ] as const)(
    "closes a project (cache=%s, process exit=%s) with %s",
    async (persistentCaching, processExit, expected) => {
      vi.stubEnv("DISABLE_PERSISTENT_CACHE", "0");
      projectMocks.project.shutdown.mockClear();
      projectMocks.project.onExit.mockClear();
      hotReloader = await createTestReloader(persistentCaching);

      await Promise.all([
        hotReloader.close(processExit ? "process-exit" : undefined),
        hotReloader.close(),
      ]);

      expect(projectMocks.project.shutdown).toHaveBeenCalledTimes(
        expected === "shutdown" ? 1 : 0,
      );
      expect(projectMocks.project.onExit).toHaveBeenCalledTimes(
        expected === "onExit" ? 1 : 0,
      );
    },
  );
});
