(globalThis.TURBOPACK||(globalThis.TURBOPACK=[])).push(["object"==typeof document?document.currentScript:void 0,(()=>{"use strict";return[197,((__turbopack_context__) => {


var __TURBOPACK__imported__module__936__ = __turbopack_context__.i(936);
const /*#__PURE__*/ { "q": __TURBOPACK__imported__binding__createMainWorker__from__imported__module__936__, "i": __TURBOPACK__imported__binding__resourceProxyUrl__from__imported__module__936__ } = __TURBOPACK__imported__module__936__;
;
console.log(__TURBOPACK__imported__binding__createMainWorker__from__imported__module__936__, __TURBOPACK__imported__binding__resourceProxyUrl__from__imported__module__936__);
__turbopack_context__.s([]);
}),936,((__turbopack_context__) => {


var __TURBOPACK__import$2e$meta__ = {
    get url () {
        return __turbopack_context__.F("node_modules/static-url-package/index.js");
    },
    env: {
        DEV: false,
        PROD: true,
        MODE: "production",
        BASE_URL: "/",
        SSR: false
    }
};
const resourceProxyUrl = new __turbopack_context__.U(__turbopack_context__.r(727)).toString();
function createMainWorker() {
    return __turbopack_context__.r(675)(__turbopack_context__.r(730)["f"], Worker);
}
__turbopack_context__.s([
    "i",
    0,
    resourceProxyUrl,
    "q",
    0,
    createMainWorker
]);
}),730,((__turbopack_context__) => {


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
})]})(),675,((__turbopack_context__) => {

__turbopack_context__.v((createWorker, WorkerConstructor, workerOptions) => createWorker("turbopack-worker-3bzk1kkccvfur.js", 675, [])(WorkerConstructor, workerOptions));
}),727,((__turbopack_context__) => {

__turbopack_context__.q("/sw.3abde911.js");})]);

//# sourceMappingURL=2k5_2dsrw4a7h.js.map