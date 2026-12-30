use std::{
    collections::HashMap,
    ffi::OsString,
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicBool, AtomicU64, Ordering},
        Arc, LazyLock,
    },
};

use anyhow::Result;
use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use tokio::time::Instant;
use turbo_tasks_backend::{db_invalidation::invalidation_reasons, StartupCacheState};

pub(crate) use crate::persistent_cache_codec::*;
#[cfg(all(target_family = "wasm", target_os = "unknown", feature = "utoopack"))]
use crate::tokio_runtime::runtime;

const CACHE_SUBDIR: &str = ".cache";
const CACHE_NAMESPACE_SUBDIR: &str = "turbopack";
const MANIFEST_FILENAME: &str = "manifest.json";
/// Aligned with Node (`turbo-tasks-backend/src/database/db_invalidation.rs`): placed at the
/// `.cache/turbopack/` namespace root so invalidation survives version switches and partial
/// cleanup interruptions without touching sibling directories under `.cache/`.
pub(crate) const INVALIDATION_MARKER: &str = "__turbo_tasks_invalidated_db";

static STORE_REGISTRY: LazyLock<Mutex<HashMap<PathBuf, std::sync::Weak<PersistentCacheStore>>>> =
    LazyLock::new(Default::default);

struct CacheDirEntry {
    file_name: OsString,
    is_dir: bool,
}

#[derive(Clone)]
enum CacheFs {
    #[cfg(all(target_family = "wasm", target_os = "unknown"))]
    Opfs,
    #[cfg(test)]
    Std {
        fail_remove_dir_all: Arc<AtomicBool>,
    },
}

// Persistent cache DB lives strictly under `.cache/turbopack/`, outside user
// workspace files and `node_modules/` FUSE/pack links.
#[allow(clippy::disallowed_methods)]
impl CacheFs {
    fn platform_default() -> Self {
        #[cfg(all(target_family = "wasm", target_os = "unknown"))]
        {
            Self::Opfs
        }
        #[cfg(all(not(all(target_family = "wasm", target_os = "unknown")), test))]
        {
            Self::Std {
                fail_remove_dir_all: Arc::new(AtomicBool::new(false)),
            }
        }
    }

    async fn read(&self, path: &Path) -> std::io::Result<Vec<u8>> {
        match self {
            #[cfg(all(target_family = "wasm", target_os = "unknown"))]
            Self::Opfs => tokio_fs_ext::read(path).await,
            #[cfg(test)]
            Self::Std { .. } => std::fs::read(path),
        }
    }

    async fn write(&self, path: &Path, bytes: &[u8]) -> std::io::Result<()> {
        match self {
            #[cfg(all(target_family = "wasm", target_os = "unknown"))]
            Self::Opfs => tokio_fs_ext::write(path, bytes).await,
            #[cfg(test)]
            Self::Std { .. } => std::fs::write(path, bytes),
        }
    }

    async fn create_dir_all(&self, path: &Path) -> std::io::Result<()> {
        match self {
            #[cfg(all(target_family = "wasm", target_os = "unknown"))]
            Self::Opfs => tokio_fs_ext::create_dir_all(path).await,
            #[cfg(test)]
            Self::Std { .. } => std::fs::create_dir_all(path),
        }
    }

    async fn remove_file(&self, path: &Path) -> std::io::Result<()> {
        match self {
            #[cfg(all(target_family = "wasm", target_os = "unknown"))]
            Self::Opfs => tokio_fs_ext::remove_file(path).await,
            #[cfg(test)]
            Self::Std { .. } => std::fs::remove_file(path),
        }
    }

    async fn remove_dir_all(&self, path: &Path) -> std::io::Result<()> {
        match self {
            #[cfg(all(target_family = "wasm", target_os = "unknown"))]
            Self::Opfs => tokio_fs_ext::remove_dir_all(path).await,
            #[cfg(test)]
            Self::Std {
                fail_remove_dir_all,
            } => {
                if fail_remove_dir_all.load(Ordering::Acquire) {
                    return Err(std::io::Error::new(
                        std::io::ErrorKind::PermissionDenied,
                        "injected remove_dir_all failure",
                    ));
                }
                std::fs::remove_dir_all(path)
            }
        }
    }

    async fn read_dir(&self, path: &Path) -> std::io::Result<Vec<CacheDirEntry>> {
        match self {
            #[cfg(all(target_family = "wasm", target_os = "unknown"))]
            Self::Opfs => {
                let rd = tokio_fs_ext::read_dir(path).await?;
                let entries = rd.collect::<std::io::Result<Vec<_>>>()?;
                Ok(entries
                    .into_iter()
                    .map(|entry| CacheDirEntry {
                        file_name: entry.file_name(),
                        is_dir: entry.file_type().is_ok_and(|ft| ft.is_dir()),
                    })
                    .collect())
            }
            #[cfg(test)]
            Self::Std { .. } => {
                let mut out = Vec::new();
                for entry in std::fs::read_dir(path)? {
                    let entry = entry?;
                    out.push(CacheDirEntry {
                        file_name: entry.file_name(),
                        is_dir: entry.file_type().is_ok_and(|ft| ft.is_dir()),
                    });
                }
                Ok(out)
            }
        }
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct CacheManifest {
    active_slot: CacheSlot,
    generation: u64,
    #[serde(with = "hex_u64")]
    checksum: u64,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
struct InvalidationMarker {
    #[serde(alias = "reasonCode")]
    reason_code: String,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct SnapshotIdentity {
    pub(crate) slot: CacheSlot,
    pub(crate) generation: u64,
    pub(crate) checksum: u64,
    pub(crate) epoch: u64,
}

enum SnapshotMatch {
    StillCurrent,
    Superseded(Option<CacheManifest>),
    ManifestUnavailable,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct PersistentCacheOpenStats {
    pub(crate) enabled: bool,
    pub(crate) hit: bool,
    pub(crate) state: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) slot: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) generation: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) read_decode_ms: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) hydrate_ms: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) loaded_raw_bytes: Option<usize>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) loaded_compressed_bytes: Option<usize>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) invalidation_reason: Option<String>,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct PersistentCacheSaveStats {
    pub(crate) save_status: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) slot: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) generation: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) snapshot_ms: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) compress_ms: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) write_ms: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) saved_raw_bytes: Option<usize>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) saved_compressed_bytes: Option<usize>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) attempted_raw_bytes: Option<usize>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) attempted_compressed_bytes: Option<usize>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) budget_limit_bytes: Option<usize>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) save_reason: Option<String>,
}

impl PersistentCacheSaveStats {
    pub(crate) fn status_only(status: impl Into<String>) -> Self {
        Self {
            save_status: status.into(),
            ..Default::default()
        }
    }

    pub(crate) fn failed(reason: impl Into<String>) -> Self {
        Self {
            save_status: "failed".into(),
            save_reason: Some(reason.into()),
            ..Default::default()
        }
    }

    pub(crate) fn invalidated(reason: impl Into<String>) -> Self {
        Self {
            save_status: "invalidated".into(),
            save_reason: Some(reason.into()),
            ..Default::default()
        }
    }

    pub(crate) fn budget_exceeded(
        attempted_raw_bytes: Option<usize>,
        attempted_compressed_bytes: Option<usize>,
        budget_limit_bytes: usize,
        save_reason: String,
        snapshot_ms: Option<f64>,
        compress_ms: Option<f64>,
    ) -> Self {
        Self {
            save_status: "budget-exceeded".into(),
            snapshot_ms,
            compress_ms,
            attempted_raw_bytes,
            attempted_compressed_bytes,
            budget_limit_bytes: Some(budget_limit_bytes),
            save_reason: Some(save_reason),
            ..Default::default()
        }
    }
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct PersistentCacheStats {
    pub(crate) enabled: bool,
    pub(crate) hit: bool,
    pub(crate) state: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) slot: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) generation: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) read_decode_ms: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) hydrate_ms: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) compile_ms: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) loaded_raw_bytes: Option<usize>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) loaded_compressed_bytes: Option<usize>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) invalidation_reason: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) save_status: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) snapshot_ms: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) compress_ms: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) write_ms: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) saved_raw_bytes: Option<usize>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) saved_compressed_bytes: Option<usize>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) attempted_raw_bytes: Option<usize>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) attempted_compressed_bytes: Option<usize>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) budget_limit_bytes: Option<usize>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) save_reason: Option<String>,
}

