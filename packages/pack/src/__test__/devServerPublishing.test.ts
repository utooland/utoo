import fs from "fs";
import http from "http";
import os from "os";
import path from "path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import WebSocket from "ws";
import type {
  NapiIssue,
  NapiUpdateMessage,
  NapiWrittenEndpoint,
} from "../binding";
import type { Endpoint, RawEntrypoints } from "../core/types";

const projectMocks = vi.hoisted(() => ({ projectFactory: vi.fn() }));

vi.mock("../core/project", () => ({
  projectFactory: projectMocks.projectFactory,
}));
vi.mock("../binding", () => ({}));

import {
  type DevServerBuildContext,
  type DevServerHandle,
  type StartServerOptions,
  serve,
} from "../commands/dev";
import { HtmlPlugin } from "../plugins/HtmlPlugin";

const handles: DevServerHandle[] = [];
const closeStreams: Array<() => Promise<unknown>> = [];
const outputWriteDiagnostic = {
  message: "Failed to write development output. See the terminal for details.",
};
let projectPath: string;
let oldTitle: string;
let oldNodeEnv: string | undefined;

function createStream<T>() {
  const values: T[] = [];
  let pending: ((result: IteratorResult<T>) => void) | undefined;
  let closed = false;
  const stream: AsyncIterableIterator<T> = {
    [Symbol.asyncIterator]() {
      return this;
    },
    next() {
      if (values.length > 0) {
        return Promise.resolve({
          done: false as const,
          value: values.shift()!,
        });
      }
      if (closed) {
        return Promise.resolve({ done: true as const, value: undefined });
      }
      return new Promise((resolve) => {
        pending = resolve;
      });
    },
    async return() {
      closed = true;
      pending?.({ done: true, value: undefined });
      pending = undefined;
      return { done: true, value: undefined };
    },
  };
  closeStreams.push(() => stream.return!());
  return {
    stream,
    push(value: T) {
      if (pending) {
        const resolve = pending;
        pending = undefined;
        resolve({ done: false, value });
      } else {
        values.push(value);
      }
    },
  };
}

function createIssue(severity: "warning" | "error" | "fatal"): NapiIssue {
  return {
    severity,
    stage: "build",
    filePath: "[project]/entry.js",
    title: { type: "text", value: "Publishing fixture diagnostic" },
    description: { type: "text", value: "The current entry cannot compile" },
    documentationLink: "",
    importTraces: [],
  };
}

