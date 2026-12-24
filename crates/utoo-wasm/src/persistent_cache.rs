use std::{
    collections::HashMap,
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
use crate::tokio_runtime::runtime;

const CACHE_SUBDIR: &str = ".cache";
const MANIFEST_FILENAME: &str = "manifest.json";
/// Aligned with Node (`turbo-tasks-backend/src/database/db_invalidation.rs`): placed at the
/// `.cache/` root so invalidation survives version switches and partial cleanup interruptions.
pub(crate) const INVALIDATION_MARKER: &str = "__turbo_tasks_invalidated_db";

static STORE_REGISTRY: LazyLock<Mutex<HashMap<PathBuf, std::sync::Weak<PersistentCacheStore>>>> =
    LazyLock::new(Default::default);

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
    cache_root: PathBuf,
    version_dir: PathBuf,
    cache_version: String,
    fingerprint: u64,
    /// Serializes all OPFS reads/writes/cleans for this cache directory inside this runtime.
    save_lock: tokio::sync::Mutex<()>,
    /// Monotonic counter assigning distinct epochs to `ignorePersistentCache` cold sessions.
    epoch_seq: AtomicU64,
    /// Minimum epoch allowed to commit snapshots; only raised when a newer cold session actually
    /// succeeds and commits, so a failed `ignorePersistentCache` build cannot silence a live `dev()`.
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
        let store = Arc::new(Self::new(cache_dir.clone()));
        registry.insert(cache_dir, Arc::downgrade(&store));
        store
    }

    fn new(cache_dir: PathBuf) -> Self {
        let cache_version = current_cache_version();
        let fingerprint = current_fingerprint(&cache_version);
        let cache_root = cache_dir.join(CACHE_SUBDIR);
        let version_dir = cache_root.join(&cache_version);
        Self {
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

    async fn cleanup_stale_versions(&self) {
        let read_dir = match tokio_fs_ext::read_dir(&self.cache_root).await {
            Ok(rd) => rd,
            Err(_) => return,
        };
        let entries = match read_dir.collect::<std::io::Result<Vec<_>>>() {
            Ok(entries) => entries,
            Err(err) => {
                tracing::warn!(
                    "[persistent-cache] failed to list {}: {err:?}",
                    self.cache_root.display()
                );
                return;
            }
        };
        for entry in entries {
            let name = entry.file_name();
            let name_str = name.to_string_lossy();
            if name_str == self.cache_version || name_str == INVALIDATION_MARKER {
                continue;
            }
            let path = self.cache_root.join(&name);
            let res = match entry.file_type() {
                Ok(ft) if ft.is_dir() => tokio_fs_ext::remove_dir_all(&path).await,
                _ => tokio_fs_ext::remove_file(&path).await,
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

    async fn clear_version_dir(&self) {
        match tokio_fs_ext::remove_dir_all(&self.version_dir).await {
            Ok(()) => {}
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => {}
            Err(err) => {
                tracing::warn!(
                    "[persistent-cache] failed to clear {}: {err:?}",
                    self.version_dir.display()
                );
            }
        }
    }

    /// Removes every entry under `.cache/` except `INVALIDATION_MARKER`, matching Node's
    /// `cleanup_db_inner` invariant so an interrupted cleanup resumes on the next startup.
    async fn clear_cache_root_except_marker(&self) {
        let read_dir = match tokio_fs_ext::read_dir(&self.cache_root).await {
            Ok(rd) => rd,
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => return,
            Err(err) => {
                tracing::warn!(
                    "[persistent-cache] failed to list {}: {err:?}",
                    self.cache_root.display()
                );
                return;
            }
        };
        let entries = match read_dir.collect::<std::io::Result<Vec<_>>>() {
            Ok(entries) => entries,
            Err(err) => {
                tracing::warn!(
                    "[persistent-cache] failed to iterate {}: {err:?}",
                    self.cache_root.display()
                );
                return;
            }
        };
        for entry in entries {
            let name = entry.file_name();
            if name.to_string_lossy() == INVALIDATION_MARKER {
                continue;
            }
            let path = self.cache_root.join(&name);
            let res = match entry.file_type() {
                Ok(ft) if ft.is_dir() => tokio_fs_ext::remove_dir_all(&path).await,
                _ => tokio_fs_ext::remove_file(&path).await,
            };
            if let Err(err) = res {
                if err.kind() != std::io::ErrorKind::NotFound {
                    tracing::warn!(
                        "[persistent-cache] failed to remove {}: {err:?}",
                        path.display()
                    );
                }
            }
        }
    }

    /// Clears all entries under `.cache/` first, then removes `INVALIDATION_MARKER` last.
    async fn cleanup_invalidated_cache_root(&self) {
        self.clear_cache_root_except_marker().await;
        self.remove_file_quietly(&self.invalidation_path()).await;
    }

    async fn write_invalidation_marker(&self, reason_code: &str) {
        let marker = InvalidationMarker {
            reason_code: reason_code.to_string(),
        };
        let Ok(bytes) = serde_json::to_vec(&marker) else {
            return;
        };
        let _ = tokio_fs_ext::create_dir_all(&self.cache_root).await;
        if let Err(err) = tokio_fs_ext::write(self.invalidation_path(), &bytes).await {
            tracing::warn!(
                "[persistent-cache] failed to write invalidation marker {}: {err:?}",
                self.invalidation_path().display()
            );
        }
    }

    async fn read_invalidation_marker(&self) -> Option<Option<String>> {
        match tokio_fs_ext::read(self.invalidation_path()).await {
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

    /// Deletes the inactive opposite slot once snapshot hydration has succeeded.
    pub(crate) async fn cleanup_inactive_slot(&self, active_slot: CacheSlot, expected_epoch: u64) {
        let _guard = self.save_lock.lock().await;
        if expected_epoch < self.min_valid_epoch.load(Ordering::Acquire) {
            return;
        }
        self.remove_file_quietly(&self.slot_path(active_slot.other()))
            .await;
    }

    /// Cleans up the cache root when outer snapshot decoding fails after OPFS read.
    /// Writes `INVALIDATION_MARKER` first, deletes all other entries, then removes the marker.
    pub(crate) async fn handle_hydrate_failure(&self, expected_epoch: u64) {
        let _guard = self.save_lock.lock().await;
        if expected_epoch < self.min_valid_epoch.load(Ordering::Acquire) {
            return;
        }
        self.write_invalidation_marker(invalidation_reasons::UNREADABLE)
            .await;
        self.cleanup_invalidated_cache_root().await;
        *self.active_slot.lock() = None;
        tracing::warn!(
            "{}",
            format_invalidation_warning(Some(invalidation_reasons::UNREADABLE))
        );
    }

    async fn read_and_decode_slot(&self, slot: CacheSlot) -> Option<Result<LoadedSnapshot>> {
        let path = self.slot_path(slot);
        let compressed = match tokio_fs_ext::read(&path).await {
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
        let Ok(read_dir) = tokio_fs_ext::read_dir(&self.version_dir).await else {
            return false;
        };
        read_dir
            .collect::<std::io::Result<Vec<_>>>()
            .is_ok_and(|entries| !entries.is_empty())
    }

    async fn remove_file_quietly(&self, path: &Path) {
        match tokio_fs_ext::remove_file(path).await {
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
        match tokio_fs_ext::read(self.manifest_path()).await {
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

        // 1. Always inspect the root-level invalidation marker BEFORE touching stale versions.
        if let Some(reason_code) = self.read_invalidation_marker().await {
            self.cleanup_invalidated_cache_root().await;
            *self.active_slot.lock() = None;
            let epoch = if ignore_persistent_cache {
                self.epoch_seq.fetch_add(1, Ordering::AcqRel) + 1
            } else {
                self.min_valid_epoch.load(Ordering::Acquire)
            };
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
                let _ = tokio_fs_ext::write(self.manifest_path(), &manifest_bytes).await;
            }
            return (Some(snapshot), StartupCacheState::Cached, current_epoch);
        }

        if saw_error || self.version_dir_has_entries().await {
            self.write_invalidation_marker(invalidation_reasons::UNREADABLE)
                .await;
            self.cleanup_invalidated_cache_root().await;
            *self.active_slot.lock() = None;
            return (
                None,
                StartupCacheState::Invalidated {
                    reason_code: Some(invalidation_reasons::UNREADABLE.to_string()),
                },
                current_epoch,
            );
        }

        *self.active_slot.lock() = None;
        (None, StartupCacheState::NoCache, current_epoch)
    }

    /// Writes `INVALIDATION_MARKER` first, then deletes all other entries under `.cache/`.
    async fn persist_invalidation(&self, reason: &str) {
        self.write_invalidation_marker(reason).await;
        self.clear_cache_root_except_marker().await;
        *self.active_slot.lock() = None;
        tracing::warn!("[persistent-cache] invalidated cache directory: reason={reason}");
    }

    pub(crate) async fn save_snapshot(
        &self,
        turbo_tasks: &pack_api::turbo_tasks::UtooTurboTasks,
        expected_epoch: u64,
    ) -> Result<()> {
        let _guard = self.save_lock.lock().await;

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
                    tokio_fs_ext::create_dir_all(&self.version_dir).await?;
                    tokio_fs_ext::write(&next_slot_path, &blob).await?;
                    tokio_fs_ext::write(&manifest_path, &manifest_bytes).await?;
                    Ok(())
                }
                .await;
                let write_ms = write_start.elapsed().as_secs_f64() * 1000.0;

                if let Err(err) = write_res {
                    self.remove_file_quietly(&next_slot_path).await;
                    self.circuit_open.store(true, Ordering::Relaxed);
                    tracing::warn!(
                        "[persistent-cache] circuit opened after write failure (previous slot \
                         preserved): {err:?}"
                    );
                    return Ok(());
                }

                self.remove_file_quietly(&self.invalidation_path()).await;
                self.min_valid_epoch
                    .fetch_max(expected_epoch, Ordering::AcqRel);
                *self.active_slot.lock() = Some((next_slot, next_generation, expected_epoch));

                if let Some((prev_slot, _, _)) = prev_committed {
                    if prev_slot != next_slot {
                        self.remove_file_quietly(&self.slot_path(prev_slot)).await;
                    }
                }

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