impl PersistentCacheStats {
    pub(crate) fn from_parts(
        open: &PersistentCacheOpenStats,
        compile_ms: Option<f64>,
        save: Option<&PersistentCacheSaveStats>,
    ) -> Self {
        Self {
            enabled: open.enabled,
            hit: open.hit,
            state: open.state.clone(),
            slot: open.slot.clone(),
            generation: open.generation,
            read_decode_ms: open.read_decode_ms,
            hydrate_ms: open.hydrate_ms,
            compile_ms,
            loaded_raw_bytes: open.loaded_raw_bytes,
            loaded_compressed_bytes: open.loaded_compressed_bytes,
            invalidation_reason: open.invalidation_reason.clone(),
            save_status: save.map(|s| s.save_status.clone()),
            snapshot_ms: save.and_then(|s| s.snapshot_ms),
            compress_ms: save.and_then(|s| s.compress_ms),
            write_ms: save.and_then(|s| s.write_ms),
            saved_raw_bytes: save.and_then(|s| s.saved_raw_bytes),
            saved_compressed_bytes: save.and_then(|s| s.saved_compressed_bytes),
            attempted_raw_bytes: save.and_then(|s| s.attempted_raw_bytes),
            attempted_compressed_bytes: save.and_then(|s| s.attempted_compressed_bytes),
            budget_limit_bytes: save.and_then(|s| s.budget_limit_bytes),
            save_reason: save.and_then(|s| s.save_reason.clone()),
        }
    }
}

#[derive(Clone, Debug)]
struct BudgetCircuitRecord {
    limits: PersistentCacheLimits,
    attempted_raw_bytes: Option<usize>,
    attempted_compressed_bytes: Option<usize>,
    budget_limit_bytes: usize,
    save_reason: String,
}

impl BudgetCircuitRecord {
    fn raw_limit_exceeded(limits: PersistentCacheLimits, raw_bytes: usize) -> Self {
        let limit_bytes = limits.max_raw_bytes;
        Self {
            limits,
            attempted_raw_bytes: Some(raw_bytes),
            attempted_compressed_bytes: None,
            budget_limit_bytes: limit_bytes,
            save_reason: CacheEncodeError::RawLimitExceeded {
                raw_bytes,
                limit_bytes,
            }
            .to_string(),
        }
    }

    fn from_encode_error(limits: PersistentCacheLimits, err: &CacheEncodeError) -> Option<Self> {
        match err {
            CacheEncodeError::RawLimitExceeded { raw_bytes, .. } => {
                Some(Self::raw_limit_exceeded(limits, *raw_bytes))
            }
            CacheEncodeError::CompressedLimitExceeded {
                raw_bytes,
                compressed_bytes,
                limit_bytes,
            } => Some(Self {
                limits,
                attempted_raw_bytes: Some(*raw_bytes),
                attempted_compressed_bytes: Some(*compressed_bytes),
                budget_limit_bytes: *limit_bytes,
                save_reason: err.to_string(),
            }),
            CacheEncodeError::Other(_) => None,
        }
    }

    fn matches(&self, limits: PersistentCacheLimits) -> bool {
        limits.max_raw_bytes <= self.limits.max_raw_bytes
            && limits.max_compressed_bytes <= self.limits.max_compressed_bytes
    }

    fn to_save_stats(
        &self,
        snapshot_ms: Option<f64>,
        compress_ms: Option<f64>,
    ) -> PersistentCacheSaveStats {
        PersistentCacheSaveStats::budget_exceeded(
            self.attempted_raw_bytes,
            self.attempted_compressed_bytes,
            self.budget_limit_bytes,
            self.save_reason.clone(),
            snapshot_ms,
            compress_ms,
        )
    }
}

pub(crate) struct LoadedSnapshot {
    pub(crate) slot: CacheSlot,
    pub(crate) generation: u64,
    pub(crate) checksum: u64,
    pub(crate) compressed_len: usize,
    pub(crate) raw: Vec<u8>,
}

impl LoadedSnapshot {
    pub(crate) fn identity(&self, epoch: u64) -> SnapshotIdentity {
        SnapshotIdentity {
            slot: self.slot,
            generation: self.generation,
            checksum: self.checksum,
            epoch,
        }
    }
}

pub(crate) struct PersistentCacheStore {
    fs: CacheFs,
    cache_root: PathBuf,
    version_dir: PathBuf,
    cache_version: String,
    fingerprint: u64,
    /// Serializes all cache reads/writes/cleans for this cache directory inside this runtime.
    save_lock: tokio::sync::Mutex<()>,
    /// Monotonic counter assigning distinct epochs to cold/invalidated sessions.
    epoch_seq: AtomicU64,
    /// Minimum epoch allowed to commit snapshots; raised on actual invalidations or when a newer
    /// cold session succeeds and commits.
    min_valid_epoch: AtomicU64,
    /// Tracks the last committed `(slot, generation, epoch)`.
    active_slot: Mutex<Option<(CacheSlot, u64, u64)>>,
    io_circuit_open: AtomicBool,
    /// Last budget violation that tripped the circuit breaker; retrying with strictly higher
    /// raw/compressed limits is allowed, while equal or tighter limits skip persistence.
    budget_circuit_limits: Mutex<Option<BudgetCircuitRecord>>,
}

impl PersistentCacheStore {
    pub(crate) fn get_or_create(cache_dir: PathBuf) -> Arc<Self> {
        let mut registry = STORE_REGISTRY.lock();
        registry.retain(|_, weak| weak.strong_count() > 0);
        if let Some(existing) = registry.get(&cache_dir).and_then(|weak| weak.upgrade()) {
            return existing;
        }
        let store = Arc::new(Self::new(cache_dir.clone(), CacheFs::platform_default()));
        registry.insert(cache_dir, Arc::downgrade(&store));
        store
    }

    #[cfg(test)]
    fn new_with_std_fs(cache_dir: PathBuf, fail_remove_dir_all: Arc<AtomicBool>) -> Self {
        Self::new(
            cache_dir,
            CacheFs::Std {
                fail_remove_dir_all,
            },
        )
    }

    fn new(cache_dir: PathBuf, fs: CacheFs) -> Self {
        let cache_version = current_cache_version();
        let fingerprint = current_fingerprint(&cache_version);
        let cache_root = cache_dir.join(CACHE_SUBDIR).join(CACHE_NAMESPACE_SUBDIR);
        let version_dir = cache_root.join(&cache_version);
        Self {
            fs,
            cache_root,
            version_dir,
            cache_version,
            fingerprint,
            save_lock: tokio::sync::Mutex::new(()),
            epoch_seq: AtomicU64::new(1),
            min_valid_epoch: AtomicU64::new(1),
            active_slot: Mutex::new(None),
            io_circuit_open: AtomicBool::new(false),
            budget_circuit_limits: Mutex::new(None),
        }
    }

    fn slot_path(&self, slot: CacheSlot) -> PathBuf {
        self.version_dir.join(slot.filename())
    }

    fn manifest_path(&self) -> PathBuf {
        self.version_dir.join(MANIFEST_FILENAME)
    }

    fn invalidation_path(&self) -> PathBuf {
        self.cache_root.join(INVALIDATION_MARKER)
    }

    fn advance_invalidation_epoch(&self) -> u64 {
        let next = self.epoch_seq.fetch_add(1, Ordering::AcqRel) + 1;
        self.min_valid_epoch.fetch_max(next, Ordering::AcqRel);
        next
    }

    async fn cleanup_stale_versions(&self) {
        let entries = match self.fs.read_dir(&self.cache_root).await {
            Ok(entries) => entries,
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => return,
            Err(err) => {
                tracing::warn!(
                    "[persistent-cache] failed to list {}: {err:?}",
                    self.cache_root.display()
                );
                return;
            }
        };
        for entry in entries {
            let name_str = entry.file_name.to_string_lossy();
            if name_str == self.cache_version || name_str == INVALIDATION_MARKER {
                continue;
            }
            let path = self.cache_root.join(&entry.file_name);
            let res = if entry.is_dir {
                self.fs.remove_dir_all(&path).await
            } else {
                self.fs.remove_file(&path).await
            };
            match res {
                Ok(()) => {
                    tracing::info!(
                        "[persistent-cache] removed stale cache version: {}",
                        path.display()
                    );
                }
                Err(err) => {
                    tracing::warn!(
                        "[persistent-cache] failed to remove stale cache entry {}: {err:?}",
                        path.display()
                    );
                }
            }
        }
    }

