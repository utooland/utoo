import { ConfigComplete, Issue, type UpdateMessage } from "@utoo/pack-shared";
import type { HmrClient } from "./hmr";
import type initWasm from "./utoo";
import type { DirEntryType } from "./utoo";

export {
  type Issue,
  type IssueSource,
  type IssueSourceRange,
  type PlainTrace,
  type PlainTraceItem,
  type Source,
  type SourcePos,
  type StyledString,
  type UpdateMessage,
} from "@utoo/pack-shared";

export interface RawDirent {
  name: string;
  type: DirEntryType;
  parentPath?: string;
}

export interface RawStats {
  type: DirEntryType;
  size: number;
  atimeMs?: number;
  mtimeMs?: number;
  ctimeMs?: number;
  birthtimeMs?: number;
}

export class Stats {
  public dev = 0;
  public ino = 0;
  public mode: number;
  public nlink = 1;
  public uid = 0;
  public gid = 0;
  public rdev = 0;
  public size: number;
  public blksize = 4096;
  public blocks = 0;
  public atimeMs: number;
  public mtimeMs: number;
  public ctimeMs: number;
  public birthtimeMs: number;
  public atime: Date;
  public mtime: Date;
  public ctime: Date;
  public birthtime: Date;

  constructor(private raw: RawStats) {
    this.size = raw.size;
    this.mode = raw.type === "directory" ? 16877 : 33188;
    this.atimeMs = raw.atimeMs || 0;
    this.mtimeMs = raw.mtimeMs || 0;
    this.ctimeMs = raw.ctimeMs || 0;
    this.birthtimeMs = raw.birthtimeMs || 0;
    this.atime = new Date(this.atimeMs);
    this.mtime = new Date(this.mtimeMs);
    this.ctime = new Date(this.ctimeMs);
    this.birthtime = new Date(this.birthtimeMs);
  }

  public isDirectory() {
    return this.raw.type === "directory";
  }

  public isFile() {
    return this.raw.type === "file";
  }

  public isSymbolicLink() {
    return false;
  }

  public isBlockDevice() {
    return false;
  }

  public isCharacterDevice() {
    return false;
  }

  public isFIFO() {
    return false;
  }

  public isSocket() {
    return false;
  }
}

export class Dirent {
  public name: string;

  constructor(private rawDirent: RawDirent) {
    this.name = this.rawDirent.name;
  }

  /** Containing directory of a recursive readdir entry, including the requested path. */
  public get parentPath() {
    return this.rawDirent.parentPath;
  }

  public isDirectory() {
    return this.rawDirent.type === "directory";
  }

  public isFile() {
    return this.rawDirent.type === "file";
  }
}

// Workers send plain entries because structured cloning drops class methods.
// Both the main Project and a fork expose the same Dirent API.
export function toDirents(entries: readonly (RawDirent | Dirent)[]): Dirent[] {
  return entries.map((entry) =>
    entry instanceof Dirent ? entry : new Dirent(entry),
  );
}

export type PersistentCacheState =
  | "cached"
  | "no-cache"
  | "ignored"
  | "invalidated"
  | "hydrate-failed";

export type PersistentCacheSaveStatus =
  | "written"
  | "skipped"
  | "budget-exceeded"
  | "invalidated"
  | "io-circuit-open"
  | "pending-async"
  | "failed";

export interface PersistentCacheSaveEvent {
  saveStatus: Exclude<PersistentCacheSaveStatus, "pending-async">;
  /** Target slot written by this save operation. */
  slot?: string;
  /** Generation written by this save operation. */
  generation?: number;
  snapshotMs?: number;
  compressMs?: number;
  writeMs?: number;
  savedRawBytes?: number;
  savedCompressedBytes?: number;
  /** Populated on `budget-exceeded` */
  attemptedRawBytes?: number;
  /**
   * Lower-bound cumulative compressed bytes at the moment streaming 4 MiB
   * chunked LZ4 compression aborted after exceeding `maxCompressedBytes`.
   */
  attemptedCompressedBytes?: number;
  /**
   * Limit enforced when the budget circuit tripped. When reusing an already-open
   * circuit from a shared store, reflects the triggering attempt and limit.
   */
  budgetLimitBytes?: number;
  /**
   * Short diagnostic reason for `budget-exceeded` / `invalidated` / `failed`.
   * When reusing an already-open budget circuit, reflects the triggering attempt.
   */
  saveReason?: string;
}

export interface PersistentCacheStats {
  enabled: boolean;
  hit: boolean;
  state: PersistentCacheState;
  /** Source slot loaded on startup (remains `undefined` after a cold build write). */
  slot?: string;
  /** Generation loaded on startup (remains `undefined` after a cold build write). */
  generation?: number;
  readDecodeMs?: number;
  hydrateMs?: number;
  compileMs?: number;
  loadedRawBytes?: number;
  loadedCompressedBytes?: number;
  invalidationReason?: string;
  saveStatus?: PersistentCacheSaveStatus;
  snapshotMs?: number;
  compressMs?: number;
  writeMs?: number;
  savedRawBytes?: number;
  savedCompressedBytes?: number;
  attemptedRawBytes?: number;
  /**
   * Lower-bound cumulative compressed bytes at the moment streaming 4 MiB
   * chunked LZ4 compression aborted after exceeding `maxCompressedBytes`.
   */
  attemptedCompressedBytes?: number;
  /**
   * Limit enforced when the budget circuit tripped. When reusing an already-open
   * circuit from a shared store, reflects the triggering attempt and limit.
   */
  budgetLimitBytes?: number;
  /**
   * Short diagnostic reason for `budget-exceeded` / `invalidated` / `failed`.
   * When reusing an already-open budget circuit, reflects the triggering attempt.
   */
  saveReason?: string;
}

