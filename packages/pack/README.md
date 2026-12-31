# @utoo/pack

> 🌖 High-performance bundler core for the Utoo toolchain, powered by [Turbopack](https://turbo.build/pack).

`@utoo/pack` is the engine behind the Utoo build system. It leverages the incremental computation power of Turbopack and the performance of Rust to provide a lightning-fast development and build experience.

## ✨ Key Features

- ⚡ **Extreme Performance**: Core bundling logic implemented in Rust via NAPI-RS.
- 🛠️ **Turbopack Powered**: Built on top of the same engine that powers Next.js Turbopack.
- 🔌 **Webpack Compatibility**: Support for consuming `webpack.config.js` to simplify migration from Webpack.
- 📦 **Modern Web Support**: Native support for TypeScript, JSX, CSS Modules, Less, Sass, and more.
- 🔧 **Extensible Architecture**: Support for custom loaders, plugins, and flexible configuration.
- 🔄 **Fast HMR**: Instant updates during development with optimized Hot Module Replacement.

## ✨ Supported Features

`@utoo/pack` aims for high compatibility with the Webpack ecosystem while providing superior performance.

- **Entry**: Supports `name`, `import`, and `filename` templates.
- **Module Rules**: Support for most mainstream Webpack loaders via `loader-runner`.
- **Resolve**: Full support for `alias` and `extensions`.
- **Styles**: Built-in support for Less, Sass, PostCSS, CSS Modules, and LightningCSS.
- **Optimization**: Minification, Tree Shaking, Module Concatenation, and more.
- **Frameworks**: Optimized for React (including `styled-jsx`, `styled-components`).
- **Tools**: Integrated Bundle Analyzer and Tracing Logs.

> [!TIP]
> For a detailed status of all features, see the [Features List](./docs/features-list.md).

## 📦 Installation

```bash
ut install @utoo/pack --save-dev
```

## 🚀 Quick Start

### Programmatic API

You can use `@utoo/pack` directly in your Node.js scripts:

```javascript
const { build, serve } = require('@utoo/pack');

// Production build
async function runBuild() {
  await build({
    config: {
      entry: [
        {
          import: "./src/index.ts",
          html: {
            template: "./index.html"
          }
        }
      ],
      output: {
        path: "./dist",
        filename: "[name].[contenthash:8].js",
        chunkFilename: "[name].[contenthash:8].js",
        clean: true
      },
      sourceMaps: true
    }
  });
}

// Development mode with HMR
async function startDev() {
  const server = await serve({
    config: {
      entry: [
        {
          import: "./src/index.ts",
          html: {
            template: "./index.html"
          }
        }
      ],
      output: {
        path: "./dist",
        filename: "[name].[contenthash:8].js",
        chunkFilename: "[name].[contenthash:8].js",
        clean: true
      },
      sourceMaps: true
    }
  }, undefined, undefined, { port: 3000, returnHandle: true });
  return server;
}
```

`serve()` resolves after the initial build and HTTP startup. By default its result
remains `void`. Pass `{ port: 3000, returnHandle: true }` as the fourth argument
to receive a handle containing
`port`, `hostname`, `writeAllEntrypointsToDisk()` and `close()`. Integrations can
await `writeAllEntrypointsToDisk()` before publishing build results: it checks
compilation diagnostics and regenerates HTML with the current asset paths before
resolving. Compilation and HTML generation errors reject the call. Await
`close()` to release the HTTP server, HMR connections and project resources.
Calling `close()` does not exit the process. To manage the surrounding process
yourself, pass `{ port: 3000, returnHandle: true, handleSignals: false }` as the fourth argument.

Embedders can read `nativeDevSessionCloseVersion` from `@utoo/pack/package.json`
before loading the native addon. Version 1 means that closing a development
session releases its entrypoint and update subscriptions so an otherwise idle
Node.js host can exit naturally. Integrations using a separately linked binary
can confirm that its `getDevSessionCloseVersion()` also returns 1.

Pass `onClientBuild({ clientPaths, isRebuild })` in the fourth argument to publish
framework HTML after successful client builds. It runs after assets, enabled
stats and built-in HTML are written, even without a connected browser. The first
call has `isRebuild: false` and precedes `onReady`; subsequent calls have
`isRebuild: true`. Its returned promise is awaited before the next output write.
Do not call `writeAllEntrypointsToDisk()` or await `close()` inside this callback.
Startup callback failures reject `serve()`; background failures are logged and
later builds can retry. Failed compilations do not invoke the callback.

For a full-stack integration, pass `onBuild({ revision, isRebuild, changedTargets,
clientPaths, signal })`. A browser application with a configured server entry publishes
both targets from the same Project. The initial publication has revision 1 and
lists the configured targets. Endpoint changes report the invalidated target(s);
replacing the endpoint set republishes all configured targets, activating a lazy
browser chunk reports `client`, and an explicit write can report an empty list.
Pending changes are coalesced while the previous callback is running. Each
invocation has a new revision and can read both output directories, enabled
stats and HTML before any subsequent write. An unacknowledged target is included
again on a later successful write. As with `onClientBuild`, await external
publication in the callback and call `close()` or request another write from
outside it. Closing aborts the pending callback's signal and releases the
Project without waiting for acknowledgement. Stop publishing when the signal
is aborted. An explicit write interrupted during publication rejects with
`AbortError`, even if its files were emitted. A failed initial build rejects
`serve()` and releases the Project.
An invalid rebuild leaves the last acknowledged revision in place until a
subsequent successful build.
Adapters supporting multiple pack releases can check the exported
`devServerBuildPublicationVersion` (1 for this contract).

### Native Bundle Analyzer

Analyze production client and server applications using Turbopack's module graph,
source-level sizes, treemap and import chains. Switch between Client and Server,
then select an entry to inspect its dependencies:

```bash
up analyze
up analyze --output                         # Export without starting a server
up analyze --output --output-dir reports/bundle
```

The report defaults to `.utoo/analyze`; the interactive command serves it on
`http://127.0.0.1:4000` (`--port` changes the port). Reports contain static assets
and data and can be served by any static HTTP server. Add the report directory
to your project's `.gitignore` if it should not be committed. A subsequent run
replaces a previously generated Pack report; unrelated existing directories are
not overwritten. Keep reports outside the application's client and server build
output directories.

```javascript
const { analyze, serveAnalyzeReport } = require('@utoo/pack');

const report = await analyze({
  config: {
    entry: [
      { name: 'home', import: './src/home.tsx' },
      { name: 'admin', import: './src/admin.tsx' },
    ],
  },
}, process.cwd(), undefined, { outputPath: '.utoo/analyze' });

// Optional: the compiler is already shut down when analyze() resolves.
const server = await serveAnalyzeReport(report.outputPath, 4000);
console.log(server.url);
// await server.close();
```

Analysis uses a separate production configuration with internal source maps and
watching disabled. It writes only the report, without cleaning or emitting the
application's bundles or HTML, and does not generate Webpack stats. Existing
`stats: true` and `ANALYZE=true` behavior in `build()`/`serve()` is unchanged.
Normal builds and development sessions do not collect native analyzer data.

Supported entries include browser applications (HTML and multiple pages), Node
targets, `server.entry` (single or named entries), and Server Functions discovered
from the application. Each entry is labeled `client` or `server` in the returned
`entries` list. Server Functions follow Pack's build semantics: they belong to the
first configured server entry, or the generated `index` entry when none is configured.
Library entries are not supported. Entries refer to Pack entries, not framework
SPA routes; client and server entries are listed separately without inferring
framework route pairings.
Server sizes cover emitted bundles/assets and traced local CommonJS/ESM external
files, including their transitive dependencies and statically discoverable assets.
Like Next.js, the analyzer measures the traced files rather than entire installed
package directories; Node built-ins, remote/global externals, and runtime-provided
externals that cannot be resolved locally have no measured file size. External
files remain external and are shown under **External files** in the
file-type filter (enabled by default), with import chains and per-entry sizes.
The initial/async module indicators describe static import reachability, not
measured browser requests. Compressed module sizes are estimates; their sum is
not an exact HTTP transfer size. External files are measured as stored on disk,
without bundle minification or tree shaking. Analysis itself has additional CPU
and memory cost for source maps, dependency tracing, graph traversal and compression.

In the Client view, **Duplicate JS** lists identical module factories across
multiple browser entries and distinct files, including lazy chunks and code
embedded by `mergeEntryChunks`. It counts a shared file once regardless of
how many pages reference it. The report writes `data/duplicate-modules.json`
alongside the binary data. `duplicate_bytes` estimates uncompressed factory
bytes beyond the first copy, before whole-chunk minification and compression.
This file is separate from the versioned JSON Lines export.

The UI and binary data format reuse the pinned Next.js/Turbopack analyzer; see
[`pack-analyzer`](../pack-analyzer/README.md) for source-build details.

#### Export data for scripts and AI

Read an existing report as versioned JSON Lines without loading application
config, compiling, loading the native binding, or starting a server:

```bash
up analyze --output --output-dir reports/bundle-before
up analyze export --report reports/bundle-before > bundle-before.jsonl
up analyze export --report reports/bundle-before --environment server --entry index
```

`--report` defaults to `.utoo/analyze`, relative to the current directory.
`--environment client|server` filters entries; `--entry` accepts an exact name or
an ID such as `/entry-1`. If client and server entries share a name, also select
the environment or use the ID. Exports retain the complete module graph so import
chains remain connected; use each selected entry's exact roots to scope traversal.

Records include metadata, modules with sync/async/traced dependencies, entry
roots, output files with exact membership and sizes, source contributions, and
chunk groups. The public schema documents identities, joins, size attribution,
and coverage:

```bash
node -p "require.resolve('@utoo/pack/analyze/graph-v1.schema.json')"
```

Check `entry.coverage.groups` before treating the group list as complete.
Supported Worker and SharedWorker payloads retain their trigger and output
relationships. Pack does not build service-worker scripts, so registrations
leave chunk-group coverage `unknown`; their absent payload must not be treated
as zero bytes. Known groups are still exported when coverage is `unknown`.
Older reports without an explicit completeness marker also export `unknown`.

The native-free API exposes the same records as an async iterator:

```javascript
const { exportAnalyzeReport } = require('@utoo/pack/analyze');
for await (const record of exportAnalyzeReport('reports/bundle-before', {
  environment: 'server',
})) {
  // Consume each record without collecting the whole export in memory.
  console.log(JSON.stringify(record));
}
```

Check the command's exit status before consuming the result; a malformed later
entry can leave partial JSONL. Errors go to stderr. For pipelines, use Bash's
`set -o pipefail`. Keep before/after captures in separate report directories and
compare the same entries, output classes, and size metric.

For AI audits, rank size contributions, trace the exact imports, and verify
before/after results after a fix. Distinguish server external footprint from
browser downloads and static reachability from measured runtime performance.

## 🔌 Webpack Compatibility Mode

`@utoo/pack` provides a partial compatibility layer for Webpack.

```javascript
const { build } = require('@utoo/pack');
const webpackConfig = require('./webpack.config.js');

async function run() {
  await build({ ...webpackConfig, webpackMode: true });
}
```

In Webpack compatibility mode, browser builds include the `webpack` condition
when resolving package `exports` and `imports`. This lets packages such as
`@swc/helpers` share one implementation between `import` and `require`.
Package key order determines which matching entry wins. An explicit
`resolve.conditionNames` list omitting both `"webpack"` and `"..."` disables
this condition. Other custom condition names are not forwarded. Native
Utoopack builds and Node.js resolution keep their existing defaults.

### Sharing initial JS and CSS across pages

In production browser builds, Utoopack recognizes an explicit Webpack
`optimization.splitChunks.chunks: "initial"` with an unfiltered
`cacheGroups.common` named `common`. The group must also select initial
chunks and set or inherit `minChunks` of at least two. A group-level
`chunks: "initial"` under `chunks: "all"` keeps the default behavior.

- **CSS** follows each entry's import order. Adjacent styles can share a file
  when the same pages use them consecutively in the same order. When a page
  would need more than nine runs, it keeps up to four shared runs with
  the highest estimated savings. The rest stay in their original positions
  in page-local files. External
  `@import` rules can require additional files. Two pages can load the same
  shared files in different orders without loading each other's styles.
  Explicit `optimization.cssChunking` takes precedence for CSS. Use
  `"strict"` or `{ type: "strict" }` to preserve consecutive groups across
  initial and lazy imports without the four-run limit.
- **JS** can keep up to four additional small shared chunks per entry when
  merging would duplicate at least 1 KiB of estimated factory code across
  entries. Larger savings take priority, subject to the configured chunk
  count target. This applies only to static entry groups. Async and worker
  groups retain their normal splitting rules.

These heuristics trade a few additional requests for less duplication. Some
modules can still appear in multiple files. Webpack vendor and size rules
are outside this mapping. `optimization.mergeEntryChunks` runs afterwards
and can still fold page-local JavaScript into the bootstrap.

Browser runtimes include native `import()` support when a reachable ESM
external requires it. If a browser target lacks that syntax, the build warns.
Bundle that dependency or provide a compatible global external for old browsers.

> [!NOTE]
> Not all Webpack features and plugins are supported. Check the [Features List](./docs/features-list.md) for details on supported configuration options.

## ⚙️ Configuration

The bundler can be configured via a `utoopack.json` or through the programmatic API. Key configuration areas include:

- **`entry`**: Define your application entry points.
- **`define`**: Build-time variable replacement.
- **`externals`**: Exclude specific dependencies from the bundle.
- **`server.externals`**: Replace top-level externals for server entries and Server Functions. If
  omitted, server builds continue to use top-level `externals`.
- **`devServer.browserToTerminal`**: Forward browser console output to the development terminal.
  Use `"error"`, `"warn"`, `true`, or `false`; standalone Utoopack defaults to `false`.
- **`mode`**: `development` or `production`.

HMR WebSocket clients must send a valid HTTP(S) `Origin`. By default the page
must match the connection's scheme, host and port. The dev server trusts
`localhost`, IP addresses and the configured server hostname. Proxies should
preserve the browser's `Origin` and `Host` headers.

If a proxy terminates HTTPS or the page runs on a separate port, list the
trusted page origins in `devServer.allowedHmrOrigins`, for example
`["https://localhost:8000"]`. Use exact origins without paths or wildcards.
Only add pages you trust to receive compiled code through HMR.

For a full list of options, see the [Configuration Schema](./config_schema.json).

Production client builds default to short content-hashed JS and CSS chunk names,
using Turbopack's 13-character base38 hash (for example, `<hash>.js` or
`turbopack-<hash>.js` for entry runtimes). Development builds retain readable names.
Explicit `output.filename`, `output.chunkFilename`, and `output.cssFilename`
templates take precedence; use `filename: "[name].js"` when consumers require
stable entry filenames. Static assets, copied files, server builds, and library
builds keep their existing naming rules. A deployment's complete URL also includes
its public path and any query parameters, so short chunk names alone do not
guarantee a particular URL length limit.

