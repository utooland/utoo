import * as comlink from "comlink";
import type { PersistentCacheSaveEvent } from "../types";

export interface DisposableTask {
  free(): void;
}

type HmrListener = (update: unknown) => void;

interface HmrChannel {
  rootTask?: DisposableTask;
  listeners: Set<HmrListener>;
  pending?: Promise<void>;
}

export type HmrListenerRegistration =
  | { kind: "stale" }
  | { kind: "attached"; pending?: Promise<void> }
  | { kind: "start" };

const releasedProxies = new WeakSet<object>();

export function releaseComlinkProxy(fn: unknown): void {
  if ((typeof fn !== "function" && typeof fn !== "object") || fn === null) {
    return;
  }
  if (releasedProxies.has(fn)) {
    return;
  }
  releasedProxies.add(fn);
  const releasable = fn as { [comlink.releaseProxy]?: () => void };
  releasable[comlink.releaseProxy]?.();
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
 * so tasks resolving after `stopDev()` or `dispose()` are freed immediately.
 */
export class DevTaskTracker {
  private rootTask?: DisposableTask;
  private hmrChannels = new Map<string, HmrChannel>();
  private devSessionId = 0;
  private devGeneration = 0;
  private activeDevSessionId: number | null = null;
  private devUpdateCallback?: (result: unknown) => unknown;
  private devCacheSaveCallback?: (event: PersistentCacheSaveEvent) => unknown;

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
    rootTask: DisposableTask,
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
    rootTask: DisposableTask,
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

    const callback = this.devUpdateCallback;
    this.devUpdateCallback = undefined;
    releaseComlinkProxy(callback);

    const cacheSaveCallback = this.devCacheSaveCallback;
    this.devCacheSaveCallback = undefined;
    releaseComlinkProxy(cacheSaveCallback);
  }
}
