//! Compare browser module factories across distinct emitted files. A shared
//! file referenced by many routes occupies space only once in the output.
use std::collections::{BTreeMap, BTreeSet};

use anyhow::Result;
use rustc_hash::FxHashMap;
use serde::Serialize;
use turbo_rcstr::RcStr;
use turbo_tasks::{ResolvedVc, TryJoinIterExt, ValueToStringRef};
use turbo_tasks_hash::hash_xxh3_hash64;
use turbopack_core::{
    chunk::{Chunk, ChunkingContext, ModuleId},
    output::{OutputAsset, OutputAssets},
    reference::all_assets_from_entries,
};
use turbopack_ecmascript::chunk::ChunkMinification;

use super::membership::{browser_chunk_content, browser_chunks};

#[derive(Serialize)]
pub(super) struct DuplicateModule {
    module: RcStr,
    id: ModuleId,
    files: BTreeSet<RcStr>,
    entries: BTreeSet<RcStr>,
    size: usize,
    duplicate_bytes: usize,
}

pub(super) async fn duplicate_modules(
    entries: Vec<(RcStr, ResolvedVc<OutputAssets>)>,
) -> Result<Vec<DuplicateModule>> {
    if entries.len() < 2 {
        return Ok(Vec::new());
    }

    // Traverse the same output references as the route analyzer, including
    // lazy files. Inspect each physical output only once, even for large MPAs.
    let mut consumers = FxHashMap::default();
    let outputs = entries
        .iter()
        .map(|(_, assets)| all_assets_from_entries(**assets))
        .try_join()
        .await?;
    for ((name, _), assets) in entries.into_iter().zip(outputs) {
        for &asset in assets.iter() {
            consumers
                .entry(asset)
                .or_insert_with(Vec::new)
                .push(name.clone());
        }
    }

    let mut files = BTreeMap::new();
    let mut factories = BTreeMap::new();
    for (asset, names) in consumers {
        let chunks = browser_chunks(asset).await?;
        if chunks.is_empty() {
            continue;
        }
        let filename = asset.path().await?.to_string_ref().await?;
        files
            .entry(filename.clone())
            .or_insert_with(BTreeSet::new)
            .extend(names);
        for chunk in chunks {
            // Reuse the emitter's factory cache. Whole-chunk minification and
            // wrapper overhead are excluded from these size estimates.
            let context = chunk.chunk().chunking_context();
            let minification = ChunkMinification::for_chunking_context(context).await?;
            let source_maps = context.emitted_source_map_type().await?.is_some();
            let content = browser_chunk_content(chunk).await?.await?;
            let items = content
                .chunk_item_code_module_ids_and_paths(
                    minification.per_item().map(|options| *options),
                    source_maps,
                )
                .await?;
            for item in items {
                let code = item.code.source_code();
                let key = (
                    item.path,
                    item.id,
                    code.len(),
                    hash_xxh3_hash64(code.content_hash()),
                );
                factories
                    .entry(key)
                    .or_insert_with(BTreeSet::new)
                    .insert(filename.clone());
            }
        }
    }

    let mut duplicates = Vec::new();
    for ((module, id, size, _), outputs) in factories {
        if outputs.len() < 2 {
            continue;
        }
        let entries = outputs
            .iter()
            .flat_map(|file| files[file].iter().cloned())
            .collect::<BTreeSet<_>>();
        if entries.len() < 2 {
            continue;
        }
        duplicates.push(DuplicateModule {
            module,
            id,
            size,
            duplicate_bytes: size.saturating_mul(outputs.len() - 1),
            files: outputs,
            entries,
        });
    }
    duplicates.sort_by_key(|item| std::cmp::Reverse(item.duplicate_bytes));
    Ok(duplicates)
}