Set `optimization.sharedRuntime: true` to emit one browser runtime asset shared
across production application entries. This reduces duplicated runtime code in
multi-entry builds and lets pages reuse the cached runtime. Each entry keeps its
own bootstrap script. The option defaults to `false` because separating the
runtime adds a request for a single entry; it does not apply to development,
Node.js, or library builds.

```json
{
  "mode": "production",
  "optimization": {
    "sharedRuntime": true
  }
}
```

### Merge initial JavaScript into the entry bootstrap

Set `optimization.mergeEntryChunks` to `true` to reduce startup requests in
production browser applications. Utoopack merges an initial JavaScript chunk
into an entry's bootstrap only when that entry is its sole consumer. A chunk
also used by another entry, a dynamic import, or a worker stays separate.

For example, if two pages share a vendor chunk and each has a page-specific
chunk, each bootstrap can include its own page code. Both pages still request
the same vendor file. The option works with either a shared or an inline runtime.

Merging happens after chunk splitting. It leaves the grouping thresholds and
any existing module duplication unchanged, so the resulting bootstrap can
exceed `optimization.splitChunks.js.maxChunkSize`. The option defaults to
`false` and has no effect in development, in Node.js or library builds, or
when `output.entryRootExport` is set.

### Share JavaScript across routes in development

