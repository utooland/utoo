export interface EntryOptions {
  name?: string;
  import: string;
  library?: LibraryOptions;
  /**
   * Configuration for generating an HTML file for this entry point.
   * When specified, an HTML file will be generated with the entry's assets injected.
   *
   * Similar to https://github.com/jantimon/html-webpack-plugin#options
   */
  html?: HtmlConfig;
}

/** A named server entry compiled as an independently addressable Node.js bundle. */
export interface ServerEntryOptions {
  name: string;
  import: string;
}

/**
 * Server entries. A string preserves the legacy single `index` entry behavior.
 * In array form, the first entry is the primary server runtime and receives
 * Server Functions; the remaining entries are emitted independently.
 */
export type ServerEntry = string | ServerEntryOptions[];

export interface LibraryOptions {
  name?: string;
  export?: Array<string>;
}

export type RustifiedEnv = { name: string; value: string }[];

export type JSONValue =
  | string
  | number
  | boolean
  | JSONValue[]
  | { [k: string]: JSONValue };

export interface MdxTransformOptions {
  development?: boolean;
  jsx?: boolean;
  jsxRuntime?: string;
  jsxImportSource?: string;
  providerImportSource?: string;
  mdxType?: "commonmark" | "gfm";
}

export type MdxOptions = boolean | MdxTransformOptions;

export interface ReactCompilerOptions {
  compilationMode?: "infer" | "annotation" | "all";
  /** React version to target (default: "19"). React 17/18 require react-compiler-runtime. */
  target?: "17" | "18" | "19";
}

export type ReactCompilerConfig = boolean | ReactCompilerOptions;

// At the moment, Turbopack options must be JSON-serializable, so restrict values.
export type TurbopackLoaderOptions = Record<string, JSONValue>;

export type TurbopackLoaderItem =
  | string
  | {
      loader: string;
      options?: TurbopackLoaderOptions;
    };

export type TurbopackLoaderBuiltinCondition =
  | "browser"
  | "foreign"
  | "development"
  | "production"
  | "node"
  | "edge-light";

/**
 * Condition controlling whether a loader rule applies to a module.
 *
 * - Rule keys and string `path` globs without `/` match the filename. Globs
 *   with `/` match project-relative requests such as `./src/main.tsx`. Use
 *   `./src/*.tsx` for files directly under `src`. A leading recursive wildcard
 *   can also match the `./` prefix.
 * - Escape literal glob metacharacters. For example, the JavaScript string
 *   `"./src/pages/\\[id\\].tsx"` matches `./src/pages/[id].tsx`.
 *   Invalid glob syntax fails the build.
 * - A `RegExp` in `path` matches the filesystem path without a leading `./`.
 * - `content` tests the source at the start of the current matching pass.
 *   If `as` changes the module identity, matching restarts on the transformed source.
 */
export type TurbopackRuleCondition =
  | { all: TurbopackRuleCondition[] }
  | { any: TurbopackRuleCondition[] }
  | { not: TurbopackRuleCondition }
  | TurbopackLoaderBuiltinCondition
  | {
      path?: string | RegExp;
      content?: RegExp;
      query?: string | RegExp;
      contentType?: string | RegExp;
    };

export type TurbopackModuleType =
  | "asset"
  | "ecmascript"
  | "typescript"
  | "css"
  | "css-module"
  | "json"
  | "wasm"
  | "raw"
  | "node"
  | "bytes";

export type TurbopackRuleConfigItem = {
  loaders?: TurbopackLoaderItem[];
  as?: string;
  /**
   * Controls the configured module type for matching resources.
   * Mapped to Turbopack's `ConfiguredModuleType`.
   */
  type?: TurbopackModuleType;
  condition?: TurbopackRuleCondition;
};

/**
 * This can be an object representing a single configuration, or a list of
 * loaders and/or rule configuration objects.
 *
 * - A list of loader path strings or objects is the "shorthand" syntax.
 * - A list of rule configuration objects can be useful when each configuration
 *   object has different `condition` fields, but still match the same top-level
 *   path glob.
 */
export type TurbopackRuleConfigCollection =
  | TurbopackRuleConfigItem
  | (TurbopackLoaderItem | TurbopackRuleConfigItem)[];

