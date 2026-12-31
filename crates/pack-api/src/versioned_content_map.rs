use std::{fmt::Debug, mem::take, ops::Deref};

use anyhow::{Result, bail};
use bincode::{Decode, Encode};
use pack_core::emit_assets;
use parking_lot::{Mutex, MutexGuard};
use rustc_hash::{FxHashMap, FxHashSet};
use turbo_rcstr::RcStr;
use turbo_tasks::{
    FxIndexSet, GcRoot, Invalidator, NonLocalValue, OperationValue, OperationVc, ResolvedVc,
    TraitRef, TryFlatJoinIterExt, TryJoinIterExt, Vc, debug::ValueDebugFormat, get_invalidator,
    turbo_tasks,
};
use turbo_tasks_fs::{FileContent, FileSystemPath};
use turbopack_browser::ecmascript::EcmascriptDevChunkList;
use turbopack_core::{
    asset::Asset,
    output::{ExpandedOutputAssets, OptionOutputAsset, OutputAsset},
    source_map::{GenerateSourceMap, SourceMapType},
    version::{OptionVersionedContent, Version, VersionedContent},
};

#[turbo_tasks::task_input]
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Hash, OperationValue, Encode, Decode)]
pub struct DevAssetOptions {
    pub lazy_dynamic_imports: bool,
    pub remember_chunk_lists: bool,
}

#[turbo_tasks::value]
struct MapEntry {
    assets_operation: OperationVc<ExpandedOutputAssets>,
    /// Precomputed map for quick access to output asset by filepath
    path_to_asset: FxHashMap<FileSystemPath, ResolvedVc<Box<dyn OutputAsset>>>,
}

// HACK: This is technically incorrect because `path_to_asset` contains `ResolvedVc`...
unsafe impl OperationValue for MapEntry {}

#[turbo_tasks::value(transparent, operation)]
struct OptionMapEntry(Option<MapEntry>);

#[derive(Clone, PartialEq, Eq, ValueDebugFormat, Debug, NonLocalValue)]
pub struct PathToOutputOperation(
    /// We need to use an operation for outputs as it's stored for later usage and we want to
    /// reconnect this operation when it's received from the map again.
    ///
    /// It may not be 100% correct for the key (`FileSystemPath`) to contain a `ResolvedVc` here,
    /// but it's impractical to make it an `OperationVc`/`OperationValue`, and it's unlikely to
    /// change/break?
    FxHashMap<FileSystemPath, ExpandedOutputAssetsOperationSet>,
);

/// The operations that produce the assets at one path, pinned against GC while retained in `State`.
#[derive(Clone, Default, PartialEq, Eq, ValueDebugFormat, Debug, NonLocalValue)]
struct ExpandedOutputAssetsOperationSet(FxIndexSet<GcRoot<ExpandedOutputAssets>>);

// HACK: This is technically incorrect because the map's key contains a `ResolvedVc`...
unsafe impl OperationValue for PathToOutputOperation {}

/// The pinned assets operation and the compute entry derived from it.
#[derive(Clone, PartialEq, Eq, ValueDebugFormat, Debug, NonLocalValue, OperationValue)]
struct ComputeEntry {
    assets_operation: GcRoot<ExpandedOutputAssets>,
    compute_entry: GcRoot<OptionMapEntry>,
}

// A precomputed map for quick access to output asset by filepath
type OutputOperationToComputeEntry = FxHashMap<OperationVc<ExpandedOutputAssets>, ComputeEntry>;

type ChunkListVersions = FxHashMap<RcStr, Vec<(RcStr, TraitRef<Box<dyn Version>>)>>;

#[derive(Default, NonLocalValue)]
struct ChunkListHistory {
    // A config change can disable history even for operations already in flight.
    disabled: bool,
    versions: ChunkListVersions,
}

impl ChunkListHistory {
    fn set_enabled(&mut self, enabled: bool) -> Option<ChunkListVersions> {
        self.disabled = !enabled;
        self.disabled.then(|| std::mem::take(&mut self.versions))
    }
}

fn remember_version<T>(recent: &mut Vec<(RcStr, T)>, id: RcStr, version: T) {
    const MAX_VERSIONS: usize = 4;
    if recent.last().is_some_and(|(previous, _)| previous == &id) {
        return;
    }
    // A reverted edit should refresh the old version without using a second slot.
    recent.retain(|(previous, _)| previous != &id);
    if recent.len() == MAX_VERSIONS {
        recent.remove(0);
    }
    recent.push((id, version));
}

struct SessionStateInner<T> {
    value: T,
    invalidators: FxHashSet<Invalidator>,
}

