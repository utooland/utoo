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

pub(crate) struct LoadedSnapshot {
    pub(crate) slot: CacheSlot,
    pub(crate) generation: u64,
    pub(crate) checksum: u64,
    pub(crate) compressed_len: usize,
    pub(crate) raw: Vec<u8>,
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
    circuit_open: AtomicBool,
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
            circuit_open: AtomicBool::new(false),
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

    /// Deletes the inactive opposite slot once snapshot hydration has succeeded, provided this
    /// session's epoch, in-memory active slot/generation, and on-disk manifest still match.
    pub(crate) async fn cleanup_inactive_slot(
        &self,
        expected_slot: CacheSlot,
        expected_generation: u64,
        expected_epoch: u64,
    ) {
        let _guard = self.save_lock.lock().await;
        if expected_epoch < self.min_valid_epoch.load(Ordering::Acquire) {
            return;
        }
        let matches_memory = self.active_slot.lock().is_some_and(|(slot, gen, epoch)| {
            slot == expected_slot && gen == expected_generation && epoch == expected_epoch
        });
        if !matches_memory {
            tracing::debug!(
                "[persistent-cache] skipping inactive slot cleanup because in-memory active slot \
                 changed (expected slot={}, gen={expected_generation}, epoch={expected_epoch})",
                expected_slot.as_str()
            );
            return;
        }
        let Some(manifest) = self.read_manifest().await else {
            tracing::debug!(
                "[persistent-cache] skipping inactive slot cleanup because manifest is missing or \
                 unreadable"
            );
            return;
        };
        if manifest.active_slot != expected_slot || manifest.generation != expected_generation {
            tracing::debug!(
                "[persistent-cache] skipping inactive slot cleanup because manifest changed \
                 (expected slot={}, gen={expected_generation}; actual slot={}, gen={})",
                expected_slot.as_str(),
                manifest.active_slot.as_str(),
                manifest.generation
            );
            return;
        }
        self.remove_file_quietly(&self.slot_path(expected_slot.other()))
            .await;
    }