export interface ModuleOptions {
  /**
   * Loader rules keyed by glob pattern.
   *
   * - Within a single rule, `loaders: [A, B]` run right-to-left (`B -> A`).
   * - Rules are checked in key insertion order. Matching transforms run in
   *   that order until a rule sets the module `type`, ending the pass.
   */
  rules?: Record<string, TurbopackRuleConfigCollection>;
  /** Replace exact source modules in browser builds before parsing their implementation. */
  references?: ModuleReferenceConfig[];
}

export type ModuleReferenceData =
  | null
  | boolean
  | number
  | string
  | ModuleReferenceData[]
  | { [key: string]: ModuleReferenceData };

export interface ModuleReferenceConfig {
  /** Exact project-relative path, or absolute path within the project. */
  resource: string;
  references: {
    /** Local identity, shared by every export that refers to this id. */
    id: string;
    factory: {
      /** Module specifier resolved from the replaced resource's directory. */
      module: string;
      export: string;
    };
    /** Browser-visible JSON passed unchanged to the factory. */
    data: ModuleReferenceData;
  }[];
  exports: { name: string; reference: string }[];
}

/**
 * Path rewrite: object form applies first matching regex→replacement;
 * function form receives path and returns new path (sync only).
 */
export type PathRewrite =
  | { [regexp: string]: string }
  | ((path: string) => string);

/**
 * Proxy rule for dev server HTTP/WS proxying.
 * Mostly aligned with webpack-dev-server / http-proxy-middleware options.
 */
export interface ProxyRule {
  /**
   * Path(s) to match for proxying.
   * When starts with `^`, will be treated as RegExp source.
   * Otherwise, simple prefix match is used.
   */
  context: string | string[];
  /** Target server URL. */
  target: string;
  /**
   * Path rewrite. Object: first matching regex is replaced (http-proxy-middleware style).
   * Function: (path) => new path.
   */
  pathRewrite?: PathRewrite;
  /**
   * Whether to change the Host header to match the target.
   * Defaults to true.
   */
  changeOrigin?: boolean;
  /**
   * Whether to verify the SSL certificate of the target.
   * Set to false to accept self-signed certificates.
   */
  secure?: boolean;
}

export type DevServerProxy = ProxyRule[];

/** Browser console levels forwarded to the development terminal. */
export type BrowserToTerminal = boolean | "error" | "warn";

/** Object style proxy options without `context`. */
export type ProxyOptions = Omit<ProxyRule, "context">;

export interface ResolveOptions {
  alias?: Record<string, string | string[] | Record<string, string | string[]>>;
  extensions?: string[];
}

export type ExternalType = "script" | "commonjs" | "esm" | "global" | "promise";

export interface ExternalAdvanced {
  root: string;
  type?: ExternalType;
  script?: string;
}

export type ExternalConfig = string | ExternalAdvanced;

/**
 * Provider configuration for automatic module imports.
 * Similar to webpack's ProvidePlugin.
 *
 * @example
 * ```ts
 * provider: {
 *   // Provides `$` as `import $ from 'jquery'`
 *   $: 'jquery',
 *   // Provides `Buffer` as `import { Buffer } from 'buffer'`
 *   Buffer: ['buffer', 'Buffer'],
 * }
 * ```
 */
export type ProviderConfig = Record<string, string | [string, string]>;

/**
 * Development server options (port, host, HTTPS, HMR).
 * Used by the dev server and by config resolution for startup options.
 */
export interface DevServerConfig {
  /** Enable Hot Module Replacement. */
  hot?: boolean;
  /** Additional trusted HTTP(S) page origins for HMR, e.g. ["https://localhost:8000"]. */
  allowedHmrOrigins?: string[];
  /**
   * Share client JavaScript across dynamic imports during development.
   * May increase the size of the first route. Defaults to true.
   */
  shareAsyncChunks?: boolean;
  /**
   * Share CSS across dynamic imports in development. Defaults to false.
   * Preserves each route's import order, but global overrides can persist
   * when navigating between routes.
   */
  shareAsyncCss?: boolean;
  /**
   * Register HMR chunk lists as dynamic chunks load. Enabled by default
   * with HMR when lazyDynamicImports is true.
   */
  dynamicHmrChunkLists?: boolean;
  /**
   * Defer compiling the targets of client `import()` calls until the browser
   * first requests them.
   */
  lazyDynamicImports?: boolean;
  /** Port to listen on. */
  port?: number;
  /** Host to bind (e.g. localhost, 0.0.0.0). */
  host?: string;
  /** Use HTTPS; when true without a certificate, a self-signed cert may be generated. */
  https?: boolean;
  /**
   * Forward browser console output to the terminal.
   * `"error"` forwards errors, `"warn"` adds warnings, and `true` forwards all
   * supported console output. Defaults to `false` when omitted.
   */
  browserToTerminal?: BrowserToTerminal;
  /** HTTP proxy rules for Hono dev server (HTTP only; no generic WS proxy in this layer). */
  proxy?: DevServerProxy;
}

