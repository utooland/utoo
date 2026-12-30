import { beforeEach, describe, expect, it, vi } from "vitest";

const { workers } = vi.hoisted(() => ({ workers: [] as any[] }));
vi.mock("worker_threads", async () => {
  const { EventEmitter } = await import("node:events");
  return {
    Worker: class extends EventEmitter {
      threadId = 900 + workers.length;
      terminate = vi.fn();
      unref = vi.fn();
      constructor(
        file: string,
        readonly opts: unknown,
      ) {
        super();
        if (file === "fail") throw new Error("worker constructor failed");
        workers.push(this);
      }
    },
  };
});

async function setup() {
  const { runLoaderWorkerPool } = await import("../core/loaderWorkerPool");
  const binding = {
    registerWorkerScheduler: vi.fn(),
    workerCreationFailed: vi.fn(() => false),
    workerExited: vi.fn(),
  };
  await runLoaderWorkerPool(binding as any, "/binding.node");
  const [create, stop] = binding.registerWorkerScheduler.mock.calls[0];
  return {
    start: (workerId: number, filename = "loader") =>
      create({ workerId, options: { filename, cwd: "/project" } }),
    stop: (workerId: number) =>
      stop({ workerId, options: { filename: "loader", cwd: "/project" } }),
    binding,
  };
}

describe("loader worker lifecycle", () => {
  beforeEach(() => {
    workers.length = 0;
    vi.resetModules();
  });

  it("routes out-of-order terminations by the ID assigned before launch", async () => {
    const { start, stop, binding } = await setup();
    start(11);
    start(42);
    expect(workers[1].opts.workerData.workerId).toBe(42);
    stop(42);
    expect(workers[1].terminate).toHaveBeenCalledOnce();
    expect(workers[0].terminate).not.toHaveBeenCalled();
    workers[1].emit("exit", 1);
    expect(binding.workerExited).not.toHaveBeenCalled();
    workers[0].emit("exit", 1);
    expect(binding.workerExited).toHaveBeenCalledExactlyOnceWith(11);
  });

  it("settles failed starts without losing another worker", async () => {
    const { start, binding } = await setup();
    binding.workerCreationFailed.mockReturnValue(true);
    start(9, "fail");
    start(10);
    workers[0].emit("error", new Error("startup failed"));
    workers[0].emit("exit", 1);
    expect(binding.workerCreationFailed.mock.calls).toEqual([
      [9, expect.stringContaining("worker constructor failed")],
      [10, expect.stringContaining("startup failed")],
    ]);
    expect(binding.workerExited).not.toHaveBeenCalled();
  });
});