export interface PersistentCacheOptions {
  /**
   * Enable or disable persistent caching for this build/dev session.
   * Overrides `config.persistentCaching`. Defaults to `false`.
   */
  enabled?: boolean;
  /**
   * Ignore any existing persistent cache on startup, run a cold rebuild,
   * and overwrite the persistent cache on success.
   */
  ignore?: boolean;
  /**
   * Maximum uncompressed persistent cache snapshot size in bytes.
   * Overrides `config.persistentCacheMaxRawBytes`. Defaults to 128 MiB and is clamped to 384 MiB.
   */
  maxRawBytes?: number;
  /**
   * Maximum compressed persistent cache blob size in bytes.
   * Overrides `config.persistentCacheMaxCompressedBytes`. Defaults to 64 MiB and is clamped to 192 MiB.
   */
  maxCompressedBytes?: number;
}

export interface DevPersistentCacheOptions extends PersistentCacheOptions {
  /**
   * Invoked each time the background debounced `save_snapshot()` completes in `dev()`
   * (`written` / `skipped` / `budget-exceeded` / `invalidated` / `io-circuit-open` / `failed`).
   * Automatically stopped and released on `session.close()` or `project.dispose()`.
   * The final flush performed during `session.close()` still writes to disk but does
   * not invoke `onSave`.
   */
  onSave?: (event: PersistentCacheSaveEvent) => void;
}

export interface BuildOutput {
  issues: Issue[];
  persistentCacheStats?: PersistentCacheStats;
}

export interface PackFile {
  path: string;
  content: Uint8Array;
}

export interface DepsOptions {
  registry?: string | null;
  concurrency?: number | null;
  /**
   * Optional in-memory `package.json` string; when provided, `project.cwd` is used
   * directly as the manifest base directory without reading or discovering disk manifests
   * in parent directories.
   */
  packageJson?: string | null;
}

export type OmitType = "dev" | "optional";

export interface InstallOptions {
  maxConcurrentDownloads?: number;
  /** Dependency types to omit. Default: [] */
  omit?: OmitType[];
}

export interface WatchOptionsConfig {
  /**
   * Individual path segment names (for example `".cache"`, `"dist"`, `"generated"`) to ignore
   * in the file watcher; does not match nested multi-segment paths (such as `"src/generated"`)
   * or glob patterns.
   */
  ignored?: string[];
}

export interface DevOptions {
  config?: ConfigComplete;
  onUpdate?: (result: BuildOutput) => void;
  watchOptions?: WatchOptionsConfig;
  signal?: AbortSignal;
  /**
   * Persistent cache configuration (takes precedence over deprecated top-level fields).
   */
  cache?: DevPersistentCacheOptions;
  /**
   * @deprecated Use `cache.enabled` instead.
   * Enable or disable persistent caching for this dev session.
   * Overrides `config.persistentCaching`. Defaults to `false`.
   */
  persistentCaching?: boolean;
  /**
   * @deprecated Use `cache.ignore` instead.
   * Ignore any existing persistent cache on startup, run a cold build,
   * and overwrite the persistent cache on success.
   */
  ignorePersistentCache?: boolean;
  /**
   * @deprecated Use `cache.maxRawBytes` instead.
   * Maximum uncompressed persistent cache snapshot size in bytes.
   * Overrides `config.persistentCacheMaxRawBytes`. Defaults to 128 MiB and is clamped to 384 MiB.
   */
  persistentCacheMaxRawBytes?: number;
  /**
   * @deprecated Use `cache.maxCompressedBytes` instead.
   * Maximum compressed persistent cache blob size in bytes.
   * Overrides `config.persistentCacheMaxCompressedBytes`. Defaults to 64 MiB and is clamped to 192 MiB.
   */
  persistentCacheMaxCompressedBytes?: number;
}

