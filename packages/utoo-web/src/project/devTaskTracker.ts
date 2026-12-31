import * as comlink from "comlink";
import type { PersistentCacheSaveEvent } from "../types";

export interface FreeableTask {
  free(): void;
}

export type HmrListener = (update: unknown) => void;

interface HmrChannel {
  rootTask?: FreeableTask;
  pending?: Promise<void>;
  listeners: Set<HmrListener>;
}

interface DedicatedHmrSubscription {
  sessionId: number;
  generation: number;
  identifier: string;
  listener: HmrListener;
  rootTask?: FreeableTask;
  disposed: boolean;
}

export type HmrListenerRegistration =
  | { kind: "stale" }
  | { kind: "attached"; pending?: Promise<void> }
  | { kind: "start" };

export type DedicatedHmrRegistration =
  | { kind: "stale" }
  | { kind: "start"; subscriptionId: number };

const releasedProxies = new WeakSet<object>();

export function releaseComlinkProxy(fn: unknown): void {
  if ((typeof fn !== "function" && typeof fn !== "object") || fn === null) {
    return;
  }
  if (releasedProxies.has(fn)) {
    return;
  }
  const releasable = fn as { [comlink.releaseProxy]?: () => void };
  const release = releasable[comlink.releaseProxy];
  if (typeof release === "function") {
    // Only Comlink proxies become unusable after release. Local listeners
    // can be subscribed again, including in another dev session.
    releasedProxies.add(fn);
    release.call(fn);
  }
}

function invokeComlinkCallback<TArgs extends unknown[]>(
  label: string,
  fn: ((...args: TArgs) => unknown) | undefined,
  ...args: TArgs
): void {
  if (!fn || releasedProxies.has(fn)) {
    return;
  }
  try {
    Promise.resolve(fn(...args)).catch((err) => {
      console.error(`[DevTaskTracker] ${label} failed:`, err);
    });
  } catch (err) {
    console.error(`[DevTaskTracker] ${label} failed:`, err);
  }
}

/**
 * Coordinates lifecycle and generation fencing for active dev and HMR RootTasks
 * so tasks resolving after `stopDev()`, `hmrUnsubscribe()`, or `dispose()` are freed immediately.
 */
export class DevTaskTracker {
  private rootTask?: FreeableTask;
  private hmrChannels = new Map<string, HmrChannel>();
  private dedicatedSubscriptions = new Map<number, DedicatedHmrSubscription>();
  private nextSubscriptionId = 0;
  private devUpdateCallback?: (result: unknown) => unknown;
  private devCacheSaveCallback?: (event: PersistentCacheSaveEvent) => unknown;
  private devSessionId = 0;
  private devGeneration = 0;
  private activeDevSessionId: number | null = null;

  public get activeSessionId(): number | null {
    return this.activeDevSessionId;
  }

  public get generation(): number {
    return this.devGeneration;
  }

  public beginDev(
    onUpdate?: (result: unknown) => unknown,
    onPersistentCacheSave?: (event: PersistentCacheSaveEvent) => unknown,
  ): number {
    this.freeAll();
    this.devUpdateCallback = onUpdate;
    this.devCacheSaveCallback = onPersistentCacheSave;
    return this.devGeneration;
  }

  public abortDev(generation: number): void {
    if (this.devGeneration !== generation) {
      return;
    }
    this.freeAll();
  }

  public commitDev(
    generation: number,
    rootTask: FreeableTask,
    onUpdate?: (result: unknown) => unknown,
    onPersistentCacheSave?: (event: PersistentCacheSaveEvent) => unknown,
  ): number {
    if (this.devGeneration !== generation) {
      rootTask.free();
      releaseComlinkProxy(onUpdate);
      releaseComlinkProxy(onPersistentCacheSave);
      throw new DOMException(
        "AbortError: dev session was closed",
        "AbortError",
      );
    }
    this.rootTask = rootTask;
    if (onUpdate !== undefined) {
      this.devUpdateCallback = onUpdate;
    }
    if (onPersistentCacheSave !== undefined) {
      this.devCacheSaveCallback = onPersistentCacheSave;
    }
    const sessionId = ++this.devSessionId;
    this.activeDevSessionId = sessionId;
    return sessionId;
  }

