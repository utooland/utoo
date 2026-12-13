import * as comlink from "comlink";

export interface DisposableTask {
  free(): void;
}

/**
 * Coordinates lifecycle and generation fencing for active dev and HMR RootTasks
 * so tasks resolving after `stopDev()` or `dispose()` are freed immediately.
 */
export class DevTaskTracker {
  private rootTask?: DisposableTask;
  private hmrRootTasks = new Map<string, DisposableTask>();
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
      const callback = onUpdate as
        | (((result: unknown) => void) & {
            [comlink.releaseProxy]?: () => void;
          })
        | undefined;
      callback?.[comlink.releaseProxy]?.();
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

  public commitHmrSubscription(
    captured: { sessionId: number; generation: number },
    identifier: string,
    rootTask: DisposableTask,
  ): boolean {
    if (
      this.devGeneration !== captured.generation ||
      this.activeDevSessionId !== captured.sessionId
    ) {
      rootTask.free();
      return false;
    }
    const previous = this.hmrRootTasks.get(identifier);
    if (previous && previous !== rootTask) {
      previous.free();
    }
    this.hmrRootTasks.set(identifier, rootTask);
    return true;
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

    for (const rootTask of this.hmrRootTasks.values()) {
      rootTask.free();
    }
    this.hmrRootTasks.clear();

    const callback = this.devUpdateCallback as
      | (((result: unknown) => void) & { [comlink.releaseProxy]?: () => void })
      | undefined;
    this.devUpdateCallback = undefined;
    callback?.[comlink.releaseProxy]?.();
  }
}
