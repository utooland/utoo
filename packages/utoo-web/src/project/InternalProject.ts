import { type ConfigComplete, type UpdateMessage } from "@utoo/pack-shared";
import * as comlink from "comlink";
import {
  BuildCallOptions,
  BuildOutput,
  DepsOptions,
  InstallOptions,
  PackFile,
  PersistentCacheSaveEvent,
  ProjectOptions,
  RawDirent,
  RawStats,
  RemoteProjectEndpoint,
  Stats,
  WatchOptionsConfig,
} from "../types";
import initWasm, {
  BuildOptions,
  DirEntryType,
  Fs,
  initLogFilter,
  Project as ProjectInternal,
} from "../utoo";
import {
  disposeLoaderWorkerPool,
  runLoaderWorkerPool,
  stopLoaderWorkerCreation,
} from "../webpackLoaders/loaderWorkerPool";
import { DevTaskTracker, releaseComlinkProxy } from "./devTaskTracker";
import { resolvePersistentCacheOptions } from "./persistentCacheOptions";
import { serializeConfigForWasm } from "./serializeConfig";

export class InternalEndpoint implements RemoteProjectEndpoint {
  wasmInit?: ReturnType<typeof initWasm>;
  private threadWorker?: Promise<string>;
  options?: Omit<ProjectOptions, "workerUrl" | "serviceWorker">;
  loaderWorkerPoolInitialized = false;

  private devTasks = new DevTaskTracker();
  private updateInfoCallbacks = new Map<
    number,
    ((message: UpdateMessage) => void) & {
      [comlink.releaseProxy]?: () => void;
    }
  >();

  // This should be called only once
  async mount(opt: Omit<ProjectOptions, "workerUrl" | "serviceWorker">) {
    this.options = opt;
    const { cwd, wasmUrl, threadWorkerUrl, logFilter } = opt;

    this.wasmInit ??= initWasm(wasmUrl);
    await this.wasmInit!;

    // Initialize log filter after wasm init
    const filter =
      logFilter ||
      "pack_core=info,pack_api=info,utoo_wasm=info,utoo_ruborist=info";
    initLogFilter(filter);

    const absoluteCwd = cwd.startsWith("/") ? cwd : "/" + cwd;
    if (threadWorkerUrl) {
      this.threadWorker ??= prepareThreadWorker(threadWorkerUrl);
    }
    await ProjectInternal.init((await this.threadWorker) ?? "");
    ProjectInternal.setCwd(absoluteCwd);
    return;
  }

  async deps(options?: DepsOptions) {
    await this.wasmInit!;
    // Ensure we pass undefined (not null) for missing values
    const registry = options?.registry ?? undefined;
    const concurrency = options?.concurrency ?? undefined;
    const packageJson = options?.packageJson ?? undefined;
    return await ProjectInternal.deps(registry, concurrency, packageJson);
  }

  async install(packageLock: string, options?: InstallOptions) {
    await this.wasmInit!;
    const concurrency = options?.maxConcurrentDownloads ?? undefined;
    const omit = options?.omit ?? undefined;
    await ProjectInternal.install(packageLock, concurrency, omit);
    return;
  }

  async build(options?: BuildCallOptions) {
    await this.wasmInit!;

    if (this.options?.loaderWorkerUrl && !this.loaderWorkerPoolInitialized) {
      runLoaderWorkerPool(
        this.options.cwd,
        this.options!.loaderWorkerUrl,
        this.options?.loadersImportMap,
      );
      this.loaderWorkerPoolInitialized = true;
    }

    const cache = resolvePersistentCacheOptions(options);
    const buildOptions = new BuildOptions();
    buildOptions.cleanup = options?.cleanup ?? false;
    buildOptions.ignorePersistentCache = cache.ignore ?? false;
    if (cache.enabled !== undefined) {
      buildOptions.persistentCaching = cache.enabled;
    }
    if (cache.maxRawBytes !== undefined) {
      buildOptions.persistentCacheMaxRawBytes = cache.maxRawBytes;
    }
    if (cache.maxCompressedBytes !== undefined) {
      buildOptions.persistentCacheMaxCompressedBytes = cache.maxCompressedBytes;
    }
    if (options?.config) {
      buildOptions.config = serializeConfigForWasm(options.config);
    }
    if (options?.watchOptions?.ignored) {
      buildOptions.watchIgnored = options.watchOptions.ignored;
    }
    return await ProjectInternal.build(buildOptions);
  }