export interface BuildCallOptions {
  config?: ConfigComplete;
  /**
   * Dispose cached in-memory build compiler instances before building.
   * Does not delete output files or the persistent cache on disk.
   */
  cleanup?: boolean;
  watchOptions?: WatchOptionsConfig;
  /**
   * Persistent cache configuration (takes precedence over deprecated top-level fields).
   */
  cache?: PersistentCacheOptions;
  /**
   * @deprecated Use `cache.enabled` instead.
   * Enable or disable persistent caching for this build.
   * Overrides `config.persistentCaching`. Defaults to `false`.
   */
  persistentCaching?: boolean;
  /**
   * @deprecated Use `cache.ignore` instead.
   * Ignore any existing persistent cache and cached in-memory compiler instances,
   * run a cold build, and overwrite the persistent cache on success.
   */
  ignorePersistentCache?: boolean;
  /**
   * @deprecated Use `cache.maxRawBytes` instead.
   * Maximum uncompressed persistent cache snapshot size in bytes.
   * Overrides `config.persistentCacheMaxRawBytes`. Defaults to 128 MiB and is clamped to 384 MiB.
   */
  persistentCacheMaxRawBytes?: number;
  /**
   * @deprecated Use `cache.maxCompressedBytes` instead.
   * Maximum compressed persistent cache blob size in bytes.
   * Overrides `config.persistentCacheMaxCompressedBytes`. Defaults to 64 MiB and is clamped to 192 MiB.
   */
  persistentCacheMaxCompressedBytes?: number;
}

export interface DevSession {
  readonly closed: boolean;
  connectHmrIframe(
    iframe: HTMLIFrameElement,
    origin?: string,
  ): HmrClient | null;
  hmrSubscribe(
    identifier: string,
    callback: (update: unknown) => void,
    expectedVersion?: string,
  ): Promise<(() => void) | void>;
  close(): Promise<void>;
  [Symbol.asyncDispose](): Promise<void>;
}

export interface ProjectEndpoint {
  deps: (options?: DepsOptions) => Promise<string>;
  install: (packageLock: string, options?: InstallOptions) => Promise<void>;
  build: (options?: BuildCallOptions) => Promise<BuildOutput>;
  /** Start dev mode with file watching. onUpdate is called on each rebuild. */
  dev: (options?: DevOptions) => Promise<DevSession> | Promise<void> | void;
  /**
   * Subscribe to HMR events for a specific identifier.
   * Returns a Promise that resolves when the subscription is set up.
   * Matches NAPI signature: project_hmr_events(project, identifier, func, expected_version) -> RootTask
   */
  hmrSubscribe: (
    identifier: string,
    callback: (update: unknown) => void,
    expectedVersion?: string,
  ) => void | Promise<void> | Promise<number | undefined> | Promise<() => void>;
  /** Subscribe to compilation lifecycle events (start/end). */
  updateInfoSubscribe: (
    aggregationMs: number,
    callback: (message: UpdateMessage) => void,
  ) => void | number | (() => void);
  readFile(path: string): Promise<Uint8Array>;
  readFile(path: string, encoding?: "utf8"): Promise<string>;
  writeFile(
    path: string,
    content: string | Uint8Array,
    encoding?: "utf8",
  ): Promise<void>;
  readdir(path: string, options?: { recursive?: boolean }): Promise<Dirent[]>;
  mkdir(path: string, options?: { recursive?: boolean }): Promise<void>;
  rm(path: string, options?: { recursive?: boolean }): Promise<void>;
  rmdir(path: string, options?: { recursive?: boolean }): Promise<void>;
  copyFile(src: string, dst: string): Promise<void>;
  stat(path: string): Promise<Stats>;
  gzip: (files: PackFile[]) => Promise<Uint8Array>;
  sigMd5: (content: Uint8Array) => Promise<string>;
}

export type RemoteDevArgs = [
  config?: ConfigComplete,
  onUpdate?: (result: BuildOutput) => void,
  watchOptions?: WatchOptionsConfig,
  persistentCaching?: boolean,
  ignorePersistentCache?: boolean,
  persistentCacheMaxRawBytes?: number,
  persistentCacheMaxCompressedBytes?: number,
  onPersistentCacheSave?: (event: PersistentCacheSaveEvent) => void,
];

export type RemoteProjectEndpoint = Omit<
  ProjectEndpoint,
  "dev" | "hmrSubscribe" | "updateInfoSubscribe"
> & {
  mount: (
    opt: Omit<ProjectOptions, "workerUrl" | "serviceWorker">,
  ) => Promise<void>;
  dispose: () => Promise<void>;
  dev: (...args: RemoteDevArgs) => Promise<{ sessionId: number } | undefined>;
  stopDev: (sessionId?: number) => Promise<void>;
  hmrSubscribe: (
    identifier: string,
    callback: (update: unknown) => void,
    expectedVersion?: string,
  ) => Promise<number | undefined>;
  hmrUnsubscribe: (subscriptionId: number) => Promise<boolean>;
  updateInfoSubscribe: (
    aggregationMs: number,
    callback: (message: UpdateMessage) => void,
  ) => Promise<number | undefined>;
  updateInfoUnsubscribe: (subscriberId: number) => Promise<boolean>;
};

export interface ProjectOptions {
  cwd: string;
  workerUrl: string;
  threadWorkerUrl: string;
  loaderWorkerUrl?: string;
  wasmUrl?: string;
  serviceWorker?: ServiceWorkerOptions;
  logFilter?: string;
  loadersImportMap?: Record<string, string>;
}

export interface ServiceWorkerOptions {
  url: string;
  scope: string;
  targetDirToCwd?: string;
}

export type Binding = Awaited<ReturnType<typeof initWasm>>;