export type CssChunkingConfig =
  | boolean
  | "strict"
  | "loose"
  | "graph"
  | {
      type: "strict" | "loose";
    }
  | {
      type: "graph";
      requestCost?: number;
      weightDistribution?: number;
    };

interface SplitChunkConfig {
  minChunkSize?: number;
  maxChunkCountPerGroup?: number;
  maxMergeChunkSize?: number;
}

export interface ConfigComplete {
  entry: EntryOptions[];
  mode?: "production" | "development";
  module?: ModuleOptions;
  resolve?: ResolveOptions;
  /** Named filesystem roots that symlinked dependencies can resolve into. */
  additionalRoots?: Record<
    string,
    {
      /** Directory to make available. Relative paths resolve from the project path. */
      path: string;
      /** Skip this root if the directory does not exist. Defaults to false. */
      ignoreIfMissing?: boolean;
    }
  >;
  /**
   * External dependencies for client and Node-target builds. Server entries and
   * Server Functions also use this map unless `server.externals` is provided.
   */
  externals?: Record<string, ExternalConfig>;
  output?: {
    path?: string;
    type?: "standalone" | "export";
    filename?: string;
    chunkFilename?: string;
    cssFilename?: string;
    cssChunkFilename?: string;
    assetModuleFilename?: string;
    clean?: boolean;
    copy?: Array<
      | {
          from: string;
          to?: string;
        }
      | string
    >;
    /** URL prefix for chunks/assets. Use "runtime" for globalThis.publicPath or "auto" for current-script inference. */
    publicPath?: string;
    /** Static URL prefix for browser worker scripts and their chunks. Defaults to publicPath. An empty string uses the site root. */
    workerPublicPath?: string;
    crossOriginLoading?: false | "anonymous" | "use-credentials";
    chunkLoadingGlobal?: string;
    entryRootExport?: string;
  };
  target?: string;
  sourceMaps?: boolean;
  define?: Record<string, string>;
  provider?: ProviderConfig;
  optimization?: {
    moduleIds?: "named" | "deterministic";
    /** Disable local-name minifier mangling and production export-name mangling. */
    noMangling?: boolean;
    compress?:
      | boolean
      | {
          passes?: number;
          sequences?: number;
          keepClassnames?: boolean;
          keepFnames?: boolean;
        };
    minify?: boolean;
    /** Minify each JS chunk item before grouping production browser chunks. Defaults to true when minification is enabled. */
    minifyBeforeChunking?: boolean;
    /** Extract legal comments to `[file].LICENSE.txt` when minifying library output. */
    extractComments?: boolean;
    treeShaking?: boolean;
    /**
     * Infer side-effect-free modules from source code when package metadata does not
     * declare side effects. Defaults to `true`, matching Next.js.
     */
    inferModuleSideEffects?: boolean;
    /** Group literal dynamic imports by exact package specifier in browser applications. */
    asyncGroups?: Record<string, string[]>;
    /** Chunking options for production browser applications. */
    splitChunks?: {
      js?: SplitChunkConfig & {
        /**
         * Defaults to 400,000 estimated bytes when minifying before chunking,
         * or 1,000,000 when sizing unminified modules.
         * Zero disables the limit. Positive values are raised to at least three
         * times minChunkSize. An indivisible module can exceed the limit.
         */
        maxChunkSize?: number;
      };
      css?: SplitChunkConfig;
    };
    /**
     * Production CSS grouping. Use "strict" to preserve per-entry stylesheet
     * order and scope. Production builds do not support false.
     */
    cssChunking?: CssChunkingConfig;
    modularizeImports?: Record<
      string,
      {
        transform: string | Record<string, string>;
        preventFullImport?: boolean;
        skipDefaultConversion?: boolean;
        handleDefaultImport?: boolean;
        handleNamespaceImport?: boolean;
        style?: string;
      }
    >;
    packageImports?: string[];
    transpilePackages?: string[];
    removeConsole?:
      | boolean
      | {
          exclude?: string[];
        };
    concatenateModules?: boolean;
    /**
     * Share one browser runtime asset across production application entries.
     * Reduces duplicated runtime code and lets pages reuse the cached runtime,
     * but adds a request compared with an inline runtime for a single entry.
     * Defaults to `false`; ignored in development, Node.js, and library builds.
     */
    sharedRuntime?: boolean;
    /**
     * Merge initial JavaScript chunks used exclusively by one entry into its
     * bootstrap in production browser applications. Chunks used by other
     * entries, dynamic imports or workers stay separate. Works with shared and
     * inline runtimes. The merged file can exceed `splitChunks.js.maxChunkSize`.
     * Defaults to `false`. Ignored with `output.entryRootExport`.
     */
    mergeEntryChunks?: boolean;
    removeUnusedExports?: boolean;
    removeUnusedImports?: boolean;
    nestedAsyncChunking?: boolean;
    wasmAsAsset?: boolean;
  };
  styles?: {
    autoCssModules?: boolean;
    cssModules?: {
      localIdentName?: string;
    };
    emotion?: boolean | EmotionOptions;
    /**
     * Inline PostCSS configuration. Its plugins run after plugins from a
     * discovered postcss.config.* file in the same PostCSS pass.
     */
    postcss?: {
      /**
       * Absolute path to the PostCSS module used at build time, for example
       * require.resolve("postcss"). Defaults to resolving "postcss" at runtime.
       */
      implementation?: string | null;
      [key: string]: JSONValue | null | undefined;
    };
    less?: {
      loader?: string;
      implementation?: string;
      [key: string]: any;
    };
    sass?: {
      implementation?: string;
      [key: string]: any;
    };
    inlineCss?: {
      insert?: string;
      injectType?: string;
    };
    styledJsx?:
      | boolean
      | {
          useLightningcss?: boolean;
        };

    styledComponents?: boolean | StyledComponentsConfig;
  };
  images?: {
    inlineLimit?: number;
  };
  react?: {
    runtime?: "automatic" | "classic";
    importSource?: string;
    absoluteSourceFilename?: boolean;
  };
  stats?: boolean;
  reactCompiler?: ReactCompilerConfig;
  experimental?: {
    reactCompiler?: ReactCompilerConfig;
    swcPlugins?: [string, any][];
  };
  swcPlugins?: [string, any][];
  pluginRuntimeStrategy?: "workerThreads" | "childProcesses";
  /**
   * Enable persistent Turbopack caching across builds.
   * Defaults to `true` in Node (`@utoo/pack`), and `false` in browser builds (`@utoo/web`).
   * In `@utoo/web`, `BuildCallOptions.persistentCaching` / `DevOptions.persistentCaching`
   * override this setting.
   */
  persistentCaching?: boolean;
  /**
   * Maximum uncompressed persistent cache snapshot size in bytes (browser `@utoo/web` only).
   * Defaults to 128 MiB (`134217728`). Values above the hard safety ceiling of 384 MiB
   * (`402653184`) are clamped to protect wasm32 linear memory and workers.
   */
  persistentCacheMaxRawBytes?: number;
  /**
   * Maximum compressed persistent cache blob size in bytes (browser `@utoo/web` only).
   * Defaults to 64 MiB (`67108864`). Values above the hard safety ceiling of 192 MiB
   * (`201326592`) are clamped to protect OPFS reads/writes and workers.
   */
  persistentCacheMaxCompressedBytes?: number;
  /**
   * Directory for the persistent cache, lock file and traces.
   * Relative paths resolve from the project path. Defaults to `.turbopack`.
   */
  cacheDirectory?: string;
  /**
   * Controls memory eviction for the persistent Turbopack cache.
   * Defaults to "auto". Use false to disable eviction or "full" to evict
   * after every snapshot.
   */
  turbopackMemoryEviction?: boolean | "auto" | "full";
  /**
   * Collects unreachable TurboTasks work during persistent cache snapshots.
   * Defaults to `true`. Set to `false` to disable it. GC during background
   * snapshots requires memory eviction.
   */
  turbopackGc?: boolean;
  nodePolyfill?: boolean;
  mdx?: MdxOptions;
  devServer?: DevServerConfig;
  server?: {
    /** Entry point for the server runtime (e.g. "src/server.ts") */
    entry?: ServerEntry;
    /**
     * Server-only resolution options. Alias entries override matching
     * `resolve.alias` entries; extensions replace `resolve.extensions` when set.
     */
    resolve?: ResolveOptions;
    /**
     * Server-specific externals. When omitted, top-level `externals` are used for
     * backwards compatibility. When provided, this replaces the top-level map for
     * server entries and Server Functions; use `{}` to disable configured externals.
     */
    externals?: Record<string, ExternalConfig>;
    output?: {
      /** Output path for server chunks, relative to project root. */
      path?: string;
      /** Entry chunk filename template. Supports [name]. */
      filename?: string;
      /** Non-entry chunk filename template. Supports [name] and [contenthash:N]. */
      chunkFilename?: string;
    };
    function?: {
      /** Module that exports `createServerReference(actionId, name)` for client-side proxy generation. */
      clientProxy?: string;
      /** Module that exports `registerServerReference(action, actionId, name)` for the server bundle. */
      serverRegister?: string;
    };
  };
}

