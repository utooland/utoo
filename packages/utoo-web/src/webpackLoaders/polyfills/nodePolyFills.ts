import { appendSourceUrl } from "../sourceUrl";
import * as fs from "./fsPolyfill";
import * as workerThreads from "./workerThreadsPolyfill";

const buffer = require("buffer");
self.Buffer = buffer.Buffer;
const process = require("process");
const originalCwd = process.cwd;
process.cwd = () => {
  // @ts-ignore
  return workerThreads.workerData?.cwd || originalCwd?.() || "/";
};
if (!process.versions) process.versions = {};
if (!process.versions.node) process.versions.node = "24.0.0";
self.process = process;
self.global = self;

const path = require("path");
const originalResolve = path.resolve;
path.resolve = (...args: string[]) => {
  // @ts-ignore
  const cwd = workerThreads.workerData?.cwd || "/";
  return originalResolve(cwd, ...args);
};

const workerThreadsWithWorkerData = {
  ...workerThreads,
  get workerData() {
    return workerThreads.workerData;
  },
  get threadId() {
    return workerThreads.workerData?.threadId || 0;
  },
};

export function nodeModulePaths(directory: string): string[] {
  const paths: string[] = [];
  while (true) {
    if (path.basename(directory) !== "node_modules") {
      const modules = path.join(directory, "node_modules");
      if (!paths.includes(modules)) paths.push(modules);
    }
    const parent = path.dirname(directory);
    if (parent === directory) return paths;
    directory = parent;
  }
}

// jiti uses these Module APIs to execute transpiled ESM config files.
class Module {
  static Module = Module;
  static _nodeModulePaths = (from: string) =>
    nodeModulePaths(path.resolve(from));

  static get builtinModules(): string[] {
    return Object.keys(nodePolyFills).filter((id) => !id.startsWith("node:"));
  }

  static createRequire(filename: string | URL) {
    return (self as any).createRequire(filename);
  }

  static wrap(source: string): string {
    return `(function (exports, require, module, __filename, __dirname) { ${source}\n});`;
  }

  exports = {};
  children: Module[] = [];
  loaded = false;

  constructor(public id: string) {}
}

function resolveVmFilename(options?: unknown): string | undefined {
  if (typeof options === "string") {
    return options;
  }
  if (options && typeof options === "object") {
    const { filename } = options as { filename?: unknown };
    if (typeof filename === "string") {
      return filename;
    }
  }
  return undefined;
}

function withVmSourceUrl(code: string, options?: unknown): string {
  const filename = resolveVmFilename(options);
  return filename ? appendSourceUrl(code, filename) : code;
}

let cachedVmPolyfill: Record<string, any> | null = null;

// vm-browserify ignores the options.filename argument and omits //# sourceURL=,
// which turns jiti/config eval stack frames into anonymous blob URLs in workers.
function getVmPolyfill() {
  if (cachedVmPolyfill) {
    return cachedVmPolyfill;
  }
  const baseVm: Record<string, any> = require("vm");
  const BaseScript = baseVm.Script;

  const runInThisContext = (code: string, options?: unknown) =>
    baseVm.runInThisContext(withVmSourceUrl(code, options), options);
  const runInContext = (code: string, context: unknown, options?: unknown) =>
    baseVm.runInContext(withVmSourceUrl(code, options), context, options);
  const runInNewContext = (
    code: string,
    context?: unknown,
    options?: unknown,
  ) => baseVm.runInNewContext(withVmSourceUrl(code, options), context, options);

  function ScriptWithSourceUrl(code: string, options?: unknown) {
    // Keep the derived prototype for super(), including scripts without a filename.
    return Reflect.construct(
      BaseScript,
      [withVmSourceUrl(code, options), options],
      new.target ?? ScriptWithSourceUrl,
    );
  }
  Object.setPrototypeOf(ScriptWithSourceUrl.prototype, BaseScript.prototype);
  Object.setPrototypeOf(ScriptWithSourceUrl, BaseScript);
  Object.assign(ScriptWithSourceUrl, {
    runInThisContext,
    runInContext,
    runInNewContext,
  });

  cachedVmPolyfill = {
    ...baseVm,
    Script: ScriptWithSourceUrl,
    createScript(code: string, options?: unknown) {
      return ScriptWithSourceUrl(code, options);
    },
    runInThisContext,
    runInContext,
    runInNewContext,
  };
  return cachedVmPolyfill;
}

// The browser util package throws for isModuleNamespaceObject. Loader
// dependency tracing needs to recognize ESM namespaces in require.cache.
const util = require("util");
const loaderUtil = {
  ...util,
  types: {
    ...util.types,
    isModuleNamespaceObject(value: unknown) {
      return (
        typeof value === "object" &&
        value !== null &&
        Object.getPrototypeOf(value) === null &&
        Object.getOwnPropertyDescriptor(value, Symbol.toStringTag)?.value ===
          "Module"
      );
    },
  },
};

