import { describe, expect, it, vi } from "vitest";
import { DevTaskTracker } from "../src/project/devTaskTracker";

describe("DevTaskTracker lifecycle", () => {
  it("frees a delayed HMR RootTask that resolves after stopSession() and preserves the newer session", () => {
    const tracker = new DevTaskTracker();
    const firstRootTask = { free: vi.fn() };
    const staleHmrTask = { free: vi.fn() };
    const nextRootTask = { free: vi.fn() };
    const nextHmrTask = { free: vi.fn() };

    const gen1 = tracker.beginDev();
    const session1 = tracker.commitDev(gen1, firstRootTask);
    const pendingCapture = tracker.captureHmrSubscription();
    expect(pendingCapture).not.toBeNull();

    tracker.stopSession(session1);
    expect(firstRootTask.free).toHaveBeenCalledTimes(1);

    const gen2 = tracker.beginDev();
    const session2 = tracker.commitDev(gen2, nextRootTask);
    const activeCapture = tracker.captureHmrSubscription();
    expect(activeCapture).not.toBeNull();
    expect(
      tracker.commitHmrSubscription(
        activeCapture!,
        "./src/index.tsx",
        nextHmrTask,
      ),
    ).toBe(true);

    // Delayed HMR subscription from session 1 finishes after session 2 subscribed.
    expect(
      tracker.commitHmrSubscription(
        pendingCapture!,
        "./src/index.tsx",
        staleHmrTask,
      ),
    ).toBe(false);
    expect(staleHmrTask.free).toHaveBeenCalledTimes(1);
    expect(nextHmrTask.free).not.toHaveBeenCalled();

    // Closing session 2 still frees session 2's active HMR task cleanly.
    tracker.stopSession(session2);
    expect(nextRootTask.free).toHaveBeenCalledTimes(1);
    expect(nextHmrTask.free).toHaveBeenCalledTimes(1);
  });

  it("returns null capture when no dev session is active and frees stale dev startup tasks", () => {
    const tracker = new DevTaskTracker();
    expect(tracker.captureHmrSubscription()).toBeNull();

    const gen = tracker.beginDev();
    tracker.freeAll();

    const staleRootTask = { free: vi.fn() };
    expect(() => tracker.commitDev(gen, staleRootTask)).toThrow(/AbortError/);
    expect(staleRootTask.free).toHaveBeenCalledTimes(1);
  });
});
