import { expect, it } from "vitest";
import { resolvePluginRuntimeStrategy } from "../utils/runtimePluginStrategy";
import { useWorkerThreads } from "../utils/runtimePluginStratety";

it.each([
  ["20.20.2", "childProcesses"],
  ["22.22.0", "childProcesses"],
  ["24.13.0", "childProcesses"],
  ["24.13.1", "childProcesses"],
  ["24.22.3", "childProcesses"],
  ["25.4.0", "childProcesses"],
  ["26.13.9", "childProcesses"],
  ["26.14.0", "workerThreads"],
  ["27.0.0-alpha.0.0.1", "childProcesses"],
  ["27.0.0-alpha.0.1.0", "workerThreads"],
  ["27.0.0", "workerThreads"],
] as const)(
  "selects the default loader runtime on Node %s",
  (version, expected) => {
    expect(resolvePluginRuntimeStrategy(undefined, version)).toBe(expected);
    expect(useWorkerThreads(version)).toBe(expected === "workerThreads");
  },
);

it.each([
  ["22.22.0", "workerThreads"],
  ["24.22.3", "workerThreads"],
  ["26.14.0", "childProcesses"],
] as const)(
  "honors the configured loader runtime on Node %s",
  (version, configured) => {
    expect(resolvePluginRuntimeStrategy(configured, version)).toBe(configured);
  },
);

it("keeps the no-argument worker check used by EVJS in sync with Pack", () => {
  expect(useWorkerThreads()).toBe(
    resolvePluginRuntimeStrategy(undefined) === "workerThreads",
  );
});
