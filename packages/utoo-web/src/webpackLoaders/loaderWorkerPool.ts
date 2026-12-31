import {
  getWasmMemory,
  getWasmModule,
  Project,
  registerWorkerScheduler,
  WebWorkerCreation,
  WebWorkerTermination,
} from "../utoo";
import { createWorkerFromDataUri } from "../workers/inline";
import { LoaderRunnerMeta } from "./types";

let nextWorkerId = 0;
let poolDisposed = false;

const loaderWorkers: Record<string, Map<number, Worker>> = {};

export const runLoaderWorkerPool = async (
  projectCwd: string,
  loaderWorkerUrl: string,
  loadersImportMap?: Record<string, string>,
) => {
  poolDisposed = false;
  // Register once per pool, before the first build creates its task graph.
  // Older and PM-only bindings do not provide loader input tracking.
  if (
    loadersImportMap &&
    "registerLoaderInput" in Project &&
    typeof Project.registerLoaderInput === "function"
  ) {
    for (const [name, source] of Object.entries(loadersImportMap)) {
      Project.registerLoaderInput(name, source);
    }
  }
  registerWorkerScheduler(
    (creation: WebWorkerCreation) => {
      if (poolDisposed) {
        throw new Error("Loader worker pool has been disposed");
      }
      const {
        options: { filename, cwd },
      } = creation;
      nextWorkerId += 1;
      const workerId = nextWorkerId;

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
      const workers =
        loaderWorkers[filename] || (loaderWorkers[filename] = new Map());
      workers.set(workerId, worker);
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

export function stopLoaderWorkerCreation(): void {
  poolDisposed = true;
}

export function disposeLoaderWorkerPool(): void {
  stopLoaderWorkerCreation();
  for (const workers of Object.values(loaderWorkers)) {
    for (const worker of workers.values()) {
      worker.terminate();
    }
    workers.clear();
  }

  for (const entrypoint of Object.keys(loaderWorkers)) {
    delete loaderWorkers[entrypoint];
  }
  nextWorkerId = 0;
}