  async dispose() {
    // A build or dev call awaiting wasmInit must not reopen the pool during teardown.
    this.options = undefined;
    stopLoaderWorkerCreation();
    try {
      this.devTasks.stopSession();
      for (const cb of this.updateInfoCallbacks.values()) {
        cb[comlink.releaseProxy]?.();
      }
      this.updateInfoCallbacks.clear();

      if (this.wasmInit) {
        const wasmReady = await this.wasmInit.then(
          () => true,
          () => false,
        );
        if (wasmReady) {
          await ProjectInternal.dispose();
        }
      }
    } finally {
      disposeLoaderWorkerPool();
      this.loaderWorkerPoolInitialized = false;
    }
  }

  async dev(
    config?: ConfigComplete,
    onUpdate?: (result: BuildOutput) => void,
    watchOptions?: WatchOptionsConfig,
    persistentCaching?: boolean,
    ignorePersistentCache?: boolean,
    persistentCacheMaxRawBytes?: number,
    persistentCacheMaxCompressedBytes?: number,
    onPersistentCacheSave?: (event: PersistentCacheSaveEvent) => void,
  ): Promise<{ sessionId: number }> {
    try {
      await this.wasmInit!;
    } catch (err) {
      releaseComlinkProxy(onUpdate);
      releaseComlinkProxy(onPersistentCacheSave);
      throw err;
    }
    const generation = this.devTasks.beginDev(
      onUpdate as ((result: unknown) => unknown) | undefined,
      onPersistentCacheSave,
    );

    try {
      if (this.options?.loaderWorkerUrl && !this.loaderWorkerPoolInitialized) {
        runLoaderWorkerPool(
          this.options.cwd,
          this.options!.loaderWorkerUrl,
          this.options?.loadersImportMap,
        );
        this.loaderWorkerPoolInitialized = true;
      }

      const cacheSaveDispatcher = onPersistentCacheSave
        ? (event: PersistentCacheSaveEvent) => {
            this.devTasks.dispatchPersistentCacheSave(generation, event);
          }
        : undefined;

      const rootTask = await ProjectInternal.entrypointsSubscribe(
        serializeConfigForWasm(config),
        (result: any) => {
          this.devTasks.dispatchDevUpdate(generation, result);
        },
        watchOptions?.ignored,
        persistentCaching,
        ignorePersistentCache,
        persistentCacheMaxRawBytes,
        persistentCacheMaxCompressedBytes,
        cacheSaveDispatcher,
      );
      const sessionId = this.devTasks.commitDev(generation, rootTask);
      return { sessionId };
    } catch (err) {
      // No-op if a newer session already advanced generation or stopSession() freed callbacks.
      this.devTasks.abortDev(generation);
      throw err;
    }
  }

  async stopDev(sessionId?: number): Promise<void> {
    if (!this.devTasks.stopSession(sessionId)) {
      return;
    }
    await ProjectInternal.stopDev();
  }

  // Only preview requests activate lazy imports. Reading the output through
  // the public filesystem API must leave a deferred module untouched.
  async readLazyChunk(path: string) {
    const resolve = (
      ProjectInternal as {
        resolveLazyChunk?: (path: string) => Promise<string | undefined>;
      }
    ).resolveLazyChunk;
    const current = await resolve?.(path);
    return this.readFile(current ?? path);
  }

  async readFile(path: string, encoding?: "utf8") {
    await this.wasmInit!;
    let ret;
    if (encoding === "utf8") {
      ret = await Fs.readToString(path);
    } else {
      return await Fs.read(path);
    }
    return ret as any;
  }

  async writeFile(
    path: string,
    content: string | Uint8Array,
    _encoding?: "utf8",
  ) {
    await this.wasmInit!;
    if (typeof content === "string") {
      return await Fs.writeString(path, content);
    } else {
      return await Fs.write(path, content);
    }
  }

  async copyFile(src: string, dst: string) {
    await this.wasmInit!;
    return await Fs.copyFile(src, dst);
  }

  async stat(path: string): Promise<Stats> {
    await this.wasmInit!;
    const metadata = await Fs.metadata(path);
    const json = metadata.toJSON() as any;
    const raw: RawStats = {
      type: json.type as DirEntryType,
      size: Number(json.file_size),
    };
    // WARN: This is a hack, functions can not be structurally cloned
    return raw as any;
  }

  async readdir(path: string, options?: { recursive?: boolean }) {
    await this.wasmInit!;
    const rawDirents: RawDirent[] = [];
    const pending = [path];
    while (pending.length) {
      const parentPath = pending.pop()!;
      for (const { name, type } of await Fs.readDir(parentPath)) {
        const entry: RawDirent = { name, type };
        if (options?.recursive) {
          entry.parentPath = parentPath;
          if (type === "directory") {
            const separator =
              !parentPath || parentPath.endsWith("/") ? "" : "/";
            pending.push(parentPath + separator + name);
          }
        }
        rawDirents.push(entry);
      }
    }
    // WARN: This is a hack, functions can not be structurally cloned
    return rawDirents as any;
  }