/// Session-only mutable state for `serialization = "skip"` values.
///
/// Unlike [`turbo_tasks::State`], this intentionally does not capture or trigger a
/// `SerializationInvalidator`. `VersionedContentMap::new()` runs inside
/// `ProjectContainer::new_operation`, so using `turbo_tasks::State` marks the host
/// `ProjectContainer` task dirty for serialization on every `dev()` reload even
/// though `VersionedContentMap` itself is never persisted.
struct SessionState<T> {
    inner: Mutex<SessionStateInner<T>>,
}

struct SessionStateRef<'a, T> {
    inner: MutexGuard<'a, SessionStateInner<T>>,
}

impl<T> Deref for SessionStateRef<'_, T> {
    type Target = T;

    fn deref(&self) -> &Self::Target {
        &self.inner.value
    }
}

impl<T: Debug> Debug for SessionState<T> {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("SessionState")
            .field("value", &self.inner.lock().value)
            .finish()
    }
}

impl<T> PartialEq for SessionState<T> {
    fn eq(&self, _other: &Self) -> bool {
        false
    }
}

impl<T> Eq for SessionState<T> {}

// Matches `turbo_tasks::State<T>`: interior mutability holds only `NonLocalValue` data.
unsafe impl<T: NonLocalValue> NonLocalValue for SessionState<T> {}

impl<T> SessionState<T> {
    fn new(value: T) -> Self {
        Self {
            inner: Mutex::new(SessionStateInner {
                value,
                invalidators: FxHashSet::default(),
            }),
        }
    }

    fn get(&self) -> SessionStateRef<'_, T> {
        let invalidator = get_invalidator();
        let mut inner = self.inner.lock();
        if let Some(invalidator) = invalidator {
            inner.invalidators.insert(invalidator);
        }
        SessionStateRef { inner }
    }

    fn update_conditionally(&self, update: impl FnOnce(&mut T) -> bool) {
        let invalidators = {
            let mut inner = self.inner.lock();
            if !update(&mut inner.value) {
                return;
            }
            take(&mut inner.invalidators)
        };
        // Drop the mutex guard before invalidating tasks to avoid lock-order inversion
        // with backend task-storage shard locks.
        if !invalidators.is_empty() {
            Invalidator::invalidate_all(invalidators, &*turbo_tasks());
        }
    }
}

// Changing CSS grouping on restart can replace paths tracked by the previous
// HMR session. Rebuild the map and its invalidators from cached asset operations,
// and keep active operations pinned against `turbopackGc` while retained in memory.
// Each task reading or writing either SessionState must therefore be session-dependent.
#[turbo_tasks::value(serialization = "skip", evict = "never", eq = "manual", cell = "new")]
pub struct VersionedContentMap {
    // TODO: turn into a bi-directional multimap, OutputAssets -> FxIndexSet<FileSystemPath>
    map_path_to_op: SessionState<PathToOutputOperation>,
    map_op_to_compute_entry: SessionState<OutputOperationToComputeEntry>,
    // Lazy imports can repartition an already served list before its WebSocket
    // subscription arrives. Retain immutable versions for that short window.
    // This cache is only consulted at subscription time. It must neither
    // invalidate active subscriptions nor require a task context to restore.
    #[turbo_tasks(debug_ignore)]
    chunk_list_history: Mutex<ChunkListHistory>,
}

impl VersionedContentMap {
    // NOTE(alexkirsz) This must not be a `#[turbo_tasks::function]` because it
    // should be a singleton for each project.
    pub fn new() -> ResolvedVc<Self> {
        VersionedContentMap {
            map_path_to_op: SessionState::new(PathToOutputOperation(FxHashMap::default())),
            map_op_to_compute_entry: SessionState::new(FxHashMap::default()),
            chunk_list_history: Mutex::default(),
        }
        .resolved_cell()
    }

    pub fn set_chunk_list_history_enabled(&self, enabled: bool) {
        // Release potentially large version objects after dropping the lock.
        let retired = self.chunk_list_history.lock().set_enabled(enabled);
        drop(retired);
    }

    pub fn chunk_list_version(&self, path: &str, id: &str) -> Option<TraitRef<Box<dyn Version>>> {
        self.chunk_list_history
            .lock()
            .versions
            .get(path)?
            .iter()
            .find(|(version_id, _)| version_id.as_str() == id)
            .map(|(_, version)| version.clone())
    }
}

