import { resolvePluginRuntimeStrategy } from "./runtimePluginStrategy";

// EVJS loads this misspelled path directly from @utoo/pack/cjs.
export function useWorkerThreads(version = process.versions.node): boolean {
  return resolvePluginRuntimeStrategy(undefined, version) === "workerThreads";
}