    /// Removes every entry under `.cache/turbopack/` except `INVALIDATION_MARKER`, matching Node's
    /// `cleanup_db_inner` invariant so an interrupted cleanup resumes on the next startup.
    /// Returns `true` only when the namespace is confirmed empty apart from the marker.
    async fn clear_cache_root_except_marker(&self) -> bool {
        let entries = match self.fs.read_dir(&self.cache_root).await {
            Ok(entries) => entries,
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => return true,
            Err(err) => {
                tracing::warn!(
                    "[persistent-cache] failed to list {}: {err:?}",
                    self.cache_root.display()
                );
                return false;
            }
        };
        let mut all_removed = true;
        for entry in entries {
            if entry.file_name.to_string_lossy() == INVALIDATION_MARKER {
                continue;
            }
            let path = self.cache_root.join(&entry.file_name);
            let res = if entry.is_dir {
                self.fs.remove_dir_all(&path).await
            } else {
                self.fs.remove_file(&path).await
            };
            if let Err(err) = res {
                if err.kind() != std::io::ErrorKind::NotFound {
                    all_removed = false;
                    tracing::warn!(
                        "[persistent-cache] failed to remove {}: {err:?}",
                        path.display()
                    );
                }
            }
        }
        all_removed
    }

    /// Clears all entries under `.cache/turbopack/` first, then removes `INVALIDATION_MARKER`
    /// only after every other entry is confirmed deleted.
    async fn cleanup_invalidated_cache_root(&self) -> bool {
        if !self.clear_cache_root_except_marker().await {
            tracing::warn!(
                "[persistent-cache] retaining invalidation marker because cleanup was incomplete: \
                 {}",
                self.invalidation_path().display()
            );
            return false;
        }
        self.remove_file_quietly(&self.invalidation_path()).await;
        true
    }

    async fn write_invalidation_marker(&self, reason_code: &str) {
        let marker = InvalidationMarker {
            reason_code: reason_code.to_string(),
        };
        let Ok(bytes) = serde_json::to_vec(&marker) else {
            return;
        };
        let _ = self.fs.create_dir_all(&self.cache_root).await;
        if let Err(err) = self.fs.write(&self.invalidation_path(), &bytes).await {
            tracing::warn!(
                "[persistent-cache] failed to write invalidation marker {}: {err:?}",
                self.invalidation_path().display()
            );
        }
    }

    async fn read_invalidation_marker(&self) -> Option<Option<String>> {
        match self.fs.read(&self.invalidation_path()).await {
            Ok(bytes) => {
                let reason = serde_json::from_slice::<InvalidationMarker>(&bytes)
                    .ok()
                    .map(|m| m.reason_code);
                Some(reason)
            }
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => None,
            Err(_) => Some(Some(invalidation_reasons::UNREADABLE.to_string())),
        }
    }

    /// Verifies that `id` is still the active snapshot in both memory and on-disk `manifest.json`.
    /// Callers must hold `self.save_lock`.
    async fn inspect_current_snapshot(&self, id: SnapshotIdentity) -> SnapshotMatch {
        if id.epoch < self.min_valid_epoch.load(Ordering::Acquire) {
            return SnapshotMatch::Superseded(self.read_manifest().await);
        }
        let memory_changed = self.active_slot.lock().is_some_and(|(slot, gen, epoch)| {
            slot != id.slot || gen != id.generation || epoch != id.epoch
        });
        if memory_changed {
            return SnapshotMatch::Superseded(self.read_manifest().await);
        }
        let Some(manifest) = self.read_manifest().await else {
            return SnapshotMatch::ManifestUnavailable;
        };
        if manifest.active_slot == id.slot
            && manifest.generation == id.generation
            && manifest.checksum == id.checksum
        {
            SnapshotMatch::StillCurrent
        } else {
            SnapshotMatch::Superseded(Some(manifest))
        }
    }

    /// Deletes the inactive opposite slot once snapshot hydration has succeeded, provided this
    /// session's snapshot identity is still current in memory and on disk.
    pub(crate) async fn cleanup_inactive_slot(&self, id: SnapshotIdentity) {
        let _guard = self.save_lock.lock().await;
        match self.inspect_current_snapshot(id).await {
            SnapshotMatch::StillCurrent => {
                self.remove_file_quietly(&self.slot_path(id.slot.other()))
                    .await;
            }
            SnapshotMatch::Superseded(_) => {
                tracing::debug!(
                    "[persistent-cache] skipping inactive slot cleanup because snapshot changed \
                     (expected slot={}, gen={}, epoch={})",
                    id.slot.as_str(),
                    id.generation,
                    id.epoch,
                );
            }
            SnapshotMatch::ManifestUnavailable => {
                tracing::debug!(
                    "[persistent-cache] skipping inactive slot cleanup because manifest is missing \
                     or unreadable"
                );
            }
        }
    }

    async fn has_other_slot_file(&self, excluded_slot: CacheSlot) -> bool {
        let other_name = excluded_slot.other().filename();
        self.fs
            .read_dir(&self.version_dir)
            .await
            .is_ok_and(|entries| {
                entries
                    .iter()
                    .any(|entry| !entry.is_dir && entry.file_name.to_string_lossy() == other_name)
            })
    }

    /// Cleans up the cache root when outer snapshot decoding fails after cache read, only if `id`
    /// is still the current snapshot so a late failure handler never wipes a newer committed slot.
    pub(crate) async fn handle_hydrate_failure(&self, id: SnapshotIdentity) -> Option<u64> {
        let _guard = self.save_lock.lock().await;
        match self.inspect_current_snapshot(id).await {
            SnapshotMatch::Superseded(disk_manifest) => {
                if let Some(m) = disk_manifest {
                    let mut active = self.active_slot.lock();
                    let should_sync = active.is_none_or(|(slot, gen, _)| {
                        m.generation > gen || (m.generation == gen && m.active_slot != slot)
                    });
                    if should_sync {
                        *active = Some((m.active_slot, m.generation, id.epoch));
                    }
                }
                tracing::warn!(
                    "[persistent-cache] skipping hydrate failure cleanup because snapshot changed \
                     (failed slot={}, gen={}, epoch={})",
                    id.slot.as_str(),
                    id.generation,
                    id.epoch,
                );
                return None;
            }
            SnapshotMatch::ManifestUnavailable => {
                if self.has_other_slot_file(id.slot).await {
                    // Another slot exists and manifest is unreadable: drop only the confirmed-bad
                    // slot so a newer valid fallback slot can survive for the next startup scan.
                    self.remove_file_quietly(&self.slot_path(id.slot)).await;
                    tracing::warn!(
                        "[persistent-cache] removed unreadable slot {} while preserving sibling \
                         slot because manifest is unavailable",
                        id.slot.as_str()
                    );
                    return None;
                }
            }
            SnapshotMatch::StillCurrent => {}
        }

        self.write_invalidation_marker(invalidation_reasons::UNREADABLE)
            .await;
        self.cleanup_invalidated_cache_root().await;
        *self.active_slot.lock() = None;
        let next_epoch = self.advance_invalidation_epoch();
        tracing::warn!(
            "{}",
            format_invalidation_warning(Some(invalidation_reasons::UNREADABLE))
        );
        Some(next_epoch)
    }

    async fn read_and_decode_slot(
        &self,
        slot: CacheSlot,
        limits: PersistentCacheLimits,
    ) -> Option<Result<LoadedSnapshot>> {
        let path = self.slot_path(slot);
        let compressed = match self.fs.read(&path).await {
            Ok(bytes) => bytes,
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => return None,
            Err(err) => return Some(Err(err.into())),
        };
        let compressed_len = compressed.len();
        Some(
            decode_wasm_cache_blob(&compressed, self.fingerprint, limits).map(|decoded| {
                LoadedSnapshot {
                    slot,
                    generation: decoded.generation,
                    checksum: decoded.checksum,
                    compressed_len,
                    raw: decoded.raw,
                }
            }),
        )
    }