By default, the development server groups JavaScript by the dynamic imports
that use it. When many routes load the same libraries, this can reduce
duplicate code, source maps and downloads. A single route can request more
code or more files, depending on the import graph. Set
`devServer.shareAsyncChunks` to `false` to restore the previous grouping.

```json
{
  "devServer": { "shareAsyncChunks": false }
}
```

The development server splits application and vendor code within each group
of consumers. If a group has more than 60 candidate chunks, the server can
combine small chunks to reduce requests. Chunks used by three or more
consumers stay separate from chunks with different consumers. The request
count can still exceed 60. CSS and production builds keep their existing
splitting rules.

Chunk sharing is independent of `devServer.dynamicHmrChunkLists`. With HMR,
the server normally uses a single update list per entry. Enabling
`devServer.lazyDynamicImports` switches to registering lists as chunks load.
This keeps lazy routes up to date and can add a request per import group.
Set `dynamicHmrChunkLists` explicitly to override that choice. Forcing a
single list during lazy compilation can cause page reloads as routes activate.

### Share CSS across routes in development

By default, each dynamic import group gets its own CSS in development.
If several routes import the same component styles, the browser can load
those rules multiple times. Enable `devServer.shareAsyncCss` to share them.

```json
{
  "devServer": { "shareAsyncCss": true }
}
```

