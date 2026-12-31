import {
  type CompilationError,
  type EntryIssuesMap,
  formatIssue,
  type HMR_ACTION_TYPES,
  HMR_ACTIONS_SENT_TO_BROWSER,
  type ReloadAction,
  type SyncAction,
  type TurbopackConnectedAction,
} from "@utoo/pack-shared";
import { IncomingMessage } from "http";
import { nanoid } from "nanoid";
import type { Socket } from "net";
import { Duplex } from "stream";
import { WebSocketServer } from "ws";
import type { MemoryEvictionMode, NapiWrittenEndpoint } from "../binding";
import type {
  DevServerBuildContext,
  StartServerOptions,
} from "../commands/dev";
import { BundleOptions } from "../config/types";
import { resolveCacheDirectory } from "../utils/cacheDirectory";
import { cleanOutput, getOutputPath } from "../utils/cleanOutput";
import { debounce, getPackPath, processIssues } from "../utils/common";
import {
  isPersistentCachingEnabled,
  isTruthyEnv,
  normalizeTurbopackMemoryEviction,
} from "../utils/env";
import { HtmlGenerationManager } from "../utils/HtmlGenerationManager";
import { processHtmlEntry } from "../utils/htmlEntry";
import { acquirePersistentCacheLock } from "../utils/lockfile";
import { normalizePath } from "../utils/normalizePath";
import { useWorkerThreads } from "../utils/runtimePluginStratety";
import { isNodeTarget } from "../utils/target";
import {
  formatDuration,
  formatTaskCount,
  TaskProgress,
} from "../utils/taskProgress";
import { validateEntryPaths } from "../utils/validateEntry";
import { forwardBrowserLogs, isBrowserLogsMessage } from "./browserLogs";
import { isHmrOriginAllowed } from "./hmrOrigin";
import { consumeHmrSubscription } from "./hmrSubscription";
import { projectFactory } from "./project";
import {
  Endpoint,
  Project,
  RawEntrypoints,
  Update as TurbopackUpdate,
} from "./types";

const wsServer = new WebSocketServer({ noServer: true });

type BuildTarget = DevServerBuildContext["changedTargets"][number];
interface EndpointWriteBatch {
  generation: number;
  endpoints: Set<Endpoint>;
  targets: Set<BuildTarget>;
}

const projectWriteIssueKey = "project";
const projectHtmlWriteKey = "html:project";

export const HMR_CLIENT_MESSAGE_MAX_BYTES = 1_000_000;

export type ParsedHmrClientMessage =
  | { status: "ok"; value: Record<string, unknown> }
  | { status: "malformed" }
  | { status: "too-large" };

/** Normalize and validate messages shared by the legacy and current HMR transports. */
export function parseHmrClientMessage(data: unknown): ParsedHmrClientMessage {
  let serializedData: string;
  if (typeof data === "string") {
    serializedData = data;
  } else if (Buffer.isBuffer(data)) {
    if (data.byteLength > HMR_CLIENT_MESSAGE_MAX_BYTES) {
      return { status: "too-large" };
    }
    serializedData = data.toString("utf8");
  } else if (Array.isArray(data) && data.every(Buffer.isBuffer)) {
    if (
      data.reduce((total, chunk) => total + chunk.byteLength, 0) >
      HMR_CLIENT_MESSAGE_MAX_BYTES
    ) {
      return { status: "too-large" };
    }
    serializedData = Buffer.concat(data).toString("utf8");
  } else if (data instanceof ArrayBuffer) {
    if (data.byteLength > HMR_CLIENT_MESSAGE_MAX_BYTES) {
      return { status: "too-large" };
    }
    serializedData = Buffer.from(data).toString("utf8");
  } else if (ArrayBuffer.isView(data)) {
    if (data.byteLength > HMR_CLIENT_MESSAGE_MAX_BYTES) {
      return { status: "too-large" };
    }
    serializedData = Buffer.from(
      data.buffer,
      data.byteOffset,
      data.byteLength,
    ).toString("utf8");
  } else {
    return { status: "malformed" };
  }

  if (Buffer.byteLength(serializedData) > HMR_CLIENT_MESSAGE_MAX_BYTES) {
    return { status: "too-large" };
  }

  try {
    const value: unknown = JSON.parse(serializedData);
    if (!value || typeof value !== "object" || Array.isArray(value)) {
      return { status: "malformed" };
    }
    return { status: "ok", value: value as Record<string, unknown> };
  } catch {
    return { status: "malformed" };
  }
}

// Re-export HMR types from pack-shared for backward compatibility
export {
  type BuildingAction,
  type BuiltAction,
  type CompilationError,
  type HMR_ACTION_TYPES,
  HMR_ACTIONS_SENT_TO_BROWSER,
  type ReloadAction,
  type SyncAction,
  type TurbopackConnectedAction,
  type TurbopackMessageAction,
} from "@utoo/pack-shared";

export interface WebpackStats {
  hash?: string;
  startTime?: number;
  endTime?: number;
  hasErrors(): boolean;
  hasWarnings(): boolean;
  toJson(options?: any): any;
  toString(options?: any): string;
}