function createProject(entryNames = ["main"]) {
  const state = { marker: "A", issues: [] as NapiIssue[] };
  const outputDir = path.join(projectPath, "dist");
  const nativeResults: TurbopackResult<RawEntrypoints>[] = [];
  const clientChangeStreams = entryNames.map(() =>
    createStream<TurbopackResult>(),
  );
  const serverChangeStreams = entryNames.map(() =>
    createStream<TurbopackResult>(),
  );
  const entrypoints = createStream<TurbopackResult<RawEntrypoints>>();
  const updates = createStream<NapiUpdateMessage>();
  fs.writeFileSync(path.join(projectPath, "entry.js"), "export default 1;\n");

  function writeAsset(name: string): NapiWrittenEndpoint {
    const clientPath = `${name}.${state.marker.toLowerCase().repeat(8)}.js`;
    fs.mkdirSync(outputDir, { recursive: true });
    fs.writeFileSync(
      path.join(outputDir, clientPath),
      `window.marker = ${JSON.stringify(state.marker)};`,
    );
    return {
      type: "nodejs",
      entryPath: "server.js",
      clientPaths: [clientPath],
      serverPaths: [],
      config: {},
    };
  }

  function createEndpoint(index: number): Endpoint {
    return {
      writeToDisk: vi.fn(async () => ({
        ...writeAsset(entryNames[index]),
        issues: [...state.issues],
      })),
      clientChanged: vi.fn(async () => clientChangeStreams[index].stream),
      serverChanged: vi.fn(async () => serverChangeStreams[index].stream),
    };
  }

  const subscribedEndpoints = entryNames.map((_, index) =>
    createEndpoint(index),
  );
  entrypoints.push({ apps: subscribedEndpoints, libraries: [], issues: [] });
  const project = {
    entrypointsSubscribe: () => entrypoints.stream,
    writeAllEntrypointsToDisk: vi.fn(async () => {
      // The binding creates new EndpointImpl objects for every all-write result.
      const result = {
        apps: entryNames.map((_, index) => createEndpoint(index)),
        libraries: [],
        appPaths: entryNames.map(writeAsset),
        libraryPaths: [],
        issues: [...state.issues],
      };
      fs.writeFileSync(
        path.join(outputDir, "stats.json"),
        JSON.stringify({ assets: result.appPaths[0].clientPaths }),
      );
      nativeResults.push(result);
      return result;
    }),
    activateLazyChunk: vi.fn(async (_chunkPath: string) => true),
    updateInfoSubscribe: () => updates.stream,
    onExit: vi.fn(async () => {}),
    shutdown: vi.fn(async () => {}),
  };
  projectMocks.projectFactory.mockReturnValue(async () => project);
  return {
    clientChanges: clientChangeStreams[0],
    clientChangeStreams,
    serverChangeStreams,
    nativeResults,
    project,
    state,
    subscribedEndpoints,
    subscribedEndpoint: subscribedEndpoints[0],
    updates,
  };
}

async function getAvailablePort(): Promise<number> {
  const server = http.createServer();
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  await new Promise<void>((resolve, reject) => {
    server.close((error) => (error ? reject(error) : resolve()));
  });
  if (!address || typeof address === "string") {
    throw new Error("Expected a TCP listener address");
  }
  return address.port;
}

async function startServer(
  options: Partial<StartServerOptions> = {},
  stats = false,
  entryNames = ["main"],
  { withServer = false, lazyDynamicImports = false } = {},
) {
  const handle = await serve(
    {
      tracing: false,
      config: {
        entry: entryNames.map((name) => ({
          name,
          import: "./entry.js",
          html: { filename: name === "main" ? "index.html" : `${name}.html` },
        })),
        output: { path: "./dist", clean: true },
        ...(withServer ? { server: { entry: "./entry.js" } } : {}),
        ...(lazyDynamicImports ? { devServer: { lazyDynamicImports } } : {}),
        persistentCaching: false,
        stats,
      },
    },
    projectPath,
    projectPath,
    {
      port: await getAvailablePort(),
      hostname: "127.0.0.1",
      handleSignals: false,
      returnHandle: true,
      logServerInfo: false,
      ...options,
    },
  );
  handles.push(handle);
  return handle;
}

async function readHttp(handle: DevServerHandle, pathname = "/index.html") {
  const response = await fetch(
    `http://${handle.hostname}:${handle.port}${pathname}`,
  );
  expect(response.status).toBe(200);
  return response.text();
}

async function connectHmr(handle: DevServerHandle) {
  const messages: unknown[] = [];
  const socket = new WebSocket(
    `ws://${handle.hostname}:${handle.port}/turbopack-hmr`,
    { origin: `http://${handle.hostname}:${handle.port}` },
  );
  socket.on("message", (data) => messages.push(JSON.parse(data.toString())));
  await new Promise<void>((resolve, reject) => {
    socket.once("open", resolve);
    socket.once("error", reject);
  });
  return { messages, socket };
}

async function expectHmrSync(handle: DevServerHandle, errors: unknown[]) {
  const { messages, socket } = await connectHmr(handle);
  try {
    await vi.waitFor(() => {
      expect(messages.at(-1)).toMatchObject({ action: "sync", errors });
    });
  } finally {
    socket.terminate();
  }
}