    /// Cleans up the cache root when outer snapshot decoding fails after cache read.
    /// Writes `INVALIDATION_MARKER` first, deletes all other entries, removes the marker only on
    /// complete cleanup, and advances the invalidation epoch.
    pub(crate) async fn handle_hydrate_failure(&self, expected_epoch: u64) -> Option<u64> {
        let _guard = self.save_lock.lock().await;
        if expected_epoch < self.min_valid_epoch.load(Ordering::Acquire) {
            return None;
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

    async fn read_and_decode_slot(&self, slot: CacheSlot) -> Option<Result<LoadedSnapshot>> {
        let path = self.slot_path(slot);
        let compressed = match self.fs.read(&path).await {
            Ok(bytes) => bytes,
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => return None,
            Err(err) => return Some(Err(err.into())),
        };
        let compressed_len = compressed.len();
        Some(
            decode_wasm_cache_blob(&compressed, self.fingerprint).map(|decoded| LoadedSnapshot {
                slot,
                generation: decoded.generation,
                checksum: decoded.checksum,
                compressed_len,
                raw: decoded.raw,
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

    async fn seed_previous_slot_for_cold_overwrite(&self) {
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
            if let Some(Ok(snapshot)) = self.read_and_decode_slot(slot).await {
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
            self.seed_previous_slot_for_cold_overwrite().await;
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
            if let Some(result) = self.read_and_decode_slot(m.active_slot).await {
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
            if let Some(result) = self.read_and_decode_slot(slot).await {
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
            self.circuit_open.store(true, Ordering::Relaxed);
            tracing::warn!(
                "[persistent-cache] circuit opened after write failure (previous slot preserved): \
                 {err:?}"
            );
            return Ok(None);
        }

        self.min_valid_epoch
            .fetch_max(expected_epoch, Ordering::AcqRel);
        *self.active_slot.lock() = Some((next_slot, next_generation, expected_epoch));

        if let Some((prev_slot, _, _)) = prev_committed {
            if prev_slot != next_slot {
                self.remove_file_quietly(&self.slot_path(prev_slot)).await;
            }
        }

        Ok(Some(write_ms))
    }

    #[cfg(test)]
    async fn save_raw_for_test(&self, raw: &[u8], expected_epoch: u64) -> Result<bool> {
        let guard = self.save_lock.lock().await;
        if expected_epoch < self.min_valid_epoch.load(Ordering::Acquire) {
            return Ok(false);
        }
        if self.read_invalidation_marker().await.is_some() {
            return Ok(false);
        }
        let prev_committed = *self.active_slot.lock();
        let next_slot = prev_committed.map_or(CacheSlot::A, |(slot, _, _)| slot.other());
        let next_generation = prev_committed.map_or(1, |(_, gen, _)| gen.saturating_add(1));
        let (blob, checksum) = encode_wasm_cache_blob(raw, self.fingerprint, next_generation)?;
        Ok(self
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
            .is_some())
    }

    #[cfg(all(target_family = "wasm", target_os = "unknown", feature = "utoopack"))]
    pub(crate) async fn save_snapshot(
        &self,
        turbo_tasks: &pack_api::turbo_tasks::UtooTurboTasks,
        expected_epoch: u64,
    ) -> Result<()> {
        let guard = self.save_lock.lock().await;

        if expected_epoch < self.min_valid_epoch.load(Ordering::Acquire) {
            tracing::debug!(
                "[persistent-cache] stale epoch ({expected_epoch}); skipping snapshot write"
            );
            return Ok(());
        }

        if let Some(reason) = turbo_tasks.backend().wasm_invalidation_reason() {
            self.persist_invalidation(&reason).await;
            return Ok(());
        }

        if self.read_invalidation_marker().await.is_some() {
            tracing::warn!(
                "[persistent-cache] invalidation marker present; skipping snapshot write"
            );
            return Ok(());
        }

        if self.circuit_open.load(Ordering::Relaxed) {
            tracing::debug!("[persistent-cache] circuit open; skipping snapshot write");
            return Ok(());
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
                reason: String,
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
            if raw_len > MAX_PERSISTENT_CACHE_RAW_BYTES {
                return Ok::<_, anyhow::Error>(PersistOutcome::BudgetExceeded {
                    reason: format!(
                        "snapshot raw size ({raw_len} bytes) exceeds limit \
                         ({MAX_PERSISTENT_CACHE_RAW_BYTES} bytes)"
                    ),
                });
            }
            let comp_start = Instant::now();
            let (blob, checksum) = match encode_wasm_cache_blob(&raw, fingerprint, next_generation)
            {
                Ok(pair) => pair,
                Err(err) => {
                    return Ok::<_, anyhow::Error>(PersistOutcome::BudgetExceeded {
                        reason: err.to_string(),
                    });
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
            PersistOutcome::None => Ok(()),
            PersistOutcome::Invalidated { reason } => {
                self.persist_invalidation(&reason).await;
                Ok(())
            }
            PersistOutcome::Skipped { snapshot_ms } => {
                tracing::info!(
                    "[persistent-cache] saved: had_new_data=false, skipped_write=true, \
                     snapshot_ms={:.1}",
                    snapshot_ms,
                );
                Ok(())
            }
            PersistOutcome::BudgetExceeded { reason } => {
                self.circuit_open.store(true, Ordering::Relaxed);
                tracing::warn!(
                    "[persistent-cache] circuit opened (budget exceeded); skipping persist for \
                     this runtime: {reason}"
                );
                Ok(())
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
                    return Ok(());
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
                Ok(())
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

        let (snap, state, epoch) = store.open_and_load(false).await;
        assert!(snap.is_none());
        assert!(matches!(state, StartupCacheState::NoCache));
        assert!(!stale_version.exists());
        assert_eq!(std::fs::read(&sentinel).unwrap(), br#"{"keep":true}"#);

        assert!(store
            .save_raw_for_test(b"snapshot-v1", epoch)
            .await
            .unwrap());
        assert!(store.slot_path(CacheSlot::A).exists());

        store
            .write_invalidation_marker(invalidation_reasons::PANIC)
            .await;
        let (snap, state, _) = store.open_and_load(false).await;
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

        let (_, state, old_epoch) = store.open_and_load(false).await;
        assert!(matches!(state, StartupCacheState::NoCache));
        assert!(store
            .save_raw_for_test(b"valid-before-invalidation", old_epoch)
            .await
            .unwrap());
        assert!(store.slot_path(CacheSlot::A).exists());

        store
            .write_invalidation_marker(invalidation_reasons::PANIC)
            .await;
        fail_rm.store(true, Ordering::Release);

        let (snap, state, new_epoch) = store.open_and_load(false).await;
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
            .save_raw_for_test(b"stale-write", old_epoch)
            .await
            .unwrap());
        assert!(store.invalidation_path().exists());

        // Even a current-epoch save must not bypass or remove an existing invalidation marker.
        assert!(!store
            .save_raw_for_test(b"blocked-by-marker", new_epoch)
            .await
            .unwrap());
        assert!(store.invalidation_path().exists());

        // Once cleanup succeeds on a subsequent open without saving a replacement, slot A must
        // stay invalidated instead of being reloaded.
        fail_rm.store(false, Ordering::Release);
        let (snap, state, _) = store.open_and_load(false).await;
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

        let (_, _, seed_epoch) = store1.open_and_load(false).await;
        assert!(store1
            .save_raw_for_test(b"slot-a-v1", seed_epoch)
            .await
            .unwrap());

        // Instance 1 opens and reads slot A (gen=1), then pauses before cleanup_inactive_slot.
        let (snap1, state1, epoch1) = store1.open_and_load(false).await;
        let snap1 = snap1.expect("store1 should load slot A");
        assert!(matches!(state1, StartupCacheState::Cached));
        assert_eq!(snap1.slot, CacheSlot::A);
        assert_eq!(snap1.generation, 1);

        // Instance 2 opens slot A (gen=1), commits slot B (gen=2), and removes slot A.
        let (snap2, _, epoch2) = store2.open_and_load(false).await;
        assert_eq!(snap2.unwrap().slot, CacheSlot::A);
        assert!(store2
            .save_raw_for_test(b"slot-b-v2", epoch2)
            .await
            .unwrap());
        assert!(!store2.slot_path(CacheSlot::A).exists());
        assert!(store2.slot_path(CacheSlot::B).exists());

        // Instance 1 resumes cleanup for its stale (A, gen=1) view; slot B must survive.
        store1
            .cleanup_inactive_slot(snap1.slot, snap1.generation, epoch1)
            .await;
        assert!(
            store2.slot_path(CacheSlot::B).exists(),
            "stale cleanup must not delete newer active slot B"
        );

        let store3 = PersistentCacheStore::new_with_std_fs(
            temp.path().to_path_buf(),
            Arc::new(AtomicBool::new(false)),
        );
        let (snap3, state3, _) = store3.open_and_load(false).await;
        let snap3 = snap3.expect("store3 should load slot B");
        assert!(matches!(state3, StartupCacheState::Cached));
        assert_eq!(snap3.slot, CacheSlot::B);
        assert_eq!(snap3.generation, 2);
        assert_eq!(snap3.raw, b"slot-b-v2");
    }
}
