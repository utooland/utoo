import { expect, test, type Locator, type Page } from "@playwright/test";

const INSTALL_DONE_PATTERN = /Finished to install dependencies|Update complete/;
const BUILD_DONE_PATTERN = /Pack Project:.*Finished to build|build finished/i;
const FATAL_CONSOLE_PATTERNS = [
  /Worker: Dependency/i,
  /Build failed/i,
  /Failed to install dependencies/i,
  /Installation failed/i,
  /Update failed/i,
  /panic/i,
];

const waitForConsoleMessage = async (
  messages: string[],
  pattern: RegExp,
  startIndex: number,
  timeout: number,
) => {
  await expect
    .poll(
      () => messages.slice(startIndex).some((message) => pattern.test(message)),
      {
        message: `waiting for console message matching ${pattern}`,
        timeout,
      },
    )
    .toBe(true);
};

const expandDirectory = async (directory: Locator) => {
  await expect(directory).toBeVisible();
  if ((await directory.getAttribute("aria-expanded")) !== "true") {
    // The directory row grows action buttons on hover that intentionally stop
    // click propagation. Click the stable disclosure indicator instead.
    await directory.locator(":scope > span").first().click();
  }
  await expect(directory).toHaveAttribute("aria-expanded", "true");
};

const collectConsoleMessages = (page: Page) => {
  const messages: string[] = [];
  page.on("console", (message) => {
    const text = message.text();
    const output = `[browser:${message.type()}] ${text}`;
    messages.push(text);

    if (message.type() === "error") {
      console.error(output);
    } else {
      console.log(output);
    }
  });
  return messages;
};

test("builds and rebuilds the utooweb demo and previews dist/index.html", async ({
  page,
  context,
}) => {
  // Select npm before initialization so dependency resolution uses npm's API.
  await context.addInitScript(() => {
    localStorage.setItem("utoo-config", JSON.stringify({ registry: "npm" }));
  });
  // The fixture lock still pins mirror tarballs. Keep their versions and
  // integrity checks while avoiding slow mirror redirects in CI.
  await context.route(
    /^https:\/\/registry\.npmmirror\.com\/.*\.tgz$/,
    async (route) => {
      const url = new URL(route.request().url());
      url.host = "registry.npmjs.org";
      await route.continue({ url: url.toString() });
    },
  );

  const consoleMessages = collectConsoleMessages(page);
  const pageErrors: string[] = [];
  page.on("pageerror", (error) => {
    pageErrors.push(error.message);
  });

  await page.goto("/");
  await expect(page.getByTestId("utooweb-demo")).toBeVisible();

  const installButton = page.getByTestId("install-dependencies-button");
  await expect(installButton).toBeEnabled({ timeout: 5 * 60 * 1000 });

  const installStartIndex = consoleMessages.length;
  await installButton.click();
  await waitForConsoleMessage(
    consoleMessages,
    INSTALL_DONE_PATTERN,
    installStartIndex,
    5 * 60 * 1000,
  );
  await expect(installButton).toBeEnabled({ timeout: 60 * 1000 });

  const buildButton = page.getByTestId("build-project-button");
  await expect(buildButton).toBeEnabled();

  for (let buildNumber = 0; buildNumber < 2; buildNumber++) {
    const buildStartIndex = consoleMessages.length;
    await buildButton.click();
    await waitForConsoleMessage(
      consoleMessages,
      BUILD_DONE_PATTERN,
      buildStartIndex,
      5 * 60 * 1000,
    );
    await expect(buildButton).toBeEnabled({ timeout: 60 * 1000 });
  }

  await expandDirectory(page.getByTestId("file-tree-directory-root"));
  await expandDirectory(page.getByTestId("file-tree-directory-dist"));

  const indexHtml = page.getByTestId("file-tree-file-dist-index-html");
  await expect(indexHtml).toBeVisible();
  await indexHtml.click();

  await expect(page.getByTestId("preview-iframe")).toBeVisible();
  const preview = page.frameLocator('[data-testid="preview-iframe"]');
  await expect(
    preview.getByText("Advanced Tailwind CSS v3 Examples"),
  ).toBeVisible({ timeout: 2 * 60 * 1000 });
  await expect(preview.getByText("Hello Tailwind v3")).toBeVisible();

  const fatalConsoleMessages = consoleMessages.filter((message) =>
    FATAL_CONSOLE_PATTERNS.some((pattern) => pattern.test(message)),
  );
  expect(fatalConsoleMessages).toEqual([]);
  expect(pageErrors).toEqual([]);
});