beforeEach(() => {
  projectPath = fs.mkdtempSync(path.join(os.tmpdir(), "utoo-dev-publishing-"));
  oldTitle = process.title;
  oldNodeEnv = process.env.NODE_ENV;
  projectMocks.projectFactory.mockReset();
});

afterEach(async () => {
  await Promise.allSettled(handles.splice(0).map((handle) => handle.close()));
  await Promise.all(closeStreams.splice(0).map((close) => close()));
  fs.rmSync(projectPath, { recursive: true, force: true });
  process.title = oldTitle;
  if (oldNodeEnv === undefined) delete process.env.NODE_ENV;
  else process.env.NODE_ENV = oldNodeEnv;
  vi.restoreAllMocks();
});

describe("dev server publishing pipeline", () => {
  it("drains sibling endpoint writes before releasing an initially failing project", async () => {
    const names = ["main", "other"];
    const fixture = createProject(names);
    const error = new Error("Initial endpoint failed");
    const [first, second] = fixture.subscribedEndpoints;
    vi.mocked(first.writeToDisk).mockRejectedValueOnce(error);
    const write = vi.mocked(second.writeToDisk).getMockImplementation()!;
    let release!: () => void;
    vi.mocked(second.writeToDisk).mockImplementationOnce(async () => {
      await new Promise<void>((resolve) => {
        release = resolve;
      });
      return write();
    });
    const onBuild = vi.fn();
    const result = startServer({ onBuild }, false, names).catch(
      (cause) => cause,
    );
    try {
      await vi.waitFor(() => expect(second.writeToDisk).toHaveBeenCalledOnce());
      expect(fixture.project.shutdown).not.toHaveBeenCalled();
    } finally {
      release();
    }
    expect(await result).toBe(error);
    expect(fixture.project.shutdown).toHaveBeenCalledOnce();
    expect(onBuild).not.toHaveBeenCalled();
  });

  it("coalesces queued endpoint changes and publishes their targets after a single stats write", async () => {
    const names = ["main", "other"];
    const fixture = createProject(names);
    const onBuild = vi.fn();
    const handle = await startServer({ onBuild }, true, names, {
      withServer: true,
    });
    expect(onBuild.mock.calls[0][0]).toMatchObject({
      revision: 1,
      changedTargets: ["client", "server"],
      isRebuild: false,
    });
    let release!: () => void;
    onBuild.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          release = resolve;
        }),
    );
    try {
      fixture.serverChangeStreams[0].push({ issues: [] });
      await vi.waitFor(() => expect(onBuild).toHaveBeenCalledTimes(2));
      expect(onBuild.mock.calls[1][0]).toMatchObject({
        revision: 2,
        changedTargets: ["server"],
      });
      fixture.clientChangeStreams[0].push({ issues: [] });
      fixture.clientChangeStreams[1].push({ issues: [] });
      fixture.serverChangeStreams[0].push({ issues: [] });
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(fixture.project.writeAllEntrypointsToDisk).toHaveBeenCalledTimes(
        2,
      );
    } finally {
      release?.();
    }
    await vi.waitFor(() => expect(onBuild).toHaveBeenCalledTimes(3));
    expect(onBuild.mock.calls[2][0]).toMatchObject({
      revision: 3,
      changedTargets: ["client", "server"],
    });
    expect(fixture.project.writeAllEntrypointsToDisk).toHaveBeenCalledTimes(3);
    await handle.writeAllEntrypointsToDisk();
    expect(onBuild.mock.calls[3][0]).toMatchObject({
      revision: 4,
      changedTargets: [],
    });
  });

  it("retains unacknowledged server changes for the next successful publication", async () => {
    const fixture = createProject();
    const onBuild = vi.fn();
    await startServer({ onBuild }, false, ["main"], { withServer: true });
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const failed = new Error("Runtime failed to accept the snapshot");
    onBuild.mockRejectedValueOnce(failed);
    fixture.serverChangeStreams[0].push({ issues: [] });
    await vi.waitFor(() => expect(log).toHaveBeenCalledWith(failed));
    fixture.clientChanges.push({ issues: [] });
    await vi.waitFor(() => expect(onBuild).toHaveBeenCalledTimes(3));
    expect(onBuild.mock.calls[2][0]).toMatchObject({
      revision: 3,
      changedTargets: ["client", "server"],
    });
  });

  it.each(["watch", "explicit"])(
    "closes with a cancelled %s publication and no later output writes",
    async (kind) => {
      const fixture = createProject();
      const onBuild =
        vi.fn<(context: DevServerBuildContext) => Promise<void>>();
      const onFatalError = vi.fn();
      const handle = await startServer({ onBuild, onFatalError }, true);
      const log = vi.spyOn(console, "error").mockImplementation(() => {});
      let rejectBuild!: (error: Error) => void;
      onBuild.mockImplementationOnce(
        () =>
          new Promise<void>((_resolve, reject) => {
            rejectBuild = reject;
          }),
      );

      try {
        const write =
          kind === "explicit"
            ? handle
                .writeAllEntrypointsToDisk()
                .catch((error: unknown) => error)
            : undefined;
        if (!write) fixture.clientChanges.push({ issues: [] });
        await vi.waitFor(() => expect(onBuild).toHaveBeenCalledTimes(2));
        const context = onBuild.mock.calls[1][0];
        fixture.clientChanges.push({ issues: [] });
        await new Promise<void>((resolve) => setImmediate(resolve));
        expect(fixture.project.writeAllEntrypointsToDisk).toHaveBeenCalledTimes(
          2,
        );

        let closingFromAbort: Promise<void> | undefined;
        context.signal.addEventListener("abort", () => {
          closingFromAbort = handle.close();
        });
        const closing = handle.close();
        expect(handle.close()).toBe(closing);
        await vi.waitFor(() =>
          expect(fixture.project.shutdown).toHaveBeenCalledOnce(),
        );
        await closing;
        expect(context.signal.aborted).toBe(true);
        expect(closingFromAbort).toBe(closing);
        if (write) expect(await write).toMatchObject({ name: "AbortError" });
        expect(fixture.project.writeAllEntrypointsToDisk).toHaveBeenCalledTimes(
          2,
        );
        expect(onBuild).toHaveBeenCalledTimes(2);
      } finally {
        rejectBuild?.(new Error("The host stopped publishing"));
      }

      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(log).not.toHaveBeenCalled();
      expect(onFatalError).not.toHaveBeenCalled();
    },
  );

  it.each([false, true])(
    "awaits initial client output and callback before onReady (stats: %s)",
    async (stats) => {
      const fixture = createProject();
      const onReady = vi.fn();
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const onClientBuild = vi.fn(async (context) => {
        if (context.isRebuild) return;
        expect(fixture.subscribedEndpoint.clientChanged).toHaveBeenCalledOnce();
        expect(context).toEqual({
          clientPaths: ["main.aaaaaaaa.js"],
          isRebuild: false,
        });
        expect(
          fs.readFileSync(path.join(projectPath, "dist/index.html"), "utf8"),
        ).toContain('src="main.aaaaaaaa.js"');
        expect(
          fs.readFileSync(
            path.join(projectPath, "dist/main.aaaaaaaa.js"),
            "utf8",
          ),
        ).toContain('"A"');
        if (stats) {
          expect(
            JSON.parse(
              fs.readFileSync(
                path.join(projectPath, "dist/stats.json"),
                "utf8",
              ),
            ),
          ).toEqual({ assets: ["main.aaaaaaaa.js"] });
        }
        await gate;
      });
      const starting = startServer({ onClientBuild, onReady }, stats);
      try {
        await vi.waitFor(() => expect(onClientBuild).toHaveBeenCalledOnce());
        expect(onReady).not.toHaveBeenCalled();
        fixture.state.marker = "B";
        fixture.clientChanges.push({ issues: [] });
      } finally {
        release();
      }
      await starting;
      expect(onReady).toHaveBeenCalledOnce();
      await vi.waitFor(() =>
        expect(onClientBuild).toHaveBeenLastCalledWith({
          clientPaths: ["main.bbbbbbbb.js"],
          isRebuild: true,
        }),
      );
    },
  );

  it("rejects startup and closes the project if the initial callback fails", async () => {
    const fixture = createProject();
    const error = new Error("Framework HTML failed");
    await expect(
      startServer({
        onClientBuild: () => {
          throw error;
        },
      }),
    ).rejects.toBe(error);
    expect(fixture.project.shutdown).toHaveBeenCalledOnce();
  });

  it("publishes HTML with fresh content hashes and preserves the native result", async () => {
    const fixture = createProject();
    const handle = await startServer();
    expect(await readHttp(handle)).toContain('src="main.aaaaaaaa.js"');
    fixture.state.marker = "B";
    fixture.state.issues = [createIssue("warning")];

    const written = await handle.writeAllEntrypointsToDisk();

    expect(written).toBe(fixture.nativeResults[0]);
    expect(written.issues).toEqual(fixture.state.issues);
    expect(written.apps?.[0]).not.toBe(fixture.subscribedEndpoint);
    expect(written.appPaths?.[0].clientPaths).toEqual(["main.bbbbbbbb.js"]);
    const html = await readHttp(handle);
    expect(html).toContain('src="main.bbbbbbbb.js"');
    expect(html).not.toContain("main.aaaaaaaa.js");
    expect(await readHttp(handle, "/main.bbbbbbbb.js")).toContain('"B"');
  });

  it.each([false, true])(
    "publishes rebuilds without a browser (stats: %s)",
    async (stats) => {
      const fixture = createProject();
      const onClientBuild = vi.fn();
      const handle = await startServer({ onClientBuild }, stats);
      fixture.state.marker = "B";
      await handle.writeAllEntrypointsToDisk();

      fixture.state.marker = "C";
      fixture.clientChanges.push({ issues: [] });

      await vi.waitFor(() => {
        const html = fs.readFileSync(
          path.join(projectPath, "dist/index.html"),
          "utf8",
        );
        expect(html).toContain('src="main.cccccccc.js"');
        expect(html).not.toContain("main.bbbbbbbb.js");
      });
      expect(await readHttp(handle)).toContain('src="main.cccccccc.js"');
      expect(await readHttp(handle, "/main.cccccccc.js")).toContain('"C"');
      expect(onClientBuild).toHaveBeenLastCalledWith({
        clientPaths: ["main.cccccccc.js"],
        isRebuild: true,
      });
    },
  );

  it.each(["error", "fatal"] as const)(
    "waits for another entrypoint's %s to recover before publication, allowing warnings",
    async (severity) => {
      const entryNames = ["main", "other"];
      const fixture = createProject(entryNames);
      const onClientBuild = vi.fn();
      const handle = await startServer({ onClientBuild }, false, entryNames);
      fixture.clientChangeStreams[1].push({ issues: [createIssue(severity)] });
      fixture.state.marker = "B";
      fixture.clientChanges.push({ issues: [] });

      await vi.waitFor(() => {
        expect(
          fs.readFileSync(path.join(projectPath, "dist/index.html"), "utf8"),
        ).toContain('src="main.bbbbbbbb.js"');
      });
      expect(await readHttp(handle, "/other.html")).toContain(
        'src="other.aaaaaaaa.js"',
      );
      expect(onClientBuild).toHaveBeenCalledOnce();

      fixture.state.marker = "C";
      fixture.clientChangeStreams[1].push({ issues: [createIssue("warning")] });
      await vi.waitFor(() => expect(onClientBuild).toHaveBeenCalledTimes(2));
      expect(onClientBuild).toHaveBeenLastCalledWith({
        clientPaths: ["main.bbbbbbbb.js", "other.cccccccc.js"],
        isRebuild: true,
      });
    },
  );

  it("serializes client publication with later writes and recovers after callback failures", async () => {
    const fixture = createProject();
    const onClientBuild = vi.fn();
    const handle = await startServer({ onClientBuild });
    const error = new Error("Framework HTML failed");
    let rejectBuild!: (reason: Error) => void;
    onClientBuild.mockImplementationOnce(
      () =>
        new Promise((_resolve, reject) => {
          rejectBuild = reject;
        }),
    );
    fixture.state.marker = "B";
    const outcome = handle
      .writeAllEntrypointsToDisk()
      .catch((reason) => reason);
    try {
      await vi.waitFor(() => expect(onClientBuild).toHaveBeenCalledTimes(2));
      fixture.state.marker = "C";
      fixture.clientChanges.push({ issues: [] });
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(fixture.subscribedEndpoint.writeToDisk).toHaveBeenCalledOnce();
      expect(await readHttp(handle)).toContain('src="main.bbbbbbbb.js"');
    } finally {
      rejectBuild?.(error);
    }
    expect(await outcome).toBe(error);
    await vi.waitFor(() =>
      expect(onClientBuild).toHaveBeenLastCalledWith({
        clientPaths: ["main.cccccccc.js"],
        isRebuild: true,
      }),
    );

    const logError = vi.spyOn(console, "error").mockImplementation(() => {});
    onClientBuild.mockRejectedValueOnce(error);
    fixture.clientChanges.push({ issues: [] });
    await vi.waitFor(() => expect(logError).toHaveBeenCalledWith(error));
    fixture.state.marker = "D";
    fixture.clientChanges.push({ issues: [] });
    await vi.waitFor(() =>
      expect(onClientBuild).toHaveBeenLastCalledWith({
        clientPaths: ["main.dddddddd.js"],
        isRebuild: true,
      }),
    );
  });

  it("finishes an in-flight write without calling onClientBuild after close", async () => {
    const fixture = createProject();
    const onClientBuild = vi.fn();
    const handle = await startServer({ onClientBuild });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const generate = vi
      .spyOn(HtmlPlugin.prototype, "generate")
      .mockImplementationOnce(() => gate);
    try {
      fixture.clientChanges.push({ issues: [] });
      await vi.waitFor(() => expect(generate).toHaveBeenCalledOnce());
      const closing = handle.close();
      expect(fixture.project.shutdown).not.toHaveBeenCalled();
      release();
      await closing;
    } finally {
      release();
    }
    expect(fixture.project.shutdown).toHaveBeenCalledOnce();
    expect(onClientBuild).toHaveBeenCalledOnce();
  });

  it("awaits HTML generation, propagates its failure, and can publish again", async () => {
    const fixture = createProject();
    const handle = await startServer();
    const error = new Error("HTML output is temporarily unavailable");
    let rejectHtml!: (reason: Error) => void;
    const htmlGate = new Promise<void>((_resolve, reject) => {
      rejectHtml = reject;
    });
    void htmlGate.catch(() => {});
    const started = vi.fn();
    vi.spyOn(HtmlPlugin.prototype, "generate").mockImplementationOnce(
      async () => {
        started();
        await htmlGate;
      },
    );
    fixture.state.marker = "B";
    let settled = false;
    const outcome = handle.writeAllEntrypointsToDisk().then(
      (value) => {
        settled = true;
        return { status: "fulfilled", value };
      },
      (reason) => {
        settled = true;
        return { status: "rejected", reason };
      },
    );

    try {
      await vi.waitFor(() => expect(started).toHaveBeenCalledOnce());
      expect(settled).toBe(false);
      expect(await readHttp(handle)).toContain('src="main.aaaaaaaa.js"');
    } finally {
      rejectHtml(error);
    }
    expect(await outcome).toEqual({ status: "rejected", reason: error });

    fixture.state.marker = "C";
    await handle.writeAllEntrypointsToDisk();
    expect(await readHttp(handle)).toContain('src="main.cccccccc.js"');
  });

  it("reports an HTML write failure after native output succeeds", async () => {
    const fixture = createProject();
    const onClientBuild = vi.fn();
    const handle = await startServer({ onClientBuild });
    const client = await connectHmr(handle);
    const htmlPath = path.join(projectPath, "dist/index.html");
    try {
      fs.unlinkSync(htmlPath);
      fs.mkdirSync(htmlPath);
      fixture.state.marker = "B";

      await expect(handle.writeAllEntrypointsToDisk()).rejects.toThrow();
      expect(await readHttp(handle, "/main.bbbbbbbb.js")).toContain('"B"');
      expect(onClientBuild).toHaveBeenCalledOnce();
      await vi.waitFor(() => {
        expect(client.messages.at(-1)).toMatchObject({
          action: "built",
          errors: [outputWriteDiagnostic],
        });
      });
      await expectHmrSync(handle, [outputWriteDiagnostic]);

      fs.rmdirSync(htmlPath);
      await handle.writeAllEntrypointsToDisk();
      expect(await readHttp(handle)).toContain('src="main.bbbbbbbb.js"');
      expect(onClientBuild).toHaveBeenCalledTimes(2);
      await vi.waitFor(() => {
        expect(client.messages.at(-1)).toMatchObject({
          action: "built",
          errors: [],
        });
      });
      await expectHmrSync(handle, []);
    } finally {
      client.socket.terminate();
    }
  });

  it.each(["error", "fatal"] as const)(
    "rejects %s diagnostics before publishing HTML and recovers on success",
    async (severity) => {
      const fixture = createProject();
      const onClientBuild = vi.fn();
      const handle = await startServer({ onClientBuild });
      fixture.state.marker = "B";
      fixture.state.issues = [createIssue(severity)];

      await expect(handle.writeAllEntrypointsToDisk()).rejects.toMatchObject({
        name: "ModuleBuildError",
        message: expect.stringContaining("Publishing fixture diagnostic"),
      });
      expect(await readHttp(handle)).toContain('src="main.aaaaaaaa.js"');
      expect(onClientBuild).toHaveBeenCalledOnce();

      fixture.state.marker = "C";
      fixture.state.issues = [];
      const written = await handle.writeAllEntrypointsToDisk();
      expect(written.issues).toEqual([]);
      expect(await readHttp(handle)).toContain('src="main.cccccccc.js"');
      expect(onClientBuild).toHaveBeenCalledTimes(2);
    },
  );

  it.each([false, true])(
    "reports late write diagnostics to unsubscribed and reconnecting HMR clients (stats: %s)",
    async (stats) => {
      const fixture = createProject();
      const handle = await startServer({}, stats);
      const logError = vi.spyOn(console, "error").mockImplementation(() => {});
      const client = await connectHmr(handle);
      const diagnostic = expect.objectContaining({
        message: expect.stringContaining("Publishing fixture diagnostic"),
      });

      async function finishNativeBuild(errors: unknown[]) {
        client.messages.length = 0;
        fixture.updates.push({ updateType: "start" });
        fixture.updates.push({
          updateType: "end",
          value: { duration: 1, tasks: 1 },
        });
        await vi.waitFor(() => {
          expect(client.messages.at(-1)).toMatchObject({
            action: "built",
            errors,
          });
        });
      }

      try {
        // The native end event arrives before the background write result.
        await finishNativeBuild([]);
        fixture.state.issues = [createIssue("error")];
        fixture.clientChanges.push({ issues: [] });
        await vi.waitFor(() => {
          expect(logError).toHaveBeenCalledWith(
            expect.objectContaining({ name: "ModuleBuildError" }),
          );
          expect(client.messages.at(-1)).toMatchObject({
            action: "built",
            errors: [diagnostic],
          });
        });

        await expectHmrSync(handle, [diagnostic]);

        await finishNativeBuild([diagnostic]);
        fixture.state.issues = [];
        fixture.clientChanges.push({ issues: [] });
        await vi.waitFor(() => {
          expect(client.messages.at(-1)).toMatchObject({
            action: "built",
            errors: [],
          });
        });
      } finally {
        client.socket.terminate();
      }
    },
  );

  it("serves a healthy entry's latest lazy manifest after a full write fails", async () => {
    const manifest = "lazy-compilation-manifest";
    const entryNames = ["main", manifest];
    const fixture = createProject(entryNames);
    const onClientBuild = vi.fn();
    const handle = await startServer({ onClientBuild }, false, entryNames, {
      lazyDynamicImports: true,
    });
    vi.spyOn(console, "error").mockImplementation(() => {});
    fixture.state.issues = [createIssue("error")];
    await expect(handle.writeAllEntrypointsToDisk()).rejects.toMatchObject({
      name: "ModuleBuildError",
    });
    const healthyWrite = vi.mocked(fixture.subscribedEndpoints[1].writeToDisk);
    const write = healthyWrite.getMockImplementation()!;
    healthyWrite.mockImplementation(async () => ({
      ...(await write()),
      issues: [],
    }));
    fixture.state.marker = "B";

    expect(await readHttp(handle, `/${manifest}.aaaaaaaa.js`)).toContain('"B"');
    expect(fixture.project.writeAllEntrypointsToDisk).toHaveBeenCalledOnce();
    expect(onClientBuild).toHaveBeenCalledOnce();
    await expectHmrSync(handle, [
      expect.objectContaining({
        message: expect.stringContaining("Publishing fixture diagnostic"),
      }),
    ]);
  });

  it.each([false, true])(
    "publishes rejected native writes to HMR and clears them on recovery (stats: %s)",
    async (stats) => {
      const fixture = createProject();
      const onClientBuild = vi.fn();
      const handle = await startServer({ onClientBuild }, stats);
      const logError = vi.spyOn(console, "error").mockImplementation(() => {});
      const client = await connectHmr(handle);
      const error = new Error("ENOSPC: fixture output write failed");
      const write = stats
        ? fixture.project.writeAllEntrypointsToDisk
        : vi.mocked(fixture.subscribedEndpoint.writeToDisk);

      try {
        fixture.updates.push({ updateType: "start" });
        fixture.updates.push({
          updateType: "end",
          value: { duration: 1, tasks: 1 },
        });
        await vi.waitFor(() => {
          expect(client.messages.at(-1)).toMatchObject({
            action: "built",
            errors: [],
          });
        });

        write.mockRejectedValueOnce(error);
        fixture.state.marker = "B";
        fixture.clientChanges.push({ issues: [] });
        await vi.waitFor(() => {
          expect(logError).toHaveBeenCalledWith(error);
          expect(client.messages.at(-1)).toMatchObject({
            action: "built",
            errors: [outputWriteDiagnostic],
          });
          expect(JSON.stringify(client.messages.at(-1))).not.toContain(
            error.message,
          );
        });
        await expectHmrSync(handle, [outputWriteDiagnostic]);
        expect(onClientBuild).toHaveBeenCalledOnce();
        expect(await readHttp(handle)).toContain('src="main.aaaaaaaa.js"');

        fixture.clientChanges.push({ issues: [] });
        await vi.waitFor(() => {
          expect(client.messages.at(-1)).toMatchObject({
            action: "built",
            errors: [],
          });
          expect(onClientBuild).toHaveBeenCalledTimes(2);
        });
        await expectHmrSync(handle, []);
        expect(await readHttp(handle)).toContain('src="main.bbbbbbbb.js"');
      } finally {
        client.socket.terminate();
      }
    },
  );
});
