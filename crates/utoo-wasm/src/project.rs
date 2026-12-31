//! WASM API exports for Project operations.
//!
//! This module only contains wasm_bindgen API bindings.
//! Core implementations are in:
//! - `pack` module for build/dev operations
//! - `pm` module for package manager operations (deps, install, gzip, md5)

use std::sync::Arc;

use parking_lot::RwLock;
use wasm_bindgen::prelude::*;

use crate::errors::to_js_error;
use crate::operations;
use crate::pm::{self, with_project, OPFS_PROJECT};
use crate::tokio_runtime::{init_tokio_runtime, runtime};

#[cfg(feature = "utoopack")]
use crate::pack::{self, RootTask};

static GLOBAL_THREAD_URL: RwLock<Option<String>> = RwLock::new(None);

#[wasm_bindgen]
pub struct Project;

#[wasm_bindgen]
impl Project {
    #[wasm_bindgen(js_name = init)]
    pub async fn init(thread_url: String) -> Result<(), JsError> {
        operations::reset();
        #[cfg(feature = "utoopack")]
        pack::refresh_update_info_target();

        let final_url = {
            let mut url_guard = GLOBAL_THREAD_URL.write();
            if url_guard.is_none() && !thread_url.is_empty() {
                *url_guard = Some(thread_url.clone());
            }
            url_guard.as_ref().cloned().unwrap_or(thread_url)
        };

        if !final_url.is_empty() {
            init_tokio_runtime(final_url);
            // Worker construction returns before importScripts runs. Keep mount pending
            // until a thread can run work, so its load error reaches the mounting caller.
            runtime().spawn(async {}).await.map_err(to_js_error)?;
        }

        // Initialise the global OpfsProject if not already done
        let mut guard = OPFS_PROJECT.write();
        if guard.is_none() {
            *guard = Some(Arc::new(opfs_project::OpfsProject::default()));
        }
        Ok(())
    }

    #[wasm_bindgen(js_name = setCwd)]
    pub fn set_cwd(path: String) {
        with_project(|p| p.set_cwd(path));
    }

    #[cfg(feature = "utoopack")]
    #[wasm_bindgen(js_name = registerLoaderInput)]
    pub fn register_loader_input(name: &str, source: &str) {
        pack::register_loader_input(name, source);
    }

    #[wasm_bindgen(getter)]
    pub fn cwd() -> String {
        with_project(|p| p.cwd().to_string_lossy().to_string())
    }

    /// Calculate MD5 hash of byte content (async for better thread scheduling)
    #[wasm_bindgen(js_name = sigMd5)]
    pub async fn sig_md5(content: js_sys::Uint8Array) -> Result<String, JsError> {
        pm::sig_md5(content.to_vec()).await.map_err(to_js_error)
    }

    /// Create a tar.gz archive and return bytes (no file I/O)
    #[wasm_bindgen(js_name = gzip)]
    pub async fn gzip(files: JsValue) -> Result<js_sys::Uint8Array, JsError> {
        let bytes = pm::gzip(files).await.map_err(to_js_error)?;
        Ok(js_sys::Uint8Array::from(&bytes[..]))
    }

    /// Generate package-lock.json by resolving dependencies.
    #[wasm_bindgen]
    pub async fn deps(
        registry: Option<String>,
        concurrency: Option<usize>,
        package_json: Option<String>,
    ) -> Result<String, String> {
        pm::deps(registry.as_deref(), concurrency, package_json.as_deref())
            .await
            .map_err(|e| format!("{:#?}", e))
    }

    /// Install dependencies from `package-lock.json` into immutable `.pack` archives.
    #[wasm_bindgen]
    pub async fn install(
        package_lock: String,
        max_concurrent_downloads: Option<usize>,
        omit: Option<Vec<String>>,
    ) -> Result<(), JsError> {
        match operations::run_local(pm::install(&package_lock, max_concurrent_downloads, omit))
            .await
        {
            Ok(result) => result.map_err(to_js_error),
            Err(_) => Err(JsError::new("AbortError: install was disposed")),
        }
    }

    #[cfg(feature = "utoopack")]
    #[wasm_bindgen]
    pub async fn build(options: pack::BuildOptions) -> Result<JsValue, JsError> {
        pack::build(options).await
    }

    #[cfg(not(feature = "utoopack"))]
    #[wasm_bindgen]
    pub async fn build(options: JsValue) -> Result<(), JsValue> {
        let _ = options;
        unimplemented!()
    }

