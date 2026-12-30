import {
  getWasmMemory,
  getWasmModule,
  registerWorkerScheduler,
  WebWorkerCreation,
  WebWorkerTermination,
  workerCreationFailed,
  workerExited,
} from "../utoo";
import { createWorkerFromDataUri } from "../workers/inline";
import { LoaderRunnerMeta } from "./types";

const loaderWorkers: Record<string, Map<number, Worker>> = {};

export const runLoaderWorkerPool = async (
  projectCwd: string,
  loaderWorkerUrl: string,
  loadersImportMap?: Record<string, string>,
) => {
  registerWorkerScheduler(
    (creation: WebWorkerCreation) => {
      const {
        workerId,
        options: { filename, cwd },
      } = creation;

      const worker = loaderWorkerUrl.startsWith("data:")
        ? createWorkerFromDataUri(loaderWorkerUrl, { name: filename })
        : new Worker(loaderWorkerUrl, { name: filename });

      let finalCwd = cwd;
      let finalFilename = filename;

      if (projectCwd) {
        const sep = "/";
        let pCwd = projectCwd.endsWith(sep)
          ? projectCwd.slice(0, -1)
          : projectCwd;
        if (!pCwd.startsWith(sep)) {
          pCwd = sep + pCwd;
        }

        if (cwd.startsWith(sep)) {
          finalCwd = cwd;
        } else {
          let cCwd = cwd;
          if (cCwd === "." || cCwd === "./") {
            cCwd = "";
          }
          finalCwd = cCwd ? `${pCwd}${sep}${cCwd}` : pCwd;
        }

        if (filename.startsWith(sep)) {
          finalFilename = filename;
        } else {
          let fName = filename;
          if (fName.startsWith("./")) fName = fName.slice(2);
          finalFilename = `${pCwd}${sep}${fName}`;
        }
      }

      const workers =
        loaderWorkers[filename] || (loaderWorkers[filename] = new Map());
      workers.set(workerId, worker);
      worker.addEventListener(
        "error",
        (event) => {
          if (!workers.delete(workerId)) return;
          if (
            !workerCreationFailed(
              workerId,
              event.message || "Loader worker failed",
            )
          ) {
            workerExited(workerId);
          }
          worker.terminate();
        },
        { once: true },
      );

      try {
        worker.postMessage([
          getWasmModule(),
          getWasmMemory(),
          {
            workerData: {
              cwd: finalCwd,
              projectRoot: projectCwd,
              threadId: workerId,
            },
            loaderAssets: {
              importMaps: loadersImportMap ?? {},
              entrypoint: finalFilename,
            },
          } as LoaderRunnerMeta,
        ]);
      } catch (error) {
        workers.delete(workerId);
        worker.terminate();
        throw error;
      }
    },
    (termination: WebWorkerTermination) => {
      const { workerId, options } = termination;
      const entrypoint = options.filename;
      const workers = loaderWorkers[entrypoint];
      if (workers) {
        const worker = workers.get(workerId);
        if (worker) {
          worker.terminate();
          workers.delete(workerId);
        }
      }
    },
  );
};

export function disposeLoaderWorkerPool(): void {
  for (const workers of Object.values(loaderWorkers)) {
    for (const [id, worker] of workers) {
      if (!workerCreationFailed(id, "Loader worker pool disposed"))
        workerExited(id);
      worker.terminate();
    }
    workers.clear();
  }

  for (const entrypoint of Object.keys(loaderWorkers)) {
    delete loaderWorkers[entrypoint];
  }
}
