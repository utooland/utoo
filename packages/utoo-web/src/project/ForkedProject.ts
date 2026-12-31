import * as comlink from "comlink";
import {
  BuildCallOptions,
  DepsOptions,
  DevOptions,
  InstallOptions,
  PackFile,
  ProjectEndpoint,
  RawStats,
  RemoteProjectEndpoint,
  Stats,
  toDirents,
  UpdateMessage,
} from "../types";
import {
  resolveDevPersistentCacheOptions,
  sanitizeBuildCallOptions,
} from "./persistentCacheOptions";

export class ForkedProject implements ProjectEndpoint {
  private endpoint: comlink.Remote<RemoteProjectEndpoint>;

  constructor(port: MessagePort) {
    this.endpoint ??= comlink.wrap(port);
  }

  public async deps(options?: DepsOptions) {
    return await this.endpoint.deps({
      registry: options?.registry ?? undefined,
      concurrency: options?.concurrency ?? undefined,
      packageJson: options?.packageJson ?? undefined,
    });
  }

  public async install(packageLock: string, options?: InstallOptions) {
    return await this.endpoint.install(packageLock, {
      maxConcurrentDownloads: options?.maxConcurrentDownloads,
      omit: options?.omit,
    });
  }

  public async build(options?: BuildCallOptions) {
    return await this.endpoint.build(sanitizeBuildCallOptions(options));
  }

  public dev(options?: DevOptions): void {
    const onUpdate = options?.onUpdate;
    const cache = resolveDevPersistentCacheOptions(options);
    void this.endpoint.dev(
      options?.config,
      onUpdate ? comlink.proxy(onUpdate) : undefined,
      options?.watchOptions,
      cache.enabled,
      cache.ignore,
      cache.maxRawBytes,
      cache.maxCompressedBytes,
      cache.onSave ? comlink.proxy(cache.onSave) : undefined,
    );
  }

  public async hmrSubscribe(
    identifier: string,
    callback: (update: unknown) => void,
  ): Promise<void> {
    await this.endpoint.hmrSubscribe(identifier, comlink.proxy(callback));
  }

  public updateInfoSubscribe(
    aggregationMs: number,
    callback: (message: UpdateMessage) => void,
  ): void {
    this.endpoint.updateInfoSubscribe(aggregationMs, comlink.proxy(callback));
  }

  public async readFile(path: string, encoding?: "utf8") {
    return (await this.endpoint.readFile(path, encoding)) as any;
  }

  public async writeFile(
    path: string,
    content: string | Uint8Array,
    encoding?: "utf8",
  ) {
    return await this.endpoint.writeFile(path, content, encoding);
  }

  public async copyFile(src: string, dst: string): Promise<void> {
    return await this.endpoint.copyFile(src, dst);
  }

  public async readdir(path: string, options?: { recursive?: boolean }) {
    return toDirents(await this.endpoint.readdir(path, options));
  }

  public async mkdir(path: string, options?: { recursive?: boolean }) {
    return await this.endpoint.mkdir(path, options);
  }

  public async rm(path: string, options?: { recursive?: boolean }) {
    return await this.endpoint.rm(path, options);
  }

  public async rmdir(path: string, options?: { recursive?: boolean }) {
    return await this.endpoint.rmdir(path, options);
  }

  public async stat(path: string): Promise<Stats> {
    const raw = (await this.endpoint.stat(path)) as any as RawStats;
    return new Stats(raw);
  }

  public async gzip(files: PackFile[]): Promise<Uint8Array> {
    return await this.endpoint.gzip(files);
  }

  public async sigMd5(content: Uint8Array): Promise<string> {
    return await this.endpoint.sigMd5(content);
  }
}