test("output.clean and dev/build output isolation work against real OPFS", async ({
  page,
  context,
}) => {
  await context.addInitScript(() => {
    localStorage.setItem("utoo-config", JSON.stringify({ registry: "npm" }));
  });
  await context.route(
    /^https:\/\/registry\.npmmirror\.com\/.*\.tgz$/,
    async (route) => {
      const url = new URL(route.request().url());
      url.host = "registry.npmjs.org";
      await route.continue({ url: url.toString() });
    },
  );

  const consoleMessages = collectConsoleMessages(page);
  const pageErrors: string[] = [];
  page.on("pageerror", (error) => {
    pageErrors.push(error.message);
  });

  await page.goto("/");
  await expect(page.getByTestId("utooweb-demo")).toBeVisible();

  const installButton = page.getByTestId("install-dependencies-button");
  await expect(installButton).toBeEnabled({ timeout: 5 * 60 * 1000 });

  const installStartIndex = consoleMessages.length;
  await installButton.click();
  await waitForConsoleMessage(
    consoleMessages,
    INSTALL_DONE_PATTERN,
    installStartIndex,
    5 * 60 * 1000,
  );
  await expect(installButton).toBeEnabled({ timeout: 60 * 1000 });
  await expect(page.getByTestId("build-project-button")).toBeEnabled();

  const result = await page.evaluate(async () => {
    const project = (window as any).project;
    if (!project) {
      throw new Error("window.project is not initialized");
    }

    const opfsRoot = await navigator.storage.getDirectory();
    const otherWorkspace = await opfsRoot.getDirectoryHandle(
      "other-workspace",
      { create: true },
    );
    const sentinelHandle = await otherWorkspace.getFileHandle("sentinel.txt", {
      create: true,
    });
    const writable = await sentinelHandle.createWritable();
    await writable.write("do-not-delete");
    await writable.close();

    const makeConfig = (outputPath: string, clean = false) => ({
      entry: [{ import: "./src/index.tsx", name: "index" }],
      output: {
        path: outputPath,
        publicPath:
          typeof outputPath === "string"
            ? `/preview/${outputPath.replace(/\\/g, "/")}`
            : "/preview/invalid",
        ...(clean ? { clean: true } : {}),
      },
      nodePolyFill: true,
      stats: true,
    });

    const captureBuildError = async (
      outputPath: string,
      clean = true,
    ): Promise<string> => {
      try {
        await project.build({
          config: makeConfig(outputPath, clean),
        });
        return "";
      } catch (err) {
        return err instanceof Error ? err.message : String(err);
      }
    };

    const relativeSiblingError = await captureBuildError("../other-workspace");
    const absoluteSiblingError = await captureBuildError("/other-workspace");

    await project.mkdir("dist", { recursive: true });
    await project.writeFile("dist/sentinel-invalid-output-path.txt", "keep-me");
    const invalidOutputPathError = await captureBuildError(123 as any, true);
    const invalidOutputPathSentinel = await project.readFile(
      "dist/sentinel-invalid-output-path.txt",
      "utf8",
    );
    try {
      await project.rm("dist/sentinel-invalid-output-path.txt");
    } catch {
      // Ignore cleanup errors
    }

    const sentinelFile = await (
      await otherWorkspace.getFileHandle("sentinel.txt")
    ).getFile();
    const otherWorkspaceSentinel = await sentinelFile.text();

    try {
      await opfsRoot.removeEntry("other-workspace", { recursive: true });
    } catch {
      // Ignore cleanup errors
    }

    const snapshotDir = async (
      dirPath: string,
    ): Promise<Array<{ path: string; bytes: number[] }>> => {
      const files: Array<{ path: string; bytes: number[] }> = [];
      const walk = async (currentDir: string) => {
        const entries = await project.readdir(currentDir);
        for (const entry of entries) {
          const fullPath = `${currentDir}/${entry.name}`;
          if (entry.isDirectory()) {
            await walk(fullPath);
          } else {
            const raw = await project.readFile(fullPath);
            files.push({
              path: fullPath,
              bytes: Array.from(raw),
            });
          }
        }
      };
      await walk(dirPath);
      files.sort((a, b) => a.path.localeCompare(b.path));
      return files;
    };

    const cleanConfig = {
      entry: [{ import: "./src/index.tsx", name: "index" }],
      output: {
        path: "dist-clean-check",
        publicPath: "/preview/dist-clean-check",
        clean: true,
      },
      nodePolyFill: true,
      stats: true,
    };

    await project.build({ config: cleanConfig });
    const snapshot1 = await snapshotDir("dist-clean-check");

    await project.writeFile(
      "dist-clean-check/stale-between-builds.txt",
      "stale",
    );
    const staleBeforeRebuild = await project.readFile(
      "dist-clean-check/stale-between-builds.txt",
      "utf8",
    );

    await project.build({ config: cleanConfig });
    const snapshot2 = await snapshotDir("dist-clean-check");

    const devSession = await project.dev({
      config: makeConfig("dist-dev"),
    });
    const activeDevOverlapError = await captureBuildError("dist-dev", false);
    const backslashOverlapError = await captureBuildError(
      "dist-dev\\sub",
      false,
    );

    const releaseConfig = makeConfig("dist-release", true);
    const inFlightBuild = project.build({ config: releaseConfig });
    const concurrentBuildError = await captureBuildError("dist-release", true);

    let restartDevIntoInFlightBuildError = "";
    try {
      const conflictingDev = await project.dev({ config: releaseConfig });
      await conflictingDev.close();
    } catch (err) {
      restartDevIntoInFlightBuildError =
        err instanceof Error ? err.message : String(err);
    }

    await inFlightBuild;
    const releaseStats = await project.readFile(
      "dist-release/stats.json",
      "utf8",
    );
    const hasReleaseStats = releaseStats.length > 0;

    const devAfterBuild = await project.dev({
      config: makeConfig("dist-release"),
    });
    const devAfterBuildSucceeded = !devAfterBuild.closed;
    await devAfterBuild.close();
    if (!devSession.closed) {
      await devSession.close();
    }

    await Promise.all([
      project.build({ config: makeConfig("dist-standalone-a", true) }),
      project.build({ config: makeConfig("dist-standalone-b", true) }),
    ]);
    const hasStandaloneAStats =
      (await project.readFile("dist-standalone-a/stats.json", "utf8")).length >
      0;
    const hasStandaloneBStats =
      (await project.readFile("dist-standalone-b/stats.json", "utf8")).length >
      0;

    const cachedA = project.build({
      config: makeConfig("dist-standalone-a", false),
    });
    const concurrentB = project.build({
      config: makeConfig("dist-standalone-b", true),
    });
    await cachedA;
    // Run ephemeral build C into dist-standalone-a while B is in flight, emitting
    // without stats.json; A's idle cached compiler must be invalidated too.
    await project.build({
      config: {
        entry: [{ import: "./src/index.tsx", name: "alt" }],
        output: {
          path: "dist-standalone-a",
          publicPath: "/preview/dist-standalone-a",
          clean: true,
        },
        nodePolyFill: true,
      },
    });
    await concurrentB;
    await project.build({ config: makeConfig("dist-standalone-a", false) });
    const hasRebuiltAStats =
      (await project.readFile("dist-standalone-a/stats.json", "utf8")).length >
      0;

    const cachedA2 = project.build({
      config: makeConfig("dist-standalone-a", false),
    });
    const concurrentB2 = project.build({
      config: makeConfig("dist-standalone-b", true),
    });
    await cachedA2;
    const devOverlappingA = await project.dev({
      config: {
        entry: [{ import: "./src/index.tsx", name: "alt" }],
        output: {
          path: "dist-standalone-a",
          publicPath: "/preview/dist-standalone-a",
          clean: true,
        },
        nodePolyFill: true,
      },
    });
    await devOverlappingA.close();
    await concurrentB2;
    await project.build({ config: makeConfig("dist-standalone-a", false) });
    const hasRebuiltAStatsAfterDev =
      (await project.readFile("dist-standalone-a/stats.json", "utf8")).length >
      0;

    const disposeAbortController = new AbortController();
    await project.dev({
      config: {
        entry: [{ import: "./src/index.tsx", name: "dispose" }],
        output: {
          path: "dist-dispose-check",
          publicPath: "/preview/dist-dispose-check",
        },
        nodePolyFill: true,
      },
      signal: disposeAbortController.signal,
    });
    disposeAbortController.abort();
    await project.dispose();

    return {
      relativeSiblingError,
      absoluteSiblingError,
      invalidOutputPathError,
      invalidOutputPathSentinel,
      otherWorkspaceSentinel,
      snapshot1,
      snapshot2,
      staleBeforeRebuild,
      activeDevOverlapError,
      backslashOverlapError,
      concurrentBuildError,
      restartDevIntoInFlightBuildError,
      hasReleaseStats,
      devAfterBuildSucceeded,
      hasStandaloneAStats,
      hasStandaloneBStats,
      hasRebuiltAStats,
      hasRebuiltAStatsAfterDev,
    };
  });

  expect(result.relativeSiblingError).toMatch(/Refusing to clean/i);
  expect(result.absoluteSiblingError).toMatch(/Refusing to clean/i);
  expect(result.invalidOutputPathError).toMatch(/Invalid.*output\.path/i);
  expect(result.invalidOutputPathSentinel).toBe("keep-me");
  expect(result.otherWorkspaceSentinel).toBe("do-not-delete");
  expect(result.staleBeforeRebuild).toBe("stale");
  expect(result.snapshot1.length).toBeGreaterThan(0);
  expect(
    result.snapshot1.some((f) => f.path === "dist-clean-check/stats.json"),
  ).toBe(true);
  expect(
    result.snapshot2.some(
      (f) => f.path === "dist-clean-check/stale-between-builds.txt",
    ),
  ).toBe(false);
  expect(result.snapshot2).toEqual(result.snapshot1);
  expect(result.activeDevOverlapError).toMatch(
    /overlapping with an active dev\(\) session/i,
  );
  expect(result.backslashOverlapError).toMatch(
    /overlapping with an active dev\(\) session/i,
  );
  expect(result.concurrentBuildError).toMatch(/concurrent build\(\)/i);
  expect(result.restartDevIntoInFlightBuildError).toMatch(
    /overlapping with an in-flight build\(\)/i,
  );
  expect(result.hasReleaseStats).toBe(true);
  expect(result.devAfterBuildSucceeded).toBe(true);
  expect(result.hasStandaloneAStats).toBe(true);
  expect(result.hasStandaloneBStats).toBe(true);
  expect(result.hasRebuiltAStats).toBe(true);
  expect(result.hasRebuiltAStatsAfterDev).toBe(true);

  expect(
    consoleMessages.some((m) => /Rust project disposal exceeded/i.test(m)),
  ).toBe(false);
  expect(consoleMessages.some((m) => /panic/i.test(m))).toBe(false);
  expect(pageErrors).toEqual([]);
});
