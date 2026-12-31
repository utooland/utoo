import {
  type CompilationError,
  formatIssue,
  HMR_ACTIONS_SENT_TO_BROWSER,
  handleIssues,
  type UpdateMessage,
} from "@utoo/pack-shared";
import * as comlink from "comlink";
import { HmrClient, HmrServer } from "../hmr";
import { WorkerMessageType } from "../message";
import { installServiceWorker } from "../serviceWorker/install";
import {
  BuildCallOptions,
  BuildOutput,
  DepsOptions,
  DevOptions,
  DevSession,
  Dirent,
  InstallOptions,
  PackFile,
  PersistentCacheSaveEvent,
  ProjectEndpoint,
  ProjectOptions,
  RawStats,
  RemoteProjectEndpoint,
  ServiceWorkerOptions,
  Stats,
  toDirents,
} from "../types";
import { createWorkerFromDataUri } from "../workers/inline";
import { checkCompatibility } from "./checkCompatibility";
import { ForkedProject } from "./ForkedProject";
import {
  resolveDevPersistentCacheOptions,
  resolvePersistentCacheOptions,
  sanitizeBuildCallOptions,
} from "./persistentCacheOptions";

let ProjectWorker: Worker | undefined;
let ProjectDisposal: Promise<void> | undefined;

const ConnectedPorts = new Set<MessagePort>();
const ActiveProjects = new Set<Project>();
const RUST_DISPOSE_TIMEOUT_MS = 5_000;
const INVALIDATION_MARKER = "__turbo_tasks_invalidated_db";
const PANIC_INVALIDATION_REASON =
  "turbo_tasks_backend::database::db_invalidation::invalidation_reasons::PANIC";

function isWasmCrashError(error: unknown): boolean {
  if (
    typeof WebAssembly !== "undefined" &&
    error instanceof WebAssembly.RuntimeError
  ) {
    return true;
  }
  const name =
    error instanceof Error
      ? error.name
      : typeof error === "object" && error !== null && "name" in error
        ? String((error as { name?: unknown }).name ?? "")
        : "";
  const message =
    error instanceof Error
      ? error.message
      : typeof error === "string"
        ? error
        : typeof error === "object" && error !== null && "message" in error
          ? String((error as { message?: unknown }).message ?? "")
          : "";
  const combined = `${name}: ${message}`;
  return /RuntimeError|unreachable|memory access out of bounds|recursive use of an object/i.test(
    combined,
  );
}

function resolveOpfsPathSegments(cwd: string, targetPath: string): string[] {
  const normalizedCwd = cwd.replace(/\\/g, "/");
  const normalizedTarget = targetPath.replace(/\\/g, "/");
  const baseParts = normalizedTarget.startsWith("/")
    ? []
    : normalizedCwd.split("/");
  const combined = [...baseParts, ...normalizedTarget.split("/")];
  const normalized: string[] = [];
  for (const part of combined) {
    if (!part || part === ".") {
      continue;
    }
    if (part === "..") {
      normalized.pop();
    } else {
      normalized.push(part);
    }
  }
  return normalized;
}

function resolveCacheRootSegments(
  cwd: string,
  cacheDirectory = ".turbopack",
): string[] {
  return [
    ...resolveOpfsPathSegments(cwd, cacheDirectory),
    ".cache",
    "turbopack",
  ];
}

async function readDiskPackConfigOpfs(
  cwd: string,
): Promise<{ persistentCaching?: boolean; cacheDirectory?: string } | null> {
  if (
    typeof navigator === "undefined" ||
    !navigator.storage ||
    typeof navigator.storage.getDirectory !== "function"
  ) {
    return null;
  }
  const segments = resolveOpfsPathSegments(cwd, "utoopack.json");
  if (segments.length === 0) {
    return null;
  }
  try {
    let dir = await navigator.storage.getDirectory();
    for (const segment of segments.slice(0, -1)) {
      dir = await dir.getDirectoryHandle(segment, { create: false });
    }
    const fileHandle = await dir.getFileHandle(segments[segments.length - 1], {
      create: false,
    });
    const raw = await (await fileHandle.getFile()).text();
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== "object" || parsed === null) {
      return null;
    }
    const record = parsed as Record<string, unknown>;
    return {
      persistentCaching:
        typeof record.persistentCaching === "boolean"
          ? record.persistentCaching
          : undefined,
      cacheDirectory:
        typeof record.cacheDirectory === "string" &&
        record.cacheDirectory.length > 0
          ? record.cacheDirectory
          : undefined,
    };
  } catch {
    // Best-effort: never mask the original WASM crash error.
    return null;
  }
}