    async fn version_dir_has_entries(&self) -> bool {
        self.fs
            .read_dir(&self.version_dir)
            .await
            .is_ok_and(|entries| !entries.is_empty())
    }

    async fn remove_file_quietly(&self, path: &Path) {
        match self.fs.remove_file(path).await {
            Ok(()) => {}
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => {}
            Err(err) => {
                tracing::warn!(
                    "[persistent-cache] failed to remove {}: {err:?}",
                    path.display()
                );
            }
        }
    }

    async fn read_manifest(&self) -> Option<CacheManifest> {
        match self.fs.read(&self.manifest_path()).await {
            Ok(bytes) => match serde_json::from_slice::<CacheManifest>(&bytes) {
                Ok(parsed) => Some(parsed),
                Err(err) => {
                    tracing::warn!(
                        "[persistent-cache] invalid manifest {}: {err:?}; scanning slots",
                        self.manifest_path().display()
                    );
                    None
                }
            },
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => None,
            Err(err) => {
                tracing::warn!(
                    "[persistent-cache] failed to read manifest {}: {err:?}; scanning slots",
                    self.manifest_path().display()
                );
                None
            }
        }
    }

    async fn seed_previous_slot_for_cold_overwrite(&self, limits: PersistentCacheLimits) {
        if self.active_slot.lock().is_some() {
            return;
        }
        if let Some(m) = self.read_manifest().await {
            *self.active_slot.lock() = Some((m.active_slot, m.generation, 0));
            return;
        }
        // When `manifest.json` is missing or corrupt, scan existing slots so a cold overwrite
        // still writes to the opposite slot instead of clobbering the only valid slot in place.
        let mut best: Option<(CacheSlot, u64)> = None;
        for slot in [CacheSlot::A, CacheSlot::B] {
            if let Some(Ok(snapshot)) = self.read_and_decode_slot(slot, limits).await {
                let replace = best.is_none_or(|(_, gen)| snapshot.generation > gen);
                if replace {
                    best = Some((snapshot.slot, snapshot.generation));
                }
            }
        }
        if let Some((slot, generation)) = best {
            *self.active_slot.lock() = Some((slot, generation, 0));
        }
    }

    pub(crate) async fn open_and_load(
        &self,
        ignore_persistent_cache: bool,
        limits: PersistentCacheLimits,
    ) -> (Option<LoadedSnapshot>, StartupCacheState, u64) {
        let _guard = self.save_lock.lock().await;

        // 1. Always inspect the namespace-level invalidation marker BEFORE touching stale versions.
        if let Some(reason_code) = self.read_invalidation_marker().await {
            self.cleanup_invalidated_cache_root().await;
            *self.active_slot.lock() = None;
            let epoch = self.advance_invalidation_epoch();
            return (None, StartupCacheState::Invalidated { reason_code }, epoch);
        }

        // 2. `ignorePersistentCache`: preserve existing valid slot until the cold build commits.
        if ignore_persistent_cache {
            let cold_epoch = self.epoch_seq.fetch_add(1, Ordering::AcqRel) + 1;
            self.seed_previous_slot_for_cold_overwrite(limits).await;
            return (
                None,
                StartupCacheState::Invalidated {
                    reason_code: Some(invalidation_reasons::USER_REQUEST.to_string()),
                },
                cold_epoch,
            );
        }

        let current_epoch = self.min_valid_epoch.load(Ordering::Acquire);
        self.cleanup_stale_versions().await;

        let manifest = self.read_manifest().await;

        // 3. Fast path: try the manifest-designated active slot first.
        if let Some(ref m) = manifest {
            if let Some(result) = self.read_and_decode_slot(m.active_slot, limits).await {
                match result {
                    Ok(snapshot)
                        if snapshot.generation == m.generation
                            && snapshot.checksum == m.checksum =>
                    {
                        *self.active_slot.lock() =
                            Some((snapshot.slot, snapshot.generation, current_epoch));
                        return (Some(snapshot), StartupCacheState::Cached, current_epoch);
                    }
                    Ok(snapshot) => {
                        tracing::warn!(
                            "[persistent-cache] manifest mismatch \
                             (manifest gen={}/checksum={:016x}, slot gen={}/checksum={:016x}); \
                             scanning slots",
                            m.generation,
                            m.checksum,
                            snapshot.generation,
                            snapshot.checksum
                        );
                    }
                    Err(err) => {
                        tracing::warn!(
                            "[persistent-cache] active slot {} invalid: {err:?}; scanning fallback \
                             slot",
                            m.active_slot.as_str()
                        );
                    }
                }
            }
        }

        // 4. Fallback: scan both slots and pick the valid one with highest generation.
        let mut best: Option<LoadedSnapshot> = None;
        let mut saw_error = manifest.is_some();
        for slot in [CacheSlot::A, CacheSlot::B] {
            if let Some(result) = self.read_and_decode_slot(slot, limits).await {
                match result {
                    Ok(snapshot) => {
                        let replace = best
                            .as_ref()
                            .is_none_or(|cur| snapshot.generation > cur.generation);
                        if replace {
                            best = Some(snapshot);
                        }
                    }
                    Err(err) => {
                        saw_error = true;
                        tracing::warn!(
                            "[persistent-cache] invalid cache slot {}: {err:?}",
                            self.slot_path(slot).display()
                        );
                    }
                }
            }
        }

        if let Some(snapshot) = best {
            *self.active_slot.lock() = Some((snapshot.slot, snapshot.generation, current_epoch));
            // Self-heal missing/corrupt/stale manifest so future opens hit the fast path directly.
            let repaired_manifest = CacheManifest {
                active_slot: snapshot.slot,
                generation: snapshot.generation,
                checksum: snapshot.checksum,
            };
            if let Ok(manifest_bytes) = serde_json::to_vec(&repaired_manifest) {
                let _ = self.fs.write(&self.manifest_path(), &manifest_bytes).await;
            }
            return (Some(snapshot), StartupCacheState::Cached, current_epoch);
        }

        if saw_error || self.version_dir_has_entries().await {
            self.write_invalidation_marker(invalidation_reasons::UNREADABLE)
                .await;
            self.cleanup_invalidated_cache_root().await;
            *self.active_slot.lock() = None;
            let next_epoch = self.advance_invalidation_epoch();
            return (
                None,
                StartupCacheState::Invalidated {
                    reason_code: Some(invalidation_reasons::UNREADABLE.to_string()),
                },
                next_epoch,
            );
        }

        *self.active_slot.lock() = None;
        (None, StartupCacheState::NoCache, current_epoch)
    }

    /// Writes `INVALIDATION_MARKER` first, deletes all other entries under `.cache/turbopack/`,
    /// and advances the invalidation epoch so older saves cannot republish pre-invalidation data.
    async fn persist_invalidation(&self, reason: &str) {
        self.write_invalidation_marker(reason).await;
        self.clear_cache_root_except_marker().await;
        *self.active_slot.lock() = None;
        self.advance_invalidation_epoch();
        tracing::warn!("[persistent-cache] invalidated cache directory: reason={reason}");
    }

