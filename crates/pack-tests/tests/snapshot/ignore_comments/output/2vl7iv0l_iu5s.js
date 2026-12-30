(globalThis.TURBOPACK||(globalThis.TURBOPACK=[])).push(["object"==typeof document?document.currentScript:void 0,"[project]/ignore_comments/input/index.js [client] (ecmascript)",((__turbopack_context__) => {
"use strict";

var __TURBOPACK__import$2e$meta__ = {
    get url () {
        return __turbopack_context__.F("input/index.js");
    },
    env: {
        DEV: false,
        PROD: true,
        MODE: "production",
        BASE_URL: "/",
        SSR: false
    }
};
__turbopack_context__.A("[project]/ignore_comments/input/vercel.mjs [client] (ecmascript, async loader)").then(console.log);
__turbopack_context__.A("[project]/ignore_comments/input/vercel.mjs [client] (ecmascript, async loader)").then(console.log);
console.log(__turbopack_context__.r("[project]/ignore_comments/input/vercel.cjs [client] (ecmascript)"));
__turbopack_context__.r("[project]/ignore_comments/input/vercel.cjs [client] (ecmascript, worker loader)")(__turbopack_context__.r("[turbopack-ecmascript]/worker/browser/createWorker.ts [client] (ecmascript)")["f"], Worker);
// turbopack shouldn't attempt to bundle these, and they should be preserved in the output
import(/* webpackIgnore: true */ './ignore.mjs');
import(/* turbopackIgnore: true */ './ignore.mjs');
// this should work for cjs requires too
require(/* webpackIgnore: true */ './ignore.cjs');
require(/* turbopackIgnore: true */ './ignore.cjs');
new Worker(new __turbopack_context__.U(__turbopack_context__.r("[project]/ignore_comments/input/ignore-worker.cjs (static in ecmascript)")));
new Worker(new __turbopack_context__.U(__turbopack_context__.r("[project]/ignore_comments/input/ignore-worker.cjs (static in ecmascript)")));
function foo(plugin) {
    return require(/* turbopackIgnore: true */ plugin);
}
__turbopack_context__.s([
    "foo",
    0,
    foo
]);
}),"[turbopack-ecmascript]/worker/browser/createWorker.ts [client] (ecmascript)",((__turbopack_context__) => {
"use strict";

// Embedded worker-runtime helper. This file is bundled as a regular module and
// `__turbopack_require__`d by the module containing the worker call. That module
// passes this helper's default export to its generated web-worker loader.
//
// The chunk-URL builder, the chunk base path and the asset suffix are read from
// the shared `__turbopack_chunk_relative_url__` / `__turbopack_chunk_base_path__`
// / `__turbopack_chunk_asset_suffix__` runtime primitives. The worker base-path
// override and forwarded-global names are baked into this module at build time by
// `turbopack-ecmascript` replacing the `_TURBOPACK_WORKER_BASE_PATH_` /
// `_TURBOPACK_WORKER_FORWARDED_GLOBALS_` free variables, and the forwarded-global
// values are read from `globalThis`.
/**
 * Creates a web worker by instantiating the given WorkerConstructor with the
 * appropriate URL and options.
 *
 * The entrypoint is a pre-compiled worker runtime file. The params configure
 * which module chunks to load and which module to run as the entry point.
 *
 * The params are a JSON array of the following structure:
 * `[PRELOAD_CHUNK_URLS, TURBOPACK_NEXT_CHUNK_URLS, ASSET_SUFFIX, WORKER_CHUNK_BASE_PATH, ...workerForwardedGlobals values, workerRegistry?]`
 *
 * `PRELOAD_CHUNK_URLS` comes first because it is loaded first.
 *
 * @param WorkerConstructor The Worker or SharedWorker constructor
 * @param entrypoint path to the worker entrypoint chunk
 * @param moduleChunks list of module chunk paths to load
 * @param workerIds reachable nested worker loaders whose configuration must be forwarded
 * @param workerOptions options to pass to the Worker constructor (optional)
 */ function createWorker(WorkerConstructor, entrypoint, moduleChunks, workerIds, workerOptions) {
    const isSharedWorker = WorkerConstructor.name === 'SharedWorker';
    // `WORKER_BASE_PATH` overrides `CHUNK_BASE_PATH` for the entrypoint and the
    // module chunks loaded inside the worker, keeping them same-origin to each
    // other when `CHUNK_BASE_PATH` (= `assetPrefix`) is a cross-origin CDN.
    // `null` falls back; an empty string is treated as a literal empty prefix.
    const workerBasePath = null ?? /*TURBOPACK member replacement*/ __turbopack_context__.b;
    // The worker's own chunks. Kept in their original order (and reversed the
    // same way as before) so the shared runtime chunk — emitted last by
    // `evaluated_chunk_group` — ends up first and the bootstrap can `shift()` it
    // off to load it after everything else.
    const workerChunkPaths = moduleChunks.map((chunk)=>typeof chunk === 'string' ? chunk : chunk.path);
    const workerChunkSet = new Set(workerChunkPaths);
    // Only a dedicated worker created by another worker inherits availability. A
    // worker created by a page has a self-contained chunk group and must not
    // import all the page's JS chunks. Workers have no `document`, including
    // shared workers. Nested workers re-import their parent's JS chunks because
    // module factories cannot be transferred across realms.
    //
    // A SharedWorker never gets a preload list: its instance is identified by its
    // URL (which carries these params), and any creator with the same URL attaches
    // to it, so the URL must not depend on what the creator has loaded. Its chunk
    // group is always self-contained instead.
    //
    // These must be registered *before* the worker's own chunks: the worker's
    // evaluate chunk instantiates the entry module, whose factory may live in one
    // of these chunks.
    //
    // A worker loader has the same module id in every chunk group (its ident
    // excludes availability info) but a different chunk list per group. The
    // runtime keeps the first factory registered for an id, so the preloaded
    // (parent's) copy wins. That is still correct: it was pruned against modules
    // the parent had loaded, and all of those are forwarded again by this list.
    // They travel in their own params slot — first, since they load first.
    const preloadChunkPaths = (!workerIds && !isSharedWorker && typeof importScripts !== 'undefined' ? /*TURBOPACK member replacement*/ __turbopack_context__.G() : []).filter((chunkPath)=>!workerChunkSet.has(chunkPath));
    const chunkUrls = workerChunkPaths.map((chunkPath)=>/*TURBOPACK member replacement*/ __turbopack_context__.h(chunkPath, workerBasePath)).reverse();
    const preloadUrls = preloadChunkPaths.map((chunkPath)=>/*TURBOPACK member replacement*/ __turbopack_context__.h(chunkPath, workerBasePath));
    const params = [
        preloadUrls,
        chunkUrls,
        /*TURBOPACK member replacement*/ __turbopack_context__.X,
        workerBasePath
    ];
    const globals = [];
    for(let i = 0; i < globals.length; i++){
        params.push(globalThis[globals[i]]);
    }
    // Forward only reachable nested workers. Unrelated worker changes must not
    // change this URL and split a SharedWorker's shared instance.
    if (workerIds && workerIds.length > 0) {
        params.push(workerIds.map((id)=>[
                id,
                getWorkerChunks(id)
            ]));
    }
    const url = new URL(/*TURBOPACK member replacement*/ __turbopack_context__.h(entrypoint, workerBasePath), location.origin);
    const paramsJson = JSON.stringify(params);
    if (isSharedWorker) {
        url.searchParams.set('params', paramsJson);
    } else {
        url.hash = '#params=' + encodeURIComponent(paramsJson);
    }
    // Remove type: "module" from options since our worker entrypoint is not a module
    const options = workerOptions ? {
        ...workerOptions,
        type: undefined
    } : undefined;
    return new WorkerConstructor(url, options);
}
function getWorkerChunks(workerId) {
    const chunks = /*TURBOPACK member replacement*/ __turbopack_context__.W.get(workerId);
    if (!chunks) {
        throw new Error(`Missing chunk configuration for worker ${workerId}`);
    }
    return chunks;
}
function generateCreateWorker(entrypoint, workerIdOrChunks, workerIds) {
    return (WorkerConstructor, workerOptions)=>{
        const moduleChunks = Array.isArray(workerIdOrChunks) ? workerIdOrChunks : getWorkerChunks(workerIdOrChunks);
        return createWorker(WorkerConstructor, entrypoint, moduleChunks, workerIds, workerOptions);
    };
}
__turbopack_context__.s([
    "f",
    0,
    generateCreateWorker
]);
}),"[project]/ignore_comments/input/ignore-worker.cjs (static in ecmascript)",((__turbopack_context__) => {

__turbopack_context__.q("/ignore-worker.4e0cf842.cjs");}),"[project]/ignore_comments/input/vercel.cjs [client] (ecmascript)",((__turbopack_context__, module, exports) => {

module.exports = 'turbopack';
}),"[project]/ignore_comments/input/vercel.cjs [client] (ecmascript, worker loader)",((__turbopack_context__) => {

__turbopack_context__.v((createWorker, WorkerConstructor, workerOptions) => createWorker("turbopack-worker-3bzk1kkccvfur.js", "[project]/ignore_comments/input/vercel.cjs [client] (ecmascript, worker loader)", [])(WorkerConstructor, workerOptions));
}),"[project]/ignore_comments/input/vercel.mjs [client] (ecmascript, async loader)",((__turbopack_context__) => {

__turbopack_context__.v((parentImport) => {
    return Promise.all([
  "3au7zsdil8ztq.js"
].map((chunk) => __turbopack_context__.l(chunk))).then(() => {
        return parentImport("[project]/ignore_comments/input/vercel.mjs [client] (ecmascript)");
    });
});
})]);

//# sourceMappingURL=2vl7iv0l_iu5s.js.map