Sharing uses strict grouping to preserve each route's CSS import order.
It can increase the number of CSS requests, especially with
`devServer.lazyDynamicImports`, which keeps styles separate so previously
loaded files stay in place as routes activate.

Global overrides can persist across navigation. For example, if routes A and B
both import the same button styles and only A overrides `.button`, visiting B
after A can leave A's override active because B reuses the loaded base styles.
Scope overrides to the route (for example, `.route-a .button`) or keep
`shareAsyncCss` off if you rely on the base styles loading again.

Omit `shareAsyncCss` or set it to `false` to restore per-group CSS. This option
is independent of `devServer.shareAsyncChunks` (JavaScript) and
`optimization.cssChunking` (production).

### Group dynamic imports

In browser applications, literal dynamic imports with the same group name
load together, including imports written in different files. Each call to
`import()` evaluates its own target module and returns that module's namespace.

When upgrading from a version that ignored chunk names, existing annotations in
your application or its bundled dependencies take effect automatically. Imports
that share a name can download more code on first use and issue fewer requests
later. The emitted chunk filenames can also change.

```js
const loadSwitch = () => import(/* webpackChunkName: "rc-controls" */ "rc-switch");
const loadSlider = () => import(/* turbopackChunkName: "rc-controls" */ "rc-slider");
```