    #[allow(clippy::too_many_arguments)]
    async fn commit_prepared_blob(
        &self,
        _lock: &tokio::sync::MutexGuard<'_, ()>,
        expected_epoch: u64,
        prev_committed: Option<(CacheSlot, u64, u64)>,
        next_slot: CacheSlot,
        next_generation: u64,
        blob: &[u8],
        checksum: u64,
    ) -> Result<Option<f64>> {
        if expected_epoch < self.min_valid_epoch.load(Ordering::Acquire) {
            tracing::debug!(
                "[persistent-cache] stale epoch ({expected_epoch}); skipping snapshot commit"
            );
            return Ok(None);
        }

        if self.read_invalidation_marker().await.is_some() {
            tracing::warn!(
                "[persistent-cache] invalidation marker present; skipping snapshot commit"
            );
            return Ok(None);
        }

        let next_slot_path = self.slot_path(next_slot);
        let manifest_path = self.manifest_path();
        let manifest = CacheManifest {
            active_slot: next_slot,
            generation: next_generation,
            checksum,
        };
        let manifest_bytes = serde_json::to_vec(&manifest)?;

        let write_start = Instant::now();
        let write_res: Result<()> = async {
            self.fs.create_dir_all(&self.version_dir).await?;
            self.fs.write(&next_slot_path, blob).await?;
            self.fs.write(&manifest_path, &manifest_bytes).await?;
            Ok(())
        }
        .await;
        let write_ms = write_start.elapsed().as_secs_f64() * 1000.0;

        if let Err(err) = write_res {
            self.remove_file_quietly(&next_slot_path).await;
            self.io_circuit_open.store(true, Ordering::Release);
            tracing::warn!(
                "[persistent-cache] circuit opened after write failure (previous slot preserved): \
                 {err:?}"
            );
            return Ok(None);
        }

        self.min_valid_epoch
            .fetch_max(expected_epoch, Ordering::AcqRel);
        *self.active_slot.lock() = Some((next_slot, next_generation, expected_epoch));
        *self.budget_circuit_limits.lock() = None;

        if let Some((prev_slot, _, _)) = prev_committed {
            if prev_slot != next_slot {
                self.remove_file_quietly(&self.slot_path(prev_slot)).await;
            }
        }

        Ok(Some(write_ms))
    }

    pub(crate) fn budget_circuit_save_stats(
        &self,
        limits: PersistentCacheLimits,
    ) -> Option<PersistentCacheSaveStats> {
        self.budget_circuit_limits
            .lock()
            .as_ref()
            .filter(|rec| rec.matches(limits))
            .map(|rec| rec.to_save_stats(None, None))
    }

    pub(crate) fn open_circuit_save_stats(
        &self,
        limits: PersistentCacheLimits,
    ) -> Option<PersistentCacheSaveStats> {
        if self.io_circuit_open.load(Ordering::Acquire) {
            return Some(PersistentCacheSaveStats::status_only("io-circuit-open"));
        }
        self.budget_circuit_save_stats(limits)
    }

    #[cfg(test)]
    fn is_budget_circuit_open(&self, limits: PersistentCacheLimits) -> bool {
        self.budget_circuit_save_stats(limits).is_some()
    }

    #[cfg(test)]
    async fn save_raw_for_test(
        &self,
        raw: &[u8],
        expected_epoch: u64,
        limits: PersistentCacheLimits,
    ) -> Result<bool> {
        Ok(self
            .save_raw_with_stats_for_test(raw, expected_epoch, limits)
            .await?
            .save_status
            == "written")
    }

    #[cfg(test)]
    async fn save_raw_with_stats_for_test(
        &self,
        raw: &[u8],
        expected_epoch: u64,
        limits: PersistentCacheLimits,
    ) -> Result<PersistentCacheSaveStats> {
        let guard = self.save_lock.lock().await;
        if expected_epoch < self.min_valid_epoch.load(Ordering::Acquire) {
            return Ok(PersistentCacheSaveStats::status_only("skipped"));
        }
        if self.read_invalidation_marker().await.is_some() {
            return Ok(PersistentCacheSaveStats::status_only("invalidated"));
        }
        if let Some(stats) = self.open_circuit_save_stats(limits) {
            return Ok(stats);
        }
        let prev_committed = *self.active_slot.lock();
        let next_slot = prev_committed.map_or(CacheSlot::A, |(slot, _, _)| slot.other());
        let next_generation = prev_committed.map_or(1, |(_, gen, _)| gen.saturating_add(1));
        let (blob, checksum) =
            match encode_wasm_cache_blob(raw, self.fingerprint, next_generation, limits) {
                Ok(pair) => pair,
                Err(err) => {
                    if let Some(record) = BudgetCircuitRecord::from_encode_error(limits, &err) {
                        let stats = record.to_save_stats(None, None);
                        *self.budget_circuit_limits.lock() = Some(record);
                        tracing::warn!(
                        "[persistent-cache] circuit opened (budget exceeded); skipping persist: \
                             {err}"
                    );
                        return Ok(stats);
                    }
                    return Err(anyhow::anyhow!(err));
                }
            };
        let Some(write_ms) = self
            .commit_prepared_blob(
                &guard,
                expected_epoch,
                prev_committed,
                next_slot,
                next_generation,
                &blob,
                checksum,
            )
            .await?
        else {
            return Ok(PersistentCacheSaveStats::status_only("skipped"));
        };
        Ok(PersistentCacheSaveStats {
            save_status: "written".to_string(),
            slot: Some(next_slot.as_str().to_string()),
            generation: Some(next_generation),
            write_ms: Some(write_ms),
            saved_raw_bytes: Some(raw.len()),
            saved_compressed_bytes: Some(blob.len()),
            ..Default::default()
        })
    }