/** Client handle for HMR: any object with send(data) usable as Set/WeakMap key (e.g. ws WebSocket or hono WSContext). */
export interface WSLike {
  send(data: string): void;
  close(code?: number, reason?: string): void;
}

export type HotReloaderCloseReason = "session" | "process-exit";

export interface HotReloaderInterface {
  turbopackProject?: Project;
  serverStats: WebpackStats | null;
  getClientPaths(): string[];
  /** Write current assets, check diagnostics and regenerate their HTML. */
  writeAllEntrypointsToDisk: Project["writeAllEntrypointsToDisk"];
  setHmrServerError(error: Error | null): void;
  clearHmrServerError(): void;
  start(): Promise<void>;
  send(action: HMR_ACTION_TYPES): void;
  /**
   * @deprecated Used by legacy dev server (dev-legacy.ts). Prefer registerClient / unregisterClient / handleClientMessage (e.g. dev.ts).
   */
  onHMR(
    req: IncomingMessage,
    socket: Duplex,
    head: Buffer,
    onUpgrade?: (client: { send(data: string): void }) => void,
  ): void;
  /** Register a client after validating the WebSocket handshake. Call unregisterClient on close. */
  registerClient(ws: WSLike): void;
  /** Unregister and cleanup subscriptions for a client. */
  unregisterClient(ws: WSLike): void;
  /** Handle a message from a client (JSON string). */
  handleClientMessage(ws: WSLike, data: string): void;
  buildFallbackError(): Promise<void>;
  /**
   * Activates a lazily compiled dynamic import by the path of its manifest
   * chunk (relative to the output root) and rewrites the entrypoints that ship
   * it, so the activated manifest is on disk before the request is served.
   * Returns false when the path is not a lazy compilation manifest chunk.
   */
  activateLazyChunk(chunkPath: string): Promise<boolean>;
  close(reason?: HotReloaderCloseReason): Promise<void>;
}

export type ChangeSubscriptions = Map<
  string,
  Promise<AsyncIterableIterator<TurbopackResult>>
>;

export type ReadyIds = Set<string>;

export type StartBuilding = (id: string, forceRebuild: boolean) => () => void;

export type ClientState = {
  hmrPayloads: Map<string, HMR_ACTION_TYPES>;
  turbopackUpdates: TurbopackUpdate[];
  subscriptions: Map<string, AsyncIterator<any>>;
  clientIssues: EntryIssuesMap;
};

export type SendHmr = (id: string, payload: HMR_ACTION_TYPES) => void;

export const FAST_REFRESH_RUNTIME_RELOAD =
  "Fast Refresh had to perform a full reload due to a runtime error.";

function hasBlockingIssues(issues: EntryIssuesMap) {
  for (const issueMap of issues.values()) {
    for (const issue of issueMap.values()) {
      if (issue.severity !== "warning") {
        return true;
      }
    }
  }
  return false;
}

function hasBlockingResultIssues(result: TurbopackResult) {
  return result.issues.some(
    (issue) => issue.severity === "error" || issue.severity === "fatal",
  );
}

function addIssuesToErrors(
  errors: Map<string, CompilationError>,
  issues: EntryIssuesMap,
) {
  for (const issueMap of issues.values()) {
    for (const [key, issue] of issueMap) {
      if (issue.severity === "warning") {
        continue;
      }

      errors.set(key, {
        message: formatIssue(issue, false),
      });
    }
  }
}

function getClientIssueKey(id: string) {
  return `client:${id}`;
}

