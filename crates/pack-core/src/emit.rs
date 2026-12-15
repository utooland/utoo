use anyhow::Result;
use tracing::Instrument;
use turbo_tasks::{TryFlatJoinIterExt, ValueToString, Vc};
use turbo_tasks_fs::{FileContent, FileSystemPath, rebase};
use turbopack_core::{
    asset::{Asset, AssetContent},
    output::{ExpandedOutputAssets, OutputAsset},
};

/// Emits all assets transitively reachable from the given chunks, that are
/// inside the node root or the client root.
///
/// Assets inside the given client root are rebased to the given client output
/// path.
#[turbo_tasks::function]
pub async fn emit_assets(
    assets: Vc<ExpandedOutputAssets>,
    node_root: FileSystemPath,
    client_relative_path: FileSystemPath,
    client_output_path: FileSystemPath,
) -> Result<()> {
    emit_assets_with_options(
        assets,
        node_root,
        client_relative_path,
        client_output_path,
        false,
    )
    .as_side_effect()
    .await?;
    Ok(())
}

#[turbo_tasks::function]
pub async fn emit_assets_with_options(
    assets: Vc<ExpandedOutputAssets>,
    node_root: FileSystemPath,
    client_relative_path: FileSystemPath,
    client_output_path: FileSystemPath,
    lazy_dynamic_imports: bool,
) -> Result<()> {
    let _: Vec<Vc<()>> = assets
        .await?
        .iter()
        .copied()
        .map(|asset| {
            let node_root = node_root.clone();
            let client_relative_path = client_relative_path.clone();
            let client_output_path = client_output_path.clone();

            async move {
                let path = asset.path();
                let span = tracing::trace_span!("emit asset", name = %path.to_string().await?);
                async move {
                    let path = path.await?;
                    // Concurrent lazy imports can rewrite a manifest or HMR list while the
                    // browser is reading it. Keep the old file intact until its replacement is ready.
                    let atomic = lazy_dynamic_imports
                        && matches!(
                            path.extension(),
                            Some("js" | "mjs" | "cjs" | "css" | "html" | "xhtml")
                        );
                    Ok(if path.is_inside_ref(&node_root) {
                        Some(emit(*asset, atomic))
                    } else if path.is_inside_ref(&client_relative_path) {
                        // Client assets are emitted to the client output path, which is prefixed
                        // with _next. We need to rebase them to remove that
                        // prefix.
                        Some(emit_rebase(
                            *asset,
                            client_relative_path,
                            client_output_path,
                            atomic,
                        ))
                    } else {
                        None
                    })
                }
                .instrument(span)
                .await
            }
        })
        .try_flat_join()
        .await?;
    Ok(())
}

#[turbo_tasks::function]
async fn emit(asset: Vc<Box<dyn OutputAsset>>, atomic: bool) -> Result<()> {
    write_output(asset.content(), asset.path().owned().await?, atomic).await
}

#[turbo_tasks::function]
async fn emit_rebase(
    asset: Vc<Box<dyn OutputAsset>>,
    from: FileSystemPath,
    to: FileSystemPath,
    atomic: bool,
) -> Result<()> {
    let path = rebase(asset.path().owned().await?, from, to);
    write_output(asset.content(), path.owned().await?, atomic).await
}

async fn write_output(content: Vc<AssetContent>, path: FileSystemPath, atomic: bool) -> Result<()> {
    if atomic
        && let AssetContent::File(file) = &*content.await?
        && let FileContent::Content(file) = &*file.await?
    {
        path.write(FileContent::Content(file.clone().with_atomic_write()).cell())
            .as_side_effect()
            .await?;
    } else {
        content.write(path).as_side_effect().await?;
    }
    Ok(())
}
