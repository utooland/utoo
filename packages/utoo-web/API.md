# [`@utoo/web`](https://www.npmjs.com/package/@utoo/web) API Documentation

`@utoo/web` enables a complete web development environment in the browser, including a file system, dependency management, and build process. It integrates [`utoopack`](https://github.com/utooland/utoo) (Rust + Turbopack), targeting `wasm32-unknown-unknown`. It does not rely on Web Containers, avoiding the runtime overhead (such as startup latency and memory usage) associated with Node.js environment emulation. It also uses Web Workers, Service Workers, and OPFS for a seamless experience.

## Core Concepts

1. **Real File System**: The project lives in the browser's [Origin Private File System (OPFS)](https://developer.mozilla.org/en-US/docs/Web/API/File_System_API/Origin_private_file_system). `Project` provides a Node.js-like `fs` interface.
2. **Project Main Worker**: The `Project` instance runs in a Web Worker. The main thread object is a proxy, keeping the UI responsive.
3. **Thread Worker**: Heavy tasks (bundling, compilation) run in a dedicated Web Worker powered by a ported `tokio` runtime.
4. **Loader Worker**: Executes Webpack loaders in a dedicated worker with Node.js polyfills.
5. **Service Worker**: Acts as a local server to intercept requests and serve built files for preview.

## File Watching & Incremental Builds

`@utoo/web` leverages the modern [FileSystemObserver API](https://github.com/whatwg/fs/blob/main/proposals/FileSystemObserver.md) to implement efficient file system watching directly in the browser. This is crucial for supporting Turbopack's incremental build capabilities.

1.  **FileSystemObserver Integration**: The `tokio-fs-ext` crate (used by `utoo-wasm`) provides a `watch` module that wraps the `FileSystemObserver` API. This allows the Rust code to receive notifications about file changes in the Origin Private File System (OPFS).
2.  **OpfsOffload Layer**: The [implementation of OpfsOffload](https://github.com/utooland/tokio-fs-ext/tree/master/src/fs/wasm/offload) not only solves the thread safety issue of JS objects in Rust (allowing multiple Rust threads to call OPFS concurrently) but also extends the `turbo-tasks-fs` file system with minimal intrusiveness. When a file change is detected, the event is also propagated through this layer to the Turbopack engine running in the WASM environment.
3.  **Incremental Compilation**: Turbopack's architecture is built on a reactive graph. When it receives a file change event, it invalidates only the affected parts of the dependency graph. This triggers a re-computation (rebuild) of only the changed modules and their dependents, resulting in extremely fast updates.

This architecture ensures that `@utoo/web` delivers a responsive development experience even for large projects running entirely within the browser.

---

## Quick Start Guide

Getting a project up and running involves five main steps. See `examples/utooweb-demo` or try [`utoo-repl`](https://utoo-repl.vercel.app).

### 1. Instantiate the Project

Create a `Project` instance with configuration for workers and the service worker.

```typescript
import { Project as UtooProject } from "@utoo/web";
import workerUrl from "@utoo/web/esm/workerInline";
import threadWorkerUrl from "@utoo/web/esm/threadWorkerInline";
import loaderWorkerUrl from "@utoo/web/esm/loaderWorkerInline";

const project = new UtooProject({
    // Project root directory in the file system.
    cwd: "/utooweb-demo",

    // Inline worker data URI for file system and core functionality.
    workerUrl,

    // Inline worker data URI for heavy tasks.
    threadWorkerUrl,
    
    // Inline worker data URI for webpack loaders.
    loaderWorkerUrl,

    // URL to the WASM binary. Use `new URL()` to let your bundler handle it.
    wasmUrl: new URL("@utoo/web/esm/utoo/index_bg.wasm", import.meta.url).href,

    // Preview service worker configuration.
    serviceWorker: {
        url: `${location.origin}/serviceWorker.js`,
        scope: "/preview", // Path controlled by the service worker.
    },
    // ImportMap for running webpack loaders
    loadersImportMap: {
      // accept an umd script url or a script content string
      "xyzLoader": "https://x.y.z.js"
    }
});
```

Worker scripts are pre-bundled as inline base64 data URIs by `@utoo/web`. This eliminates cross-origin issues and removes the need to set up separate worker entry points in your build.

### 2. Install the Service Worker

To enable the preview functionality, you must register and install the service worker.

```typescript
await project.installServiceWorker();
```

### 3. Resolve and Install Dependencies

Resolve dependencies from `package.json` and install them. Alternatively, pass an existing `package-lock.json` string directly to `install()`. See [`project.deps()`](#projectdepsoptions) and [`project.install()`](#projectinstallpackagelockjsonstring-maxconcurrentdownloads) for full options.

```typescript
const packageLock = await project.deps();
await project.install(packageLock);
```

### 4. Write Project Files

Write your source files to the file system. See [File System Methods](#file-system-methods) for the full API.

```typescript
import { demoFiles } from "../demoFiles";

await project.mkdir("src");
for (const filePath in demoFiles) {
    await project.writeFile(filePath, demoFiles[filePath]);
}
```

### 5. Build

Pass a config object directly, or write a `utoopack.json` to the project root. See [`project.build()`](#projectbuildoptions) and [`project.dev()`](#projectdevoptions) for full options.

```typescript
await project.build({
  config: {
    entry: [{ import: "./src/index.tsx", name: "main" }],
    output: { path: "dist" },
    stats: true,
  },
});
```

To use loaders, add them to `devDependencies` in your `package.json` along with `loader-runner`, then install them. See [`loadersImportMap`](#new-utooprojectoptions) for an alternative that avoids file system I/O overhead.

After these steps, your project is fully initialized and ready for interaction.

#### Matching loader rules

When you pass `config` to `project.build()` or `project.dev()`, you can use JavaScript regular expressions in `module.rules` conditions. The worker serializes them for WASM.

* Rule keys and string `condition.path` patterns without `/` match the filename. Patterns with `/` match a project-relative request. For example, `./src/*.tsx` and `**/*.tsx` both match `./src/main.tsx`, while `src/*.tsx` misses the leading `./`.
* Escape literal glob characters. To match `./src/pages/[id].tsx`, write `"./src/pages/\\[id\\].tsx"` in JavaScript. A regular expression in `condition.path` sees the filesystem path without a leading `./`.
* Rules run in key insertion order until a rule sets the module `type`. Within one rule, `loaders: [A, B]` runs B first. Each `condition.content` tests the source as it was before any loader in that pass ran. If `as` changes the module identity, matching restarts on the transformed source.

---

## Switching Projects During Install or Build

`@utoo/web` currently uses one shared Worker/WASM runtime. If the user selects another project while dependency installation or a build is still running, await `dispose()` on the current project before constructing the next `Project`. Calls to the switch function should also be serialized so that rapid project selections cannot initialize two projects against the same runtime.

```typescript
import {
  Project as UtooProject,
  type ProjectOptions,
} from "@utoo/web";

let currentProject: UtooProject | undefined;
let switchQueue: Promise<void> = Promise.resolve();

function switchProject(options: ProjectOptions): Promise<UtooProject> {
  const result = switchQueue.then(async () => {
    const previous = currentProject;
    currentProject = undefined;

    // This also cancels install() or build() running on the old project.
    await previous?.dispose();

    const next = new UtooProject(options);
    try {
      await next.mount();
      await next.installServiceWorker();
      currentProject = next;
      return next;
    } catch (error) {
      await next.dispose();
      throw error;
    }
  });

  // Keep later switches running even if this initialization fails.
  switchQueue = result.then(
    () => undefined,
    () => undefined,
  );
  return result;
}
```

An operation that was running on the old project rejects with an `AbortError`. Treat that error as the expected result of navigation, while continuing to surface other failures:

```typescript
function isAbortError(error: unknown): boolean {
  return error instanceof DOMException && error.name === "AbortError";
}

function installDependencies(project: UtooProject, packageLock: string): void {
  void project.install(packageLock).catch((error) => {
    if (!isAbortError(error)) {
      console.error("Dependency installation failed", error);
    }
  });
}

// This may still be running when a route or workspace selection changes.
installDependencies(currentProject!, packageLock);

// Always await the switch before starting work on the new project.
const nextProject = await switchProject(nextProjectOptions);
const nextPackageLock = await nextProject.deps();
await nextProject.install(nextPackageLock);
await nextProject.build();
```

Disposal first asks the Rust runtime to cancel active work and release its state. If cleanup does not finish within the internal timeout, `@utoo/web` terminates the old Worker so that project switching can continue. `dispose()` does not delete project files or the shared package store in OPFS.

---

## API Reference

### `new UtooProject(options)`

Creates a new project instance.

**Options:**

* `cwd` (string, required): The absolute path that will serve as the root of the project in the real file system (e.g., `/my-app`).
* `workerUrl` (string, required): URL or inline data URI for the Worker thread where the `Project` instance's core logic actually runs. The `Project` object you interact with in the main thread is a proxy that delegates all core tasks (like file system operations) to this Worker. Import the pre-bundled inline version: `import workerUrl from "@utoo/web/esm/workerInline"`.
* `threadWorkerUrl` (string, required): URL or inline data URI for a separate Worker thread dedicated to handling CPU-intensive tasks like bundling and compiling. Import: `import threadWorkerUrl from "@utoo/web/esm/threadWorkerInline"`.
* `loaderWorkerUrl` (string, optional): URL or inline data URI for a separate Worker thread dedicated to handling webpack loaders. Import: `import loaderWorkerUrl from "@utoo/web/esm/loaderWorkerInline"`.
* `wasmUrl` (string, optional): URL to the WASM binary. When using inline workers, this must be set explicitly since Blob URL workers cannot auto-resolve the WASM path. Use `new URL("@utoo/web/esm/utoo/index_bg.wasm", import.meta.url).href` to let your bundler handle it.
* `serviceWorker` (object, optional):
  * `url` (string, required): The URL to the service worker script.
  * `scope` (string, required): The URL scope that the service worker will intercept requests for. This is the base path for your preview environment.
* `loadersImportMap` (object, optional): A map for configuring Webpack loader imports. This is an optional advanced configuration. Typically, you can simply declare loader dependencies in `package.json` to install and use them. Configuring `loadersImportMap` allows you to provide pre-bundled, single files that adhere to the CommonJS specification (as a URL string or content string). This avoids file system I/O overhead caused by `require` operations during loader execution, thereby significantly improving build performance. The key is the loader's name, and the value is the URL or content string of the UMD/CommonJS module. Loaders will be executed in parallel in a web worker pool.

#### `project.dispose()`

Cancels active dependency installation or build work and releases the shared Worker/WASM runtime, HMR connections, and message ports. Pending `install()` and `build()` promises reject with an `AbortError`.

A disposed instance cannot be reused. Dispose the current project before creating the next one:

```typescript
await currentProject.dispose();
currentProject = new UtooProject(nextProjectOptions);
await currentProject.install(nextPackageLock);
await currentProject.build();
```

Calling `dispose()` more than once is safe. Always await it before creating the next project; constructing one while disposal is still in progress throws an error. Because `@utoo/web` currently uses one shared runtime, disposing one project also invalidates other `Project` proxies connected to that runtime. See [Switching Projects During Install or Build](#switching-projects-during-install-or-build) for a complete example and cancellation error handling.

### File System Methods

These methods are asynchronous and mimic the Node.js `fs` API.

#### `project.writeFile(path, content)`

Writes content to a file in the real file system. If the file doesn't exist, it will be created.

* `path` (string): The absolute path to the file (e.g., `/src/index.js`).
* `content` (string | Buffer): The content to write.

#### `project.readFile(path, encoding)`

Reads the content of a file.

* `path` (string): The path to the file.
* `encoding` (string, optional): The encoding of the file (e.g., `'utf8'`). If not provided, it returns a Buffer.

#### `project.readDir(path)`

Reads the contents of a directory.

* `path` (string): The path to the directory.
* Returns: `Promise<string[]>` - An array of file and directory names.

#### `project.mkdir(path)`

Creates a new directory.

* `path` (string): The path to the directory to be created.

#### `project.rm(path, options)`

Removes a file or directory.

* `path` (string): The path to the file or directory to be removed.
* `options` (object, optional):
  * `recursive` (boolean): If `true`, performs a recursive directory removal. Defaults to `false`.

#### `project.rmdir(path)`

Removes a directory.

* `path` (string): The path to the directory to be removed.

### Dependency Management

Installed packages are stored as logical links pointing to a global shared storage in OPFS. This means different projects under the same browser domain share dependencies with the same name and version without repeated downloads — similar to `pnpm`'s storage strategy.

This design provides:
1. **Save Storage Space**: Identical versions are stored only once in OPFS.
2. **Accelerate Project Initialization**: Existing packages are reused directly, achieving second-level installation.
3. **Reduce Network Traffic**: Frequently used packages only need to be downloaded once.
4. **Cross-Tab Reuse**: Dependencies are shared across browser tabs on the same domain.

#### `project.deps(options?)`

Resolves dependencies from the project's `package.json` and generates a lock file string. This enables dependency resolution directly in the browser without requiring a pre-existing `package-lock.json`.

**Options:**

* `registry` (string, optional): The npm registry URL to use for fetching package metadata. Defaults to `https://registry.npmmirror.com`. You can use any npm-compatible registry, including private registries.
* `concurrency` (number, optional): Maximum number of concurrent network requests for fetching package metadata. Defaults to `20`.
* `packageJson` (string, optional): An in-memory `package.json` JSON string to resolve dependencies from directly using `project.cwd` as the manifest base directory, without reading disk manifests or searching parent directories.

**Returns:** `Promise<string>` - A JSON string representing the resolved dependency lock file, compatible with `package-lock.json` format.

**Example:**

```typescript
// Using default registry (npmmirror)
const lockFile = await project.deps();

// Using official npm registry
const lockFile = await project.deps({
    registry: "https://registry.npmjs.org"
});

// Using a private registry with custom concurrency
const lockFile = await project.deps({
    registry: "https://npm.mycompany.com",
    concurrency: 10
});
```

#### `project.install(packageLockJsonString, maxConcurrentDownloads?)`

Populates the `node_modules` directory based on a lock file string.

* `packageLockJsonString` (string): A JSON string of the dependency lock file (from `deps()` or a `package-lock.json` file).
* `maxConcurrentDownloads` (number, optional): Maximum concurrent package downloads.

### Preview Functionality

#### `project.installServiceWorker()`

Registers and activates the service worker defined in the constructor. This is essential for the preview functionality.

#### `project.build(options?)`

Triggers the build process in the thread worker.

**Options:**

* `config` (`ConfigComplete`, optional): The bundler configuration object. When provided, the `utoopack.json` file is not read from disk. Explicit `config.mode` values are respected (defaults to `"production"` when omitted or `null`). Use `config.output.clean: true` to empty the output directory before emitting files (must resolve strictly inside the project root; root, ancestors, and sibling workspaces are rejected).
* `cleanup` (boolean, optional): When `true`, resets all cached standalone build compiler instances before building (does not delete files in `output.path`; use `config.output.clean` for output directory cleanup). Defaults to `false`.
* `watchOptions` (`{ ignored?: string[] }`, optional): Additional individual path segment names to ignore in the file watcher (for example `".cache"`, `"dist"`, `"generated"`). Entries are matched by single path component, so nested paths like `"src/generated"` and glob patterns are not supported. Defaults include `"node_modules"` and `".git"`.

> **Coexistence with `dev()` and multi-output build caching**: `project.build()` can run while an active `project.dev()` session is running without interrupting HMR or file watching, provided `build()` targets a **different `output.path`** than the active `dev()` session. Attempting to `build()` into the same `output.path` while `dev()` is active throws an error. Standalone `project.build()` also caches up to two non-overlapping output configurations in MRU order, each with its own isolated compiler runtime, so alternating between preview and release builds stays incremental without leaking denied paths or write state across outputs.

* Returns: `Promise<BuildOutput>` - The promise resolves with the build output including issues and diagnostics.

**Example:**

```typescript
// Build using utoopack.json on disk
await project.build();

// Build with inline config
await project.build({
  config: {
    entry: [{ import: "./src/index.tsx", name: "main" }],
    output: { path: "dist" },
  },
});

// Force re-create project instance
await project.build({ cleanup: true });
```

### Development Mode & HMR

#### `project.dev(options?)`

Starts development mode with file watching and Hot Module Replacement (HMR). Unlike `build()`, `dev()` continuously watches for file changes and automatically triggers incremental builds. If `config.output.clean` is `true`, the output directory is cleaned once on initial dev startup (not on incremental HMR updates).

**Options:**

* `config` (`ConfigComplete`, optional): The bundler configuration object. When provided, the `utoopack.json` file is not read from disk. Defaults `mode` to `"development"` and `devServer.hot` to `true` only when omitted or `null`; explicit values such as `devServer: { hot: false }` are respected (disabling both HMR bootstrap and React Refresh transforms). If `config.output.clean` is `true`, it must resolve strictly inside the project root.
* `onUpdate` (function, optional): Callback when a build completes, receives the build result (including issues and diagnostics).
* `watchOptions` (`{ ignored?: string[] }`, optional): Additional individual path segment names to ignore when watching files (for example `".cache"`, `"dist"`, `"generated"`). Matched per path component; nested paths like `"src/generated"` and glob patterns are not supported. Always includes `"node_modules"` and `".git"`.
* `signal` (`AbortSignal`, optional): Aborting the signal automatically closes the returned `DevSession`.

**Returns:** `Promise<DevSession>` - A session handle for the active dev loop (to apply bundler config changes, close the current session and call `project.dev()` again — the shared Worker/WASM runtime stays warm):
* `session.closed`: Boolean indicating whether the session has been closed.
* `session.connectHmrIframe(iframe, origin?)`: Connects a preview iframe to this session's `HmrServer`.
* `session.hmrSubscribe(identifier, callback)`: Subscribes to HMR update messages for a specific resource.
* `session.close()` / `session[Symbol.asyncDispose]()`: Stops file watching and disposes the dev root tasks idempotently without tearing down the worker runtime.

**Example:**

```typescript
const controller = new AbortController();

// Dev mode with DevSession handle
const session = await project.dev({
  config: {
    entry: [{ import: "./src/index.tsx", name: "main" }],
    output: { path: "dist-dev", clean: true },
  },
  watchOptions: {
    ignored: [".cache"],
  },
  signal: controller.signal,
  onUpdate: (result) => {
    console.log('Build completed', result.issues);
  },
});

// Stop dev mode cleanly (keeps Worker/WASM alive)
await session.close();
```

#### `project.updateInfoSubscribe(aggregationMs, callback)`

Subscribe to compilation lifecycle events. This replaces the old `onUpdateStart` and `onUpdateEnd` hooks.

**Arguments:**

* `aggregationMs` (number): Aggregation time in milliseconds.
* `callback` (function): Receives an `UpdateMessage` object.

**Example:**

```typescript
project.updateInfoSubscribe(100, (message) => {
  if (message.updateType === "start") {
    console.log('Build starting...');
  } else if (message.updateType === "end") {
    const { duration, tasks } = message.value;
    console.log(`Build completed in ${duration}ms with ${tasks} tasks`);
  }
});
```

#### `project.connectHmrIframe(iframe, origin?)`

Connects a preview iframe to the HMR server. Returns an `HmrClient` instance.

* `iframe` (HTMLIFrameElement): The preview page's iframe element.
* `origin` (string, optional): The origin of the preview page (defaults to `*`).
* Returns: `HmrClient | null` - The HMR client instance, or `null` if `dev()` has not been called. Call `client.close()` to disconnect.

**Example:**

```typescript
const iframeRef = useRef<HTMLIFrameElement>(null);

useEffect(() => {
  if (!iframeRef.current) return;
  
  const client = project.connectHmrIframe(iframeRef.current);
  
  return () => {
    client?.close();
  };
}, [project]);
```

#### How HMR Works

HMR uses MessagePort for communication between the main thread and the preview iframe:

1. Call `project.dev()` to start development mode, which starts file watching and the HMR server
2. Call `project.connectHmrIframe(iframe)` to connect the iframe to the HMR server
3. When files change, Turbopack automatically triggers incremental builds
4. HMR updates are sent to the iframe via MessagePort
5. The HMR client in the iframe applies updates without page refresh

---

## Example Workflow: Building and Previewing

The `utooweb-demo` shows a complete workflow for editing, building, and previewing.

1. **Editing**: A file is read using `project.readFile()` and displayed in an editor. When the content changes, `project.writeFile()` is called (often with a debounce) to save the changes back to the OPFS.

    ```typescript
    // In useFileContent.ts
    const content = await project.readFile(filePath, "utf8");
    // ...
    await project.writeFile(selectedFilePath, newContent);
    ```

2. **Building**: The user clicks a "Build" button, which calls `project.build()`.

    ```typescript
    // In useBuild.ts
    setIsBuilding(true);
    try {
        await project.build();
        // Build succeededThen it generates an `index.html` that includes these assets. The logic for generating HTML is similar to `html-webpack-plugin`. We are currently planning to support using HTML directly as the build entry. Once this feature is completed, the manual step of generating HTML can be omitted
    } catch (e) {
        // Build failed
    } finally {
        setIsBuilding(false);
    }
    ```

3. **Processing Build Output**: After a successful build, the application reads the build output (e.g., `dist/stats.json`) to find the generated asset files (`.js`, `.css`). It then generates an `index.html` that includes these assets.

    ```typescript
    // In useBuild.ts
    const statsContent = await project.readFile("dist/stats.json", "utf8");
    const stats = JSON.parse(statsContent);
    // ... logic to generate HTML with correct script/link tags ...
    await project.writeFile("dist/index.html", generatedHtml);
    ```

4. **Previewing**: The `Preview` component contains an `iframe` whose `src` points to the entry point within the service worker's scope (e.g., `/preview/dist/index.html`). When the build completes, the `iframe` reloads from the Service Worker with the newly generated artifact files from OPFS.

This cycle provides a fast and interactive development loop, all running locally in the user's browser.

---

## Server Configuration: COOP & COEP Headers

To use `@utoo/web`, your development server must serve the application with specific HTTP headers to create a **cross-origin isolated environment**. This is a security requirement browsers enforce to enable powerful features like `SharedArrayBuffer`, which are essential for the multi-threaded performance of the underlying WebAssembly components.

You must configure your server to send the following two headers:

```
Cross-Origin-Opener-Policy: same-origin
Cross-Origin-Embedder-Policy: require-corp
```

#### Example: `webpack-dev-server`

If you are using `webpack-dev-server`, you can add these headers in your `webpack.config.js` file as shown in the `utooweb-demo`:

```javascript
// webpack.config.js
module.exports = {
  // ... other config
  devServer: {
    headers: {
      "Cross-Origin-Opener-Policy": "same-origin",
      "Cross-Origin-Embedder-Policy": "require-corp",
    },
    // ... other devServer options
  },
};
```

**Important**: Without these headers, the browser will not enable the necessary features, and `@utoo/web` will fail to initialize. This configuration is required for any server hosting your application, not just `webpack-dev-server`.

---

## Setting Up the Worker Scripts

`@utoo/web` ships pre-bundled inline workers as base64 data URI modules. Simply import them and pass to the constructor — no separate build entries or cross-origin configuration needed.

```typescript
import workerUrl from "@utoo/web/esm/workerInline";
import threadWorkerUrl from "@utoo/web/esm/threadWorkerInline";
import loaderWorkerUrl from "@utoo/web/esm/loaderWorkerInline";
```

Inline workers solve the **cross-origin Worker restriction**: when your app is served from a CDN or different domain, `new Worker(url)` would fail. Inline workers bypass this by embedding the worker code as data URIs and creating Blob URLs at runtime.

#### Service Worker (`serviceWorker.ts`)

The Service Worker **cannot** be inlined (browsers require a real URL for `navigator.serviceWorker.register()`). Create a thin wrapper file in your project:

```typescript
// src/serviceWorker.ts
import "@utoo/web/esm/serviceWorker";
```

Configure your bundler to output this as a separate file, then pass its URL to the constructor.

#### `createWorkerFromDataUri(dataUri, options?)`

A utility function exported from `@utoo/web` that creates a Worker from a data URI string. It uses Blob URL internally for cross-browser compatibility (Firefox does not support `new Worker("data:...")` directly). The `Project` class uses this automatically when it detects a `data:` URI, so you typically don't need to call it directly.

## Notes

* Since the default memory allocator on Rust, [`dlmalloc`](https://github.com/alexcrichton/dlmalloc-rs), does not perform ideally on multi-threaded `wasm`, we have ported [`mimalloc`](https://github.com/microsoft/mimalloc) to the wasm32-unknown-unknown platform to support running builds with threads equal to the number of CPU cores. Therefore, the difference in build performance between the browser environment and the operating system environment is very small.
* Advanced features of turbopack such as [`persistent caching`](https://nextjs.org/docs/app/api-reference/config/next-config-js/turbopackPersistentCaching), are also in the plan and will be supported directly in the browser in the future.