export async function createHotReloader(
  bundleOptions: BundleOptions,
  projectPath?: string,
  rootPath?: string,
  onClientBuild?: StartServerOptions["onClientBuild"],
  onBuild?: StartServerOptions["onBuild"],
  onFatalError?: StartServerOptions["onFatalError"],
): Promise<HotReloaderInterface> {
  const sessionId = Math.floor(Number.MAX_SAFE_INTEGER * Math.random());
  const resolvedProjectPath = projectPath || process.cwd();
  const resolvedRootPath = rootPath || projectPath || process.cwd();
  const browserToTerminal =
    bundleOptions.config.devServer?.browserToTerminal ?? false;
  processHtmlEntry(bundleOptions.config, resolvedProjectPath);
  validateEntryPaths(bundleOptions.config, resolvedProjectPath);
  await cleanOutput(bundleOptions.config, resolvedProjectPath);

  const watchOptions = {
    hasServerOutput: Boolean(
      bundleOptions.config.server?.entry ||
        bundleOptions.config.server?.function,
    ),
    nodeTarget: isNodeTarget(bundleOptions.config.target),
  };
  const createProject = projectFactory(watchOptions);
  const persistentCaching = isPersistentCachingEnabled(
    bundleOptions.config.persistentCaching,
  );
  const turbopackMemoryEviction = normalizeTurbopackMemoryEviction(
    bundleOptions.config.turbopackMemoryEviction,
  ) as MemoryEvictionMode;
  const smallPreallocation = isTruthyEnv(
    process.env.UTOO_TURBOPACK_SMALL_PREALLOCATION,
  );
  const cacheDirectory = resolveCacheDirectory(
    resolvedProjectPath,
    bundleOptions.config.cacheDirectory,
  );
  const persistentCacheLock = await acquirePersistentCacheLock(
    cacheDirectory,
    "utoo pack dev",
    persistentCaching,
  );

  const resolvedOutputPath = getOutputPath(
    bundleOptions.config,
    resolvedProjectPath,
  );
  const htmlGenerationManager = new HtmlGenerationManager(
    bundleOptions.config,
    resolvedOutputPath,
    bundleOptions.config.output?.publicPath,
  );
  const shouldCreateWebpackStats =
    Boolean(process.env.ANALYZE) || Boolean(bundleOptions.config.stats);
  const showProgress = bundleOptions.tracing ?? true;

  let project: Project;
  try {
    project = await createProject(
      {
        processEnv: bundleOptions.processEnv ?? {},
        watch: {
          ...bundleOptions.watch,
          enable: true,
        },
        dev: true,
        buildId: bundleOptions.buildId || nanoid(),
        tracing: showProgress,
        config: {
          ...bundleOptions.config,
          mode: "development",
          stats: shouldCreateWebpackStats,
          optimization: {
            ...bundleOptions.config.optimization,
            minify: false,
            moduleIds: "named",
          },
          persistentCaching,
          pluginRuntimeStrategy:
            bundleOptions?.config?.pluginRuntimeStrategy ??
            (useWorkerThreads() ? "workerThreads" : "childProcesses"),
        },
        projectPath: normalizePath(resolvedProjectPath),
        rootPath: resolvedRootPath,
        packPath: getPackPath(),
      },
      {
        persistentCaching,
        turbopackMemoryEviction,
        smallPreallocation,
        turbopackGc: bundleOptions.config.turbopackGc,
        cacheDirectory,
      },
    );
  } catch (error) {
    persistentCacheLock?.unlockSync();
    throw error;
  }

  const progress = showProgress ? new TaskProgress(project) : undefined;

  const entrypointsSubscription = project.entrypointsSubscribe();
  let updatesSubscription:
    | ReturnType<Project["updateInfoSubscribe"]>
    | undefined;

  let currentEntriesHandlingResolve: ((value?: unknown) => void) | undefined;
  let rejectInitialWrite: ((error: unknown) => void) | undefined;
  let currentEntriesHandling = new Promise((resolve, reject) => {
    currentEntriesHandlingResolve = resolve;
    rejectInitialWrite = reject;
  });

  let hmrEventHappened = false;
  let hmrHash = 0;

  const clients = new Set<WSLike>();
  const clientStates = new WeakMap<WSLike, ClientState>();
  const currentEntryIssues: EntryIssuesMap = new Map();
  const currentWriteIssues: EntryIssuesMap = new Map();
  const currentWriteFailures = new Set<string>();
  let projectUpdateInProgress = false;
  let lastBroadcastWriteErrors = new Map<string, CompilationError>();
  const backgroundWatchSubscriptions = new Set<
    AsyncIterableIterator<TurbopackResult>
  >();

  let currentWatchedEntrypoints: Endpoint[] = [];
  let currentEntrypoints: RawEntrypoints = {};
  let backgroundWatchersStarted = false;
  let backgroundWatchGeneration = 0;
  let outputWriteTask = Promise.resolve();
  const configuredTargets: BuildTarget[] = watchOptions.nodeTarget
    ? ["server"]
    : watchOptions.hasServerOutput
      ? ["client", "server"]
      : ["client"];
  const unpublishedTargets = new Set<BuildTarget>();
  let revision = 0;
  let pendingBatch: EndpointWriteBatch | undefined;
  let cancelPublication: (() => void) | undefined;
  let closed = false;
  let closePromise: Promise<void> | undefined;

  function reportFatal(error: unknown) {
    if (closed) return;
    if (onFatalError) {
      onFatalError(error instanceof Error ? error : new Error(String(error)));
      return;
    }
    console.error(error);
    process.exit(1);
  }

  function queueOutputWrite<T>(write: () => Promise<T>): Promise<T> {
    const task = outputWriteTask
      .then(() => {
        if (closed) throw new Error("The dev server is closing or closed");
        return write();
      })
      .finally(broadcastLateWriteErrors);
    outputWriteTask = task.then(
      () => {},
      () => {},
    );
    return task;
  }

  function hasBlockingBuildIssues() {
    return (
      currentWriteFailures.size > 0 ||
      hasBlockingIssues(currentEntryIssues) ||
      hasBlockingIssues(currentWriteIssues)
    );
  }

  async function notifyBuild(isRebuild: boolean) {
    // Let HMR clients observe recovery before waiting for host publication.
    broadcastLateWriteErrors();
    if (closed || hasBlockingBuildIssues()) return;
    const clientPaths = hotReloader.getClientPaths();
    if (onBuild) {
      const publication = new AbortController();
      try {
        await new Promise<void>((resolve, reject) => {
          cancelPublication = () => {
            // Close has stopped new writes. Notify the host after the close
            // promise is installed, so its abort handler can also call close().
            queueMicrotask(() => publication.abort());
            resolve();
          };
          Promise.resolve(
            onBuild({
              revision: ++revision,
              isRebuild,
              clientPaths: [...clientPaths],
              changedTargets: configuredTargets.filter((target) =>
                unpublishedTargets.has(target),
              ),
              signal: publication.signal,
            }),
          ).then(resolve, reject);
        });
      } finally {
        cancelPublication = undefined;
      }
      if (closed) return;
      unpublishedTargets.clear();
    }
    if (!closed && clientPaths.length > 0) {
      await onClientBuild?.({ clientPaths, isRebuild });
    }
  }

  function markHmrEvent() {
    if (!progress || hmrEventHappened) {
      return;
    }

    progress.start("Compiling");
    hmrEventHappened = true;
  }

  function finishHmrEvent(duration: number) {
    if (!progress || !hmrEventHappened) {
      return;
    }

    const completedTasks = progress.stop();
    console.log(
      `Compiled in ${formatDuration(duration)} (${formatTaskCount(completedTasks)})`,
    );
    hmrEventHappened = false;
  }

  function sendToClient(client: WSLike, payload: HMR_ACTION_TYPES) {
    client.send(JSON.stringify(payload));
  }

  function sendEnqueuedMessages() {
    if (hasBlockingBuildIssues()) {
      return;
    }

    for (const client of clients) {
      const state = clientStates.get(client);
      if (!state) {
        continue;
      }

      if (hasBlockingIssues(state.clientIssues)) {
        continue;
      }

      for (const payload of state.hmrPayloads.values()) {
        sendToClient(client, payload);
      }
      state.hmrPayloads.clear();

      if (state.turbopackUpdates.length > 0) {
        sendToClient(client, {
          action: HMR_ACTIONS_SENT_TO_BROWSER.TURBOPACK_MESSAGE,
          data: state.turbopackUpdates,
        });
        state.turbopackUpdates.length = 0;
      }
    }
  }
  const sendEnqueuedMessagesDebounce = debounce(sendEnqueuedMessages, 2);

  function getWriteErrors() {
    const errors = new Map<string, CompilationError>();
    addIssuesToErrors(errors, currentWriteIssues);
    if (currentWriteFailures.size > 0) {
      errors.set("output-write-failure", {
        message:
          "Failed to write development output. See the terminal for details.",
      });
    }
    return errors;
  }

  function getBuildErrors(writeErrors = getWriteErrors()) {
    const errors = new Map(writeErrors);
    addIssuesToErrors(errors, currentEntryIssues);
    return errors;
  }

  function broadcastBuilt(writeErrors = getWriteErrors()) {
    sendEnqueuedMessages();
    lastBroadcastWriteErrors = writeErrors;
    const errors = getBuildErrors(writeErrors);

    for (const client of clients) {
      const state = clientStates.get(client);
      if (!state) continue;

      const clientErrors = new Map(errors);
      addIssuesToErrors(clientErrors, state.clientIssues);
      sendToClient(client, {
        action: HMR_ACTIONS_SENT_TO_BROWSER.BUILT,
        hash: String(++hmrHash),
        errors: [...clientErrors.values()],
        warnings: [],
      });
    }
  }

  function broadcastLateWriteErrors() {
    // A native end event may have already broadcast the previous write result.
    if (closed || projectUpdateInProgress) return;

    const errors = getWriteErrors();
    const unchanged =
      errors.size === lastBroadcastWriteErrors.size &&
      [...errors].every(
        ([key, error]) =>
          error.message === lastBroadcastWriteErrors.get(key)?.message,
      );
    if (!unchanged) broadcastBuilt(errors);
  }

  function sendTurbopackMessage(client: WSLike, payload: TurbopackUpdate) {
    const state = clientStates.get(client);
    if (!state) {
      return;
    }

    payload.issues = [];
    state.turbopackUpdates.push(payload);

    markHmrEvent();
    sendEnqueuedMessagesDebounce();
  }

  const writtenEndpointPaths = new Map<Endpoint, NapiWrittenEndpoint>();

  function updateWrittenEndpointPaths(
    endpoints: Endpoint[] | undefined,
    paths: NapiWrittenEndpoint[] | undefined,
  ) {
    if (!endpoints || !paths) {
      return;
    }

    endpoints.forEach((endpoint, index) => {
      const written = paths[index];
      if (written) {
        writtenEndpointPaths.set(endpoint, written);
        htmlGenerationManager.setWrittenEndpointPath(endpoint, written);
      }
    });
  }

  function setEntrypoints(entrypoints: RawEntrypoints) {
    writtenEndpointPaths.clear();
    htmlGenerationManager.setEntrypoints(entrypoints);
    updateWrittenEndpointPaths(entrypoints.apps, entrypoints.appPaths);
    updateWrittenEndpointPaths(entrypoints.libraries, entrypoints.libraryPaths);
  }

  async function trackWriteFailure<T>(
    key: string,
    write: () => Promise<T>,
  ): Promise<T> {
    try {
      const result = await write();
      currentWriteFailures.delete(key);
      return result;
    } catch (error) {
      currentWriteFailures.add(key);
      throw error;
    }
  }

  async function generateAllHtml() {
    await trackWriteFailure(projectHtmlWriteKey, () =>
      htmlGenerationManager.generateAll(),
    );
    for (const key of currentWriteFailures) {
      if (key.startsWith("html:")) currentWriteFailures.delete(key);
    }
  }

  async function writeAllEntrypointsToDisk() {
    const result = await trackWriteFailure(projectWriteIssueKey, () =>
      project.writeAllEntrypointsToDisk(),
    );
    currentWriteIssues.clear();
    processIssues(currentWriteIssues, projectWriteIssueKey, result, true, true);
    currentWriteIssues.delete(projectWriteIssueKey);
    for (const key of currentWriteFailures) {
      if (!key.startsWith("html:")) currentWriteFailures.delete(key);
    }
    // All-write results contain new EndpointImpl objects. Keep the identities
    // used by subscriptions so subsequent endpoint writes update the same HTML groups.
    setEntrypoints({
      ...result,
      apps: currentEntrypoints.apps,
      libraries: currentEntrypoints.libraries,
    });
    await generateAllHtml();
    return result;
  }

  async function writeEntrypointToDisk(
    entrypoint: Endpoint,
    generateHtml = true,
  ) {
    const issueKey = String(currentWatchedEntrypoints.indexOf(entrypoint));
    const result = await trackWriteFailure(issueKey, () =>
      entrypoint.writeToDisk(),
    );
    processIssues(currentWriteIssues, issueKey, result, true, true);
    currentWriteIssues.delete(issueKey);
    writtenEndpointPaths.set(entrypoint, result);
    htmlGenerationManager.setWrittenEndpointPath(entrypoint, result);
    if (generateHtml) {
      await trackWriteFailure(`html:${issueKey}`, () =>
        htmlGenerationManager.generateForEndpoint(entrypoint),
      );
    }
  }

  function needsProjectWrite() {
    // A project-wide failure cannot be cleared by a successful write of one endpoint.
    return (
      shouldCreateWebpackStats ||
      currentWriteIssues.has(projectWriteIssueKey) ||
      currentWriteFailures.has(projectWriteIssueKey) ||
      currentWriteFailures.has(projectHtmlWriteKey)
    );
  }

  async function disposeBackgroundWatchSubscriptions() {
    const subscriptions = [...backgroundWatchSubscriptions];
    backgroundWatchSubscriptions.clear();
    currentEntryIssues.clear();
    await Promise.all(
      subscriptions.map((subscription) => subscription.return?.()),
    );
  }

  async function writeEntrypointsAndHtml(endpoints: Endpoint[]) {
    // A failed endpoint must not release the publication queue while its siblings still write.
    const writes = await Promise.allSettled(
      endpoints.map((endpoint) => writeEntrypointToDisk(endpoint, false)),
    );
    const failed = writes.find((result) => result.status === "rejected");
    if (failed?.status === "rejected") throw failed.reason;
    await generateAllHtml();
  }

  async function flushEndpointBatch(batch: EndpointWriteBatch) {
    await currentEntriesHandling;
    await queueOutputWrite(async () => {
      if (
        pendingBatch !== batch ||
        batch.generation !== backgroundWatchGeneration
      )
        return;
      pendingBatch = undefined;
      for (const target of batch.targets) unpublishedTargets.add(target);
      markHmrEvent();
      if (needsProjectWrite()) {
        await writeAllEntrypointsToDisk();
      } else {
        let failure: { error: unknown } | undefined;
        // Every dirty endpoint needs a new issue snapshot, even after a sibling fails.
        for (const endpoint of batch.endpoints) {
          try {
            await writeEntrypointToDisk(endpoint);
          } catch (error) {
            failure ??= { error };
          }
        }
        if (failure) throw failure.error;
      }
      await notifyBuild(true);
    });
  }

  function scheduleOutputWrite(
    entrypoint: Endpoint,
    generation: number,
    target: BuildTarget,
  ) {
    if (
      !backgroundWatchersStarted ||
      closed ||
      generation !== backgroundWatchGeneration
    ) {
      return;
    }

    if (pendingBatch?.generation === generation) {
      pendingBatch.endpoints.add(entrypoint);
      pendingBatch.targets.add(target);
      return;
    }
    const batch = {
      generation,
      endpoints: new Set([entrypoint]),
      targets: new Set([target]),
    };
    pendingBatch = batch;
    // Native callbacks for both targets and several endpoints can arrive in one turn.
    setImmediate(() => {
      void flushEndpointBatch(batch).catch((error) => {
        if (!closed) console.error(error);
      });
    });
  }

  async function refreshBackgroundWatchers() {
    const generation = ++backgroundWatchGeneration;

    await disposeBackgroundWatchSubscriptions();

    if (!backgroundWatchersStarted || closed) {
      return;
    }

    await Promise.all(
      currentWatchedEntrypoints.map(async (entrypoint) => {
        const [clientChanges, serverChanges] = await Promise.all([
          entrypoint.clientChanged(),
          entrypoint.serverChanged(true),
        ]);

        if (closed || generation !== backgroundWatchGeneration) {
          await Promise.all([
            clientChanges.return?.(),
            serverChanges.return?.(),
          ]);
          return;
        }

        backgroundWatchSubscriptions.add(clientChanges);
        backgroundWatchSubscriptions.add(serverChanges);

        const watchChanges = async (
          subscription: AsyncIterableIterator<TurbopackResult>,
          issueKey: string,
          target: BuildTarget,
        ) => {
          try {
            for await (const data of subscription) {
              if (closed || generation !== backgroundWatchGeneration) {
                return;
              }

              processIssues(currentEntryIssues, issueKey, data, false, true);

              if (hasBlockingResultIssues(data)) {
                markHmrEvent();
                sendEnqueuedMessagesDebounce();
                continue;
              }

              scheduleOutputWrite(entrypoint, generation, target);
            }
          } catch (error) {
            if (!closed && generation === backgroundWatchGeneration) {
              reportFatal(error);
            }
          } finally {
            backgroundWatchSubscriptions.delete(subscription);
            currentEntryIssues.delete(issueKey);
          }
        };

        const entrypointIndex = currentWatchedEntrypoints.indexOf(entrypoint);
        void watchChanges(
          clientChanges,
          `entrypoint:${entrypointIndex}:client`,
          "client",
        );
        void watchChanges(
          serverChanges,
          `entrypoint:${entrypointIndex}:server`,
          "server",
        );
      }),
    );
  }

  async function subscribeToHmrEvents(
    client: WSLike,
    id: string,
    expectedVersion?: string,
  ) {
    const state = clientStates.get(client);
    if (!state || state.subscriptions.has(id)) {
      return;
    }

    const subscription = project!.hmrEvents(id, expectedVersion);
    state.subscriptions.set(id, subscription);
    const issueKey = getClientIssueKey(id);
    // A pending next() can settle after unsubscribe, even after the same
    // socket has subscribed to this path again.
    const isCurrent = () =>
      clientStates.get(client) === state &&
      state.subscriptions.get(id) === subscription;

    try {
      await consumeHmrSubscription(
        subscription,
        (data) => {
          if (!isCurrent()) return;
          processIssues(state.clientIssues, issueKey, data, false, true);
          if (data.type === "issues") flushPendingUpdates(state);
        },
        (data) => {
          if (isCurrent()) sendTurbopackMessage(client, data);
        },
      );
    } catch (e) {
      if (!isCurrent()) return;
      // The client might be using an HMR session from a previous server, tell them
      // to fully reload the page to resolve the issue. We can't use
      // `hotReloader.send` since that would force every connected client to
      // reload, only this client is out of date.
      const reloadAction: ReloadAction = {
        action: HMR_ACTIONS_SENT_TO_BROWSER.RELOAD,
        data: `error in HMR event subscription for ${id}: ${e}`,
      };
      sendToClient(client, reloadAction);
      client.close();
    } finally {
      // Keep the terminal update queued for delivery on natural completion.
      if (isCurrent()) releaseSubscription(state, id);
    }
  }

  function flushPendingUpdates(state: ClientState) {
    if (state.hmrPayloads.size || state.turbopackUpdates.length) {
      sendEnqueuedMessagesDebounce();
    }
  }

  function releaseSubscription(state: ClientState, id: string) {
    state.subscriptions.delete(id);
    if (state.clientIssues.delete(getClientIssueKey(id))) {
      flushPendingUpdates(state);
    }
  }

  function unsubscribeFromHmrEvents(client: WSLike, id: string) {
    const state = clientStates.get(client);
    if (!state) {
      return;
    }

    const subscription = state.subscriptions.get(id);
    if (state.turbopackUpdates.length) {
      state.turbopackUpdates = state.turbopackUpdates.filter(
        (update) => update.resource.path !== id,
      );
    }
    releaseSubscription(state, id);
    void subscription?.return?.();
  }

  async function handleEntrypointsSubscription() {
    for await (const entrypoints of entrypointsSubscription) {
      if (closed) return;
      ++backgroundWatchGeneration;
      if (!currentEntriesHandlingResolve) {
        currentEntriesHandling = new Promise(
          // eslint-disable-next-line no-loop-func
          (resolve) => (currentEntriesHandlingResolve = resolve),
        );
      }

      await queueOutputWrite(async () => {
        for (const target of configuredTargets) unpublishedTargets.add(target);
        currentWriteIssues.clear();
        currentWriteFailures.clear();
        currentEntrypoints = entrypoints;
        currentWatchedEntrypoints = [
          ...(entrypoints.apps ?? []),
          ...(entrypoints.libraries ?? []),
        ];
        setEntrypoints(entrypoints);
        if (shouldCreateWebpackStats) {
          await writeAllEntrypointsToDisk();
        } else {
          await writeEntrypointsAndHtml(currentWatchedEntrypoints);
        }
        if (backgroundWatchersStarted) {
          await refreshBackgroundWatchers();
          await notifyBuild(true).catch((error) => console.error(error));
        }
      });

      currentEntriesHandlingResolve!();
      currentEntriesHandlingResolve = undefined;
    }
  }

  const hotReloader: HotReloaderInterface = {
    turbopackProject: project,
    serverStats: null,

    getClientPaths() {
      return [
        ...new Set(
          [...writtenEndpointPaths.values()].flatMap(
            (endpoint) => endpoint.clientPaths,
          ),
        ),
      ];
    },

    async writeAllEntrypointsToDisk() {
      await currentEntriesHandling;
      return queueOutputWrite(async () => {
        const result = await writeAllEntrypointsToDisk();
        await notifyBuild(true);
        if (closed && onBuild) {
          throw new DOMException(
            "The dev server closed before completing build publication",
            "AbortError",
          );
        }
        return result;
      });
    },

    onHMR(req, socket: Socket, head, onUpgrade) {
      if (
        !isHmrOriginAllowed(req.headers.origin, req.headers.host, {
          hostname: bundleOptions.config.devServer?.host,
          secure: "encrypted" in socket && socket.encrypted === true,
          allowedHmrOrigins: bundleOptions.config.devServer?.allowedHmrOrigins,
        })
      ) {
        socket.once("finish", () => socket.destroy());
        socket.end(
          "HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n",
        );
        return;
      }

      wsServer.handleUpgrade(req, socket, head, (client) => {
        onUpgrade?.(client);
        const subscriptions: Map<string, AsyncIterator<any>> = new Map();

        clients.add(client);
        clientStates.set(client, {
          hmrPayloads: new Map(),
          turbopackUpdates: [],
          subscriptions,
          clientIssues: new Map(),
        });

        client.on("close", () => {
          // Remove active subscriptions
          for (const subscription of subscriptions.values()) {
            subscription.return?.();
          }
          clientStates.delete(client);
          clients.delete(client);
        });

        client.addEventListener("message", ({ data }) => {
          const result = parseHmrClientMessage(data);
          if (result.status === "too-large") {
            client.close(1009, "HMR client message exceeds the 1 MB limit");
            return;
          }
          if (result.status === "malformed") return;
          const parsedData = result.value;

          // messages
          switch (parsedData.event) {
            case "browser-logs":
              if (isBrowserLogsMessage(parsedData)) {
                void forwardBrowserLogs(
                  parsedData,
                  browserToTerminal,
                  project,
                  resolvedProjectPath,
                  resolvedOutputPath,
                ).catch((error) => {
                  console.error("Unable to forward browser logs", error);
                });
              }
              break;
            case "client-error": // { errorCount, clientId }
            case "client-warning": // { warningCount, clientId }
            case "client-success": // { clientId }
            case "client-full-reload": // { stackTrace, hadRuntimeError }
              const { hadRuntimeError, dependencyChain } = parsedData;
              if (hadRuntimeError) {
                console.warn(FAST_REFRESH_RUNTIME_RELOAD);
              }
              if (
                Array.isArray(dependencyChain) &&
                typeof dependencyChain[0] === "string"
              ) {
                const cleanedModulePath = dependencyChain[0]
                  .replace(/^\[project\]/, ".")
                  .replace(/ \[.*\] \(.*\)$/, "");
                console.warn(
                  `Fast Refresh had to perform a full reload when ${cleanedModulePath} changed.`,
                );
              }
              break;

            default:
              // Might be a Turbopack message...
              if (!parsedData.type) {
                throw new Error(`unrecognized HMR message "${data}"`);
              }
          }

          // Turbopack messages
          switch (parsedData.type) {
            case "turbopack-subscribe":
              if (typeof parsedData.path === "string") {
                subscribeToHmrEvents(
                  client,
                  parsedData.path,
                  typeof parsedData.version === "string"
                    ? parsedData.version
                    : undefined,
                );
              }
              break;

            case "turbopack-unsubscribe":
              if (typeof parsedData.path === "string") {
                unsubscribeFromHmrEvents(client, parsedData.path);
              }
              break;

            default:
              if (!parsedData.event) {
                throw new Error(`unrecognized Turbopack HMR message "${data}"`);
              }
          }
        });

        const turbopackConnected: TurbopackConnectedAction = {
          action: HMR_ACTIONS_SENT_TO_BROWSER.TURBOPACK_CONNECTED,
          data: { sessionId, browserToTerminal },
        };
        sendToClient(client, turbopackConnected);

        const errors = [...getBuildErrors().values()];

        (async function () {
          const sync: SyncAction = {
            action: HMR_ACTIONS_SENT_TO_BROWSER.SYNC,
            errors,
            warnings: [],
            hash: "",
          };

          sendToClient(client, sync);
        })();
      });
    },

    registerClient(ws) {
      const subscriptions: Map<string, AsyncIterator<any>> = new Map();
      clients.add(ws);
      clientStates.set(ws, {
        hmrPayloads: new Map(),
        turbopackUpdates: [],
        subscriptions,
        clientIssues: new Map(),
      });

      const turbopackConnected: TurbopackConnectedAction = {
        action: HMR_ACTIONS_SENT_TO_BROWSER.TURBOPACK_CONNECTED,
        data: { sessionId, browserToTerminal },
      };
      sendToClient(ws, turbopackConnected);

      const errors = [...getBuildErrors().values()];
      const sync: SyncAction = {
        action: HMR_ACTIONS_SENT_TO_BROWSER.SYNC,
        errors,
        warnings: [],
        hash: "",
      };
      sendToClient(ws, sync);
    },

    unregisterClient(ws) {
      const state = clientStates.get(ws);
      if (state) {
        for (const subscription of state.subscriptions.values()) {
          subscription.return?.();
        }
      }
      clientStates.delete(ws);
      clients.delete(ws);
    },

    handleClientMessage(ws, data) {
      const result = parseHmrClientMessage(data);
      if (result.status === "too-large") {
        ws.close(1009, "HMR client message exceeds the 1 MB limit");
        return;
      }
      if (result.status === "malformed") return;
      const parsedData = result.value;

      switch (parsedData.event) {
        case "browser-logs":
          if (isBrowserLogsMessage(parsedData)) {
            void forwardBrowserLogs(
              parsedData,
              browserToTerminal,
              project,
              resolvedProjectPath,
              resolvedOutputPath,
            ).catch((error) => {
              console.error("Unable to forward browser logs", error);
            });
          }
          break;
        case "client-error":
        case "client-warning":
        case "client-success":
        case "client-full-reload": {
          const { hadRuntimeError, dependencyChain } = parsedData;
          if (hadRuntimeError) {
            console.warn(FAST_REFRESH_RUNTIME_RELOAD);
          }
          if (
            Array.isArray(dependencyChain) &&
            typeof dependencyChain[0] === "string"
          ) {
            const cleanedModulePath = dependencyChain[0]
              .replace(/^\[project\]/, ".")
              .replace(/ \[.*\] \(.*\)$/, "");
            console.warn(
              `Fast Refresh had to perform a full reload when ${cleanedModulePath} changed.`,
            );
          }
          break;
        }
        default:
          if (!parsedData.type) {
            throw new Error(`unrecognized HMR message "${data}"`);
          }
      }

      switch (parsedData.type) {
        case "turbopack-subscribe":
          if (typeof parsedData.path === "string") {
            subscribeToHmrEvents(
              ws,
              parsedData.path,
              typeof parsedData.version === "string"
                ? parsedData.version
                : undefined,
            );
          }
          break;
        case "turbopack-unsubscribe":
          if (typeof parsedData.path === "string") {
            unsubscribeFromHmrEvents(ws, parsedData.path);
          }
          break;
        default:
          if (!parsedData.event) {
            throw new Error(`unrecognized Turbopack HMR message "${data}"`);
          }
      }
    },

    send(action) {
      const payload = JSON.stringify(action);
      for (const client of clients) {
        client.send(payload);
      }
    },

    setHmrServerError(_error) {
      // Not implemented yet.
    },
    clearHmrServerError() {
      // Not implemented yet.
    },
    async start() {
      if (backgroundWatchersStarted) {
        return;
      }

      await queueOutputWrite(async () => {
        backgroundWatchersStarted = true;
        await refreshBackgroundWatchers();
        await notifyBuild(false);
      });
    },

    async buildFallbackError() {
      // Not implemented yet.
    },

    async activateLazyChunk(chunkPath: string) {
      await currentEntriesHandling;
      return queueOutputWrite(async () => {
        if (!(await project.activateLazyChunk(chunkPath))) {
          return false;
        }
        unpublishedTargets.add("client");
        const owners = [...writtenEndpointPaths.entries()]
          .filter(([, written]) => written.clientPaths.includes(chunkPath))
          .map(([endpoint]) => endpoint);
        if (owners.length === 0 || shouldCreateWebpackStats) {
          // Refresh project-wide stats, or recover a chunk without a known owner.
          await writeAllEntrypointsToDisk();
        } else {
          await writeEntrypointsAndHtml(owners);
        }
        await notifyBuild(true);
        return true;
      });
    },

    async close(reason = "session") {
      hmrEventHappened = false;
      progress?.stop();
      closed = true;
      cancelPublication?.();
      const disposePromise = Promise.all([
        disposeBackgroundWatchSubscriptions(),
        entrypointsSubscription.return?.(),
        updatesSubscription?.return?.(),
      ]);
      closePromise ??= outputWriteTask
        .then(() =>
          reason === "process-exit" && !persistentCaching
            ? project.onExit()
            : project.shutdown(),
        )
        .catch((err) => {
          if (onFatalError) throw err;
          console.error(err);
        })
        .finally(() => {
          persistentCacheLock?.unlockSync();
        });

      for (const wsClient of clients) {
        wsClient.close();
      }
      clients.clear();

      await Promise.all([disposePromise, closePromise]);
    },
  };

  const initialBuildStart = Date.now();
  markHmrEvent();

  handleEntrypointsSubscription().catch((err) => {
    if (closed) return;
    if ((onBuild || onFatalError) && rejectInitialWrite) {
      rejectInitialWrite(err);
      return;
    }
    reportFatal(err);
  });

  // Write empty manifests
  try {
    await currentEntriesHandling;
  } catch (error) {
    try {
      await hotReloader.close();
    } catch (closeError) {
      throw new AggregateError(
        [error, closeError],
        "Failed to start and close the dev Project",
      );
    }
    throw error;
  } finally {
    rejectInitialWrite = undefined;
  }

  finishHmrEvent(Date.now() - initialBuildStart);

  async function handleProjectUpdates() {
    updatesSubscription = project.updateInfoSubscribe(30);
    for await (const updateMessage of updatesSubscription) {
      switch (updateMessage.updateType) {
        case "start": {
          projectUpdateInProgress = true;
          hotReloader.send({ action: HMR_ACTIONS_SENT_TO_BROWSER.BUILDING });
          break;
        }
        case "end": {
          projectUpdateInProgress = false;
          broadcastBuilt();
          finishHmrEvent(updateMessage.value!.duration);
          break;
        }
        default:
      }
    }
  }

  handleProjectUpdates().catch(reportFatal);

  return hotReloader;
}