// Registry for loader require() calls, covering both bare and node: names.
// build-loaderWorker bundles this file into esm/loaderWorkerInline.js via cli/umd.js.
// Webpack aliases resolve the static require() calls below to node-stdlib-browser
// packages or local mocks (e.g. "stream" -> stream-browserify).
// At runtime, cjs.ts injects a custom require into loader modules. Its loadModule()
// checks this registry before importMaps/filesystem resolution and returns the
// bundled exports through these getters. For example, a loader's
// require("_stream_duplex") receives the bundled stream.Duplex constructor.
const nodePolyFills = {
  get assert() {
    return require("assert");
  },
  get "node:assert"() {
    return require("assert");
  },

  get "assert/strict"() {
    return require("assert").strict;
  },
  get "node:assert/strict"() {
    return require("assert").strict;
  },

  buffer,
  "node:buffer": buffer,

  get child_process() {
    return require("child_process");
  },
  get "node:child_process"() {
    return require("child_process");
  },

  get cluster() {
    return require("cluster");
  },
  get "node:cluster"() {
    return require("cluster");
  },

  get console() {
    return require("console");
  },
  get "node:console"() {
    return require("console");
  },

  get constants() {
    return require("constants");
  },
  get "node:constants"() {
    return require("constants");
  },

  get crypto() {
    return require("crypto");
  },
  get "node:crypto"() {
    return require("crypto");
  },

  get dgram() {
    return require("dgram");
  },
  get "node:dgram"() {
    return require("dgram");
  },

  get dns() {
    return require("dns");
  },
  get "node:dns"() {
    return require("dns");
  },

  get domain() {
    return require("domain");
  },
  get "node:domain"() {
    return require("domain");
  },

  get events() {
    return require("events");
  },
  get "node:events"() {
    return require("events");
  },

  get http() {
    return require("http");
  },
  get "node:http"() {
    return require("http");
  },

  get http2() {
    return require("http2");
  },
  get "node:http2"() {
    return require("http2");
  },

  get https() {
    return require("https");
  },
  get "node:https"() {
    return require("https");
  },

  module: Module,
  "node:module": Module,

  get net() {
    return require("net");
  },
  get "node:net"() {
    return require("net");
  },

  get os() {
    return require("os");
  },
  get "node:os"() {
    return require("os");
  },

  get punycode() {
    return require("punycode");
  },
  get "node:punycode"() {
    return require("punycode");
  },

  get querystring() {
    return require("querystring");
  },
  get "node:querystring"() {
    return require("querystring");
  },

  get readline() {
    return require("readline");
  },
  get "node:readline"() {
    return require("readline");
  },

  get repl() {
    return require("repl");
  },
  get "node:repl"() {
    return require("repl");
  },

  get stream() {
    return require("stream");
  },
  get "node:stream"() {
    return require("stream");
  },

  get _stream_duplex() {
    return require("stream").Duplex;
  },
  get "node:_stream_duplex"() {
    return require("stream").Duplex;
  },

  get _stream_passthrough() {
    return require("stream").PassThrough;
  },
  get "node:_stream_passthrough"() {
    return require("stream").PassThrough;
  },

  get _stream_readable() {
    return require("stream").Readable;
  },
  get "node:_stream_readable"() {
    return require("stream").Readable;
  },

  get _stream_transform() {
    return require("stream").Transform;
  },
  get "node:_stream_transform"() {
    return require("stream").Transform;
  },

  get _stream_writable() {
    return require("stream").Writable;
  },
  get "node:_stream_writable"() {
    return require("stream").Writable;
  },

  get string_decoder() {
    return require("string_decoder");
  },
  get "node:string_decoder"() {
    return require("string_decoder");
  },

  get sys() {
    return loaderUtil;
  },
  get "node:sys"() {
    return loaderUtil;
  },

  get timers() {
    return require("timers");
  },
  get "node:timers"() {
    return require("timers");
  },

  get tls() {
    return require("tls");
  },
  get "node:tls"() {
    return require("tls");
  },

  get tty() {
    return require("tty");
  },
  get "node:tty"() {
    return require("tty");
  },

  get vm() {
    return getVmPolyfill();
  },
  get "node:vm"() {
    return getVmPolyfill();
  },

  get zlib() {
    return require("zlib");
  },
  get "node:zlib"() {
    return require("zlib");
  },

  fs,
  "node:fs": fs,
  "fs/promises": fs.promises,
  "node:fs/promises": fs.promises,

  path,
  "node:path": path,
  "path/posix": path.posix,
  "node:path/posix": path.posix,

  process,
  "node:process": process,

  get url() {
    return require("url");
  },
  get "node:url"() {
    return require("url");
  },

  get util() {
    return loaderUtil;
  },
  get "node:util"() {
    return loaderUtil;
  },

  get "util/types"() {
    return loaderUtil.types;
  },
  get "node:util/types"() {
    return loaderUtil.types;
  },

  get perf_hooks() {
    return require("perf_hooks");
  },
  get "node:perf_hooks"() {
    return require("perf_hooks");
  },

  get v8() {
    return require("v8");
  },
  get "node:v8"() {
    return require("v8");
  },

  worker_threads: workerThreadsWithWorkerData,
  "node:worker_threads": workerThreadsWithWorkerData,
};

export default nodePolyFills;