export interface HtmlConfig {
  template?: string;
  templateContent?: string;
  filename?: string;
  title?: string;
  inject?: boolean | "body" | "head";
  scriptLoading?: "blocking" | "defer" | "module";
  meta?: Record<string, string | { [key: string]: string }>;
  output?: {
    path?: string;
  };
}

export interface StyledComponentsConfig {
  /**
   * Enabled by default in development, disabled in production to reduce file size,
   * setting this will override the default for all environments.
   */
  displayName?: boolean;
  topLevelImportPaths?: string[];
  ssr?: boolean;
  fileName?: boolean;
  meaninglessFileNames?: string[];
  minify?: boolean;
  transpileTemplateLiterals?: boolean;
  namespace?: string;
  pure?: boolean;
  cssProp?: boolean;
}

export interface EmotionOptions {
  sourcemap?: boolean;
  labelFormat?: string;
  autoLabel?: "dev-only" | "always" | "never";
  importMap?: Record<string, any>;
}

export interface BundleOptions {
  /**
   * The utoo pack configs.
   */
  config: ConfigComplete;

  /**
   * A map of environment variables to use when compiling code.
   */
  processEnv?: Record<string, string>;

  /**
   * Whether to watch the filesystem for file changes.
   */
  watch?: {
    enable?: boolean;
    pollIntervalMs?: number;
    /**
     * Paths to ignore when watching. Defaults to `node_modules`.
     * `!node_modules/<regex>` exempts matching dependency package names.
     */
    ignored?: string[];
    /**
     * Package name regular expressions for dependencies inside node_modules that should still be
     * watched when node_modules is ignored. Patterns are matched against package names such as
     * `rc-util` or `@rc-component/trigger`.
     *
     * @example
     * `["rc-.*", ".*cssinjs.*", "@rc-component/.*"]`
     */
    nodeModulesRegexes?: string[];
  };

  /**
   * The mode of utoopack.
   */
  dev?: boolean;

  /**
   * The build id.
   */
  buildId?: string;

  /**
   * Whether to show utoopack compilation progress.
   * Defaults to true. Rust tracing logs are controlled by `RUST_LOG`.
   */
  tracing?: boolean;

  /**
   * Absolute path for `@utoo/pack`.
   */
  packPath?: string;
}

/**
 * User config file shape (e.g. utoopack.config.mjs).
 * Bundler options (entry, output, define, ...) at top level,
 * plus optional CLI/runtime options (processEnv, watch, dev, ...).
 */
export type UserConfig = ConfigComplete &
  Partial<
    Pick<
      BundleOptions,
      "processEnv" | "watch" | "dev" | "buildId" | "tracing" | "packPath"
    >
  > & {
    rootPath?: string;
    projectPath?: string;
  };
