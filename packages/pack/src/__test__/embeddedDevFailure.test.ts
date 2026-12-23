import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { type DevServerHandle, serve } from "../commands/dev";

const project = vi.hoisted(() => ({
  entrypointsSubscribe: vi.fn(() =>
    (async function* () {
      yield { apps: [], libraries: [], issues: [] };
    })(),
  ),
  updateInfoSubscribe: vi.fn(() => (async function* () {})()),
  getCompletedTaskCount: () => 0,
  shutdown: vi.fn(async () => {}),
  onExit: vi.fn(async () => {}),
}));
vi.mock("../core/project", () => ({
  projectFactory: () => async () => project,
}));
let cwd: string;
let handle: DevServerHandle | undefined;
afterEach(async () => {
  await handle?.close();
  handle = undefined;
  await fs.rm(cwd, { recursive: true, force: true });
});
async function start(onFatalError: (error: Error) => void) {
  cwd = await fs.mkdtemp(path.join(os.tmpdir(), "utoo-embedded-"));
  return serve(
    { config: { entry: [], output: { path: "./dist" } } },
    cwd,
    cwd,
    {
      port: 0,
      hostname: "127.0.0.1",
      https: false,
      logServerInfo: false,
      returnHandle: true,
      handleSignals: false,
      onFatalError,
    },
  );
}

it("rejects startup when the first entrypoint subscription fails", async () => {
  const error = new Error("initial subscription failed");
  project.entrypointsSubscribe.mockImplementationOnce(() =>
    (async function* () {
      throw error;
    })(),
  );
  await expect(start(vi.fn())).rejects.toThrow(error);
});

it("retains both startup and cleanup failures when the Project cannot close", async () => {
  const compileError = new Error("initial write failed");
  const closeError = new Error("failed to close Project");
  project.entrypointsSubscribe.mockImplementationOnce(() =>
    (async function* () {
      throw compileError;
    })(),
  );
  project.shutdown.mockRejectedValueOnce(closeError);
  await expect(start(vi.fn())).rejects.toMatchObject({
    errors: [compileError, closeError],
  });
});

it("reports a background Project failure and lets the host close", async () => {
  const error = new Error("update subscription failed");
  let rejectUpdate!: (error: Error) => void;
  const failure = new Promise<never>((_, reject) => {
    rejectUpdate = reject;
  });
  project.updateInfoSubscribe.mockImplementationOnce(() =>
    (async function* () {
      await failure;
    })(),
  );
  const onFatalError = vi.fn();
  const title = process.title;
  handle = await start(onFatalError);
  rejectUpdate(error);
  await vi.waitFor(() => expect(onFatalError).toHaveBeenCalledWith(error));
  expect(process.title).toBe(title);
  await handle.close();
  expect(onFatalError).toHaveBeenCalledTimes(1);
});