#[turbo_tasks::value_impl]
impl VersionedContentMap {
    /// Inserts output assets into the map and returns a completion that when
    /// awaited will emit the assets that were inserted.
    #[turbo_tasks::function(session_dependent)]
    pub async fn insert_output_assets(
        self: ResolvedVc<Self>,
        // Output assets to emit
        assets_operation: OperationVc<ExpandedOutputAssets>,
        node_root: FileSystemPath,
        client_relative_path: FileSystemPath,
        client_output_path: FileSystemPath,
        options: DevAssetOptions,
    ) -> Result<()> {
        let this = self.await?;
        let compute_entry = compute_entry_operation(
            self,
            assets_operation,
            node_root,
            client_relative_path,
            client_output_path,
            options,
        );
        this.map_op_to_compute_entry.update_conditionally(|map| {
            if let Some(existing) = map.get(&assets_operation)
                && *existing.compute_entry == compute_entry
            {
                return false;
            }

            let tt = turbo_tasks();
            map.insert(
                assets_operation,
                ComputeEntry {
                    assets_operation: GcRoot::pin(tt.clone(), assets_operation),
                    compute_entry: GcRoot::pin(tt, compute_entry),
                },
            );
            true
        });
        Ok(())
    }

    /// Creates a [`MapEntry`] (a pre-computed map for optimized lookup) for an output assets
    /// operation. When assets change, map_path_to_op is updated.
    #[turbo_tasks::function(session_dependent)]
    async fn compute_entry(
        &self,
        assets_operation: OperationVc<ExpandedOutputAssets>,
        node_root: FileSystemPath,
        client_relative_path: FileSystemPath,
        client_output_path: FileSystemPath,
        options: DevAssetOptions,
    ) -> Result<Vc<OptionMapEntry>> {
        let entries = get_entries(assets_operation)
            .read_strongly_consistent()
            .await
            // Any error should result in an empty list, which removes all assets from the map
            .ok();

        let versions = if options.remember_chunk_lists {
            entries
                .iter()
                .flatten()
                .filter_map(|(path, asset)| {
                    let list = ResolvedVc::try_downcast_type::<EcmascriptDevChunkList>(*asset)?;
                    let path = RcStr::from(client_relative_path.get_path_to(path)?);
                    Some(async move {
                        let version = list.versioned_content().version();
                        Ok((
                            path,
                            version.id().owned().await?,
                            version.into_trait_ref().await?,
                        ))
                    })
                })
                .try_join()
                .await?
        } else {
            Vec::new()
        };

        let path_to_asset = entries
            .iter()
            .flatten()
            .cloned()
            .collect::<FxHashMap<_, _>>();
        self.map_path_to_op.update_conditionally(|map| {
            let mut changed = false;
            let mut stale_assets = Vec::new();
            let tt = turbo_tasks();
            map.0.retain(|path, owners| {
                if path_to_asset.contains_key(path) || !owners.0.swap_remove(&assets_operation) {
                    return true;
                }
                changed = true;
                if !owners.0.is_empty() {
                    return true;
                }
                if options.remember_chunk_lists {
                    stale_assets.push(path.clone());
                }
                false
            });
            for path in path_to_asset.keys() {
                let set = &mut map.0.entry(path.clone()).or_default().0;
                if !set.contains(&assets_operation) {
                    set.insert(GcRoot::pin(tt.clone(), assets_operation));
                    changed = true;
                }
            }

            // Serialize version registration and eviction with ownership changes.
            // Another operation can publish the same path while this one drops it.
            if options.remember_chunk_lists {
                let mut history = self.chunk_list_history.lock();
                if !history.disabled {
                    for (path, id, version) in versions {
                        remember_version(history.versions.entry(path).or_default(), id, version);
                    }
                    for path in stale_assets {
                        if let Some(key) = client_relative_path.get_path_to(&path) {
                            history.versions.remove(key);
                        }
                    }
                }
            }
            changed
        });

        // Make sure all written client assets are up-to-date
        emit_assets(
            assets_operation.connect(),
            node_root,
            client_relative_path,
            client_output_path,
            options.lazy_dynamic_imports,
        )
        .as_side_effect()
        .await?;
        Ok(Vc::cell(Some(MapEntry {
            assets_operation,
            path_to_asset,
        })))
    }

    #[turbo_tasks::function]
    pub async fn get(self: Vc<Self>, path: FileSystemPath) -> Result<Vc<OptionVersionedContent>> {
        Ok(Vc::cell(match *self.get_asset(path).await? {
            Some(asset) => Some(asset.versioned_content().to_resolved().await?),
            None => None,
        }))
    }

