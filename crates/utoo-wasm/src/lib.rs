#[cfg(all(
    feature = "persistent-cache-codec",
    any(all(target_family = "wasm", target_os = "unknown"), test)
))]
#[cfg_attr(
    not(all(target_family = "wasm", target_os = "unknown")),
    allow(dead_code)
)]
pub(crate) mod persistent_cache_codec;
#[cfg(any(all(target_family = "wasm", target_os = "unknown"), test))]
#[cfg_attr(
    not(all(target_family = "wasm", target_os = "unknown")),
    allow(dead_code)
)]
pub(crate) mod virtual_root;

#[cfg(all(target_family = "wasm", target_os = "unknown"))]
mod wasm_entry {
    extern crate console_error_panic_hook;

    use std::panic;

    use std::sync::Once;
    use tracing_subscriber::{
        fmt::{
            self,
            format::{FmtSpan, Pretty},
        },
        layer::SubscriberExt,
        registry,
        util::SubscriberInitExt,
        EnvFilter, Layer,
    };

    use tracing_web::{performance_layer, MakeWebConsoleWriter};
    use wasm_bindgen::prelude::wasm_bindgen;

    static TRACING_INIT: Once = Once::new();

    #[global_allocator]
    static ALLOC: turbo_tasks_malloc::TurboMalloc = turbo_tasks_malloc::TurboMalloc;

    #[wasm_bindgen(start)]
    fn init_pack() {
        panic::set_hook(Box::new(|info| {
            console_error_panic_hook::hook(info);
            #[cfg(feature = "utoopack")]
            turbo_tasks::panic_hooks::handle_panic(info);
        }));

        #[cfg(feature = "utoopack")]
        {
            unsafe {
                crate::pack::__wasm_call_ctors();
            }
            wasm_bindgen_futures::spawn_local(turbo_tasks_fs::wasm_fs_offload::server_with_watcher(
                crate::opfs_offload::OpfsOffload,
                crate::opfs_offload::OpfsOffload,
            ))
        }
    }

    #[wasm_bindgen(js_name = "initLogFilter")]
    pub fn init_log_filter(mut filter: String) {
        const DEFAULT_LOG_FILTER: &str = "utoo_wasm=info,pack_api=info,pack_core=info";

        if filter.is_empty() {
            filter.push_str(DEFAULT_LOG_FILTER)
        }
        TRACING_INIT.call_once(|| {
            let filter_str = filter.clone();
            let fmt_layer = fmt::layer()
                .without_time()
                .with_span_events(fmt::format::FmtSpan::NONE)
                // .with_span_events(fmt::format::FmtSpan::CLOSE)
                .with_writer(MakeWebConsoleWriter::new())
                .with_filter(EnvFilter::new(filter));

            registry().with(fmt_layer).init();
        });
    }
}

#[cfg(all(target_family = "wasm", target_os = "unknown"))]
pub use wasm_entry::init_log_filter;

#[cfg(all(target_family = "wasm", target_os = "unknown", feature = "utoopack"))]
pub(crate) mod pack;
#[cfg(all(
    feature = "persistent-cache-codec",
    any(all(target_family = "wasm", target_os = "unknown"), test)
))]
#[cfg_attr(
    not(all(target_family = "wasm", target_os = "unknown")),
    allow(dead_code)
)]
pub(crate) mod persistent_cache;
#[cfg(all(target_family = "wasm", target_os = "unknown", feature = "utoopack"))]
pub(crate) mod persistent_cache_dev;

#[cfg(all(target_family = "wasm", target_os = "unknown"))]
mod deps;
#[cfg(all(target_family = "wasm", target_os = "unknown"))]
pub(crate) mod errors;
#[cfg(all(target_family = "wasm", target_os = "unknown"))]
mod fs;
#[cfg(all(target_family = "wasm", target_os = "unknown"))]
mod operations;
#[cfg(all(target_family = "wasm", target_os = "unknown", feature = "utoopack"))]
mod opfs_offload;
#[cfg(all(target_family = "wasm", target_os = "unknown"))]
mod pm;
#[cfg(all(target_family = "wasm", target_os = "unknown"))]
mod project;
#[cfg(all(target_family = "wasm", target_os = "unknown"))]
mod wasm_shim;

#[cfg(all(target_family = "wasm", target_os = "unknown"))]
pub use fs::{DirEntry, DirEntryType, Fs, Metadata, OpfsGlob};
#[cfg(all(target_family = "wasm", target_os = "unknown"))]
pub(crate) mod tokio_runtime;
#[cfg(all(target_family = "wasm", target_os = "unknown"))]
pub use project::Project;
#[cfg(all(target_family = "wasm", target_os = "unknown"))]
pub use wasm_shim::{get_wasm_memory, get_wasm_module};
