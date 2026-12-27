use anyhow::Result;
use bincode::{Decode, Encode};
use turbo_rcstr::RcStr;
use turbo_tasks::Vc;
use turbo_tasks_fs::FileSystemPath;
use turbopack_core::{
    chunk::{
        ChunkingContext, SourceMapSourceType, UnusedReferences, chunk_id_strategy::ModuleIdStrategy,
    },
    environment::Environment,
    module_graph::binding_usage_info::OptionBindingUsageInfo,
};

use crate::{
    config::{Config, OptionCompressOptions, Platform},
    mode::Mode,
    util::minify_emit_options,
};

use super::LibraryChunkingContext;

#[turbo_tasks::task_input(contains_unresolved_vcs)]
#[derive(Clone, Debug, PartialEq, Eq, Hash, Encode, Decode)]
pub struct LibraryChunkingContextOptions {
    pub name: Vc<Option<RcStr>>,
    pub preserve_entry_name: bool,
    pub shared_chunks: bool,
    pub filename_override: Option<RcStr>,
    pub chunk_filename_override: Option<RcStr>,
    pub mode: Vc<Mode>,
    pub root_path: FileSystemPath,
    pub output_root: FileSystemPath,
    pub output_root_to_root_path: RcStr,
    /// The target environment, independent of the library chunk-loading strategy.
    pub environment: Vc<Environment>,
    pub module_id_strategy: Vc<ModuleIdStrategy>,
    pub no_mangling: Vc<bool>,
    pub compress: Vc<OptionCompressOptions>,
    pub runtime_root: Vc<Option<RcStr>>,
    pub runtime_export: Vc<Vec<RcStr>>,
    pub config: Vc<Config>,
    pub export_usage: Vc<OptionBindingUsageInfo>,
    pub unused_references: Vc<UnusedReferences>,
    /// The target platform (Web or Node). Used to select the correct runtime
    /// backend for the library output (DOM-based vs Node.js-compatible).
    pub platform: Vc<Platform>,
}

#[turbo_tasks::function]
pub async fn get_library_chunking_context(
    options: LibraryChunkingContextOptions,
) -> Result<Vc<Box<dyn ChunkingContext>>> {
    let LibraryChunkingContextOptions {
        name,
        preserve_entry_name,
        shared_chunks,
        filename_override,
        chunk_filename_override,
        mode,
        root_path,
        output_root,
        output_root_to_root_path,
        environment,
        module_id_strategy,
        no_mangling,
        compress,
        runtime_root,
        runtime_export,
        config,
        export_usage,
        unused_references,
        platform,
    } = options;
    let minify = config.minify(mode);
    let concatenate_modules = config.concatenate_modules(mode);
    let nested_async_chunking = config.nested_async_chunking(mode);
    let public_path = config.computed_public_path().owned().await?;
    let platform = platform.await?;
    let mode = mode.await?;

    let runtime_type = {
        #[cfg(feature = "test")]
        {
            use turbopack_ecmascript_runtime::RuntimeType;
            match config.runtime_type_str().await?.as_deref() {
                Some(rt) if rt.eq_ignore_ascii_case("Development") => RuntimeType::Development,
                Some(rt) if rt.eq_ignore_ascii_case("Production") => RuntimeType::Production,
                _ => RuntimeType::Dummy,
            }
        }
        #[cfg(not(feature = "test"))]
        {
            mode.runtime_type()
        }
    };

    let output = config.output().await?;
    let mut builder = LibraryChunkingContext::builder(
        root_path,
        output_root,
        output_root_to_root_path,
        environment.to_resolved().await?,
        runtime_type,
        (*runtime_root.await?).clone(),
        (*runtime_export.await?).clone(),
    )
    .emit_options(
        minify_emit_options(
            mode.is_production() && *minify.await?,
            // Library chunks are sized before their assembled output is minified.
            true,
            no_mangling,
            compress,
        )
        .await?,
    )
    .extract_comments(*config.extract_comments().await?)
    .emitted_source_map_type(*config.emitted_source_map_type().await?)
    .source_map_generation_options(*config.source_map_generation_options().await?)
    .asset_base_path(Some(public_path))
    .module_id_strategy(module_id_strategy.to_resolved().await?)
    .export_usage(*export_usage.await?)
    .unused_references(unused_references.to_resolved().await?)
    .nested_async_availability(*nested_async_chunking.await?)
    .preserve_entry_name(preserve_entry_name)
    .shared_chunks(shared_chunks)
    .is_node_platform(matches!(&*platform, Platform::Node));

    if let Some(name) = (*name.await?).clone() {
        builder = builder.name(name);
    }

    if let Some(filename) = filename_override.as_ref().or(output.filename.as_ref()) {
        builder = builder.filename(filename.clone());
    }

    if let Some(chunk_filename) = chunk_filename_override
        .as_ref()
        .or(output.chunk_filename.as_ref())
    {
        builder = builder.chunk_filename(chunk_filename.clone());
    } else if shared_chunks {
        builder = builder.chunk_filename("[name].[contenthash:8].js".into());
    }

    if let Some(css_filename) = &output.css_filename {
        builder = builder.css_filename(css_filename.clone());
    }

    if mode.is_production() {
        builder = builder.style_groups_algorithm(config.css_chunking_algorithm().owned().await?);
    }

    if let Some(asset_module_filename) = &output.asset_module_filename {
        builder = builder.asset_module_filename(asset_module_filename.clone());
    }

    if mode.is_development() {
        if !cfg!(all(target_family = "wasm", target_os = "unknown")) {
            builder = builder.source_map_source_type(SourceMapSourceType::AbsoluteFileUri);
        }
    } else {
        builder = builder
            .source_map_source_type(SourceMapSourceType::RelativeUri)
            .module_merging(*concatenate_modules.await?)
    }

    Ok(Vc::upcast(builder.build()))
}
