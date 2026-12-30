import { Worker } from "worker_threads";

let workerSchedulerRegistered = false;

function describeError(error: unknown) {
  return error instanceof Error
    ? (error.stack ?? error.message)
    : String(error);
}

export async function runLoaderWorkerPool(
  binding: typeof import("../binding"),
  bindingPath: string,
) {
  if (workerSchedulerRegistered) return;

  // Rust allocates the ID before launching the worker. Threads can start in
  // any order, and a failed start must settle only that worker's request.
  const workers = new Map<number, Worker>();
  binding.registerWorkerScheduler(
    ({ workerId, options: { filename, cwd } }) => {
      let worker: Worker;
      try {
        worker = new Worker(filename, {
          workerData: { workerId, bindingPath, cwd },
        });
      } catch (error) {
        binding.workerCreationFailed(workerId, describeError(error));
        return;
      }

      worker.unref();
      workers.set(workerId, worker);
      const onFailure = (reason: string) => {
        if (!workers.delete(workerId)) return;
        if (!binding.workerCreationFailed(workerId, reason)) {
          binding.workerExited(workerId);
        }
      };
      worker.once("error", (error) => onFailure(describeError(error)));
      worker.once("exit", (code) =>
        onFailure(`Worker exited with code ${code}`),
      );
    },
    ({ workerId }) => {
      const worker = workers.get(workerId);
      workers.delete(workerId);
      void worker?.terminate();
    },
  );

  workerSchedulerRegistered = true;
}
