import * as comlink from "comlink";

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

function releaseComlinkProxy(fn: unknown): void {
  const releasable = fn as
    | ({ [comlink.releaseProxy]?: () => void } & object)
    | undefined;
  releasable?.[comlink.releaseProxy]?.();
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
  private devUpdateCallback?: (result: unknown) => void;

  public get activeSessionId(): number | null {
    return this.activeDevSessionId;
  }

  public get generation(): number {
    return this.devGeneration;
  }

  public beginDev(): number {
    this.freeAll();
    return this.devGeneration;
  }

  public commitDev(
    generation: number,
    rootTask: DisposableTask,
    onUpdate?: (result: unknown) => void,
  ): number {
    if (this.devGeneration !== generation) {
      rootTask.free();
      releaseComlinkProxy(onUpdate);
      throw new DOMException(
        "AbortError: dev session was closed",
        "AbortError",
      );
    }
    this.rootTask = rootTask;
    this.devUpdateCallback = onUpdate;
    const sessionId = ++this.devSessionId;
    this.activeDevSessionId = sessionId;
    return sessionId;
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
      try {
        listener(update);
      } catch (err) {
        console.error(
          `[DevTaskTracker] HMR listener failed for ${identifier}:`,
          err,
        );
      }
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
  }
}