    /// Cancel active install/build work and release project-owned state.
    #[wasm_bindgen]
    pub async fn dispose() -> Result<(), JsError> {
        #[cfg(feature = "utoopack")]
        turbopack_node::worker_pool::web_worker::shutdown();
        operations::cancel_all().await;

        #[cfg(feature = "utoopack")]
        {
            let dispose_res = pack::dispose_pack_project().await;
            pack::clear_update_info_subscribers();
            crate::opfs_offload::clear_watch_slots();
            dispose_res.map_err(to_js_error)?;
        }

        OPFS_PROJECT.write().take();
        Ok(())
    }

    /// Subscribe to entrypoints changes with HMR support.
    /// This will watch for file changes and automatically rebuild.
    /// Returns a RootTask that must be held by JS to keep the subscription active.
    #[cfg(feature = "utoopack")]
    #[wasm_bindgen(js_name = entrypointsSubscribe)]
    #[allow(
        clippy::too_many_arguments,
        reason = "Keep the existing positional JS arguments when appending the save callback"
    )]
    pub async fn entrypoints_subscribe(
        config: JsValue,
        callback: js_sys::Function,
        watch_ignored: Option<Vec<String>>,
        persistent_caching: Option<bool>,
        ignore_persistent_cache: Option<bool>,
        persistent_cache_max_raw_bytes: Option<f64>,
        persistent_cache_max_compressed_bytes: Option<f64>,
        on_persistent_cache_save: Option<js_sys::Function>,
    ) -> Result<RootTask, JsError> {
        let config_str = if config.is_undefined() || config.is_null() {
            None
        } else {
            let json_str = js_sys::JSON::stringify(&config)
                .map_err(|e| JsError::new(&format!("invalid config: {e:?}")))?;
            Some(json_str.as_string().unwrap_or_default())
        };
        pack::project_entrypoints_subscribe(
            config_str,
            watch_ignored,
            pack::PersistentCacheOverrides {
                persistent_caching,
                ignore_persistent_cache: ignore_persistent_cache.unwrap_or(false),
                max_raw_bytes: persistent_cache_max_raw_bytes,
                max_compressed_bytes: persistent_cache_max_compressed_bytes,
            },
            callback,
            on_persistent_cache_save,
        )
        .await
    }

    /// Stop the active dev session and release its watch/root tasks without tearing
    /// down the worker runtime.
    #[cfg(feature = "utoopack")]
    #[wasm_bindgen(js_name = stopDev)]
    pub async fn stop_dev() -> Result<(), JsError> {
        pack::stop_dev_project().await.map_err(to_js_error)
    }

    #[cfg(feature = "utoopack")]
    #[wasm_bindgen(js_name = resolveLazyChunk)]
    pub async fn resolve_lazy_chunk(path: &str) -> Result<Option<String>, JsError> {
        pack::resolve_lazy_chunk(path).await.map_err(to_js_error)
    }

    /// Subscribe to HMR events for a specific identifier.
    /// Returns a RootTask that must be held by JS to keep the subscription active.
    #[cfg(feature = "utoopack")]
    #[wasm_bindgen(js_name = hmrEvents)]
    pub async fn hmr_events(
        identifier: String,
        callback: js_sys::Function,
        expected_version: Option<String>,
    ) -> Result<RootTask, JsError> {
        pack::project_hmr_events(identifier, callback, expected_version).await
    }

    /// Subscribe to compilation lifecycle events.
    /// Emits "start" when computation begins, "end" when idle for aggregation_ms.
    /// Returns a subscriber ID that can be passed to `updateInfoUnsubscribe`.
    #[cfg(feature = "utoopack")]
    #[wasm_bindgen(js_name = updateInfoSubscribe)]
    pub fn update_info_subscribe(aggregation_ms: u32, callback: js_sys::Function) -> u32 {
        pack::project_update_info_subscribe(aggregation_ms, callback)
    }

    /// Unsubscribe a previously registered `updateInfoSubscribe` listener by ID.
    #[cfg(feature = "utoopack")]
    #[wasm_bindgen(js_name = updateInfoUnsubscribe)]
    pub fn update_info_unsubscribe(subscriber_id: u32) -> bool {
        pack::project_update_info_unsubscribe(subscriber_id)
    }

    /// Write all entrypoints to disk.
    #[cfg(feature = "utoopack")]
    #[wasm_bindgen(js_name = writeAllToDisk)]
    pub fn write_all_to_disk(callback: js_sys::Function) {
        pack::project_write_all_to_disk(callback)
    }
}
