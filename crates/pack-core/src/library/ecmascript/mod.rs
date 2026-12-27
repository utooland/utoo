pub(crate) mod chunk;
mod import_keys;
mod runtime_helpers;
mod target;

pub use chunk::{EcmascriptLibraryChunk, EcmascriptLibraryEvaluateChunk};

/// Only used when all runtime consumers are in the same production library.
pub(crate) struct StandaloneOptimizations {
    pub share_import_keys: bool,
}