    #[turbo_tasks::function]
    pub async fn get_source_map(
        self: Vc<Self>,
        path: FileSystemPath,
        section: Option<RcStr>,
    ) -> Result<Vc<FileContent>> {
        let Some(asset) = &*self.get_asset(path.clone()).await? else {
            return Ok(FileContent::NotFound.cell());
        };

        if let Some(generate_source_map) =
            ResolvedVc::try_sidecast::<Box<dyn GenerateSourceMap>>(*asset)
        {
            Ok(if let Some(section) = section {
                generate_source_map.by_section(section, SourceMapType::Full)
            } else {
                generate_source_map.generate_source_map(SourceMapType::Full)
            })
        } else {
            let path = path.to_string();
            bail!("no source map for path {}", path);
        }
    }

    #[turbo_tasks::function]
    pub async fn get_asset(self: Vc<Self>, path: FileSystemPath) -> Result<Vc<OptionOutputAsset>> {
        let result = self.raw_get(path.clone()).await?;
        if let Some(MapEntry {
            assets_operation: _,
            path_to_asset,
        }) = &*result
            && let Some(&asset) = path_to_asset.get(&path)
        {
            return Ok(Vc::cell(Some(asset)));
        }

        Ok(Vc::cell(None))
    }

    #[turbo_tasks::function(session_dependent)]
    pub async fn keys_in_path(&self, root: FileSystemPath) -> Result<Vc<Vec<RcStr>>> {
        let keys = {
            let map = &self.map_path_to_op.get().0;
            map.keys().cloned().collect::<Vec<_>>()
        };
        let keys = keys
            .into_iter()
            .map(|path| {
                let root = root.clone();
                async move { Ok(root.get_path_to(&path).map(RcStr::from)) }
            })
            .try_flat_join()
            .await?;
        Ok(Vc::cell(keys))
    }

    #[turbo_tasks::function(session_dependent)]
    fn raw_get(&self, path: FileSystemPath) -> Vc<OptionMapEntry> {
        let assets = {
            let map = &self.map_path_to_op.get().0;
            map.get(&path).and_then(|m| m.0.first().map(|pin| **pin))
        };
        let Some(assets) = assets else {
            return Vc::cell(None);
        };
        // Need to reconnect the operation to the map
        let _ = assets.connect();

        let compute_entry = {
            let map = self.map_op_to_compute_entry.get();
            map.get(&assets).map(|entry| *entry.compute_entry)
        };
        let Some(compute_entry) = compute_entry else {
            return Vc::cell(None);
        };
        compute_entry.connect()
    }
}

type GetEntriesResultT = Vec<(FileSystemPath, ResolvedVc<Box<dyn OutputAsset>>)>;

#[turbo_tasks::value(transparent)]
struct GetEntriesResult(GetEntriesResultT);

#[turbo_tasks::function(operation, root)]
async fn get_entries(assets: OperationVc<ExpandedOutputAssets>) -> Result<Vc<GetEntriesResult>> {
    let assets_ref = assets.connect().await?;
    let entries = assets_ref
        .iter()
        .map(|&asset| async move {
            let path = asset.path().owned().await?;
            Ok((path, asset))
        })
        .try_join()
        .await?;
    Ok(Vc::cell(entries))
}

#[turbo_tasks::function(operation, root)]
fn compute_entry_operation(
    map: ResolvedVc<VersionedContentMap>,
    assets_operation: OperationVc<ExpandedOutputAssets>,
    node_root: FileSystemPath,
    client_relative_path: FileSystemPath,
    client_output_path: FileSystemPath,
    options: DevAssetOptions,
) -> Vc<OptionMapEntry> {
    map.compute_entry(
        assets_operation,
        node_root,
        client_relative_path,
        client_output_path,
        options,
    )
}

#[cfg(test)]
mod tests {
    use super::{ChunkListHistory, remember_version};

    #[test]
    fn disabling_history_releases_old_paths_and_reenabling_starts_empty() {
        let mut history = ChunkListHistory::default();
        history.versions.entry("list.js".into()).or_default();
        assert!(history.set_enabled(true).is_none());
        assert_eq!(history.set_enabled(false).unwrap().len(), 1);
        assert!(history.disabled);
        assert!(history.versions.is_empty());
        assert!(history.set_enabled(true).is_none());
        assert!(!history.disabled);
        assert!(history.versions.is_empty());
    }

    #[test]
    fn chunk_list_history_keeps_the_four_most_recent_distinct_versions() {
        let mut recent = Vec::new();
        for id in ["a", "b", "a", "c", "d", "e", "e"] {
            remember_version(&mut recent, id.into(), id);
        }
        assert_eq!(
            recent.iter().map(|(_, value)| *value).collect::<Vec<_>>(),
            ["a", "c", "d", "e"]
        );
    }
}
