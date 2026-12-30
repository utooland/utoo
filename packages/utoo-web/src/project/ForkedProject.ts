import {
  type CompilationError,
  formatIssue,
  HMR_ACTIONS_SENT_TO_BROWSER,
} from "@utoo/pack-shared";
import * as comlink from "comlink";
import { HmrServer } from "../hmr";
import {
  BuildCallOptions,
  BuildOutput,
  DepsOptions,
  DevOptions,
  DevSession,
  InstallOptions,
  PackFile,
  ProjectEndpoint,
  RemoteProjectEndpoint,
  Stats,
  toDirents,
  UpdateMessage,
} from "../types";

export class ForkedProject implements ProjectEndpoint {
  private endpoint: comlink.Remote<RemoteProjectEndpoint>;

  constructor(port: MessagePort) {
    this.endpoint ??= comlink.wrap<RemoteProjectEndpoint>(port);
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

  public async build(options?: BuildCallOptions): Promise<BuildOutput> {
    return await this.endpoint.build(options);
  }

  public dev(options?: DevOptions): Promise<DevSession> {
    let closed = false;
    let remoteSessionId: number | undefined;
    let closePromise: Promise<void> | undefined;

    const clientSubscriptions = new Map<
      string,
      {
        cancelled: boolean;
        unsubscribe?: () => void;
      }
    >();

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
      onSubscribe: (path, client, version) => {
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
            hmrServer.sendClientUpdate(client, path, update as any);
          },
          version,
        )
          .then((unsubscribe) => {
            if (entry.cancelled || closed) {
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
              console.error("[ForkedProject] Failed to subscribe HMR:", err);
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

    const onUpdate = options?.onUpdate;
    const proxiedOnUpdate = onUpdate
      ? comlink.proxy((result: BuildOutput) => {
          if (closed) {
            return;
          }
          const errors: CompilationError[] = [];
          const warnings: CompilationError[] = [];
          for (const issue of result?.issues ?? []) {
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
          hmrServer.sendBuilt(errors, warnings);
          onUpdate(result);
        })
      : undefined;

    // Invoke `this.endpoint.dev(...)` synchronously before any `await` so callers
    // that treat `forked.dev(...)` as fire-and-forget still dispatch immediately.
    const startPromise = Promise.resolve(
      this.endpoint.dev(
        options?.config,
        proxiedOnUpdate,
        options?.watchOptions,
        options?.persistentCaching,
        options?.ignorePersistentCache,
        options?.persistentCacheMaxRawBytes,
        options?.persistentCacheMaxCompressedBytes,
      ),
    );

    const closeSession = (): Promise<void> => {
      if (closePromise) {
        return closePromise;
      }
      closed = true;
      for (const subKey of [...clientSubscriptions.keys()]) {
        releaseClientSubscription(subKey);
      }
      hmrServer.close();
      (
        proxiedOnUpdate as { [comlink.releaseProxy]?: () => void } | undefined
      )?.[comlink.releaseProxy]?.();

      closePromise = (async () => {
        let targetId = remoteSessionId;
        if (targetId === undefined) {
          try {
            const started = await startPromise;
            targetId = started?.sessionId ?? 0;
          } catch {
            return;
          }
        }
        await this.endpoint.stopDev(targetId);
      })();
      return closePromise;
    };

    return startPromise.then((started) => {
      remoteSessionId = started?.sessionId ?? 0;
      const session: DevSession = {
        get closed() {
          return closed;
        },
        connectHmrIframe: (iframe: HTMLIFrameElement, origin?: string) => {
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
          return await this.hmrSubscribe(identifier, callback, expectedVersion);
        },
        close: closeSession,
        [Symbol.asyncDispose]: closeSession,
      };
      return session;
    });
  }

  public async hmrSubscribe(
    identifier: string,
    callback: (update: unknown) => void,
    expectedVersion?: string,
  ): Promise<() => void> {
    let unsubscribed = false;
    const proxied = comlink.proxy(callback);
    const releaseProxied = () => {
      (proxied as { [comlink.releaseProxy]?: () => void })[
        comlink.releaseProxy
      ]?.();
    };
    const subscriptionId = await this.endpoint.hmrSubscribe(
      identifier,
      proxied,
      expectedVersion,
    );
    const unsubscribe = () => {
      if (unsubscribed) {
        return;
      }
      unsubscribed = true;
      releaseProxied();
      if (typeof subscriptionId === "number") {
        void Promise.resolve(
          this.endpoint.hmrUnsubscribe(subscriptionId),
        ).catch(() => {});
      }
    };
    return unsubscribe;
  }

  public updateInfoSubscribe(
    aggregationMs: number,
    callback: (message: UpdateMessage) => void,
  ): () => void {
    let unsubscribed = false;
    let resolvedId: number | undefined;
    const proxied = comlink.proxy(callback);
    const releaseProxied = () => {
      (proxied as { [comlink.releaseProxy]?: () => void })[
        comlink.releaseProxy
      ]?.();
    };
    void Promise.resolve(
      this.endpoint.updateInfoSubscribe(aggregationMs, proxied),
    )
      .then((id) => {
        if (typeof id === "number") {
          resolvedId = id;
          if (unsubscribed) {
            void Promise.resolve(this.endpoint.updateInfoUnsubscribe(id)).catch(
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
      if (resolvedId !== undefined) {
        void Promise.resolve(
          this.endpoint.updateInfoUnsubscribe(resolvedId),
        ).catch(() => {});
      }
    };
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

  public async copyFile(src: string, dst: string) {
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

  public async stat(path: string) {
    const raw = (await this.endpoint.stat(path)) as any;
    return new Stats(raw);
  }

  public async gzip(files: PackFile[]) {
    return await this.endpoint.gzip(files);
  }

  public async sigMd5(content: Uint8Array) {
    return await this.endpoint.sigMd5(content);
  }
}
