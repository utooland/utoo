use anyhow::Result;
use rustc_hash::FxHashSet;
use turbo_tasks::{FxIndexSet, ResolvedVc, TryJoinIterExt, Vc};
use turbopack_browser::ecmascript::{EcmascriptBrowserChunk, EcmascriptBrowserEvaluateChunk};
use turbopack_core::output::{
    ExpandOutputAssetsInput, OutputAsset, OutputAssets, OutputAssetsSet, expand_output_assets,
};

use super::AppProject;

/// Analyze the unmodified groups together. A chunk that starts only one page can
/// still be loaded by another page's import() or by a worker.
#[turbo_tasks::function]
async fn exclusive_chunks(app: Vc<AppProject>) -> Result<Vc<OutputAssetsSet>> {
    let context = Vc::upcast(app.app_module_context());
    let runtime_entries = app.app_runtime_entries();
    let groups = app
        .resolved_entrypoints()
        .await?
        .iter()
        .map(|entry| entry.client_chunk_group(context, runtime_entries))
        .try_join()
        .await?;

    let mut initial = Vec::new();
    let mut references = FxIndexSet::default();
    for group in groups {
        for asset in group.assets.await? {
            if ResolvedVc::try_downcast_type::<EcmascriptBrowserEvaluateChunk>(asset).is_some() {
                // A bootstrap always references its initial chunks. These edges
                // are removed when embedding, so they do not imply reuse.
                continue;
            }
            if ResolvedVc::try_downcast_type::<EcmascriptBrowserChunk>(asset).is_some() {
                initial.push(asset);
            }
            references.insert(ExpandOutputAssetsInput::Reference(ResolvedVc::upcast(
                asset,
            )));
        }
        references.extend(
            group
                .references
                .await?
                .into_iter()
                .map(ExpandOutputAssetsInput::Reference),
        );
        references.extend(
            group
                .referenced_assets
                .await?
                .into_iter()
                .map(ExpandOutputAssetsInput::Asset),
        );
    }

    // Distinct chunk instances can emit the same path. Count by output path,
    // including references behind lazy loaders, rather than by task identity.
    let referenced = expand_output_assets(references.into_iter(), true).await?;
    let mut protected = FxHashSet::default();
    let mut candidates = Vec::new();
    let mut seen = FxHashSet::default();
    let paths = initial
        .iter()
        .copied()
        .chain(referenced.into_iter().filter(|asset| {
            ResolvedVc::try_downcast_type::<EcmascriptBrowserChunk>(*asset).is_some()
        }))
        .map(|asset| asset.path())
        .try_join()
        .await?;
    let (initial_paths, referenced_paths) = paths.split_at(initial.len());
    protected.extend(referenced_paths.iter().map(|path| &path.path));
    for (asset, path) in initial.into_iter().zip(initial_paths) {
        if seen.insert(&path.path) {
            candidates.push((asset, &path.path));
        } else {
            protected.insert(&path.path);
        }
    }

    Ok(Vc::cell(
        candidates
            .into_iter()
            .filter_map(|(asset, path)| (!protected.contains(path)).then_some(asset))
            .collect(),
    ))
}

#[turbo_tasks::function]
pub(super) async fn merge_entry_chunks(
    app: Vc<AppProject>,
    assets: Vc<OutputAssets>,
) -> Result<Vc<OutputAssets>> {
    let initial = assets.await?;
    let Some(bootstrap) = initial
        .iter()
        .copied()
        .find_map(ResolvedVc::try_downcast_type::<EcmascriptBrowserEvaluateChunk>)
    else {
        return Ok(assets);
    };
    let exclusive = exclusive_chunks(app).await?;
    let embedded = initial
        .iter()
        .copied()
        .filter(|asset| exclusive.contains(asset))
        .filter_map(ResolvedVc::try_downcast_type::<EcmascriptBrowserChunk>)
        .map(|chunk| *chunk)
        .collect::<Vec<_>>();
    if embedded.is_empty() {
        return Ok(assets);
    }

    let merged = bootstrap
        .with_embedded_chunks(embedded)
        .to_resolved()
        .await?;
    Ok(Vc::cell(
        initial
            .iter()
            .copied()
            .filter(|asset| !exclusive.contains(asset))
            .map(|asset| {
                if asset == ResolvedVc::upcast(bootstrap) {
                    ResolvedVc::upcast(merged)
                } else {
                    asset
                }
            })
            .collect(),
    ))
}
