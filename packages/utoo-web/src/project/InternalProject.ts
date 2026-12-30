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
} from "../webpackLoaders/loaderWorkerPool";
import { DevTaskTracker, releaseComlinkProxy } from "./devTaskTracker";
import { resolvePersistentCacheOptions } from "./persistentCacheOptions";

class InternalEndpoint implements RemoteProjectEndpoint {
  wasmInit?: ReturnType<typeof initWasm>;
  options?: Omit<ProjectOptions, "workerUrl" | "serviceWorker">;
  loaderWorkerPoolInitialized = false;

  private devTasks = new DevTaskTracker();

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
    ProjectInternal.init(threadWorkerUrl || "");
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
    await ProjectInternal.install(packageLock, concurrency);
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
      buildOptions.config = options.config;
    }
    if (options?.watchOptions?.ignored) {
      buildOptions.watchIgnored = options.watchOptions.ignored;
    }
    return await ProjectInternal.build(buildOptions);
  }

  async dispose() {
    this.devTasks.stopSession();

    disposeLoaderWorkerPool();
    this.loaderWorkerPoolInitialized = false;
    this.options = undefined;

    await ProjectInternal.dispose();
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
        config,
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
    const dirEntries = options?.recursive
      ? await Fs.readDir(path)
      : // TODO: support recursive readDirAll
        await Fs.readDir(path);
    const rawDirents: RawDirent[] = dirEntries.map((e: any) => {
      const dir = e.toJSON() as any;
      return {
        name: dir.name as string,
        type: dir.type as DirEntryType,
      };
    });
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

  async hmrSubscribe(identifier: string, callback: (update: unknown) => void) {
    try {
      await this.wasmInit!;
    } catch (err) {
      releaseComlinkProxy(callback);
      throw err;
    }
    const captured = this.devTasks.captureHmrSubscription();
    if (!captured) {
      releaseComlinkProxy(callback);
      return;
    }

    const registration = this.devTasks.registerHmrListener(
      captured,
      identifier,
      callback,
    );
    if (registration.kind === "stale") {
      return;
    }
    if (registration.kind === "attached") {
      if (registration.pending) {
        await registration.pending;
      }
      return;
    }

    const pending = (async () => {
      const rootTask = await ProjectInternal.hmrEvents(
        identifier,
        (update: unknown) => {
          this.devTasks.dispatchHmrUpdate(captured, identifier, update);
        },
      );
      this.devTasks.commitHmrSubscription(captured, identifier, rootTask);
    })();
    this.devTasks.setHmrPending(captured, identifier, pending);
    try {
      await pending;
    } catch (error) {
      this.devTasks.failHmrSubscription(captured, identifier);
      throw error;
    }
  }

  updateInfoSubscribe(
    aggregationMs: number,
    callback: (message: UpdateMessage) => void,
  ) {
    ProjectInternal.updateInfoSubscribe(aggregationMs, callback);
  }
}

const internalEndpoint = new InternalEndpoint();

export { internalEndpoint };
