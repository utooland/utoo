/**
 * HmrServer - Simulates a WebSocket server using MessagePort for HMR communication.
 *
 * This class manages HMR connections with preview iframes, forwarding Turbopack
 * HMR events from the main project to the preview iframe's HMR client.
 *
 * Architecture:
 * - Main Thread (Project) -> HmrServer -> MessagePort -> Preview Iframe (HMR Client)
 */

import type {
  BrowserLogEntry,
  BrowserLogMethod,
  BrowserLogsMessage,
  BrowserToTerminal,
  CompilationError,
  HMR_ACTION_TYPES,
  HmrClientMessage,
  HmrIssue,
  TurbopackSubscribeMessage,
  TurbopackUpdate,
} from "@utoo/pack-shared";
import { HMR_ACTIONS_SENT_TO_BROWSER } from "@utoo/pack-shared";

export const HMR_CLIENT_MESSAGE_MAX_BYTES = 1_000_000;

export type ParsedHmrClientMessage =
  | { status: "ok"; value: Record<string, unknown> }
  | { status: "malformed" }
  | { status: "too-large" };

const utf8Encoder = new TextEncoder();
const utf8Decoder = new TextDecoder();

export function parseHmrClientMessage(data: unknown): ParsedHmrClientMessage {
  let serializedData: string;
  if (typeof data === "string") {
    if (utf8Encoder.encode(data).byteLength > HMR_CLIENT_MESSAGE_MAX_BYTES) {
      return { status: "too-large" };
    }
    serializedData = data;
  } else if (data instanceof ArrayBuffer) {
    if (data.byteLength > HMR_CLIENT_MESSAGE_MAX_BYTES) {
      return { status: "too-large" };
    }
    serializedData = utf8Decoder.decode(data);
  } else if (ArrayBuffer.isView(data)) {
    if (data.byteLength > HMR_CLIENT_MESSAGE_MAX_BYTES) {
      return { status: "too-large" };
    }
    serializedData = utf8Decoder.decode(
      new Uint8Array(data.buffer, data.byteOffset, data.byteLength),
    );
  } else if (
    typeof data === "object" &&
    data !== null &&
    !Array.isArray(data) &&
    (Object.getPrototypeOf(data) === Object.prototype ||
      Object.getPrototypeOf(data) === null)
  ) {
    try {
      serializedData = JSON.stringify(data);
    } catch {
      return { status: "malformed" };
    }
    if (
      typeof serializedData !== "string" ||
      utf8Encoder.encode(serializedData).byteLength >
        HMR_CLIENT_MESSAGE_MAX_BYTES
    ) {
      return { status: "too-large" };
    }
  } else {
    return { status: "malformed" };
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

export interface HmrServerOptions {
  /** Session ID for this HMR server instance */
  sessionId?: number;
  /** Forward browser console/runtime errors from preview iframes to host console */
  browserToTerminal?: BrowserToTerminal;
  /** Callback when a client subscribes to an HMR path */
  onSubscribe?: (
    path: string,
    client: HmrClient,
    version?: string,
    subscriptionId?: number,
  ) => void | Promise<void>;
  /** Callback when a client unsubscribes from an HMR path */
  onUnsubscribe?: (path: string, client: HmrClient) => void;
}

export interface HmrClient {
  /** Unique client ID */
  id: string;
  /** The MessagePort for this client */
  port: MessagePort;
  /**
   * Resolves when the client's first HMR subscription baseline settles
   * (or when the client connection is closed).
   */
  readonly ready?: Promise<void>;
  /** Send a message to this client */
  send(message: HMR_ACTION_TYPES): void;
  /** Close the connection to this client */
  close(): void;
}

interface SubscribedPathEntry {
  id: number;
  version: string | undefined;
}

interface QueuedClientUpdate {
  path: string;
  subscriptionId: number;
  update: TurbopackUpdate;
}

interface ClientHmrState {
  nextSubscriptionId: number;
  subscribedEntries: Map<string, SubscribedPathEntry>;
  clientIssues: Map<string, HmrIssue[]>;
  pendingUpdates: QueuedClientUpdate[];
  readySettled: boolean;
  resolveReady: () => void;
}

const BLOCKING_ISSUE_SEVERITIES = new Set(["bug", "fatal", "error"]);

function isBlockingIssue(issue: { severity?: unknown }): boolean {
  return (
    typeof issue?.severity === "string" &&
    BLOCKING_ISSUE_SEVERITIES.has(issue.severity)
  );
}

function hasBlockingClientIssues(state: ClientHmrState): boolean {
  for (const issues of state.clientIssues.values()) {
    if (issues.some(isBlockingIssue)) {
      return true;
    }
  }
  return false;
}

const BROWSER_LOG_METHODS = new Set<BrowserLogMethod>([
  "assert",
  "debug",
  "dir",
  "dirxml",
  "error",
  "group",
  "groupCollapsed",
  "groupEnd",
  "info",
  "log",
  "table",
  "trace",
  "warn",
]);

export function isBrowserLogsMessage(
  value: unknown,
): value is BrowserLogsMessage {
  if (!value || typeof value !== "object") {
    return false;
  }
  const message = value as Partial<BrowserLogsMessage>;
  if (message.event !== "browser-logs" || !Array.isArray(message.entries)) {
    return false;
  }
  if (message.entries.length > 1_000) {
    return false;
  }
  return message.entries.every(
    (entry) =>
      Boolean(entry) &&
      typeof entry === "object" &&
      BROWSER_LOG_METHODS.has(entry.method) &&
      (entry.kind === "console" ||
        entry.kind === "uncaught-error" ||
        entry.kind === "unhandled-rejection") &&
      Array.isArray(entry.args) &&
      entry.args.length <= 100 &&
      entry.args.every((arg) => typeof arg === "string") &&
      (entry.stack === undefined || typeof entry.stack === "string"),
  );
}

export function shouldForwardBrowserLog(
  level: BrowserToTerminal | undefined,
  method: BrowserLogMethod,
): boolean {
  if (!level) {
    return false;
  }
  if (level === true) {
    return true;
  }
  if (level === "warn") {
    return method === "warn" || method === "error" || method === "assert";
  }
  return method === "error" || method === "assert";
}

function forwardBrowserLogsToConsole(
  entries: readonly BrowserLogEntry[],
  level: BrowserToTerminal | undefined,
) {
  if (!level) {
    return;
  }
  for (const entry of entries) {
    if (!shouldForwardBrowserLog(level, entry.method)) {
      continue;
    }
    const formatted = `[Browser] ${entry.args.join(" ")}`;
    if (entry.method === "assert") {
      console.assert(false, formatted);
    } else if (entry.method === "trace") {
      console.log(formatted);
    } else {
      (console[entry.method] as (message: string) => void)(formatted);
    }
  }
}

let clientIdCounter = 0;

/**
 * HmrServer manages HMR connections with preview iframes.
 */
export class HmrServer {
  private clients = new Set<HmrClient>();
  private clientStates = new Map<HmrClient, ClientHmrState>();
  private subscriptions = new Map<string, Set<HmrClient>>();
  private iframeClients = new WeakMap<HTMLIFrameElement, HmrClient>();
  private clientIframes = new Map<HmrClient, HTMLIFrameElement>();
  private sessionId: number;
  private options: HmrServerOptions;
  private hmrHash = 0;
  private lastErrors: ReadonlyArray<CompilationError> = [];
  private lastWarnings: ReadonlyArray<CompilationError> = [];

  constructor(options: HmrServerOptions = {}) {
    this.options = options;
    this.sessionId =
      options.sessionId ?? Math.floor(Number.MAX_SAFE_INTEGER * Math.random());
  }

  private settleClientReady(state: ClientHmrState | undefined) {
    if (!state || state.readySettled) {
      return;
    }
    state.readySettled = true;
    state.resolveReady();
  }

  private pruneDisconnectedIframes() {
    for (const [client, iframe] of [...this.clientIframes.entries()]) {
      if (iframe.isConnected === false) {
        client.close();
      }
    }
  }

  /**
   * Create a MessageChannel and return the port that should be sent to the iframe.
   * The other port is kept by the server for communication.
   */
  public createConnection(): { clientPort: MessagePort; client: HmrClient } {
    this.pruneDisconnectedIframes();
    const { port1, port2 } = new MessageChannel();
    const clientId = `hmr-client-${++clientIdCounter}`;

    let resolveReady!: () => void;
    const ready = new Promise<void>((resolve) => {
      resolveReady = resolve;
    });

    let closed = false;
    const client: HmrClient = {
      id: clientId,
      port: port1,
      ready,
      send: (message: HMR_ACTION_TYPES) => {
        if (closed) return;
        port1.postMessage(JSON.stringify(message));
      },
      close: () => {
        if (closed) return;
        closed = true;
        this.removeClient(client);
        port1.close();
      },
    };

    const state: ClientHmrState = {
      nextSubscriptionId: 0,
      subscribedEntries: new Map(),
      clientIssues: new Map(),
      pendingUpdates: [],
      readySettled: false,
      resolveReady,
    };

    port1.onmessage = (event) => {
      this.handleClientMessage(client, event.data);
    };

    port1.onmessageerror = () => {
      client.close();
    };

    this.clients.add(client);
    this.clientStates.set(client, state);

    // Send connected message
    client.send({
      action: HMR_ACTIONS_SENT_TO_BROWSER.TURBOPACK_CONNECTED,
      data: {
        sessionId: this.sessionId,
        ...(this.options.browserToTerminal !== undefined
          ? { browserToTerminal: this.options.browserToTerminal }
          : {}),
      },
    });

    // Send initial sync
    client.send({
      action: HMR_ACTIONS_SENT_TO_BROWSER.SYNC,
      hash: String(this.hmrHash),
      errors: this.lastErrors,
      warnings: this.lastWarnings,
    });

    return { clientPort: port2, client };
  }

  /**
   * Connect an iframe to the HMR server.
   * Automatically closes any previous connection bound to the same iframe
   * (e.g. across `location.reload()`) so stale MessagePorts never accumulate.
   */
  public connectIframe(
    iframe: HTMLIFrameElement,
    origin = "*",
  ): HmrClient | null {
    if (!iframe.contentWindow) {
      console.warn("[HmrServer] Cannot connect: iframe has no contentWindow");
      return null;
    }

    const previous = this.iframeClients.get(iframe);
    if (previous) {
      previous.close();
    }

    const { clientPort, client } = this.createConnection();
    this.iframeClients.set(iframe, client);
    this.clientIframes.set(client, iframe);

    // Send the port to the iframe
    iframe.contentWindow.postMessage(
      { type: "hmr-connect", sessionId: this.sessionId },
      origin,
      [clientPort],
    );

    return client;
  }

  private handleClientMessage(client: HmrClient, data: unknown) {
    if (!this.clients.has(client)) {
      return;
    }
    const parsed = parseHmrClientMessage(data);
    if (parsed.status === "too-large") {
      client.close();
      return;
    }
    if (parsed.status === "malformed") {
      return;
    }
    const message = parsed.value as unknown as HmrClientMessage &
      Record<string, unknown>;

    if ("type" in message && typeof message.type === "string") {
      switch (message.type) {
        case "turbopack-subscribe": {
          const sub = message as TurbopackSubscribeMessage;
          if (typeof sub.path === "string") {
            const version =
              typeof sub.version === "string" ? sub.version : undefined;
            this.subscribe(client, sub.path, version);
          }
          break;
        }
        case "turbopack-unsubscribe":
          if (typeof (message as { path?: unknown }).path === "string") {
            this.unsubscribe(client, (message as { path: string }).path);
          }
          break;
      }
    }

    if (message.event === "browser-logs") {
      if (isBrowserLogsMessage(message)) {
        forwardBrowserLogsToConsole(
          message.entries,
          this.options.browserToTerminal,
        );
      }
      return;
    }

    // Handle other client events (client-error, client-warning, client-success, client-full-reload)
    if ("event" in message && typeof message.event === "string") {
      this.handleClientEvent(
        client,
        message as {
          event: string;
          hadRuntimeError?: unknown;
          dependencyChain?: unknown;
        },
      );
    }
  }

  private handleClientEvent(
    _client: HmrClient,
    message: {
      event: string;
      hadRuntimeError?: unknown;
      dependencyChain?: unknown;
    },
  ) {
    switch (message.event) {
      case "client-error":
      case "client-warning":
      case "client-success":
        // These are informational, can be logged or forwarded
        break;
      case "client-full-reload":
        if (message.hadRuntimeError) {
          console.warn(
            "[HmrServer] Fast Refresh had to perform a full reload due to a runtime error.",
          );
        }
        if (
          Array.isArray(message.dependencyChain) &&
          typeof message.dependencyChain[0] === "string"
        ) {
          const cleanedModulePath = message.dependencyChain[0]
            .replace(/^\[project\]/, ".")
            .replace(/ \[.*\] \(.*\)$/, "");
          console.warn(
            `[HmrServer] Fast Refresh had to perform a full reload when ${cleanedModulePath} changed.`,
          );
        }
        break;
    }
  }

  private retireSubscription(
    client: HmrClient,
    path: string,
    options: { notifyUnsubscribe: boolean; flushIfUnblocked: boolean },
  ) {
    const state = this.clientStates.get(client);
    const removedEntry = state?.subscribedEntries.get(path);
    if (removedEntry) {
      state!.subscribedEntries.delete(path);
    }
    state?.clientIssues.delete(path);
    if (state && state.pendingUpdates.length > 0) {
      state.pendingUpdates = state.pendingUpdates.filter(
        (item) => item.path !== path,
      );
    }

    const clients = this.subscriptions.get(path);
    const wasInSet = clients?.delete(client) ?? false;
    if (clients && clients.size === 0) {
      this.subscriptions.delete(path);
    }

    if (options.notifyUnsubscribe && (removedEntry !== undefined || wasInSet)) {
      this.options.onUnsubscribe?.(path, client);
    }

    if (
      options.flushIfUnblocked &&
      state &&
      this.clients.has(client) &&
      !hasBlockingClientIssues(state)
    ) {
      this.flushClientUpdates(client, state);
    }
  }

  private subscribe(client: HmrClient, path: string, version?: string) {
    const state = this.clientStates.get(client);
    if (!state) return;

    const existing = state.subscribedEntries.get(path);
    if (existing !== undefined) {
      if (existing.version === version) {
        return;
      }
      this.retireSubscription(client, path, {
        notifyUnsubscribe: true,
        flushIfUnblocked: false,
      });
    }

    const subscriptionId = ++state.nextSubscriptionId;
    state.subscribedEntries.set(path, { id: subscriptionId, version });
    let clients = this.subscriptions.get(path);
    if (!clients) {
      clients = new Set();
      this.subscriptions.set(path, clients);
    }
    clients.add(client);

    const rollbackFailedSubscribe = (err: unknown) => {
      console.error(`[HmrServer] Failed to subscribe HMR path "${path}":`, err);
      const currentState = this.clientStates.get(client);
      if (currentState?.subscribedEntries.get(path)?.id !== subscriptionId) {
        return;
      }
      this.retireSubscription(client, path, {
        notifyUnsubscribe: false,
        flushIfUnblocked: true,
      });
    };

    try {
      const result = this.options.onSubscribe?.(
        path,
        client,
        version,
        subscriptionId,
      );
      void Promise.resolve(result).catch(rollbackFailedSubscribe);
    } catch (err) {
      rollbackFailedSubscribe(err);
    }
  }

  private unsubscribe(client: HmrClient, path: string) {
    this.retireSubscription(client, path, {
      notifyUnsubscribe: true,
      flushIfUnblocked: true,
    });
  }

  private removeClient(client: HmrClient) {
    const state = this.clientStates.get(client);
    this.settleClientReady(state);
    this.clients.delete(client);
    this.clientStates.delete(client);

    const boundIframe = this.clientIframes.get(client);
    if (boundIframe) {
      this.clientIframes.delete(client);
      if (this.iframeClients.get(boundIframe) === client) {
        this.iframeClients.delete(boundIframe);
      }
    }

    for (const [path, clients] of [...this.subscriptions.entries()]) {
      if (clients.delete(client)) {
        this.options.onUnsubscribe?.(path, client);
      }
      if (clients.size === 0) {
        this.subscriptions.delete(path);
      }
    }
  }

  private flushClientUpdates(client: HmrClient, state: ClientHmrState) {
    if (state.pendingUpdates.length === 0 || hasBlockingClientIssues(state)) {
      return;
    }
    const drained = state.pendingUpdates.splice(0, state.pendingUpdates.length);
    const updates: TurbopackUpdate[] = [];
    for (const item of drained) {
      if (state.subscribedEntries.get(item.path)?.id === item.subscriptionId) {
        updates.push(item.update);
      }
    }
    if (updates.length === 0) {
      return;
    }
    const payload: TurbopackUpdate | TurbopackUpdate[] =
      updates.length === 1 ? updates[0] : updates;
    client.send({
      action: HMR_ACTIONS_SENT_TO_BROWSER.TURBOPACK_MESSAGE,
      data: payload,
    });
  }

  /**
   * Deliver a Turbopack update to a single subscribed client, gating code updates
   * behind blocking compile issues (matching `@utoo/pack` Node HMR behavior) so
   * `MODULE_UNPARSABLE` error stubs do not crash or force-reload the live preview.
   */
  public sendClientUpdate(
    client: HmrClient,
    path: string,
    update: TurbopackUpdate,
    subscriptionId?: number,
  ) {
    const state = this.clientStates.get(client);
    if (!state || !this.clients.has(client)) {
      return;
    }
    const clientsForPath = this.subscriptions.get(path);
    const activeEntry = state.subscribedEntries.get(path);
    if (!clientsForPath?.has(client) || !activeEntry) {
      return;
    }
    if (subscriptionId !== undefined && activeEntry.id !== subscriptionId) {
      return;
    }

    this.settleClientReady(state);

    const rawIssues = Array.isArray(update?.issues) ? update.issues : [];
    if (rawIssues.length > 0) {
      state.clientIssues.set(path, rawIssues);
    } else {
      state.clientIssues.delete(path);
    }

    const blocked = hasBlockingClientIssues(state);

    if (update?.type === "issues") {
      client.send({
        action: HMR_ACTIONS_SENT_TO_BROWSER.TURBOPACK_MESSAGE,
        data: update,
      });
      if (!blocked) {
        this.flushClientUpdates(client, state);
      }
      return;
    }

    if (blocked) {
      if (update?.type === "partial") {
        state.pendingUpdates.push({
          path,
          subscriptionId: activeEntry.id,
          update: {
            ...update,
            issues: [],
          },
        });
      } else if (update) {
        // `restart` / `notFound` supersedes prior partial diffs for this path once errors clear.
        state.pendingUpdates = state.pendingUpdates.filter(
          (item) => item.path !== path,
        );
        state.pendingUpdates.push({
          path,
          subscriptionId: activeEntry.id,
          update: {
            ...update,
            issues: [],
          },
        });
      }
      client.send({
        action: HMR_ACTIONS_SENT_TO_BROWSER.TURBOPACK_MESSAGE,
        data: {
          type: "issues",
          resource: update?.resource ?? { path },
          issues: rawIssues,
        },
      });
      return;
    }

    if (update?.type === "partial") {
      if (state.pendingUpdates.length > 0) {
        state.pendingUpdates.push({
          path,
          subscriptionId: activeEntry.id,
          update: {
            ...update,
            issues: [],
          },
        });
        this.flushClientUpdates(client, state);
        return;
      }
      client.send({
        action: HMR_ACTIONS_SENT_TO_BROWSER.TURBOPACK_MESSAGE,
        data: update,
      });
      return;
    }

    // Non-blocked `restart` / `notFound` (or custom test update): clear stale
    // partials only for this path, and flush any other active paths unblocked by it.
    state.pendingUpdates = state.pendingUpdates.filter(
      (item) => item.path !== path,
    );
    if (state.pendingUpdates.length > 0) {
      state.pendingUpdates.push({
        path,
        subscriptionId: activeEntry.id,
        update,
      });
      this.flushClientUpdates(client, state);
      return;
    }
    client.send({
      action: HMR_ACTIONS_SENT_TO_BROWSER.TURBOPACK_MESSAGE,
      data: update,
    });
  }

  /**
   * Send a Turbopack update to all subscribed clients for a specific path.
   */
  public sendUpdate(path: string, update: TurbopackUpdate) {
    this.pruneDisconnectedIframes();
    const clients = this.subscriptions.get(path);
    if (!clients) return;

    for (const client of [...clients]) {
      this.sendClientUpdate(client, path, update);
    }
  }

  /**
   * Broadcast an HMR message to all connected clients.
   */
  public broadcast(message: HMR_ACTION_TYPES) {
    this.pruneDisconnectedIframes();
    for (const client of [...this.clients]) {
      client.send(message);
    }
  }

  /**
   * Send building notification to all clients.
   */
  public sendBuilding() {
    this.broadcast({
      action: HMR_ACTIONS_SENT_TO_BROWSER.BUILDING,
    });
  }

  /**
   * Send built notification to all clients.
   */
  public sendBuilt(
    errors: readonly CompilationError[] = [],
    warnings: readonly CompilationError[] = [],
  ) {
    this.hmrHash++;
    this.lastErrors = errors;
    this.lastWarnings = warnings;
    this.broadcast({
      action: HMR_ACTIONS_SENT_TO_BROWSER.BUILT,
      hash: String(this.hmrHash),
      errors,
      warnings,
    });
  }

  /**
   * Send reload request to all clients.
   */
  public sendReload(reason: string) {
    this.broadcast({
      action: HMR_ACTIONS_SENT_TO_BROWSER.RELOAD,
      data: reason,
    });
  }

  /**
   * Get all currently subscribed paths.
   */
  public getSubscribedPaths(): string[] {
    return Array.from(this.subscriptions.keys());
  }

  /**
   * Get number of connected clients.
   */
  public get clientCount(): number {
    this.pruneDisconnectedIframes();
    return this.clients.size;
  }

  /**
   * Close all client connections.
   */
  public close() {
    for (const client of [...this.clients]) {
      client.close();
    }
    this.clients.clear();
    this.clientStates.clear();
    this.subscriptions.clear();
    this.clientIframes.clear();
  }
}