async function writeInvalidationMarkerOpfs(
  cwd: string,
  cacheDirectory: string,
  reasonCode: string,
): Promise<void> {
  if (
    typeof navigator === "undefined" ||
    !navigator.storage ||
    typeof navigator.storage.getDirectory !== "function"
  ) {
    return;
  }
  try {
    let dir = await navigator.storage.getDirectory();
    for (const segment of resolveCacheRootSegments(cwd, cacheDirectory)) {
      dir = await dir.getDirectoryHandle(segment, { create: true });
    }
    const fileHandle = await dir.getFileHandle(INVALIDATION_MARKER, {
      create: true,
    });
    const writable = await fileHandle.createWritable();
    await writable.write(JSON.stringify({ reason_code: reasonCode }));
    await writable.close();
  } catch {
    // Best-effort: never mask the original WASM crash error.
  }
}

let listensForWindowMessages = false;
let listensForServiceWorkerMessages = false;

function connectWorker(event: MessageEvent): void {
  const port = event.ports[0];
  if (
    event.data !== WorkerMessageType.RequestFork ||
    !port ||
    !ProjectWorker ||
    ConnectedPorts.has(port)
  ) {
    return;
  }

  ConnectedPorts.add(port);
  ProjectWorker.postMessage(WorkerMessageType.InitConnection, [port]);
}

function listenForWorkerConnections(fromServiceWorker: boolean): void {
  if (!listensForWindowMessages) {
    window.addEventListener("message", connectWorker);
    listensForWindowMessages = true;
  }

  if (fromServiceWorker && !listensForServiceWorkerMessages) {
    navigator.serviceWorker.addEventListener("message", connectWorker);
    listensForServiceWorkerMessages = true;
  }
}

function stopListeningForWorkerConnections(): void {
  if (listensForWindowMessages) {
    window.removeEventListener("message", connectWorker);
    listensForWindowMessages = false;
  }

  if (listensForServiceWorkerMessages) {
    navigator.serviceWorker.removeEventListener("message", connectWorker);
    listensForServiceWorkerMessages = false;
  }

  ConnectedPorts.clear();
}

function logIssuesSafely(issues: BuildOutput["issues"] | undefined): void {
  if (!Array.isArray(issues) || issues.length === 0) {
    return;
  }
  try {
    handleIssues(issues, false, false);
  } catch (err) {
    console.error("[Project] Failed to log build issues:", err);
  }
}

function splitIssuesForHmrBuilt(issues: BuildOutput["issues"] | undefined): {
  errors: CompilationError[];
  warnings: CompilationError[];
} {
  const errors: CompilationError[] = [];
  const warnings: CompilationError[] = [];
  if (!Array.isArray(issues) || issues.length === 0) {
    return { errors, warnings };
  }
  for (const issue of issues) {
    let message: string;
    try {
      message = formatIssue(issue, false);
    } catch {
      message = issue.filePath || "Compilation issue";
    }
    const entry: CompilationError = {
      moduleName: issue.filePath,
      message,
    };
    if (
      issue.severity === "error" ||
      issue.severity === "fatal" ||
      issue.severity === "bug"
    ) {
      errors.push(entry);
    } else if (issue.severity === "warning") {
      warnings.push(entry);
    }
  }
  return { errors, warnings };
}

function createAbortError(): DOMException {
  return new DOMException("The project has been disposed.", "AbortError");
}

async function waitForRustDisposal(disposal: Promise<void>): Promise<void> {
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    const completed = await Promise.race([
      disposal.then(() => true),
      new Promise<false>((resolve) => {
        timeout = setTimeout(() => resolve(false), RUST_DISPOSE_TIMEOUT_MS);
      }),
    ]);

    if (!completed) {
      console.warn(
        `[utoo] Rust project disposal exceeded ${RUST_DISPOSE_TIMEOUT_MS}ms; terminating the worker`,
      );
    }
  } finally {
    if (timeout !== undefined) {
      clearTimeout(timeout);
    }
  }
}