To group packages centrally, list their exact import specifiers under
`optimization.asyncGroups` in `utoopack.json`.

```json
{
  "optimization": {
    "asyncGroups": {
      "rc-controls": ["rc-switch", "rc-checkbox", "rc-slider"]
    }
  }
}
```

An explicit group comment takes precedence over the package mapping for that
import. Use a distinct, nonempty name for each group and assign each package
specifier to one group. A worker can reuse the same name for its own group.

When a production group has one JavaScript chunk used exclusively by that group,
the default filename includes the group name, for example
`rc-controls-<contenthash>.js`. Set `output.chunkFilename` to
`"[name].[contenthash:8].js"` for names like `rc-controls.1234abcd.js`.
Use letters, digits, hyphens and underscores for a portable filename stem.
Shared dependencies, CSS and chunk-size limits can produce multiple files.
Shared chunks and templates without a content hash of at least eight characters
use the usual generated names.

### Worktree and Symlink Debugging

Use `additionalRoots` to let Pack follow symlinks into named directories outside
its main filesystem root. For a package linked through a global prefix, add the
directory containing the intermediate symlink.

```json
{
  "additionalRoots": {
    "linkedPackages": {
      "path": "/path/to/global-prefix/lib/node_modules"
    }
  }
}
```

Relative paths resolve from the project directory. Each root must be disjoint
from the main root and all other additional roots. Pack crosses these boundaries
when following symlinks. Watch filters apply to paths relative to each additional
root. Set `ignoreIfMissing` to `true` for an optional directory that may be absent
when Pack starts.

To use a single filesystem root for worktrees or linked dependencies, set
`UTOO_ROOT_PATH` to a common parent containing the project and every directory
the symlink chain passes through.

```bash
UTOO_ROOT_PATH=/path/to/common-parent utx up dev
# Relative paths resolve from the current working directory:
UTOO_ROOT_PATH=.. utx up build
```

Precedence is `UTOO_ROOT_PATH` > explicit `rootPath` > automatic detection. Empty
values are ignored. This applies to `build`, `serve`, and direct project creation,
where `rootPath` can be omitted. Updates that omit it retain the existing root.
`findRootDir()` and the project directory stay unchanged, preserving framework
plugin lookup and generated file locations.

## 🛠️ Development

### Prerequisites

- **Rust**: Nightly toolchain (see [rust-toolchain.toml](../../rust-toolchain.toml)).
- **Node.js**: Version 20 or higher.

### Building from Source

```bash
# Build Rust bindings and TypeScript modules
npm run build
```

## 📄 License

[MIT](./LICENSE)