  public dispatchDevUpdate(generation: number, result: unknown): void {
    if (this.devGeneration !== generation) {
      return;
    }
    invokeComlinkCallback("onUpdate", this.devUpdateCallback, result);
  }

  public dispatchPersistentCacheSave(
    generation: number,
    event: PersistentCacheSaveEvent,
  ): void {
    if (this.devGeneration !== generation) {
      return;
    }
    invokeComlinkCallback(
      "onPersistentCacheSave",
      this.devCacheSaveCallback,
      event,
    );
  }

  public captureHmrSubscription(): {
    sessionId: number;
    generation: number;
  } | null {
    if (this.activeDevSessionId === null) {
      return null;
    }
    return {
      sessionId: this.activeDevSessionId,
      generation: this.devGeneration,
    };
  }

  private isCapturedActive(captured: {
    sessionId: number;
    generation: number;
  }): boolean {
    return (
      this.devGeneration === captured.generation &&
      this.activeDevSessionId === captured.sessionId
    );
  }

  /**
   * Create an isolated per-subscriber HMR RootTask entry (each owning its own
   * `VersionState` baseline in WASM) that can be individually disposed via
   * `disposeDedicatedHmrSubscription`.
   */
  public createDedicatedHmrSubscription(
    captured: { sessionId: number; generation: number },
    identifier: string,
    listener: HmrListener,
  ): DedicatedHmrRegistration {
    if (!this.isCapturedActive(captured)) {
      releaseComlinkProxy(listener);
      return { kind: "stale" };
    }
    const subscriptionId = ++this.nextSubscriptionId;
    this.dedicatedSubscriptions.set(subscriptionId, {
      sessionId: captured.sessionId,
      generation: captured.generation,
      identifier,
      listener,
      disposed: false,
    });
    return { kind: "start", subscriptionId };
  }

  public dispatchDedicatedHmrUpdate(
    captured: { sessionId: number; generation: number },
    subscriptionId: number,
    update: unknown,
  ): void {
    if (!this.isCapturedActive(captured)) {
      return;
    }
    const sub = this.dedicatedSubscriptions.get(subscriptionId);
    if (!sub || sub.disposed) {
      return;
    }
    invokeComlinkCallback(
      `HMR listener for ${sub.identifier} (#${subscriptionId})`,
      sub.listener,
      update,
    );
  }

  public commitDedicatedHmrSubscription(
    captured: { sessionId: number; generation: number },
    subscriptionId: number,
    rootTask: FreeableTask,
  ): boolean {
    const sub = this.dedicatedSubscriptions.get(subscriptionId);
    if (!this.isCapturedActive(captured) || !sub || sub.disposed) {
      rootTask.free();
      if (sub) {
        this.dedicatedSubscriptions.delete(subscriptionId);
        releaseComlinkProxy(sub.listener);
      }
      return false;
    }
    sub.rootTask = rootTask;
    return true;
  }

  public failDedicatedHmrSubscription(subscriptionId: number): void {
    const sub = this.dedicatedSubscriptions.get(subscriptionId);
    if (!sub) {
      return;
    }
    this.dedicatedSubscriptions.delete(subscriptionId);
    sub.disposed = true;
    sub.rootTask?.free();
    releaseComlinkProxy(sub.listener);
  }

  public disposeDedicatedHmrSubscription(subscriptionId: number): boolean {
    const sub = this.dedicatedSubscriptions.get(subscriptionId);
    if (!sub) {
      return false;
    }
    this.dedicatedSubscriptions.delete(subscriptionId);
    sub.disposed = true;
    if (sub.rootTask) {
      sub.rootTask.free();
      sub.rootTask = undefined;
    }
    releaseComlinkProxy(sub.listener);
    return true;
  }