export class Project implements ProjectEndpoint {
  #mount: Promise<void>;

  #mounted = false;

  #disposed = false;

  readonly #disposeController = new AbortController();

  readonly #port: MessagePort;

  #disposePromise?: Promise<void>;

  #activeDevSession?: {
    markClosedLocally: () => void;
    close: () => Promise<void>;
  };

  readonly #activePersistentCacheDirs = new Set<string>();

  #configlessPersistentForce = false;

  #configlessPersistentProbe = false;

  public readonly cwd: string;

  public readonly serviceWorkerOptions?: ServiceWorkerOptions;

  /** HMR server for managing hot module replacement with preview iframes */
  private hmrServer?: HmrServer;

  private remote: comlink.Remote<RemoteProjectEndpoint>;

  constructor(private options: ProjectOptions) {
    const {
      cwd,
      workerUrl,
      wasmUrl,
      threadWorkerUrl,
      serviceWorker,
      logFilter,
      loadersImportMap,
    } = options;

    this.cwd = cwd;
    this.serviceWorkerOptions = serviceWorker;

    if (ProjectDisposal) {
      throw new Error(
        "The previous project is still being disposed. Await project.dispose() before creating another project.",
      );
    }

    const { port1, port2 } = new MessageChannel();
    this.#port = port1;

    this.remote ??= comlink.wrap(port1);

    if (!ProjectWorker) {
      ProjectWorker = workerUrl.startsWith("data:")
        ? createWorkerFromDataUri(workerUrl)
        : new Worker(workerUrl);
      ProjectWorker.addEventListener(
        "error",
        (event) => {
          if (event.currentTarget !== ProjectWorker) {
            return;
          }
          // Includes uncaught importScripts errors from nested Tokio workers.
          // Comlink cannot reject a pending RPC if the worker never starts.
          const detail =
            event.message ||
            (workerUrl.startsWith("data:") ? "inline script" : workerUrl);
          const failure = new Error(`Project Worker failed: ${detail}`);
          for (const project of ActiveProjects) {
            project.#disposeController.abort(failure);
            void project.#invalidatePersistentCaches();
          }
        },
        { once: true },
      );
    }
    listenForWorkerConnections(Boolean(this.serviceWorkerOptions));
    ActiveProjects.add(this);

    ProjectWorker.postMessage(WorkerMessageType.InitConnection, [port2]);

    this.#mount = this.remote
      .mount({
        cwd,
        wasmUrl,
        threadWorkerUrl,
        loaderWorkerUrl: this.options.loaderWorkerUrl,
        loadersImportMap,
        logFilter,
      })
      .then(
        () => {
          this.#mounted = true;
        },
        (error) => this.#disposeController.abort(error),
      );
  }

  #throwIfDisposed() {
    this.#disposeController.signal.throwIfAborted();
  }

  async #raceDisposal<T>(promise: Promise<T>): Promise<T> {
    this.#throwIfDisposed();

    const { signal } = this.#disposeController;
    return await new Promise<T>((resolve, reject) => {
      const onDispose = () => reject(signal.reason);
      signal.addEventListener("abort", onDispose, { once: true });

      promise.then(
        (value) => {
          signal.removeEventListener("abort", onDispose);
          resolve(value);
        },
        (error) => {
          signal.removeEventListener("abort", onDispose);
          reject(error);
        },
      );
    });
  }

  async #call<T>(operation: () => Promise<T>): Promise<T> {
    await this.#raceDisposal(this.#mount);
    this.#throwIfDisposed();
    return await this.#raceDisposal(operation());
  }

  #beginDisposal() {
    if (this.#disposed) {
      return;
    }

    this.#disposed = true;
    this.#disposeController.abort(createAbortError());
    this.#activeDevSession?.markClosedLocally();
    this.#activeDevSession = undefined;
    this.hmrServer?.close();
    this.hmrServer = undefined;
  }

  #releaseConnection() {
    this.remote[comlink.releaseProxy]();
    this.#port.close();
  }

  /**
   * Stop active install/build work and release the shared worker runtime.
   * Create a new Project instance before starting work on another project.
   */
  public dispose(): Promise<void> {
    if (this.#disposePromise) {
      return this.#disposePromise;
    }

    if (ProjectDisposal) {
      return ProjectDisposal;
    }

    if (this.#disposed) {
      return Promise.resolve();
    }

    const disposal = this.#disposeRuntime();
    ProjectDisposal = disposal.finally(() => {
      ProjectDisposal = undefined;
    });
    this.#disposePromise = ProjectDisposal;
    return ProjectDisposal;
  }

  async #disposeRuntime(): Promise<void> {
    // @utoo/web currently has one shared Worker/WASM runtime. Disposing it
    // invalidates every proxy connected to that runtime, not just this proxy.
    const projects = Array.from(ActiveProjects);
    // Before mount succeeds there may be no WASM exports to call. Terminating
    // the worker also cancels a pending initialization or a failed script load.
    const ready = projects.some(
      (project) =>
        project.#mounted && !project.#disposeController.signal.aborted,
    );
    for (const project of projects) {
      project.#beginDisposal();
    }

    try {
      if (ready) {
        await waitForRustDisposal(this.remote.dispose());
      }
    } finally {
      for (const project of projects) {
        project.#releaseConnection();
      }
      ActiveProjects.clear();

      ProjectWorker?.terminate();
      ProjectWorker = undefined;
      stopListeningForWorkerConnections();
    }
  }

  public async installServiceWorker() {
    this.#throwIfDisposed();
    if (this.serviceWorkerOptions) {
      const { url, scope, targetDirToCwd } = this.serviceWorkerOptions;
      // Should add "Service-Worker-Allowed": "/" in page root response headers,
      return await this.#raceDisposal(
        installServiceWorker(
          url,
          scope,
          targetDirToCwd,
          this.#disposeController.signal,
        ),
      );
    }
  }

  public async mount() {
    return await this.#raceDisposal(this.#mount);
  }

  public async deps(options?: DepsOptions) {
    return await this.#call(() => this.remote.deps(options));
  }

  public async install(packageLock: string, options?: InstallOptions) {
    return await this.#call(() => this.remote.install(packageLock, options));
  }

  #trackPersistentCache(
    options?: Pick<
      BuildCallOptions,
      | "cache"
      | "persistentCaching"
      | "ignorePersistentCache"
      | "persistentCacheMaxRawBytes"
      | "persistentCacheMaxCompressedBytes"
      | "config"
    >,
  ) {
    const cache = resolvePersistentCacheOptions(options);
    if (cache.enabled === false) {
      return;
    }
    if (options?.config != null) {
      const enabled =
        cache.enabled ?? options.config.persistentCaching ?? false;
      if (enabled) {
        this.#activePersistentCacheDirs.add(
          options.config.cacheDirectory || ".turbopack",
        );
      }
      return;
    }
    if (cache.enabled === true) {
      this.#configlessPersistentForce = true;
    } else {
      this.#configlessPersistentProbe = true;
    }
  }

  async #invalidatePersistentCaches() {
    // A queued build may already have registered a cache, but a worker that
    // failed to load cannot have touched it.
    if (!this.#mounted) {
      return;
    }
    const dirs = new Set(this.#activePersistentCacheDirs);
    if (this.#configlessPersistentForce || this.#configlessPersistentProbe) {
      const diskConfig = await readDiskPackConfigOpfs(this.cwd);
      if (
        this.#configlessPersistentForce ||
        diskConfig?.persistentCaching === true
      ) {
        dirs.add(diskConfig?.cacheDirectory || ".turbopack");
      }
    }
    if (dirs.size === 0) {
      return;
    }
    await Promise.all(
      Array.from(dirs, (cacheDir) =>
        writeInvalidationMarkerOpfs(
          this.cwd,
          cacheDir,
          PANIC_INVALIDATION_REASON,
        ),
      ),
    );
  }

  public async build(options?: BuildCallOptions): Promise<BuildOutput> {
    this.#trackPersistentCache(options);
    const sanitized = sanitizeBuildCallOptions(options);
    try {
      const res = await this.#call(() => this.remote.build(sanitized));
      logIssuesSafely(res.issues);
      return res;
    } catch (error) {
      if (isWasmCrashError(error)) {
        await this.#invalidatePersistentCaches();
      }
      throw error;
    }
  }

  public async dev(options?: DevOptions): Promise<DevSession> {
    this.#trackPersistentCache(options);
    if (options?.signal?.aborted) {
      throw createAbortError();
    }

    await this.#raceDisposal(this.#mount);
    this.#throwIfDisposed();

    if (options?.signal?.aborted) {
      throw createAbortError();
    }

    while (this.#activeDevSession) {
      await this.#activeDevSession.close();
      this.#throwIfDisposed();
    }

    if (options?.signal?.aborted) {
      throw createAbortError();
    }

    let closed = false;
    let remoteSessionId: number | undefined;
    let startPromise: Promise<{ sessionId: number } | undefined> | undefined;
    let closePromise: Promise<void> | undefined;
    let removeAbortListener: (() => void) | undefined;

    const clientSubscriptions = new Map<
      string,
      {
        cancelled: boolean;
        unsubscribe?: () => void;
      }
    >();
    const directSessionUnsubscribes = new Set<() => void>();
    const makeSubKey = (clientId: string, path: string) =>
      `${clientId}\0${path}`;
    const releaseClientSubscription = (subKey: string) => {
      const entry = clientSubscriptions.get(subKey);
      if (!entry) {
        return;
      }
      clientSubscriptions.delete(subKey);
      entry.cancelled = true;
      entry.unsubscribe?.();
      entry.unsubscribe = undefined;
    };

    const hmrServer = new HmrServer({
      browserToTerminal: options?.config?.devServer?.browserToTerminal,
      onSubscribe: (path, client, version, subscriptionId) => {
        if (closed) {
          return;
        }
        const subKey = makeSubKey(client.id, path);
        releaseClientSubscription(subKey);
        const entry: {
          cancelled: boolean;
          unsubscribe?: () => void;
        } = { cancelled: false };
        clientSubscriptions.set(subKey, entry);

        void this.hmrSubscribe(
          path,
          (update) => {
            if (
              entry.cancelled ||
              closed ||
              clientSubscriptions.get(subKey) !== entry
            ) {
              return;
            }
            hmrServer.sendClientUpdate(
              client,
              path,
              update as any,
              subscriptionId,
            );
          },
          version,
        )
          .then((unsubscribe) => {
            if (
              entry.cancelled ||
              closed ||
              clientSubscriptions.get(subKey) !== entry
            ) {
              unsubscribe();
              return;
            }
            entry.unsubscribe = unsubscribe;
          })
          .catch((err) => {
            if (clientSubscriptions.get(subKey) === entry) {
              clientSubscriptions.delete(subKey);
            }
            if (!entry.cancelled && !closed) {
              console.error(
                "[Project] Failed to subscribe HMR path:",
                path,
                err,
              );
              client.send({
                action: HMR_ACTIONS_SENT_TO_BROWSER.RELOAD,
                data: `error in HMR event subscription for ${path}: ${err}`,
              });
              client.close();
            }
          });
      },
      onUnsubscribe: (path, client) => {
        releaseClientSubscription(makeSubKey(client.id, path));
      },
    });
    this.hmrServer = hmrServer;

    let onUpdateCallback:
      | (((result: BuildOutput) => void) & comlink.ProxyMarked)
      | undefined;
    let onPersistentCacheSaveCallback:
      | (((event: PersistentCacheSaveEvent) => void) & comlink.ProxyMarked)
      | undefined;

    const markClosedLocally = () => {
      if (closed) {
        return;
      }
      closed = true;
      removeAbortListener?.();
      removeAbortListener = undefined;
      for (const subKey of [...clientSubscriptions.keys()]) {
        releaseClientSubscription(subKey);
      }
      for (const unsub of [...directSessionUnsubscribes]) {
        unsub();
      }
      directSessionUnsubscribes.clear();
      if (this.hmrServer === hmrServer) {
        this.hmrServer = undefined;
      }
      hmrServer.close();
      (
        onUpdateCallback as { [comlink.releaseProxy]?: () => void } | undefined
      )?.[comlink.releaseProxy]?.();
      onUpdateCallback = undefined;
      (
        onPersistentCacheSaveCallback as
          | { [comlink.releaseProxy]?: () => void }
          | undefined
      )?.[comlink.releaseProxy]?.();
      onPersistentCacheSaveCallback = undefined;
    };

    const closeSession = (): Promise<void> => {
      if (closePromise) {
        return closePromise;
      }
      markClosedLocally();
      closePromise = (async () => {
        try {
          let targetId = remoteSessionId;
          if (targetId === undefined && startPromise) {
            try {
              const started = await startPromise;
              targetId = started?.sessionId ?? 0;
            } catch {
              return;
            }
          }
          if (targetId === undefined || this.#disposed) {
            return;
          }
          try {
            await this.#raceDisposal(this.remote.stopDev(targetId));
          } catch (err) {
            if (err instanceof DOMException && err.name === "AbortError") {
              return;
            }
            throw err;
          }
        } finally {
          if (this.#activeDevSession === controller) {
            this.#activeDevSession = undefined;
          }
        }
      })();
      return closePromise;
    };

    const controller = {
      markClosedLocally,
      close: closeSession,
    };
    this.#activeDevSession = controller;

    if (options?.signal) {
      const onAbort = () => {
        void closeSession();
      };
      options.signal.addEventListener("abort", onAbort, { once: true });
      removeAbortListener = () => {
        options.signal?.removeEventListener("abort", onAbort);
      };
    }

    const cache = resolveDevPersistentCacheOptions(options);
    onUpdateCallback = comlink.proxy((result: BuildOutput) => {
      if (closed) {
        return;
      }
      logIssuesSafely(result?.issues);
      const { errors, warnings } = splitIssuesForHmrBuilt(result?.issues);
      hmrServer.sendBuilt(errors, warnings);
      options?.onUpdate?.(result);
    });
    onPersistentCacheSaveCallback = cache.onSave
      ? comlink.proxy((event: PersistentCacheSaveEvent) => {
          if (closed) {
            return;
          }
          cache.onSave!(event);
        })
      : undefined;

    try {
      startPromise = this.#raceDisposal(
        this.remote.dev(
          options?.config,
          onUpdateCallback,
          options?.watchOptions,
          cache.enabled,
          cache.ignore,
          cache.maxRawBytes,
          cache.maxCompressedBytes,
          onPersistentCacheSaveCallback,
        ),
      );
      const started = await startPromise;
      remoteSessionId = started?.sessionId ?? 0;

      if (options?.signal?.aborted || closed) {
        await closeSession();
        throw createAbortError();
      }
    } catch (error) {
      if (isWasmCrashError(error)) {
        await this.#invalidatePersistentCaches();
      }
      markClosedLocally();
      if (this.#activeDevSession === controller) {
        this.#activeDevSession = undefined;
      }
      throw error;
    }

    const session: DevSession = {
      get closed() {
        return closed;
      },
      connectHmrIframe: (iframe: HTMLIFrameElement, origin?: string) => {
        this.#throwIfDisposed();
        if (closed) {
          return null;
        }
        return hmrServer.connectIframe(iframe, origin);
      },
      hmrSubscribe: async (
        identifier: string,
        callback: (update: unknown) => void,
        expectedVersion?: string,
      ) => {
        if (closed) {
          throw new Error("DevSession is closed");
        }
        let unsubscribed = false;
        const rawUnsubscribe = await this.hmrSubscribe(
          identifier,
          (update) => {
            if (closed || unsubscribed) {
              return;
            }
            callback(update);
          },
          expectedVersion,
        );
        const wrappedUnsubscribe = () => {
          if (unsubscribed) {
            return;
          }
          unsubscribed = true;
          directSessionUnsubscribes.delete(wrappedUnsubscribe);
          rawUnsubscribe();
        };
        if (closed) {
          wrappedUnsubscribe();
          throw new Error("DevSession is closed");
        }
        directSessionUnsubscribes.add(wrappedUnsubscribe);
        return wrappedUnsubscribe;
      },
      close: closeSession,
      [Symbol.asyncDispose]: closeSession,
    };

    return session;
  }

  public async hmrSubscribe(
    identifier: string,
    callback: (update: unknown) => void,
    expectedVersion?: string,
  ): Promise<() => void> {
    const proxied = comlink.proxy(callback);
    const releaseProxied = () => {
      (proxied as { [comlink.releaseProxy]?: () => void })[
        comlink.releaseProxy
      ]?.();
    };
    let subscriptionId: number | undefined;
    try {
      subscriptionId = await this.#call(() =>
        Promise.resolve(
          this.remote.hmrSubscribe(identifier, proxied, expectedVersion),
        ),
      );
    } catch (error) {
      releaseProxied();
      throw error;
    }

    let unsubscribed = false;
    return () => {
      if (unsubscribed) {
        return;
      }
      unsubscribed = true;
      releaseProxied();
      if (!this.#disposed && typeof subscriptionId === "number") {
        void Promise.resolve(this.remote.hmrUnsubscribe(subscriptionId)).catch(
          () => {},
        );
      }
    };
  }

  public updateInfoSubscribe(
    aggregationMs: number,
    callback: (message: UpdateMessage) => void,
  ): () => void {
    this.#throwIfDisposed();
    let unsubscribed = false;
    let subscriberId: number | undefined;
    const proxied = comlink.proxy(callback);
    const releaseProxied = () => {
      (proxied as { [comlink.releaseProxy]?: () => void })[
        comlink.releaseProxy
      ]?.();
    };

    void this.#mount
      .then(() => {
        if (unsubscribed || this.#disposed) {
          return undefined;
        }
        return this.remote.updateInfoSubscribe(aggregationMs, proxied);
      })
      .then((id) => {
        if (typeof id === "number") {
          subscriberId = id;
          if (unsubscribed && !this.#disposed) {
            void Promise.resolve(this.remote.updateInfoUnsubscribe(id)).catch(
              () => {},
            );
          }
        }
      })
      .catch(() => {});

    return () => {
      if (unsubscribed) {
        return;
      }
      unsubscribed = true;
      releaseProxied();
      if (!this.#disposed && subscriberId !== undefined) {
        void Promise.resolve(
          this.remote.updateInfoUnsubscribe(subscriberId),
        ).catch(() => {});
      }
    };
  }

  public async readFile(path: string, encoding?: "utf8") {
    return (await this.#call(() =>
      this.remote.readFile(path, encoding),
    )) as any;
  }

  public async writeFile(
    path: string,
    content: string | Uint8Array,
    encoding?: "utf8",
  ) {
    if (content instanceof Uint8Array) {
      return await this.#call(() =>
        this.remote.writeFile(path, content, encoding),
      );
    }
    return await this.#call(() =>
      this.remote.writeFile(path, content, encoding),
    );
  }

  public async copyFile(src: string, dst: string) {
    return await this.#call(() => this.remote.copyFile(src, dst));
  }

  public async readdir(
    path: string,
    options?: { recursive?: boolean },
  ): Promise<Dirent[]> {
    const entries = await this.#call(() => this.remote.readdir(path, options));
    return toDirents(entries);
  }

  public async mkdir(path: string, options?: { recursive?: boolean }) {
    return await this.#call(() => this.remote.mkdir(path, options));
  }

  public async rm(path: string, options?: { recursive?: boolean }) {
    return await this.#call(() => this.remote.rm(path, options));
  }

  public async rmdir(path: string, options?: { recursive?: boolean }) {
    return await this.#call(() => this.remote.rmdir(path, options));
  }

  public async stat(path: string): Promise<Stats> {
    const raw = (await this.#call(() =>
      this.remote.stat(path),
    )) as any as RawStats;
    return new Stats(raw);
  }

  public async gzip(files: PackFile[]): Promise<Uint8Array> {
    return await this.#call(() => this.remote.gzip(files));
  }

  public async sigMd5(content: Uint8Array): Promise<string> {
    return await this.#call(() => this.remote.sigMd5(content));
  }

  /**
   * Connect an iframe to the HMR server for hot module replacement.
   * Only works after dev() has been called.
   *
   * @param iframe The iframe element to connect
   * @param origin Optional origin for postMessage (default: "*")
   * @returns The HMR client instance, or null if connection failed or dev() not called
   */
  public connectHmrIframe(
    iframe: HTMLIFrameElement,
    origin?: string,
  ): HmrClient | null {
    this.#throwIfDisposed();
    if (!this.hmrServer) {
      return null;
    }
    return this.hmrServer.connectIframe(iframe, origin);
  }

  public static fork(
    channel: MessageChannel,
    eventSource?: Client | DedicatedWorkerGlobalScope,
  ): ProjectEndpoint {
    (eventSource || (self as DedicatedWorkerGlobalScope)).postMessage(
      WorkerMessageType.RequestFork,
      {
        transfer: [channel.port2],
      },
    );

    return new ForkedProject(channel.port1);
  }

  public static checkCompatibility() {
    return checkCompatibility();
  }
}