    #[cfg(all(target_family = "wasm", target_os = "unknown", feature = "utoopack"))]
    pub(crate) async fn save_snapshot(
        &self,
        turbo_tasks: &pack_api::turbo_tasks::UtooTurboTasks,
        expected_epoch: u64,
        limits: PersistentCacheLimits,
    ) -> Result<PersistentCacheSaveStats> {
        let guard = self.save_lock.lock().await;

        if expected_epoch < self.min_valid_epoch.load(Ordering::Acquire) {
            tracing::debug!(
                "[persistent-cache] stale epoch ({expected_epoch}); skipping snapshot write"
            );
            return Ok(PersistentCacheSaveStats::status_only("skipped"));
        }

        if let Some(reason) = turbo_tasks.backend().wasm_invalidation_reason() {
            self.persist_invalidation(&reason).await;
            return Ok(PersistentCacheSaveStats::invalidated(reason));
        }

        if self.read_invalidation_marker().await.is_some() {
            tracing::warn!(
                "[persistent-cache] invalidation marker present; skipping snapshot write"
            );
            return Ok(PersistentCacheSaveStats::invalidated("invalidation-marker"));
        }

        if let Some(stats) = self.open_circuit_save_stats(limits) {
            tracing::debug!(
                "[persistent-cache] circuit open ({}); skipping snapshot write",
                stats.save_status
            );
            return Ok(stats);
        }

        let prev_committed = *self.active_slot.lock();
        let force_write =
            prev_committed.is_none_or(|(_, _, committed_epoch)| committed_epoch != expected_epoch);
        let next_slot = prev_committed.map_or(CacheSlot::A, |(slot, _, _)| slot.other());
        let next_generation = prev_committed.map_or(1, |(_, gen, _)| gen.saturating_add(1));
        let fingerprint = self.fingerprint;
        let turbo_tasks = turbo_tasks.clone();

        enum PersistOutcome {
            None,
            Invalidated {
                reason: String,
            },
            Skipped {
                snapshot_ms: f64,
            },
            BudgetExceeded {
                record: BudgetCircuitRecord,
                snapshot_ms: f64,
                compress_ms: Option<f64>,
            },
            Written {
                had_new_data: bool,
                raw_len: usize,
                blob: Vec<u8>,
                checksum: u64,
                snapshot_ms: f64,
                compress_ms: f64,
            },
        }

        let persist_task = runtime().spawn(async move {
            let snap_start = Instant::now();
            let had_new_data = turbo_tasks.backend().persist_snapshot(&turbo_tasks)?;
            let snapshot_ms = snap_start.elapsed().as_secs_f64() * 1000.0;

            if let Some(reason) = turbo_tasks.backend().wasm_invalidation_reason() {
                return Ok::<_, anyhow::Error>(PersistOutcome::Invalidated { reason });
            }

            let has_unexported = turbo_tasks.backend().wasm_has_unexported_changes();
            if !had_new_data && !has_unexported && !force_write {
                return Ok::<_, anyhow::Error>(PersistOutcome::Skipped { snapshot_ms });
            }

            let Some(raw) = turbo_tasks.backend().export_wasm_snapshot_bytes()? else {
                if let Some(reason) = turbo_tasks.backend().wasm_invalidation_reason() {
                    return Ok::<_, anyhow::Error>(PersistOutcome::Invalidated { reason });
                }
                return Ok::<_, anyhow::Error>(PersistOutcome::None);
            };
            let raw_len = raw.len();
            if raw_len > limits.max_raw_bytes {
                let record = BudgetCircuitRecord::raw_limit_exceeded(limits, raw_len);
                return Ok::<_, anyhow::Error>(PersistOutcome::BudgetExceeded {
                    record,
                    snapshot_ms,
                    compress_ms: None,
                });
            }
            let comp_start = Instant::now();
            let (blob, checksum) =
                match encode_wasm_cache_blob(&raw, fingerprint, next_generation, limits) {
                    Ok(pair) => pair,
                    Err(err) => {
                        let compress_ms = comp_start.elapsed().as_secs_f64() * 1000.0;
                        if let Some(record) = BudgetCircuitRecord::from_encode_error(limits, &err) {
                            return Ok::<_, anyhow::Error>(PersistOutcome::BudgetExceeded {
                                record,
                                snapshot_ms,
                                compress_ms: Some(compress_ms),
                            });
                        }
                        return Err(anyhow::anyhow!(err));
                    }
                };
            let compress_ms = comp_start.elapsed().as_secs_f64() * 1000.0;
            Ok(PersistOutcome::Written {
                had_new_data,
                raw_len,
                blob,
                checksum,
                snapshot_ms,
                compress_ms,
            })
        });

        let outcome = persist_task.await??;
        match outcome {
            PersistOutcome::None => Ok(PersistentCacheSaveStats::status_only("skipped")),
            PersistOutcome::Invalidated { reason } => {
                self.persist_invalidation(&reason).await;
                Ok(PersistentCacheSaveStats::invalidated(reason))
            }
            PersistOutcome::Skipped { snapshot_ms } => {
                tracing::info!(
                    "[persistent-cache] saved: had_new_data=false, skipped_write=true, \
                     snapshot_ms={:.1}",
                    snapshot_ms,
                );
                Ok(PersistentCacheSaveStats {
                    save_status: "skipped".to_string(),
                    snapshot_ms: Some(snapshot_ms),
                    ..Default::default()
                })
            }
            PersistOutcome::BudgetExceeded {
                record,
                snapshot_ms,
                compress_ms,
            } => {
                let stats = record.to_save_stats(Some(snapshot_ms), compress_ms);
                tracing::warn!(
                    "[persistent-cache] circuit opened (budget exceeded); skipping persist for \
                     equal or tighter limits: {}",
                    record.save_reason
                );
                *self.budget_circuit_limits.lock() = Some(record);
                Ok(stats)
            }
            PersistOutcome::Written {
                had_new_data,
                raw_len,
                blob,
                checksum,
                snapshot_ms,
                compress_ms,
            } => {
                let compressed_len = blob.len();
                let Some(write_ms) = self
                    .commit_prepared_blob(
                        &guard,
                        expected_epoch,
                        prev_committed,
                        next_slot,
                        next_generation,
                        &blob,
                        checksum,
                    )
                    .await?
                else {
                    let status = if self.io_circuit_open.load(Ordering::Acquire) {
                        "io-circuit-open"
                    } else {
                        "skipped"
                    };
                    return Ok(PersistentCacheSaveStats {
                        save_status: status.to_string(),
                        snapshot_ms: Some(snapshot_ms),
                        compress_ms: Some(compress_ms),
                        ..Default::default()
                    });
                };

                tracing::info!(
                    "[persistent-cache] saved: had_new_data={}, skipped_write=false, slot={}, \
                     generation={}, raw={}, compressed={}, checksum={:016x}, snapshot_ms={:.1}, \
                     compress_ms={:.1}, write_ms={:.1}",
                    had_new_data,
                    next_slot.as_str(),
                    next_generation,
                    raw_len,
                    compressed_len,
                    checksum,
                    snapshot_ms,
                    compress_ms,
                    write_ms,
                );
                Ok(PersistentCacheSaveStats {
                    save_status: "written".to_string(),
                    slot: Some(next_slot.as_str().to_string()),
                    generation: Some(next_generation),
                    snapshot_ms: Some(snapshot_ms),
                    compress_ms: Some(compress_ms),
                    write_ms: Some(write_ms),
                    saved_raw_bytes: Some(raw_len),
                    saved_compressed_bytes: Some(compressed_len),
                    ..Default::default()
                })
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    struct TempDirGuard(PathBuf);

    impl TempDirGuard {
        fn new(label: &str) -> Self {
            static COUNTER: AtomicU64 = AtomicU64::new(1);
            let id = COUNTER.fetch_add(1, Ordering::Relaxed);
            let path = std::env::temp_dir().join(format!(
                "utoo-persistent-cache-test-{label}-{}-{id}",
                std::process::id()
            ));
            let _ = std::fs::remove_dir_all(&path);
            std::fs::create_dir_all(&path).expect("create temp dir");
            Self(path)
        }

        fn path(&self) -> &Path {
            &self.0
        }
    }

    impl Drop for TempDirGuard {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    #[tokio::test]
    async fn preserve_unrelated_files_under_dot_cache() {
        let temp = TempDirGuard::new("namespace");
        let fail_rm = Arc::new(AtomicBool::new(false));
        let store = PersistentCacheStore::new_with_std_fs(temp.path().to_path_buf(), fail_rm);

        let sentinel = temp.path().join(".cache/unrelated/data.json");
        std::fs::create_dir_all(sentinel.parent().unwrap()).unwrap();
        std::fs::write(&sentinel, br#"{"keep":true}"#).unwrap();

        let stale_version = store.cache_root.join("0.0.0-stale");
        std::fs::create_dir_all(&stale_version).unwrap();
        std::fs::write(stale_version.join("slot-a.bin"), [1, 2, 3]).unwrap();

        let defaults = PersistentCacheLimits::default();
        let (snap, state, epoch) = store.open_and_load(false, defaults).await;
        assert!(snap.is_none());
        assert!(matches!(state, StartupCacheState::NoCache));
        assert!(!stale_version.exists());
        assert_eq!(std::fs::read(&sentinel).unwrap(), br#"{"keep":true}"#);

        assert!(store
            .save_raw_for_test(b"snapshot-v1", epoch, defaults)
            .await
            .unwrap());
        assert!(store.slot_path(CacheSlot::A).exists());

        store
            .write_invalidation_marker(invalidation_reasons::PANIC)
            .await;
        let (snap, state, _) = store.open_and_load(false, defaults).await;
        assert!(snap.is_none());
        assert!(matches!(state, StartupCacheState::Invalidated { .. }));
        assert!(!store.slot_path(CacheSlot::A).exists());
        assert!(!store.invalidation_path().exists());
        assert_eq!(std::fs::read(&sentinel).unwrap(), br#"{"keep":true}"#);
    }

    #[tokio::test]
    async fn retain_marker_on_cleanup_failure_and_block_stale_save() {
        let temp = TempDirGuard::new("marker");
        let fail_rm = Arc::new(AtomicBool::new(false));
        let store =
            PersistentCacheStore::new_with_std_fs(temp.path().to_path_buf(), fail_rm.clone());
        let defaults = PersistentCacheLimits::default();

        let (_, state, old_epoch) = store.open_and_load(false, defaults).await;
        assert!(matches!(state, StartupCacheState::NoCache));
        assert!(store
            .save_raw_for_test(b"valid-before-invalidation", old_epoch, defaults)
            .await
            .unwrap());
        assert!(store.slot_path(CacheSlot::A).exists());

        store
            .write_invalidation_marker(invalidation_reasons::PANIC)
            .await;
        fail_rm.store(true, Ordering::Release);

        let (snap, state, new_epoch) = store.open_and_load(false, defaults).await;
        assert!(snap.is_none());
        assert!(matches!(state, StartupCacheState::Invalidated { .. }));
        assert!(new_epoch > old_epoch);
        assert!(
            store.invalidation_path().exists(),
            "marker must remain when cleanup fails"
        );
        assert!(store.slot_path(CacheSlot::A).exists());

        // A delayed save from the pre-invalidation epoch must be rejected and must not clear the
        // marker.
        assert!(!store
            .save_raw_for_test(b"stale-write", old_epoch, defaults)
            .await
            .unwrap());
        assert!(store.invalidation_path().exists());

        // Even a current-epoch save must not bypass or remove an existing invalidation marker.
        assert!(!store
            .save_raw_for_test(b"blocked-by-marker", new_epoch, defaults)
            .await
            .unwrap());
        assert!(store.invalidation_path().exists());

        // Once cleanup succeeds on a subsequent open without saving a replacement, slot A must
        // stay invalidated instead of being reloaded.
        fail_rm.store(false, Ordering::Release);
        let (snap, state, _) = store.open_and_load(false, defaults).await;
        assert!(snap.is_none());
        assert!(matches!(state, StartupCacheState::Invalidated { .. }));
        assert!(!store.slot_path(CacheSlot::A).exists());
        assert!(!store.invalidation_path().exists());
    }

    #[tokio::test]
    async fn cleanup_inactive_slot_revalidates_generation_and_slot() {
        let temp = TempDirGuard::new("slot-cleanup");
        let store1 = PersistentCacheStore::new_with_std_fs(
            temp.path().to_path_buf(),
            Arc::new(AtomicBool::new(false)),
        );
        let store2 = PersistentCacheStore::new_with_std_fs(
            temp.path().to_path_buf(),
            Arc::new(AtomicBool::new(false)),
        );
        let defaults = PersistentCacheLimits::default();

        let (_, _, seed_epoch) = store1.open_and_load(false, defaults).await;
        assert!(store1
            .save_raw_for_test(b"slot-a-v1", seed_epoch, defaults)
            .await
            .unwrap());

        // Instance 1 opens and reads slot A (gen=1), then pauses before cleanup_inactive_slot.
        let (snap1, state1, epoch1) = store1.open_and_load(false, defaults).await;
        let snap1 = snap1.expect("store1 should load slot A");
        assert!(matches!(state1, StartupCacheState::Cached));
        assert_eq!(snap1.slot, CacheSlot::A);
        assert_eq!(snap1.generation, 1);

        // Instance 2 opens slot A (gen=1), commits slot B (gen=2), and removes slot A.
        let (snap2, _, epoch2) = store2.open_and_load(false, defaults).await;
        assert_eq!(snap2.unwrap().slot, CacheSlot::A);
        assert!(store2
            .save_raw_for_test(b"slot-b-v2", epoch2, defaults)
            .await
            .unwrap());
        assert!(!store2.slot_path(CacheSlot::A).exists());
        assert!(store2.slot_path(CacheSlot::B).exists());

        // Instance 1 resumes cleanup for its stale (A, gen=1) view; slot B must survive.
        store1.cleanup_inactive_slot(snap1.identity(epoch1)).await;
        assert!(
            store2.slot_path(CacheSlot::B).exists(),
            "stale cleanup must not delete newer active slot B"
        );

        let store3 = PersistentCacheStore::new_with_std_fs(
            temp.path().to_path_buf(),
            Arc::new(AtomicBool::new(false)),
        );
        let (snap3, state3, _) = store3.open_and_load(false, defaults).await;
        let snap3 = snap3.expect("store3 should load slot B");
        assert!(matches!(state3, StartupCacheState::Cached));
        assert_eq!(snap3.slot, CacheSlot::B);
        assert_eq!(snap3.generation, 2);
        assert_eq!(snap3.raw, b"slot-b-v2");
    }

    #[tokio::test]
    async fn late_hydrate_failure_skips_cleanup_when_newer_snapshot_committed() {
        let temp = TempDirGuard::new("late-hydrate-fail");
        let defaults = PersistentCacheLimits::default();

        // Single-store case: open A/1, commit B/2 in the same store, then resume stale failure.
        let single = PersistentCacheStore::new_with_std_fs(
            temp.path().to_path_buf(),
            Arc::new(AtomicBool::new(false)),
        );
        let (_, _, seed_epoch) = single.open_and_load(false, defaults).await;
        assert!(single
            .save_raw_for_test(b"slot-a-v1", seed_epoch, defaults)
            .await
            .unwrap());
        let (snap1, _, epoch1) = single.open_and_load(false, defaults).await;
        let snap1 = snap1.unwrap();
        assert!(single
            .save_raw_for_test(b"slot-b-v2", epoch1, defaults)
            .await
            .unwrap());
        assert!(single
            .handle_hydrate_failure(snap1.identity(epoch1))
            .await
            .is_none());
        assert!(single.slot_path(CacheSlot::B).exists());
        assert!(single.manifest_path().exists());

        // Cross-store case: store1 opens B/2, store2 advances to A/3, then store1 resumes failure
        // for B/2. Store1 must preserve A/3 AND sync active_slot so its next write becomes B/4.
        let store1 = PersistentCacheStore::new_with_std_fs(
            temp.path().to_path_buf(),
            Arc::new(AtomicBool::new(false)),
        );
        let store2 = PersistentCacheStore::new_with_std_fs(
            temp.path().to_path_buf(),
            Arc::new(AtomicBool::new(false)),
        );
        let (snap_s1, _, epoch_s1) = store1.open_and_load(false, defaults).await;
        let snap_s1 = snap_s1.unwrap();
        assert_eq!((snap_s1.slot, snap_s1.generation), (CacheSlot::B, 2));

        let (snap_s2, _, epoch_s2) = store2.open_and_load(false, defaults).await;
        assert_eq!((snap_s2.unwrap().slot), CacheSlot::B);
        assert!(store2
            .save_raw_for_test(b"slot-a-v3", epoch_s2, defaults)
            .await
            .unwrap());
        assert!(store2.slot_path(CacheSlot::A).exists());

        assert!(store1
            .handle_hydrate_failure(snap_s1.identity(epoch_s1))
            .await
            .is_none());
        assert!(store2.slot_path(CacheSlot::A).exists());
        assert!(store2.manifest_path().exists());

        // Store1's subsequent write must rotate to opposite slot B (gen=4), not clobber A/3.
        assert!(store1
            .save_raw_for_test(b"slot-b-v4", epoch_s1, defaults)
            .await
            .unwrap());
        let reader = PersistentCacheStore::new_with_std_fs(
            temp.path().to_path_buf(),
            Arc::new(AtomicBool::new(false)),
        );
        let (latest, _, _) = reader.open_and_load(false, defaults).await;
        let latest = latest.unwrap();
        assert_eq!(latest.slot, CacheSlot::B);
        assert_eq!(latest.generation, 4);
        assert_eq!(latest.raw, b"slot-b-v4");
    }

    #[tokio::test]
    async fn hydrate_failure_cleans_when_snapshot_is_unchanged() {
        let temp = TempDirGuard::new("hydrate-fail-clean");
        let defaults = PersistentCacheLimits::default();
        let store = PersistentCacheStore::new_with_std_fs(
            temp.path().to_path_buf(),
            Arc::new(AtomicBool::new(false)),
        );
        let (_, _, epoch) = store.open_and_load(false, defaults).await;
        assert!(store
            .save_raw_for_test(b"corrupt-inner-v1", epoch, defaults)
            .await
            .unwrap());
        let (snap, _, open_epoch) = store.open_and_load(false, defaults).await;
        let snap = snap.unwrap();

        let next_epoch = store
            .handle_hydrate_failure(snap.identity(open_epoch))
            .await
            .expect("unchanged snapshot should be invalidated");
        assert!(next_epoch > open_epoch);
        assert!(!store.slot_path(CacheSlot::A).exists());
        assert!(!store.manifest_path().exists());
        assert!(!store.invalidation_path().exists());
    }

    #[tokio::test]
    async fn budget_circuit_respects_custom_limits_and_allows_higher_retry() {
        let temp = TempDirGuard::new("budget-circuit");
        let store = PersistentCacheStore::new_with_std_fs(
            temp.path().to_path_buf(),
            Arc::new(AtomicBool::new(false)),
        );
        let tight = PersistentCacheLimits {
            max_raw_bytes: 256,
            max_compressed_bytes: 1024,
        };
        let generous = PersistentCacheLimits {
            max_raw_bytes: 1024,
            max_compressed_bytes: 1024,
        };
        let payload = b"0123456789abcdef".repeat(32); // 512 bytes

        let (_, _, epoch) = store.open_and_load(false, tight).await;
        assert!(store
            .save_raw_for_test(b"small-initial", epoch, tight)
            .await
            .unwrap());
        assert!(store.slot_path(CacheSlot::A).exists());

        // Exceeding tight raw budget opens the budget circuit while keeping slot A intact.
        assert!(!store
            .save_raw_for_test(&payload, epoch, tight)
            .await
            .unwrap());
        assert!(store.slot_path(CacheSlot::A).exists());
        assert!(!store.slot_path(CacheSlot::B).exists());

        // Subsequent writes at the same tight limit stay tripped even for small payloads.
        assert!(!store
            .save_raw_for_test(b"tiny-while-tripped", epoch, tight)
            .await
            .unwrap());

        // Raising the limit clears the budget circuit and commits slot B.
        assert!(store
            .save_raw_for_test(&payload, epoch, generous)
            .await
            .unwrap());
        assert!(store.slot_path(CacheSlot::B).exists());

        // Re-opening with tighter limits safely treats the oversized slot as unreadable and cleans.
        let (snap, state, _) = store.open_and_load(false, tight).await;
        assert!(snap.is_none());
        assert!(matches!(state, StartupCacheState::Invalidated { .. }));
        assert!(!store.slot_path(CacheSlot::B).exists());
        assert!(!store.invalidation_path().exists());
    }

    #[test]
    fn serializes_persistent_cache_stats_with_camel_case_and_omits_none() {
        let open = PersistentCacheOpenStats {
            enabled: true,
            hit: false,
            state: "no-cache".to_string(),
            read_decode_ms: Some(1.5),
            hydrate_ms: Some(0.2),
            ..Default::default()
        };
        let save = PersistentCacheSaveStats {
            save_status: "written".to_string(),
            slot: Some("a".to_string()),
            generation: Some(1),
            snapshot_ms: Some(12.3),
            compress_ms: Some(4.5),
            write_ms: Some(6.7),
            saved_raw_bytes: Some(1024),
            saved_compressed_bytes: Some(512),
            ..Default::default()
        };
        let stats = PersistentCacheStats::from_parts(&open, Some(88.0), Some(&save));
        let json = serde_json::to_value(&stats).unwrap();
        assert_eq!(json["enabled"], true);
        assert_eq!(json["hit"], false);
        assert_eq!(json["state"], "no-cache");
        assert_eq!(json["readDecodeMs"], 1.5);
        assert_eq!(json["hydrateMs"], 0.2);
        assert_eq!(json["compileMs"], 88.0);
        assert_eq!(json["saveStatus"], "written");
        assert_eq!(json["snapshotMs"], 12.3);
        assert_eq!(json["compressMs"], 4.5);
        assert_eq!(json["writeMs"], 6.7);
        assert_eq!(json["savedRawBytes"], 1024);
        assert_eq!(json["savedCompressedBytes"], 512);
        assert!(json.get("slot").is_none());
        assert!(json.get("generation").is_none());
        assert!(json.get("loadedRawBytes").is_none());
        assert!(json.get("loadedCompressedBytes").is_none());
        assert!(json.get("invalidationReason").is_none());
        assert!(json.get("attemptedRawBytes").is_none());
        assert!(json.get("attemptedCompressedBytes").is_none());
        assert!(json.get("budgetLimitBytes").is_none());
        assert!(json.get("saveReason").is_none());

        let save_json = serde_json::to_value(&save).unwrap();
        assert_eq!(save_json["slot"], "a");
        assert_eq!(save_json["generation"], 1);
        assert!(save_json.get("attemptedRawBytes").is_none());
        assert!(save_json.get("saveReason").is_none());
    }

    #[tokio::test]
    async fn budget_exceeded_records_raw_and_compressed_details_and_respects_looser_limits() {
        let dir = TempDirGuard::new("budget-details");
        let store =
            PersistentCacheStore::new_with_std_fs(dir.0.clone(), Arc::new(AtomicBool::new(false)));
        let (_, _, epoch) = store
            .open_and_load(false, PersistentCacheLimits::default())
            .await;

        let raw_payload = vec![b'x'; 256];
        let tight_raw = PersistentCacheLimits {
            max_raw_bytes: 100,
            max_compressed_bytes: 4096,
        };
        let raw_stats = store
            .save_raw_with_stats_for_test(&raw_payload, epoch, tight_raw)
            .await
            .unwrap();
        assert_eq!(raw_stats.save_status, "budget-exceeded");
        assert_eq!(raw_stats.attempted_raw_bytes, Some(256));
        assert_eq!(raw_stats.attempted_compressed_bytes, None);
        assert_eq!(raw_stats.budget_limit_bytes, Some(100));
        assert!(raw_stats
            .save_reason
            .as_deref()
            .is_some_and(|r| r.contains("256 bytes") && r.contains("100 bytes")));

        // Subsequent circuit check returns cached details for equal/tighter limits, None when looser.
        let cached = store.budget_circuit_save_stats(tight_raw).unwrap();
        assert_eq!(cached.save_status, "budget-exceeded");
        assert_eq!(cached.attempted_raw_bytes, Some(256));
        assert_eq!(cached.budget_limit_bytes, Some(100));
        assert!(cached.save_reason.is_some());

        let looser_raw = PersistentCacheLimits {
            max_raw_bytes: 1024,
            max_compressed_bytes: 4096,
        };
        assert!(store.budget_circuit_save_stats(looser_raw).is_none());

        // Compressed limit exceeded captures both raw and compressed attempted sizes.
        let incompressible: Vec<u8> = (0u32..2048)
            .map(|i| (i.wrapping_mul(1664525).wrapping_add(1013904223) >> 16) as u8)
            .collect();
        let tight_compressed = PersistentCacheLimits {
            max_raw_bytes: 4096,
            max_compressed_bytes: 128,
        };
        let comp_stats = store
            .save_raw_with_stats_for_test(&incompressible, epoch, tight_compressed)
            .await
            .unwrap();
        assert_eq!(comp_stats.save_status, "budget-exceeded");
        assert_eq!(comp_stats.attempted_raw_bytes, Some(incompressible.len()));
        assert!(comp_stats
            .attempted_compressed_bytes
            .is_some_and(|n| n > 128));
        assert_eq!(comp_stats.budget_limit_bytes, Some(128));
        assert!(comp_stats
            .save_reason
            .as_deref()
            .is_some_and(|r| r.contains("compressed cache blob")));

        let cached_comp = store.budget_circuit_save_stats(tight_compressed).unwrap();
        assert_eq!(cached_comp.budget_limit_bytes, Some(128));
        assert!(store.is_budget_circuit_open(tight_compressed));
    }

    #[tokio::test]
    async fn open_circuit_save_stats_prefers_io_over_budget_and_allows_looser_limits() {
        let temp = TempDirGuard::new("open-circuit-stats");
        let fail_rm = Arc::new(AtomicBool::new(false));
        let store = PersistentCacheStore::new_with_std_fs(temp.path().to_path_buf(), fail_rm);
        let (_, _, epoch) = store
            .open_and_load(false, PersistentCacheLimits::default())
            .await;

        let tight = PersistentCacheLimits {
            max_raw_bytes: 64,
            max_compressed_bytes: 64,
        };
        let looser = PersistentCacheLimits {
            max_raw_bytes: 1024,
            max_compressed_bytes: 1024,
        };

        assert!(store.open_circuit_save_stats(tight).is_none());

        let raw = vec![1u8; 128];
        let stats = store
            .save_raw_with_stats_for_test(&raw, epoch, tight)
            .await
            .unwrap();
        assert_eq!(stats.save_status, "budget-exceeded");

        let from_open = store.open_circuit_save_stats(tight).unwrap();
        assert_eq!(from_open.save_status, "budget-exceeded");
        assert_eq!(from_open.attempted_raw_bytes, Some(128));
        assert_eq!(from_open.budget_limit_bytes, Some(64));
        assert!(store.open_circuit_save_stats(looser).is_none());

        // Once the IO circuit trips, it takes precedence even for looser budget limits.
        store.io_circuit_open.store(true, Ordering::Release);
        let io_stats = store.open_circuit_save_stats(looser).unwrap();
        assert_eq!(io_stats.save_status, "io-circuit-open");
        let io_stats_tight = store.open_circuit_save_stats(tight).unwrap();
        assert_eq!(io_stats_tight.save_status, "io-circuit-open");
    }
}