  public registerHmrListener(
    captured: { sessionId: number; generation: number },
    identifier: string,
    listener: HmrListener,
  ): HmrListenerRegistration {
    if (!this.isCapturedActive(captured)) {
      releaseComlinkProxy(listener);
      return { kind: "stale" };
    }
    const existing = this.hmrChannels.get(identifier);
    if (existing) {
      existing.listeners.add(listener);
      if (existing.rootTask || existing.pending) {
        return { kind: "attached", pending: existing.pending };
      }
      return { kind: "start" };
    }
    this.hmrChannels.set(identifier, {
      listeners: new Set([listener]),
    });
    return { kind: "start" };
  }

  public setHmrPending(
    captured: { sessionId: number; generation: number },
    identifier: string,
    pending: Promise<void>,
  ): void {
    if (!this.isCapturedActive(captured)) {
      return;
    }
    const channel = this.hmrChannels.get(identifier);
    if (channel && !channel.rootTask) {
      channel.pending = pending;
    }
  }

  public dispatchHmrUpdate(
    captured: { sessionId: number; generation: number },
    identifier: string,
    update: unknown,
  ): void {
    if (!this.isCapturedActive(captured)) {
      return;
    }
    const channel = this.hmrChannels.get(identifier);
    if (!channel) {
      return;
    }
    for (const listener of [...channel.listeners]) {
      invokeComlinkCallback(`HMR listener for ${identifier}`, listener, update);
    }
  }

  public commitHmrSubscription(
    captured: { sessionId: number; generation: number },
    identifier: string,
    rootTask: FreeableTask,
  ): boolean {
    if (!this.isCapturedActive(captured)) {
      rootTask.free();
      return false;
    }
    const channel = this.hmrChannels.get(identifier);
    if (!channel) {
      this.hmrChannels.set(identifier, {
        rootTask,
        listeners: new Set(),
      });
      return true;
    }
    channel.pending = undefined;
    if (channel.rootTask && channel.rootTask !== rootTask) {
      // Preserve the active RootTask so concurrent or direct commits never
      // evict earlier listeners subscribed to the same identifier.
      rootTask.free();
      return true;
    }
    channel.rootTask = rootTask;
    return true;
  }

  public failHmrSubscription(
    captured: { sessionId: number; generation: number },
    identifier: string,
  ): void {
    if (!this.isCapturedActive(captured)) {
      return;
    }
    const channel = this.hmrChannels.get(identifier);
    if (!channel || channel.rootTask) {
      return;
    }
    for (const listener of channel.listeners) {
      releaseComlinkProxy(listener);
    }
    channel.listeners.clear();
    this.hmrChannels.delete(identifier);
  }

  public stopSession(sessionId?: number): boolean {
    if (sessionId !== undefined && this.activeDevSessionId !== sessionId) {
      return false;
    }
    this.activeDevSessionId = null;
    this.freeAll();
    return true;
  }

  public freeAll(): void {
    this.activeDevSessionId = null;
    this.devGeneration += 1;
    this.rootTask?.free();
    this.rootTask = undefined;

    for (const channel of this.hmrChannels.values()) {
      channel.rootTask?.free();
      for (const listener of channel.listeners) {
        releaseComlinkProxy(listener);
      }
      channel.listeners.clear();
    }
    this.hmrChannels.clear();

    for (const sub of this.dedicatedSubscriptions.values()) {
      sub.disposed = true;
      sub.rootTask?.free();
      sub.rootTask = undefined;
      releaseComlinkProxy(sub.listener);
    }
    this.dedicatedSubscriptions.clear();

    const callback = this.devUpdateCallback;
    this.devUpdateCallback = undefined;
    releaseComlinkProxy(callback);

    const cacheSaveCallback = this.devCacheSaveCallback;
    this.devCacheSaveCallback = undefined;
    releaseComlinkProxy(cacheSaveCallback);
  }
}
