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

    const readAllJsFiles = async (dirPath: string): Promise<string> => {
      const contents: string[] = [];
      const walk = async (currentDir: string) => {
        const entries = await project.readdir(currentDir);
        for (const entry of entries) {
          const fullPath = `${currentDir}/${entry.name}`;
          if (entry.isDirectory()) {
            await walk(fullPath);
          } else if (entry.name.endsWith(".js")) {
            contents.push(await project.readFile(fullPath, "utf8"));
          }
        }
      };
      await walk(dirPath);
      return contents.join("\n");
    };

    const loaderWatchOptions = { ignored: [".build-cache"] };
    const previewLoaderTag = "PREVIEW_LOADER_MARKER";
    const releaseLoaderTag = "RELEASE_LOADER_MARKER";
    const previewLoaderPath = ".build-cache/loaders/preview-tag-loader.cjs";
    const releaseLoaderPath = ".build-cache/loaders/release-tag-loader.cjs";
    const loaderShardFile = ".build-cache/loader-shards/dev/app.json";

    await project.mkdir(".build-cache/loaders", { recursive: true });
    await project.writeFile(
      previewLoaderPath,
      [
        'const fs = require("fs");',
        'const path = require("path");',
        "module.exports = function previewTagLoader(source) {",
        "  const options = this.getOptions ? this.getOptions() : {};",
        "  const resourcePath = this.resourcePath || '';",
        "  if (resourcePath.endsWith('App.tsx')) {",
        "    if (options.shardFile) {",
        "      fs.mkdirSync(path.dirname(options.shardFile), { recursive: true });",
        "      fs.writeFileSync(",
        "        options.shardFile,",
        "        JSON.stringify({ resourcePath, tag: options.tag, hasMarker: source.includes(options.marker || '') }),",
        '        "utf8",',
        "      );",
        "    }",
        "    return source.replace('>Footer</Footer>', '>' + options.tag + '</Footer>');",
        "  }",
        "  return source;",
        "};",
      ].join("\n"),
    );
    await project.writeFile(
      releaseLoaderPath,
      [
        "module.exports = function releaseTagLoader(source) {",
        "  const options = this.getOptions ? this.getOptions() : {};",
        "  const resourcePath = this.resourcePath || '';",
        "  if (resourcePath.endsWith('App.tsx')) {",
        "    return source.replace('>Footer</Footer>', '>' + options.tag + '</Footer>');",
        "  }",
        "  return source;",
        "};",
      ].join("\n"),
    );

    const marker = "UTOOWEB_MULTI_BUILD_MARKER_V2";
    const previewConfig = {
      entry: [{ import: "./src/index.tsx", name: "index" }],
      mode: "development",
      output: {
        path: ".build-cache/dist",
        publicPath: "/preview/.build-cache/dist",
      },
      module: {
        rules: {
          "*.tsx": {
            condition: { not: "foreign" },
            loaders: [
              {
                loader: `/utooweb-demo/${previewLoaderPath}`,
                options: {
                  tag: previewLoaderTag,
                  shardFile: loaderShardFile,
                  marker,
                },
              },
            ],
          },
        },
      },
      nodePolyFill: true,
      stats: true,
    };
    const releaseCachedConfig = {
      entry: [{ import: "./src/index.tsx", name: "index" }],
      mode: "production",
      output: {
        path: ".build-cache/release-dist",
        publicPath: "/preview/.build-cache/release-dist",
        clean: true,
      },
      module: {
        rules: {
          "*.tsx": {
            condition: { not: "foreign" },
            loaders: [
              {
                loader: `/utooweb-demo/${releaseLoaderPath}`,
                options: {
                  tag: releaseLoaderTag,
                },
              },
            ],
          },
        },
      },
      nodePolyFill: true,
      stats: true,
    };

    const originalAppTsx = await project.readFile("src/App.tsx", "utf8");
    const hmrOrRefreshPattern =
      /initHMR\(|bootstrap-messageport|react-refresh\/runtime|react-refresh-runtime\.development|prevRefreshReg|\$RefreshReg\$\(/;
    const defaultBuildJs = await readAllJsFiles("dist-clean-check");
    const defaultBuildHasDevMarker =
      /jsxDEV|jsx-dev-runtime|react\.development/.test(defaultBuildJs);
    let previewDevHasHmrOrRefresh = false;
    let previewDevHasDevMarker = false;
    let previewHasOwnLoaderTag = false;
    let previewLeaksReleaseLoaderTag = false;
    let previewShardCreated = false;
    let releaseHasStats = false;
    let releaseHasDevMarker = false;
    let releaseHasOwnLoaderTag = false;
    let releaseLeaksPreviewLoaderTag = false;
    let previewSeesUpdatedMarker = false;
    let previewStillHasOwnLoaderTagAfterSwitch = false;
    let previewShardHasUpdatedMarker = false;
    let releaseSeesUpdatedMarker = false;
    let releaseStillHasOwnLoaderTagAfterSwitch = false;
    let cleanupResetHasStats = false;
    let cleanupResetHasPreviewLoaderTag = false;
    let devNoHotHasHmrOrRefresh = false;
    let devNoHotHasDevMarker = false;
    let devNoHotHasPreviewLoaderTag = false;
    let devNoHotUpdated = false;
    let rotateHasAllStats = false;
    let rotateModesIsolated = false;
    let devAfterEvictAHasStats = false;
    let devAfterEvictAHasJs = false;
    let devAfterEvictAHasHmrOrRefresh = true;
    let crossOutputErrorCount = -1;
    let crossAFirstAssetName = "";
    let crossOutputHasStatsMarker = false;
    let evictConcurrentPassedTrials = 0;
    const evictConcurrentErrors: string[] = [];
    let standaloneHotFlags = { entry: false, hmr: false, refresh: false };
    let concurrentHotAFlags = { entry: false, hmr: false, refresh: false };
    let concurrentHotBFlags = { entry: false, hmr: false, refresh: false };
    const crossEntryPath = "src/consume-out-cross-a.ts";
    const concurrentHotEntryPath = "src/concurrent-hot-entry.tsx";
    const reviewTempDirs = [
      "out-review-a",
      "out-review-b",
      "out-cross-a",
      "out-cross-b",
      "out-evict-a",
      "out-evict-b",
      "out-evict-c",
      "out-conc-a",
      "out-conc-b",
      "out-conc-b-standalone",
    ];
    try {
      await project.build({
        config: previewConfig,
        watchOptions: loaderWatchOptions,
      });
      const previewJs1 = await readAllJsFiles(".build-cache/dist");
      previewDevHasHmrOrRefresh = hmrOrRefreshPattern.test(previewJs1);
      previewDevHasDevMarker =
        /jsxDEV|jsx-dev-runtime|react\.development/.test(previewJs1);
      previewHasOwnLoaderTag = previewJs1.includes(previewLoaderTag);
      previewLeaksReleaseLoaderTag = previewJs1.includes(releaseLoaderTag);
      const shard1 = JSON.parse(await project.readFile(loaderShardFile, "utf8"));
      previewShardCreated =
        shard1.tag === previewLoaderTag && shard1.hasMarker === false;

      await project.build({
        config: releaseCachedConfig,
        watchOptions: loaderWatchOptions,
      });
      releaseHasStats =
        (
          await project.readFile(
            ".build-cache/release-dist/stats.json",
            "utf8",
          )
        ).length > 0;
      const releaseJs1 = await readAllJsFiles(".build-cache/release-dist");
      releaseHasDevMarker =
        /jsxDEV|jsx-dev-runtime|react\.development/.test(releaseJs1);
      releaseHasOwnLoaderTag = releaseJs1.includes(releaseLoaderTag);
      releaseLeaksPreviewLoaderTag = releaseJs1.includes(previewLoaderTag);

      const updatedAppTsx = originalAppTsx.replace(
        ">Header</Header>",
        `>${marker}</Header>`,
      );
      if (updatedAppTsx === originalAppTsx) {
        throw new Error("Expected >Header</Header> anchor in src/App.tsx");
      }
      await project.writeFile("src/App.tsx", updatedAppTsx);

      await project.build({
        config: previewConfig,
        watchOptions: loaderWatchOptions,
      });
      const previewJs2 = await readAllJsFiles(".build-cache/dist");
      previewSeesUpdatedMarker = previewJs2.includes(marker);
      previewStillHasOwnLoaderTagAfterSwitch =
        previewJs2.includes(previewLoaderTag) &&
        !previewJs2.includes(releaseLoaderTag);
      const shard2 = JSON.parse(await project.readFile(loaderShardFile, "utf8"));
      previewShardHasUpdatedMarker =
        shard2.tag === previewLoaderTag && shard2.hasMarker === true;

      await project.build({
        config: releaseCachedConfig,
        watchOptions: loaderWatchOptions,
      });
      const releaseJs2 = await readAllJsFiles(".build-cache/release-dist");
      releaseSeesUpdatedMarker = releaseJs2.includes(marker);
      releaseStillHasOwnLoaderTagAfterSwitch =
        releaseJs2.includes(releaseLoaderTag) &&
        !releaseJs2.includes(previewLoaderTag);

      await project.build({
        config: previewConfig,
        cleanup: true,
        watchOptions: loaderWatchOptions,
      });
      cleanupResetHasStats =
        (await project.readFile(".build-cache/dist/stats.json", "utf8"))
          .length > 0;
      const previewJs3 = await readAllJsFiles(".build-cache/dist");
      cleanupResetHasPreviewLoaderTag = previewJs3.includes(previewLoaderTag);

      // Cycle across three non-overlapping output directories (A -> B -> C -> A)
      // to verify rotating past the cached build slot limit reclaims the saturated
      // runtime cleanly without losing output assets or leaking HMR/Refresh code.
      const rotateA = {
        ...previewConfig,
        output: {
          path: ".build-cache/rotate-a",
          publicPath: "/preview/rotate-a",
          clean: true,
        },
      };
      const rotateB = {
        ...releaseCachedConfig,
        output: {
          path: ".build-cache/rotate-b",
          publicPath: "/preview/rotate-b",
          clean: true,
        },
      };
      const rotateC = {
        ...previewConfig,
        output: {
          path: ".build-cache/rotate-c",
          publicPath: "/preview/rotate-c",
          clean: true,
        },
      };
      await project.build({
        config: rotateA,
        watchOptions: loaderWatchOptions,
      });
      await project.build({
        config: rotateB,
        watchOptions: loaderWatchOptions,
      });
      await project.build({
        config: rotateC,
        watchOptions: loaderWatchOptions,
      });
      await project.build({
        config: rotateA,
        watchOptions: loaderWatchOptions,
      });
      const [rotateAStats, rotateBStats, rotateCStats, rotateAJs, rotateBJs] =
        await Promise.all([
          project.readFile(".build-cache/rotate-a/stats.json", "utf8"),
          project.readFile(".build-cache/rotate-b/stats.json", "utf8"),
          project.readFile(".build-cache/rotate-c/stats.json", "utf8"),
          readAllJsFiles(".build-cache/rotate-a"),
          readAllJsFiles(".build-cache/rotate-b"),
        ]);
      rotateHasAllStats =
        rotateAStats.length > 0 &&
        rotateBStats.length > 0 &&
        rotateCStats.length > 0;
      rotateModesIsolated =
        rotateAJs.includes(previewLoaderTag) &&
        !rotateAJs.includes(releaseLoaderTag) &&
        !hmrOrRefreshPattern.test(rotateAJs) &&
        rotateBJs.includes(releaseLoaderTag) &&
        !rotateBJs.includes(previewLoaderTag);

      let resolveDevNoHotUpdate!: () => void;
      const devNoHotReady = new Promise<void>((resolve) => {
        resolveDevNoHotUpdate = resolve;
      });
      const devNoHotSession = await project.dev({
        config: {
          entry: [{ import: "./src/index.tsx", name: "index" }],
          devServer: { hot: false },
          module: previewConfig.module,
          output: {
            path: "dist-dev-no-hot",
            publicPath: "/preview/dist-dev-no-hot",
            clean: true,
          },
          nodePolyFill: true,
        },
        watchOptions: loaderWatchOptions,
        onUpdate: () => {
          devNoHotUpdated = true;
          resolveDevNoHotUpdate();
        },
      });
      try {
        await Promise.race([
          devNoHotReady,
          new Promise<never>((_, reject) =>
            setTimeout(
              () =>
                reject(new Error("Timed out waiting for hot:false dev build")),
              120_000,
            ),
          ),
        ]);
        const devNoHotJs = await readAllJsFiles("dist-dev-no-hot");
        devNoHotHasHmrOrRefresh = hmrOrRefreshPattern.test(devNoHotJs);
        devNoHotHasDevMarker =
          /jsxDEV|jsx-dev-runtime|react\.development/.test(devNoHotJs);
        devNoHotHasPreviewLoaderTag = devNoHotJs.includes(previewLoaderTag);
      } finally {
        await devNoHotSession.close();
      }

      // Regression 1: build(A, dev, hot:false, clean:true) -> build(B) -> dev(A)
      // must emit a non-empty output directory for A.
      const reviewAConfig = {
        entry: [{ import: "./src/index.tsx", name: "index" }],
        mode: "development",
        devServer: { hot: false },
        output: {
          path: "out-review-a",
          publicPath: "/preview/out-review-a",
          clean: true,
        },
        nodePolyFill: true,
        stats: true,
      };
      const reviewBConfig = {
        entry: [{ import: "./src/index.tsx", name: "index" }],
        mode: "production",
        output: {
          path: "out-review-b",
          publicPath: "/preview/out-review-b",
          clean: true,
        },
        nodePolyFill: true,
        stats: true,
      };
      await project.build({ config: reviewAConfig });
      await project.build({ config: reviewBConfig });
      let resolveReviewDevUpdate!: () => void;
      const reviewDevReady = new Promise<void>((resolve) => {
        resolveReviewDevUpdate = resolve;
      });
      const reviewDevSession = await project.dev({
        config: reviewAConfig,
        onUpdate: () => {
          resolveReviewDevUpdate();
        },
      });
      try {
        await Promise.race([
          reviewDevReady,
          new Promise<never>((_, reject) =>
            setTimeout(
              () =>
                reject(
                  new Error("Timed out waiting for dev(A) after build(B)"),
                ),
              120_000,
            ),
          ),
        ]);
        const reviewAStats = await project.readFile(
          "out-review-a/stats.json",
          "utf8",
        );
        const reviewAJs = await readAllJsFiles("out-review-a");
        devAfterEvictAHasStats = reviewAStats.length > 0;
        devAfterEvictAHasJs = reviewAJs.length > 0;
        devAfterEvictAHasHmrOrRefresh = hmrOrRefreshPattern.test(reviewAJs);
      } finally {
        await reviewDevSession.close();
      }

      // Regression 2: cached build(A) must not hide out-cross-a from build(B).
      await project.writeFile(
        crossEntryPath,
        [
          'import stats from "../out-cross-a/stats.json";',
          'console.log("CROSS_OUTPUT_STATS", stats);',
        ].join("\n"),
      );
      await project.build({
        config: {
          entry: [{ import: "./src/index.tsx", name: "index" }],
          mode: "production",
          output: {
            path: "out-cross-a",
            publicPath: "/preview/out-cross-a",
            clean: true,
          },
          nodePolyFill: true,
          stats: true,
        },
      });
      const crossAStats = JSON.parse(
        await project.readFile("out-cross-a/stats.json", "utf8"),
      ) as { assets?: Array<{ name?: string }> };
      crossAFirstAssetName = crossAStats.assets?.[0]?.name ?? "";
      const crossBuildRes = await project.build({
        config: {
          entry: [{ import: `./${crossEntryPath}`, name: "consume" }],
          mode: "production",
          output: {
            path: "out-cross-b",
            publicPath: "/preview/out-cross-b",
            clean: true,
          },
          nodePolyFill: true,
          stats: true,
        },
      });
      crossOutputErrorCount = (crossBuildRes.issues ?? []).filter(
        (issue) => issue.severity === "error" || issue.severity === "fatal",
      ).length;
      const crossOutJs = await readAllJsFiles("out-cross-b");
      crossOutputHasStatsMarker =
        crossOutJs.includes("CROSS_OUTPUT_STATS") &&
        crossAFirstAssetName.length > 0 &&
        crossOutJs.includes(crossAFirstAssetName);

      // Regression 3: evicting a full 2-slot cache must not reject concurrent disjoint build(A).
      const makeEvictConfig = (dir: string) => ({
        entry: [{ import: "./src/index.tsx", name: "index" }],
        mode: "production",
        output: {
          path: dir,
          publicPath: `/preview/${dir}`,
          clean: true,
        },
        nodePolyFill: true,
        stats: true,
      });
      for (let trial = 0; trial < 4; trial++) {
        await project.build({ config: makeEvictConfig("out-evict-a") });
        await project.build({ config: makeEvictConfig("out-evict-b") });
        const [resC, resA] = await Promise.allSettled([
          project.build({ config: makeEvictConfig("out-evict-c") }),
          project.build({ config: makeEvictConfig("out-evict-a") }),
        ]);
        if (resC.status === "rejected") {
          evictConcurrentErrors.push(`trial ${trial} C: ${String(resC.reason)}`);
        }
        if (resA.status === "rejected") {
          evictConcurrentErrors.push(`trial ${trial} A: ${String(resA.reason)}`);
        }
        if (resC.status === "fulfilled" && resA.status === "fulfilled") {
          const [statsC, statsA] = await Promise.all([
            project.readFile("out-evict-c/stats.json", "utf8"),
            project.readFile("out-evict-a/stats.json", "utf8"),
          ]);
          if (statsC.length > 0 && statsA.length > 0) {
            evictConcurrentPassedTrials += 1;
          }
        }
      }

      // Regression 4: concurrent build() must preserve HMR and React Refresh for hot: true
      // regardless of which concurrent build takes the ephemeral branch.
      await project.writeFile(
        concurrentHotEntryPath,
        [
          'import React from "react";',
          'import { createRoot } from "react-dom/client";',
          "function ConcurrentHotApp() {",
          "  return <div>CONCURRENT_HOT_ENTRY</div>;",
          "}",
          'const root = document.getElementById("root");',
          "if (root) createRoot(root).render(<ConcurrentHotApp />);",
        ].join("\n"),
      );
      const makeHotConfig = (dir: string) => ({
        entry: [{ import: `./${concurrentHotEntryPath}`, name: "hot" }],
        mode: "development",
        devServer: { hot: true },
        output: {
          path: dir,
          publicPath: `/preview/${dir}`,
          clean: true,
        },
        nodePolyFill: true,
        stats: true,
      });
      const inspectHotFlags = (js: string) => ({
        entry: js.includes("CONCURRENT_HOT_ENTRY"),
        hmr: /bootstrap-messageport|initHMR\(/.test(js),
        refresh: /prevRefreshReg|react-refresh-runtime\.development/.test(js),
      });
      await project.build({
        config: makeHotConfig("out-conc-b-standalone"),
        cleanup: true,
      });
      standaloneHotFlags = inspectHotFlags(
        await readAllJsFiles("out-conc-b-standalone"),
      );
      await Promise.all([
        project.build({ config: makeHotConfig("out-conc-a") }),
        project.build({ config: makeHotConfig("out-conc-b") }),
      ]);
      concurrentHotAFlags = inspectHotFlags(await readAllJsFiles("out-conc-a"));
      concurrentHotBFlags = inspectHotFlags(await readAllJsFiles("out-conc-b"));
    } finally {
      await project.writeFile("src/App.tsx", originalAppTsx);
      await project.rm(crossEntryPath).catch(() => {});
      await project.rm(concurrentHotEntryPath).catch(() => {});
      for (const dir of reviewTempDirs) {
        await project.rm(dir, { recursive: true }).catch(() => {});
      }
      await project
        .rm(".build-cache/loaders", { recursive: true })
        .catch(() => {});
      await project
        .rm(".build-cache/loader-shards", { recursive: true })
        .catch(() => {});
    }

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
      defaultBuildHasDevMarker,
      previewDevHasHmrOrRefresh,
      previewDevHasDevMarker,
      previewHasOwnLoaderTag,
      previewLeaksReleaseLoaderTag,
      previewShardCreated,
      releaseHasStats,
      releaseHasDevMarker,
      releaseHasOwnLoaderTag,
      releaseLeaksPreviewLoaderTag,
      previewSeesUpdatedMarker,
      previewStillHasOwnLoaderTagAfterSwitch,
      previewShardHasUpdatedMarker,
      releaseSeesUpdatedMarker,
      releaseStillHasOwnLoaderTagAfterSwitch,
      cleanupResetHasStats,
      cleanupResetHasPreviewLoaderTag,
      devNoHotHasHmrOrRefresh,
      devNoHotHasDevMarker,
      devNoHotHasPreviewLoaderTag,
      devNoHotUpdated,
      rotateHasAllStats,
      rotateModesIsolated,
      devAfterEvictAHasStats,
      devAfterEvictAHasJs,
      devAfterEvictAHasHmrOrRefresh,
      crossOutputErrorCount,
      crossAFirstAssetName,
      crossOutputHasStatsMarker,
      evictConcurrentPassedTrials,
      evictConcurrentErrors,
      standaloneHotFlags,
      concurrentHotAFlags,
      concurrentHotBFlags,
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
  expect(result.defaultBuildHasDevMarker).toBe(false);
  expect(result.previewDevHasHmrOrRefresh).toBe(false);
  expect(result.previewDevHasDevMarker).toBe(true);
  expect(result.previewHasOwnLoaderTag).toBe(true);
  expect(result.previewLeaksReleaseLoaderTag).toBe(false);
  expect(result.previewShardCreated).toBe(true);
  expect(result.releaseHasStats).toBe(true);
  expect(result.releaseHasDevMarker).toBe(false);
  expect(result.releaseHasOwnLoaderTag).toBe(true);
  expect(result.releaseLeaksPreviewLoaderTag).toBe(false);
  expect(result.previewSeesUpdatedMarker).toBe(true);
  expect(result.previewStillHasOwnLoaderTagAfterSwitch).toBe(true);
  expect(result.previewShardHasUpdatedMarker).toBe(true);
  expect(result.releaseSeesUpdatedMarker).toBe(true);
  expect(result.releaseStillHasOwnLoaderTagAfterSwitch).toBe(true);
  expect(result.cleanupResetHasStats).toBe(true);
  expect(result.cleanupResetHasPreviewLoaderTag).toBe(true);
  expect(result.devNoHotUpdated).toBe(true);
  expect(result.devNoHotHasDevMarker).toBe(true);
  expect(result.devNoHotHasPreviewLoaderTag).toBe(true);
  expect(result.devNoHotHasHmrOrRefresh).toBe(false);
  expect(result.rotateHasAllStats).toBe(true);
  expect(result.rotateModesIsolated).toBe(true);
  expect(result.devAfterEvictAHasStats).toBe(true);
  expect(result.devAfterEvictAHasJs).toBe(true);
  expect(result.devAfterEvictAHasHmrOrRefresh).toBe(false);
  expect(result.crossOutputErrorCount).toBe(0);
  expect(result.crossAFirstAssetName.length).toBeGreaterThan(0);
  expect(result.crossOutputHasStatsMarker).toBe(true);
  expect(result.evictConcurrentErrors).toEqual([]);
  expect(result.evictConcurrentPassedTrials).toBe(4);
  expect(result.standaloneHotFlags).toEqual({
    entry: true,
    hmr: true,
    refresh: true,
  });
  expect(result.concurrentHotAFlags).toEqual(result.standaloneHotFlags);
  expect(result.concurrentHotBFlags).toEqual(result.standaloneHotFlags);

  expect(
    consoleMessages.some((m) => /Rust project disposal exceeded/i.test(m)),
  ).toBe(false);
  expect(consoleMessages.some((m) => /panic/i.test(m))).toBe(false);
  expect(pageErrors).toEqual([]);
});