  async mkdir(path: string, options?: { recursive?: boolean }) {
    await this.wasmInit!;
    if (options?.recursive) {
      return await Fs.createDirAll(path);
    } else {
      return await Fs.createDir(path);
    }
  }

  async rm(path: string, options?: { recursive?: boolean }) {
    await this.wasmInit!;
    let metadata = (await Fs.metadata(path)).toJSON();

    switch ((metadata as any).type as DirEntryType) {
      case "file":
        return await Fs.removeFile(path);
      case "directory":
        return await Fs.removeDir(path, !!options?.recursive);
      default:
        // nothing to remove now
        break;
    }
  }

  async rmdir(path: string, options?: { recursive?: boolean }) {
    await this.wasmInit!;
    return await Fs.removeDir(path, !!options?.recursive);
  }

  async gzip(files: PackFile[]) {
    await this.wasmInit!;
    return await ProjectInternal.gzip(files);
  }

  async sigMd5(content: Uint8Array) {
    await this.wasmInit!;
    return await ProjectInternal.sigMd5(content);
  }

  async hmrSubscribe(
    identifier: string,
    callback: (update: unknown) => void,
    expectedVersion?: string,
  ): Promise<number | undefined> {
    try {
      await this.wasmInit!;
    } catch (err) {
      releaseComlinkProxy(callback);
      throw err;
    }
    const captured = this.devTasks.captureHmrSubscription();
    if (!captured) {
      releaseComlinkProxy(callback);
      return undefined;
    }

    const registration = this.devTasks.createDedicatedHmrSubscription(
      captured,
      identifier,
      callback,
    );
    if (registration.kind === "stale") {
      return undefined;
    }

    const { subscriptionId } = registration;
    try {
      const rootTask = await ProjectInternal.hmrEvents(
        identifier,
        (update: unknown) => {
          this.devTasks.dispatchDedicatedHmrUpdate(
            captured,
            subscriptionId,
            update,
          );
        },
        expectedVersion,
      );
      this.devTasks.commitDedicatedHmrSubscription(
        captured,
        subscriptionId,
        rootTask,
      );
      return subscriptionId;
    } catch (error) {
      this.devTasks.failDedicatedHmrSubscription(subscriptionId);
      throw error;
    }
  }

  async hmrUnsubscribe(subscriptionId: number): Promise<boolean> {
    await this.wasmInit!;
    return this.devTasks.disposeDedicatedHmrSubscription(subscriptionId);
  }

  async updateInfoSubscribe(
    aggregationMs: number,
    callback: (message: UpdateMessage) => void,
  ): Promise<number> {
    await this.wasmInit!;
    const subscriberId = ProjectInternal.updateInfoSubscribe(
      aggregationMs,
      callback,
    );
    this.updateInfoCallbacks.set(
      subscriberId,
      callback as ((message: UpdateMessage) => void) & {
        [comlink.releaseProxy]?: () => void;
      },
    );
    return subscriberId;
  }

  async updateInfoUnsubscribe(subscriberId: number): Promise<boolean> {
    await this.wasmInit!;
    const cb = this.updateInfoCallbacks.get(subscriberId);
    if (cb) {
      this.updateInfoCallbacks.delete(subscriberId);
      cb[comlink.releaseProxy]?.();
    }
    const releasable = ProjectInternal as typeof ProjectInternal & {
      updateInfoUnsubscribe?: (id: number) => boolean;
    };
    return releasable.updateInfoUnsubscribe?.(subscriberId) ?? false;
  }
}

// wasm_thread calls importScripts from every pool thread. Check a same-origin
// script once before starting the pool so a missing file cannot leave other
// requests in flight when the first failed thread tears the runtime down.
async function prepareThreadWorker(url: string) {
  if (!/^https?:/i.test(url) || new URL(url).origin !== self.origin) {
    return url;
  }
  const response = await fetch(url);
  if (!response.ok) {
    throw new Error(
      `Thread Worker failed to load (HTTP ${response.status}): ${url}`,
    );
  }
  // Populate the HTTP cache, retaining the original script URL for CSP, MIME
  // checks and imports. Inline and cross-origin scripts keep their native path.
  await response.arrayBuffer();
  return url;
}

const internalEndpoint = new InternalEndpoint();

export { internalEndpoint };
