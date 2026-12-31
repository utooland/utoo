import type { ConfigComplete } from "@utoo/pack-shared";
import semver from "semver";

// Node #55877 addressed one TSFN lifetime bug in 24.13.1 and 25.4.0.
// #65967 fixed a second one when a worker exits with a live native callback.
// Keep older Node versions usable with process isolation (utooland/utoo#2657).
const workerThreadRange = ">=26.14.0 <27.0.0-0 || >=27.0.0-alpha.0.1.0";

export function resolvePluginRuntimeStrategy(
  configured: ConfigComplete["pluginRuntimeStrategy"],
  nodeVersion = process.versions.node,
) {
  if (configured != null) return configured;
  return semver.satisfies(nodeVersion, workerThreadRange, {
    includePrerelease: true,
  })
    ? "workerThreads"
    : "childProcesses";
}
