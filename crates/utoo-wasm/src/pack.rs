use anyhow::{Context, Result};
use pack_api::{
    endpoint::Endpoint,
    entrypoint::{
        all_output_assets_operation, get_all_written_entrypoints_with_issues_operation,
        get_entrypoints_with_issues_operation, EntrypointsWithIssues,
    },
    hmr::{
        hmr_subscription_state_operation, hmr_update_with_issues_operation, HmrUpdateWithIssues,
    },
    project::{activate_lazy_chunk_operation, ProjectContainer, ProjectOptions, WatchOptions},
    turbo_tasks::UtooTurboTasks,
    utils::StyledStringSerialize,
};
use parking_lot::RwLock;
use serde::{Deserialize, Deserializer, Serialize};
use serde_json::{json, Value};
use std::{
    cell::RefCell,
    collections::HashSet,
    ops::Deref,
    path::{Path, PathBuf},
    str::FromStr,
    sync::{
        atomic::{AtomicBool, AtomicU64, Ordering},
        Arc, LazyLock,
    },
    time::Duration,
};
use tokio::{sync::mpsc::unbounded_channel, time::Instant};
use turbo_rcstr::{rcstr, RcStr};
use turbo_tasks::TaskId;
use turbo_tasks::{
    read_strongly_consistent_and_apply_effects, Completion, OperationVc, PrettyPrintError,
    ReadConsistency, ResolvedVc, TransientInstance, TurboTasks, Vc,
};
use turbo_tasks_backend::{
    noop_backing_storage, wasm_backing_storage, BackendOptions, EvictionMode, StartupCacheState,
    StorageMode, TurboTasksBackend,
};
use turbo_tasks_fs::{invalidation, rebase, DiskFileSystem, FileContent, FileSystem};
use turbo_tasks_hash::hash_xxh3_hash64;
use turbopack_core::{
    asset::{Asset, AssetContent},
    issue::{IssueSeverity, PlainIssue, PlainIssueSource, PlainSource},
    output::OutputAsset,
    reference::all_assets_from_entries,
    source_pos::SourcePos as SourcePosInner,
    version::{PartialUpdate, TotalUpdate, Update, VersionState},
};
use wasm_bindgen::{prelude::wasm_bindgen, JsValue};

use crate::fs::{bump_fs_mutation_version, Fs};
use crate::operations::OperationGuard;
use crate::persistent_cache::{
    format_invalidation_warning, resolve_open_cache_state, startup_state_label,
    PersistentCacheLimits, PersistentCacheOpenStats, PersistentCacheSaveStats,
    PersistentCacheStats, PersistentCacheStore, SnapshotIdentity,
};
use crate::persistent_cache_dev::DevPersistHandle;
use crate::tokio_runtime::runtime;
use crate::virtual_root::{
    normalize_opfs_path, real_to_virtual_with_root, rewrite_config_paths_to_virtual,
    virtual_to_real_with_root, VIRTUAL_PROJECT_ROOT,
};

// https://github.com/dtolnay/inventory/blob/f1be63af0ab00ce41c39f1dd190a624de949c684/src/lib.rs#L105-L148
unsafe extern "C" {
    pub fn __wasm_call_ctors();
}

/// Global dev and build pack project instances are isolated so `build()` can run
/// cleanly while a live `dev()` session remains active. Multiple non-overlapping
/// standalone build containers are cached in MRU order (tail = most recently used),
/// each with its own `TurboTasks` runtime and `DiskFileSystem` so `denied_paths`
/// and `EffectStateStorage` stay isolated per output directory.
const MAX_CACHED_BUILD_PROJECTS: usize = 2;
static GLOBAL_DEV_PROJECT: RwLock<Option<Arc<PackProject>>> = RwLock::new(None);
static GLOBAL_BUILD_PROJECTS: RwLock<Vec<Arc<PackProject>>> = RwLock::new(Vec::new());

// Only fingerprints enter the task graph. The source stays in the loader worker.
static LOADER_INPUTS: RwLock<Vec<(RcStr, RcStr)>> = RwLock::new(Vec::new());

pub(crate) fn register_loader_input(name: &str, source: &str) {
    LOADER_INPUTS.write().push((
        format!("UTOO_WEB_LOADER_{name}").into(),
        format!("{:016x}", hash_xxh3_hash64(source)).into(),
    ));
}

// node_modules is deliberately ignored by the watcher. Keep only the identity
// of each installed link so a repeated install does not invalidate every read.
type InstalledPackages = rustc_hash::FxHashMap<String, u64>;
static INSTALLED_PACKAGES: LazyLock<parking_lot::Mutex<InstalledPackages>> =
    LazyLock::new(Default::default);

pub(crate) async fn refresh_installed_packages(
    lock: opfs_project::package_lock::PackageLock,
    options: &opfs_project::InstallOptions,
    success: bool,
) -> Result<()> {
    let omit_dev = options.omit.contains(&opfs_project::OmitType::Dev);
    let omit_optional = options.omit.contains(&opfs_project::OmitType::Optional);
    let projects = {
        let dev = GLOBAL_DEV_PROJECT.read();
        let builds = GLOBAL_BUILD_PROJECTS.read();
        dev.iter().chain(builds.iter()).cloned().collect::<Vec<_>>()
    };
    let paths = {
        let mut previous = INSTALLED_PACKAGES.lock();
        let mut current = InstalledPackages::default();
        current.reserve(lock.packages.len());
        let mut paths = Vec::new();
        let root = Path::new(VIRTUAL_PROJECT_ROOT);
        for (path, pkg) in lock.packages {
            if !path.contains("node_modules/") || Path::new(&path).has_root() {
                continue;
            }
            let link = pkg.link == Some(true);
            let may_omit_dev = pkg.dev == Some(true) || pkg.dev_optional == Some(true) || link;
            let may_omit_optional = pkg.is_optional() || link;
            let identity = hash_xxh3_hash64((
                pkg.name,
                pkg.version,
                pkg.resolved,
                pkg.integrity,
                pkg.shasum,
                pkg.link,
                pkg.dev,
                pkg.optional,
                pkg.dev_optional,
                pkg.os.is_some() || pkg.cpu.is_some(),
                omit_dev && may_omit_dev,
                omit_optional && may_omit_optional,
            ));
            if !projects.is_empty() && (previous.remove(&path) != Some(identity) || !success) {
                paths.push(root.join(&path));
            }
            if success {
                current.insert(path, identity);
            }
        }
        if !projects.is_empty() {
            paths.extend(previous.keys().map(|path| root.join(path)));
        }
        // A failed install may have updated only a subset of the links.
        *previous = current;
        paths
    };
    if paths.is_empty() {
        return Ok(());
    }

    // Loader workers cache resolved CJS packages separately from the graph.
    // Publish the change before any invalidated transform can run again.
    crate::fs::bump_install_version();

    // Invalidate package subtrees and parent directory lookups (including
    // previous misses) before install resolves, without replacing live roots.
    runtime()
        .spawn(async move {
            for project in projects {
                let container = project.container;
                let fs = project
                    .turbo_tasks
                    .run(async move {
                        let root = container.project().project_root().await?;
                        let fs = ResolvedVc::try_downcast_type::<DiskFileSystem>(root.fs)
                            .context("expected an OPFS project filesystem")?;
                        fs.await
                    })
                    .await?;
                fs.invalidate_path_and_children_with_reason(paths.iter().cloned(), |path| {
                    invalidation::Initialize {
                        path: path.to_string_lossy().into(),
                    }
                });
            }
            Ok(())
        })
        .await?
}

#[derive(Clone)]
enum UpdateInfoTarget {
    Idle,
    Active(UtooTurboTasks),
    Disposed,
}

impl UpdateInfoTarget {
    fn same_target(&self, other: &Self) -> bool {
        match (self, other) {
            (Self::Idle, Self::Idle) | (Self::Disposed, Self::Disposed) => true,
            (Self::Active(a), Self::Active(b)) => Arc::ptr_eq(a, b),
            _ => false,
        }
    }
}

static UPDATE_INFO_TARGET: LazyLock<(
    tokio::sync::watch::Sender<UpdateInfoTarget>,
    tokio::sync::watch::Receiver<UpdateInfoTarget>,
)> = LazyLock::new(|| tokio::sync::watch::channel(UpdateInfoTarget::Idle));

fn current_active_turbo_tasks() -> Option<UtooTurboTasks> {
    if let Some(dev) = GLOBAL_DEV_PROJECT.read().as_ref() {
        return Some(dev.turbo_tasks.clone());
    }
    GLOBAL_BUILD_PROJECTS
        .read()
        .last()
        .map(|project| project.turbo_tasks.clone())
}

fn set_update_info_target(next: UpdateInfoTarget) {
    UPDATE_INFO_TARGET.0.send_if_modified(|current| {
        if current.same_target(&next) {
            false
        } else {
            *current = next;
            true
        }
    });
}

pub(crate) fn refresh_update_info_target() {
    let next = match current_active_turbo_tasks() {
        Some(turbo_tasks) => UpdateInfoTarget::Active(turbo_tasks),
        None => UpdateInfoTarget::Idle,
    };
    set_update_info_target(next);
}

fn mark_update_info_disposed() {
    set_update_info_target(UpdateInfoTarget::Disposed);
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum ReservationKind {
    Build,
    DevStarting,
    Draining,
}

struct OutputReservation {
    id: u64,
    kind: ReservationKind,
    paths: Vec<PathBuf>,
    done_rx: Option<tokio::sync::watch::Receiver<bool>>,
}

type ShutdownCompletion = tokio::sync::watch::Receiver<Option<std::result::Result<(), String>>>;

static NEXT_RESERVATION_ID: AtomicU64 = AtomicU64::new(1);
static IN_FLIGHT_OUTPUTS: RwLock<Vec<OutputReservation>> = RwLock::new(Vec::new());
static NEXT_SHUTDOWN_ID: AtomicU64 = AtomicU64::new(1);
static ACTIVE_SHUTDOWNS: RwLock<Vec<(u64, ShutdownCompletion)>> = RwLock::new(Vec::new());
static NEXT_CACHE_SAVE_ID: AtomicU64 = AtomicU64::new(1);
static IN_FLIGHT_CACHE_SAVES: RwLock<Vec<(u64, tokio::sync::watch::Receiver<bool>)>> =
    RwLock::new(Vec::new());

struct InFlightCacheSaveGuard {
    id: u64,
    done_tx: tokio::sync::watch::Sender<bool>,
}

impl Drop for InFlightCacheSaveGuard {
    fn drop(&mut self) {
        IN_FLIGHT_CACHE_SAVES
            .write()
            .retain(|(id, _)| *id != self.id);
        let _ = self.done_tx.send(true);
    }
}

fn track_in_flight_cache_save() -> InFlightCacheSaveGuard {
    let id = NEXT_CACHE_SAVE_ID.fetch_add(1, Ordering::Relaxed);
    let (done_tx, done_rx) = tokio::sync::watch::channel(false);
    IN_FLIGHT_CACHE_SAVES.write().push((id, done_rx));
    InFlightCacheSaveGuard { id, done_tx }
}

async fn await_in_flight_cache_saves() {
    loop {
        let pending: Vec<tokio::sync::watch::Receiver<bool>> = IN_FLIGHT_CACHE_SAVES
            .read()
            .iter()
            .map(|(_, rx)| rx.clone())
            .collect();
        if pending.is_empty() {
            return;
        }
        for mut rx in pending {
            let _ = rx.wait_for(|&done| done).await;
        }
    }
}

static NEXT_CONTAINER_ID: AtomicU64 = AtomicU64::new(1);

fn push_draining_reservations_locked(
    in_flight: &mut Vec<OutputReservation>,
    candidates: impl IntoIterator<Item = Arc<PackProject>>,
) -> Vec<(Arc<PackProject>, OutputReservationGuard)> {
    candidates
        .into_iter()
        .map(|project| {
            let id = NEXT_RESERVATION_ID.fetch_add(1, Ordering::Relaxed);
            let (done_tx, done_rx) = tokio::sync::watch::channel(false);
            in_flight.push(OutputReservation {
                id,
                kind: ReservationKind::Draining,
                paths: project.output_paths.clone(),
                done_rx: Some(done_rx),
            });
            (
                project,
                OutputReservationGuard {
                    id,
                    done_tx: Some(done_tx),
                },
            )
        })
        .collect()
}

struct OutputReservationGuard {
    id: u64,
    done_tx: Option<tokio::sync::watch::Sender<bool>>,
}

impl Drop for OutputReservationGuard {
    fn drop(&mut self) {
        IN_FLIGHT_OUTPUTS.write().retain(|r| r.id != self.id);
        if let Some(done_tx) = self.done_tx.take() {
            let _ = done_tx.send(true);
        }
    }
}

/// A root task handle that keeps the turbo-tasks subscription alive.
/// This must be held by JS to keep the subscription active.
#[wasm_bindgen]
pub struct RootTask {
    turbo_tasks: UtooTurboTasks,
    task_id: TaskId,
}

impl Drop for RootTask {
    fn drop(&mut self) {
        tracing::debug!("RootTask dropped, disposing subscription");
        let _guard = runtime().enter();
        self.turbo_tasks.dispose_root_task(self.task_id);
    }
}

pub struct PackProject {
    pub turbo_tasks: UtooTurboTasks,
    pub container: ResolvedVc<ProjectContainer>,
    pub dev: bool,
    lazy_dynamic_imports: bool,
    pub project_root: String,
    pub output_path: PathBuf,
    pub output_paths: Vec<PathBuf>,
    pub config_json: String,
    pub watch_ignored: Vec<RcStr>,
    pub persistent_caching: bool,
    pub cache_dir: Option<PathBuf>,
    pub cache_limits: PersistentCacheLimits,
    pub cache_store: Option<Arc<PersistentCacheStore>>,
    pub cache_epoch: u64,
    pub open_cache_stats: Option<PersistentCacheOpenStats>,
    pub dev_persist: Option<Arc<DevPersistHandle>>,
}

/// Options for the build operation, exposed to JS with auto-generated typings.
#[derive(Default)]
#[wasm_bindgen]
pub struct BuildOptions {
    /// Optional bundler config (the content of `utoopack.json`).
    /// When provided, the config file is not read from disk.
    config: Option<JsValue>,
    /// Optional watcher ignore patterns (`watchOptions.ignored`).
    watch_ignored: Option<Vec<String>>,
    /// When true, drops the cached build compiler instance before building.
    /// Does not clean output files or persistent cache on disk; use `config.output.clean`
    /// for output files and `ignorePersistentCache` to bypass persistent cache.
    #[wasm_bindgen]
    pub cleanup: bool,
    /// Optional override for persistent caching. Takes precedence over `config.persistentCaching`.
    /// Defaults to `false` in browser builds when omitted in both places.
    persistent_caching: Option<bool>,
    /// When true, bypasses the existing persistent cache and cached compiler instances for a fresh
    /// cold build, then overwrites the persistent cache on success.
    #[wasm_bindgen(js_name = ignorePersistentCache)]
    pub ignore_persistent_cache: bool,
    /// Optional override for the maximum uncompressed persistent snapshot size in bytes.
    /// Defaults to 128 MiB and is clamped to 384 MiB.
    persistent_cache_max_raw_bytes: Option<f64>,
    /// Optional override for the maximum compressed persistent cache blob size in bytes.
    /// Defaults to 64 MiB and is clamped to 192 MiB.
    persistent_cache_max_compressed_bytes: Option<f64>,
}

#[wasm_bindgen]
impl BuildOptions {
    #[wasm_bindgen(constructor)]
    pub fn new() -> Self {
        Self::default()
    }

    #[wasm_bindgen(getter)]
    pub fn config(&self) -> JsValue {
        self.config.clone().unwrap_or(JsValue::UNDEFINED)
    }

    #[wasm_bindgen(setter)]
    pub fn set_config(&mut self, val: JsValue) {
        if val.is_undefined() || val.is_null() {
            self.config = None;
        } else {
            self.config = Some(val);
        }
    }

    #[wasm_bindgen(getter, js_name = watchIgnored)]
    pub fn watch_ignored(&self) -> Option<Vec<String>> {
        self.watch_ignored.clone()
    }

    #[wasm_bindgen(setter, js_name = watchIgnored)]
    pub fn set_watch_ignored(&mut self, val: Option<Vec<String>>) {
        self.watch_ignored = val;
    }

    #[wasm_bindgen(getter, js_name = persistentCaching)]
    pub fn persistent_caching(&self) -> Option<bool> {
        self.persistent_caching
    }

    #[wasm_bindgen(setter, js_name = persistentCaching)]
    pub fn set_persistent_caching(&mut self, val: Option<bool>) {
        self.persistent_caching = val;
    }

    #[wasm_bindgen(getter, js_name = persistentCacheMaxRawBytes)]
    pub fn persistent_cache_max_raw_bytes(&self) -> Option<f64> {
        self.persistent_cache_max_raw_bytes
    }

    #[wasm_bindgen(setter, js_name = persistentCacheMaxRawBytes)]
    pub fn set_persistent_cache_max_raw_bytes(&mut self, val: Option<f64>) {
        self.persistent_cache_max_raw_bytes = val;
    }

    #[wasm_bindgen(getter, js_name = persistentCacheMaxCompressedBytes)]
    pub fn persistent_cache_max_compressed_bytes(&self) -> Option<f64> {
        self.persistent_cache_max_compressed_bytes
    }

    #[wasm_bindgen(setter, js_name = persistentCacheMaxCompressedBytes)]
    pub fn set_persistent_cache_max_compressed_bytes(&mut self, val: Option<f64>) {
        self.persistent_cache_max_compressed_bytes = val;
    }
}

impl BuildOptions {
    /// Extract the config as a JSON string for the internal API.
    pub(crate) fn config_string(&self) -> Option<String> {
        self.config.as_ref().and_then(|val| {
            js_sys::JSON::stringify(val)
                .ok()
                .and_then(|s| s.as_string().filter(|s_str| !s_str.is_empty()))
        })
    }
}

fn deterministic_container_name(dev: bool, output_path: &Path) -> RcStr {
    let key = format!(
        "{}:{}",
        if dev { "dev" } else { "build" },
        output_path.display()
    );
    let hash = hash_xxh3_hash64(key.as_bytes());
    format!(
        "utoopack-web-{}-{hash:016x}",
        if dev { "dev" } else { "build" }
    )
    .into()
}

pub fn create_turbo_tasks(dependency_tracking: bool) -> Result<UtooTurboTasks> {
    Ok(TurboTasks::new(TurboTasksBackend::new(
        BackendOptions {
            storage_mode: None,
            dependency_tracking,
            eviction_mode: EvictionMode::Off,
            ..Default::default()
        },
        noop_backing_storage(),
    )))
}

fn create_persistent_turbo_tasks(
    dependency_tracking: bool,
    eviction_mode: EvictionMode,
    gc: Option<bool>,
    initial_snapshot: Option<&[u8]>,
) -> Result<(UtooTurboTasks, bool)> {
    let (backing_storage, cache_hit) = match initial_snapshot {
        Some(bytes) => match wasm_backing_storage(Some(bytes)) {
            Ok(storage) => (storage, true),
            Err(err) => {
                tracing::warn!(
                    "[persistent-cache] failed to hydrate snapshot, falling back to cold start: {err:?}"
                );
                (wasm_backing_storage(None)?, false)
            }
        },
        None => (wasm_backing_storage(None)?, false),
    };
    // Always use `ReadWriteOnShutdown` on wasm32 so Turbopack's automatic background snapshot job
    // never drains modified flags into memory before `PersistentCacheStore::save_snapshot` runs.
    let tt = TurboTasks::new(TurboTasksBackend::new(
        BackendOptions {
            storage_mode: Some(StorageMode::ReadWriteOnShutdown),
            dependency_tracking,
            eviction_mode,
            gc: Some(gc.unwrap_or(true)),
            ..Default::default()
        },
        backing_storage,
    ));
    Ok((tt, cache_hit))
}

struct ActiveShutdownGuard {
    id: u64,
}

impl Drop for ActiveShutdownGuard {
    fn drop(&mut self) {
        ACTIVE_SHUTDOWNS
            .write()
            .retain(|(entry_id, _)| *entry_id != self.id);
    }
}

async fn wait_for_shutdown(mut rx: ShutdownCompletion) -> Result<()> {
    loop {
        if let Some(res) = rx.borrow_and_update().clone() {
            return res.map_err(anyhow::Error::msg);
        }
        if rx.changed().await.is_err() {
            anyhow::bail!("pack project shutdown task dropped unexpectedly");
        }
    }
}

async fn shutdown_pack_project(project: Arc<PackProject>) -> Result<()> {
    let id = NEXT_SHUTDOWN_ID.fetch_add(1, Ordering::Relaxed);
    let (tx, rx) = tokio::sync::watch::channel::<Option<std::result::Result<(), String>>>(None);
    ACTIVE_SHUTDOWNS.write().push((id, rx.clone()));

    // `stop_and_wait` performs synchronous parallel cleanup that expects a current Tokio handle.
    // Stop any attached filesystem watchers before tearing down `turbo_tasks`, and keep both
    // shutdown and the final `PackProject` drop off the browser's local executor.
    runtime().spawn(async move {
        let guard = ActiveShutdownGuard { id };
        let inner = tokio::spawn(async move {
            let container = project.container;
            let _ = project
                .turbo_tasks
                .run(async move { container.stop_watching_sources().await })
                .await;
            if let Some(ref dev_persist) = project.dev_persist {
                dev_persist.flush_and_stop().await;
            }
            project.turbo_tasks.stop_and_wait().await;
        });
        let res = inner
            .await
            .map_err(|err| format!("failed to dispose pack project: {err:?}"));
        drop(guard);
        let _ = tx.send(Some(res));
    });

    wait_for_shutdown(rx).await
}

async fn finish_retired_slots(
    draining: Vec<(Arc<PackProject>, OutputReservationGuard)>,
) -> Result<()> {
    let mut first_err: Option<anyhow::Error> = None;
    for (project, _draining_guard) in draining {
        if let Err(err) = shutdown_pack_project(project).await {
            first_err.get_or_insert(err);
        }
    }
    match first_err {
        Some(err) => Err(err),
        None => Ok(()),
    }
}

fn retire_dev_slot() -> Vec<(Arc<PackProject>, OutputReservationGuard)> {
    // Always acquire IN_FLIGHT_OUTPUTS -> GLOBAL_DEV_PROJECT -> GLOBAL_BUILD_PROJECTS.
    let retired = {
        let mut in_flight = IN_FLIGHT_OUTPUTS.write();
        let mut dev_guard = GLOBAL_DEV_PROJECT.write();
        let Some(project) = dev_guard.take() else {
            return Vec::new();
        };
        push_draining_reservations_locked(&mut in_flight, [project])
    };
    refresh_update_info_target();
    retired
}

fn retire_build_slots<F>(mut predicate: F) -> Vec<(Arc<PackProject>, OutputReservationGuard)>
where
    F: FnMut(&PackProject) -> bool,
{
    // Always acquire IN_FLIGHT_OUTPUTS -> GLOBAL_DEV_PROJECT -> GLOBAL_BUILD_PROJECTS.
    let retired = {
        let mut in_flight = IN_FLIGHT_OUTPUTS.write();
        let mut build_guard = GLOBAL_BUILD_PROJECTS.write();
        let mut removed = Vec::new();
        let mut remaining = Vec::with_capacity(build_guard.len());
        for project in build_guard.drain(..) {
            if predicate(&project) {
                removed.push(project);
            } else {
                remaining.push(project);
            }
        }
        *build_guard = remaining;
        if removed.is_empty() {
            return Vec::new();
        }
        push_draining_reservations_locked(&mut in_flight, removed)
    };
    refresh_update_info_target();
    retired
}

pub async fn stop_dev_project() -> Result<()> {
    finish_retired_slots(retire_dev_slot()).await?;
    await_active_shutdowns().await
}

async fn stop_build_projects() -> Result<()> {
    finish_retired_slots(retire_build_slots(|_| true)).await
}

async fn wait_for_draining_outputs(output_paths: &[PathBuf]) {
    loop {
        let waiters: Vec<tokio::sync::watch::Receiver<bool>> = {
            let in_flight = IN_FLIGHT_OUTPUTS.read();
            in_flight
                .iter()
                .filter(|res| {
                    res.kind == ReservationKind::Draining
                        && has_overlapping_paths(&res.paths, output_paths)
                })
                .filter_map(|res| res.done_rx.clone())
                .collect()
        };
        if waiters.is_empty() {
            return;
        }
        for mut rx in waiters {
            let _ = rx.wait_for(|&done| done).await;
        }
    }
}

async fn stop_overlapping_build_projects(output_paths: &[PathBuf]) -> Result<()> {
    finish_retired_slots(retire_build_slots(|p| {
        has_overlapping_paths(&p.output_paths, output_paths)
    }))
    .await?;
    wait_for_draining_outputs(output_paths).await;
    Ok(())
}

async fn stop_different_root_build_projects(project_root: &str) -> Result<()> {
    finish_retired_slots(retire_build_slots(|p| p.project_root != project_root)).await
}

async fn await_active_shutdowns() -> Result<()> {
    let mut first_err: Option<anyhow::Error> = None;
    loop {
        let pending: Vec<ShutdownCompletion> = ACTIVE_SHUTDOWNS
            .read()
            .iter()
            .map(|(_, rx)| rx.clone())
            .collect();
        if pending.is_empty() {
            return match first_err {
                Some(err) => Err(err),
                None => Ok(()),
            };
        }
        for rx in pending {
            if let Err(err) = wait_for_shutdown(rx).await {
                first_err.get_or_insert(err);
            }
        }
    }
}

pub async fn dispose_pack_project() -> Result<()> {
    LOADER_INPUTS.write().clear();
    INSTALLED_PACKAGES.lock().clear();
    await_in_flight_cache_saves().await;
    let draining: Vec<(Arc<PackProject>, OutputReservationGuard)> = {
        let mut in_flight = IN_FLIGHT_OUTPUTS.write();
        let mut dev_guard = GLOBAL_DEV_PROJECT.write();
        let mut build_guard = GLOBAL_BUILD_PROJECTS.write();
        let candidates = dev_guard.take().into_iter().chain(build_guard.drain(..));
        push_draining_reservations_locked(&mut in_flight, candidates)
    };
    mark_update_info_disposed();

    let mut first_err = finish_retired_slots(draining).await.err();
    if let Err(err) = await_active_shutdowns().await {
        first_err.get_or_insert(err);
    }
    match first_err {
        Some(err) => Err(err),
        None => Ok(()),
    }
}

fn to_pack_js_error(error: &anyhow::Error) -> wasm_bindgen::JsError {
    wasm_bindgen::JsError::new(&crate::virtual_root::unmap_virtual_paths_in_text(
        &PrettyPrintError(error).to_string(),
    ))
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Issue {
    pub severity: String,
    pub stage: String,
    pub file_path: String,
    pub title: serde_json::Value,
    pub description: Option<serde_json::Value>,
    pub detail: Option<serde_json::Value>,
    pub source: Option<IssueSource>,
    pub documentation_link: String,
    pub import_traces: serde_json::Value,
}

impl Issue {
    fn from_plain_with_root(issue: &PlainIssue, real_root: Option<&Path>) -> Self {
        let mut title = serde_json::to_value(StyledStringSerialize::from(&issue.title)).unwrap();
        let mut description = issue
            .description
            .as_ref()
            .map(|styled| serde_json::to_value(StyledStringSerialize::from(styled)).unwrap());
        let mut detail = issue
            .detail
            .as_ref()
            .map(|styled| serde_json::to_value(StyledStringSerialize::from(styled)).unwrap());
        let mut import_traces = serde_json::to_value(&issue.import_traces).unwrap();
        let mut file_path = issue.file_path.to_string();
        let source = issue
            .source
            .as_ref()
            .map(|s| IssueSource::from_plain_with_root(s, real_root));

        if let Some(root) = real_root {
            if let std::borrow::Cow::Owned(mapped) =
                crate::virtual_root::rewrite_virtual_paths_in_text(&file_path, root)
            {
                file_path = mapped;
            }
            crate::virtual_root::rewrite_styled_string_json_to_real(&mut title, root);
            if let Some(ref mut desc) = description {
                crate::virtual_root::rewrite_styled_string_json_to_real(desc, root);
            }
            if let Some(ref mut det) = detail {
                crate::virtual_root::rewrite_styled_string_json_to_real(det, root);
            }
            crate::virtual_root::rewrite_import_traces_json_to_real(&mut import_traces, root);
        }

        Self {
            description,
            stage: issue.stage.to_string(),
            file_path,
            detail,
            documentation_link: issue.documentation_link.to_string(),
            severity: issue.severity.as_str().to_string(),
            source,
            title,
            import_traces,
        }
    }
}

#[derive(Serialize, Deserialize)]
pub struct IssueSource {
    pub source: Source,
    pub range: Option<IssueSourceRange>,
}

impl IssueSource {
    fn from_plain_with_root(
        PlainIssueSource {
            asset: source,
            range,
        }: &PlainIssueSource,
        real_root: Option<&Path>,
    ) -> Self {
        Self {
            source: Source::from_plain_with_root(source, real_root),
            range: range.as_ref().map(|range| range.into()),
        }
    }
}

#[derive(Serialize, Deserialize)]
pub struct Source {
    pub ident: String,
    pub content: Option<String>,
}

impl Source {
    fn from_plain_with_root(source: &PlainSource, real_root: Option<&Path>) -> Self {
        let mut ident = source.ident.to_string();
        if let Some(root) = real_root {
            if let std::borrow::Cow::Owned(mapped) =
                crate::virtual_root::rewrite_virtual_paths_in_text(&ident, root)
            {
                ident = mapped;
            }
        }
        Self {
            ident,
            // Preserve original user source content verbatim.
            content: match &*source.content {
                FileContent::Content(content) => match content.content().to_str() {
                    std::result::Result::Ok(str) => Some(str.into_owned()),
                    Err(_) => None,
                },
                FileContent::NotFound => None,
            },
        }
    }
}

#[derive(Serialize, Deserialize)]
pub struct IssueSourceRange {
    pub start: SourcePos,
    pub end: SourcePos,
}

impl From<&(SourcePosInner, SourcePosInner)> for IssueSourceRange {
    fn from((start, end): &(SourcePosInner, SourcePosInner)) -> Self {
        Self {
            start: (*start).into(),
            end: (*end).into(),
        }
    }
}

#[derive(Serialize, Deserialize)]
pub struct SourcePos {
    pub line: u32,
    pub column: u32,
}

impl From<SourcePosInner> for SourcePos {
    fn from(pos: SourcePosInner) -> Self {
        Self {
            line: pos.line,
            column: pos.column,
        }
    }
}

#[derive(Serialize, Deserialize)]
pub struct TurbopackResult {
    pub issues: Vec<Issue>,
    #[serde(
        rename = "persistentCacheStats",
        skip_serializing_if = "Option::is_none"
    )]
    pub persistent_cache_stats: Option<PersistentCacheStats>,
}

#[cfg(feature = "utoopack")]
#[wasm_bindgen(js_name = "registerWorkerScheduler")]
pub fn register_worker_scheduler(creator: js_sys::Function, terminator: js_sys::Function) {
    wasm_bindgen_futures::spawn_local(
        turbopack_node::worker_pool::web_worker::register_worker_scheduler(creator, terminator),
    );
}

#[cfg(feature = "utoopack")]
#[wasm_bindgen(js_name = "workerCreated")]
pub fn worker_created(worker_id: u32) {
    turbopack_node::worker_pool::web_worker::worker_created(worker_id);
}

fn normalize_lexical_path(base: &Path, target: &str) -> PathBuf {
    let normalized_target = target.replace('\\', "/");
    let joined = if normalized_target.starts_with('/') {
        PathBuf::from(&normalized_target)
    } else {
        base.join(&normalized_target)
    };
    normalize_opfs_path(&joined)
}

fn paths_overlap(a: &Path, b: &Path) -> bool {
    a == b || a.starts_with(b) || b.starts_with(a)
}

fn has_overlapping_paths(a: &[PathBuf], b: &[PathBuf]) -> bool {
    a.iter().any(|pa| b.iter().any(|pb| paths_overlap(pa, pb)))
}

struct ReservationOutcome {
    guard: OutputReservationGuard,
    other_build_in_flight: bool,
}

async fn reserve_output_paths_waiting(
    kind: ReservationKind,
    output_paths: &[PathBuf],
    check_active_dev: bool,
) -> Result<ReservationOutcome> {
    loop {
        let draining_waiters = {
            // Always acquire IN_FLIGHT_OUTPUTS before GLOBAL_DEV_PROJECT to prevent lock-order inversions.
            let mut in_flight = IN_FLIGHT_OUTPUTS.write();
            let active_dev = GLOBAL_DEV_PROJECT.read();

            // Check active conflicts first so overlapping live writers fail immediately.
            for res in in_flight.iter() {
                if has_overlapping_paths(&res.paths, output_paths) {
                    match (kind, res.kind) {
                        (ReservationKind::DevStarting, ReservationKind::Build) => {
                            anyhow::bail!(
                                "Cannot start dev() into an output.path or server.output.path overlapping with an in-flight build(). Wait for build() to finish or use non-overlapping output paths."
                            );
                        }
                        (ReservationKind::DevStarting, ReservationKind::DevStarting) => {
                            anyhow::bail!(
                                "Cannot start dev() while another dev() startup is already targeting an overlapping output.path or server.output.path."
                            );
                        }
                        (ReservationKind::Build, ReservationKind::Build) => {
                            anyhow::bail!(
                                "Cannot run concurrent build() operations into overlapping output.path or server.output.path directories."
                            );
                        }
                        (ReservationKind::Build, ReservationKind::DevStarting) => {
                            anyhow::bail!(
                                "Cannot run build() into an output.path or server.output.path overlapping with a starting dev() session. Use non-overlapping client and server output paths for build() or close the dev session first."
                            );
                        }
                        (ReservationKind::Build, ReservationKind::Draining)
                        | (ReservationKind::DevStarting, ReservationKind::Draining) => {}
                        (ReservationKind::Draining, _) => {
                            unreachable!(
                                "reserve_output_paths_waiting only requests Build or DevStarting"
                            )
                        }
                    }
                }
            }

            if kind == ReservationKind::DevStarting
                && in_flight
                    .iter()
                    .any(|r| r.kind == ReservationKind::DevStarting)
            {
                anyhow::bail!(
                    "Cannot start dev() while another dev() startup is already in progress."
                );
            }

            if check_active_dev {
                if let Some(dev_project) = active_dev.as_ref() {
                    if has_overlapping_paths(&dev_project.output_paths, output_paths) {
                        anyhow::bail!(
                            "Cannot run build() into an output.path or server.output.path equal to or overlapping with an active dev() session. Use non-overlapping client and server output paths for build() or close the dev session first."
                        );
                    }
                }
            }

            let waiters: Vec<tokio::sync::watch::Receiver<bool>> = in_flight
                .iter()
                .filter(|res| {
                    res.kind == ReservationKind::Draining
                        && has_overlapping_paths(&res.paths, output_paths)
                })
                .filter_map(|res| res.done_rx.clone())
                .collect();

            if waiters.is_empty() {
                let other_build_in_flight =
                    in_flight.iter().any(|r| r.kind == ReservationKind::Build);
                let id = NEXT_RESERVATION_ID.fetch_add(1, Ordering::Relaxed);
                in_flight.push(OutputReservation {
                    id,
                    kind,
                    paths: output_paths.to_vec(),
                    done_rx: None,
                });

                return Ok(ReservationOutcome {
                    guard: OutputReservationGuard { id, done_tx: None },
                    other_build_in_flight,
                });
            }

            waiters
        };

        for mut rx in draining_waiters {
            let _ = rx.wait_for(|&done| done).await;
        }
    }
}

async fn resolve_project_root() -> Result<String> {
    let cwd = crate::pm::with_project(|p| p.cwd());
    Ok(normalize_opfs_path(&cwd).to_string_lossy().to_string())
}

struct EffectivePackConfig {
    config_json: String,
    lazy_dynamic_imports: bool,
    output_path: PathBuf,
    virtual_output_path: PathBuf,
    output_paths: Vec<PathBuf>,
    output_clean: bool,
    watch_ignored: Vec<RcStr>,
    persistent_caching: bool,
    ignore_persistent_cache: bool,
    cache_dir: Option<PathBuf>,
    cache_limits: PersistentCacheLimits,
    eviction_mode: EvictionMode,
    turbopack_gc: Option<bool>,
}

fn parse_eviction_mode(value: Option<&Value>) -> EvictionMode {
    match value {
        None | Some(Value::Null) => EvictionMode::Auto,
        Some(Value::Bool(false)) => EvictionMode::Off,
        Some(Value::Bool(true)) => EvictionMode::Full,
        Some(Value::String(s)) if s.eq_ignore_ascii_case("off") => EvictionMode::Off,
        Some(Value::String(s)) if s.eq_ignore_ascii_case("full") => EvictionMode::Full,
        Some(Value::String(s)) if s.eq_ignore_ascii_case("auto") => EvictionMode::Auto,
        Some(other) => {
            tracing::warn!(
                "Invalid turbopackMemoryEviction value {other}; falling back to \"auto\""
            );
            EvictionMode::Auto
        }
    }
}

fn apply_default_mode_and_hmr(config: &mut Value, dev: bool) -> Result<()> {
    let config_obj = config
        .as_object_mut()
        .ok_or_else(|| anyhow::anyhow!("Invalid configuration: expected a JSON object"))?;

    if config_obj.get("mode").is_none_or(Value::is_null) {
        config_obj.insert(
            "mode".to_string(),
            json!(if dev { "development" } else { "production" }),
        );
    }

    if dev {
        let dev_server = config_obj
            .entry("devServer".to_string())
            .or_insert_with(|| json!({}));
        if dev_server.is_null() {
            *dev_server = json!({});
        }
        let dev_server_obj = dev_server
            .as_object_mut()
            .ok_or_else(|| anyhow::anyhow!("Invalid `devServer`: expected an object"))?;
        if dev_server_obj.get("hot").is_none_or(Value::is_null) {
            dev_server_obj.insert("hot".to_string(), json!(true));
        }
    }

    Ok(())
}

fn extract_output_settings(config: &Value) -> Result<(String, bool, Option<String>)> {
    let config_obj = config
        .as_object()
        .ok_or_else(|| anyhow::anyhow!("Invalid configuration: expected a JSON object"))?;

    let (raw_output_path, output_clean) = match config_obj.get("output") {
        None | Some(Value::Null) => ("dist".to_string(), false),
        Some(Value::Object(output_obj)) => {
            let path = match output_obj.get("path") {
                None | Some(Value::Null) => "dist".to_string(),
                Some(Value::String(s)) => s.clone(),
                Some(_) => anyhow::bail!("Invalid `output.path`: expected a string"),
            };
            let clean = match output_obj.get("clean") {
                None | Some(Value::Null) => false,
                Some(Value::Bool(b)) => *b,
                Some(_) => anyhow::bail!("Invalid `output.clean`: expected a boolean"),
            };
            (path, clean)
        }
        Some(_) => anyhow::bail!("Invalid `output`: expected an object"),
    };

    let raw_server_output_path = match config_obj.get("server") {
        None | Some(Value::Null) => None,
        Some(Value::Object(server_obj)) => match server_obj.get("output") {
            None | Some(Value::Null) => None,
            Some(Value::Object(server_output_obj)) => match server_output_obj.get("path") {
                None | Some(Value::Null) => None,
                Some(Value::String(s)) => Some(s.clone()),
                Some(_) => anyhow::bail!("Invalid `server.output.path`: expected a string"),
            },
            Some(_) => anyhow::bail!("Invalid `server.output`: expected an object"),
        },
        Some(_) => anyhow::bail!("Invalid `server`: expected an object"),
    };

    Ok((raw_output_path, output_clean, raw_server_output_path))
}

fn extract_optional_f64_field(obj: &mut serde_json::Map<String, Value>, key: &str) -> Option<f64> {
    let value = obj.remove(key)?;
    if value.is_null() {
        return None;
    }
    match value.as_f64() {
        Some(n) => Some(n),
        None => {
            tracing::warn!("Invalid `{key}` value {value}; expected a number, using default");
            None
        }
    }
}

#[derive(Clone, Copy, Default)]
struct PersistentCacheOverrides {
    persistent_caching: Option<bool>,
    ignore_persistent_cache: bool,
    max_raw_bytes: Option<f64>,
    max_compressed_bytes: Option<f64>,
}

async fn load_effective_config(
    project_root: &str,
    config: Option<String>,
    dev: bool,
    extra_watch_ignored: Option<Vec<String>>,
    cache_overrides: PersistentCacheOverrides,
) -> Result<EffectivePackConfig> {
    let mut config: Value = if let Some(cfg) = config {
        serde_json::from_str(&cfg).context("Invalid JSON configuration provided")?
    } else {
        let config_path = PathBuf::from(project_root).join("utoopack.json");
        let project = crate::pm::project()?;
        if project.metadata(&config_path).await.is_ok() {
            let config_str = Fs::read_to_string(&config_path.to_string_lossy())
                .await
                .ok()
                .unwrap_or_default();
            serde_json::from_str(&config_str).unwrap_or(json!({}))
        } else {
            json!({})
        }
    };

    // Extract optional JS-only fields before serializing to pack-core `Config`
    // (which enforces `deny_unknown_fields`).
    let mut config_ignored: Vec<String> = Vec::new();
    let mut turbopack_gc: Option<bool> = None;
    let mut config_max_raw_bytes: Option<f64> = None;
    let mut config_max_compressed_bytes: Option<f64> = None;
    if let Some(obj) = config.as_object_mut() {
        if let Some(watch_opts) = obj.remove("watchOptions") {
            if let Some(ignored_arr) = watch_opts.get("ignored").and_then(|v| v.as_array()) {
                for item in ignored_arr {
                    if let Some(s) = item.as_str() {
                        config_ignored.push(s.to_string());
                    }
                }
            }
        }
        if let Some(gc_val) = obj.remove("turbopackGc") {
            if let Some(gc_bool) = gc_val.as_bool() {
                turbopack_gc = Some(gc_bool);
            }
        }
        config_max_raw_bytes = extract_optional_f64_field(obj, "persistentCacheMaxRawBytes");
        config_max_compressed_bytes =
            extract_optional_f64_field(obj, "persistentCacheMaxCompressedBytes");
    }

    // Apply default mode and HMR settings only when omitted or null.
    apply_default_mode_and_hmr(&mut config, dev)?;

    let (raw_output_path, output_clean, raw_server_output_path) = extract_output_settings(&config)?;

    let root_path = Path::new(project_root);
    let output_path = normalize_lexical_path(root_path, &raw_output_path);
    let server_output_path = match raw_server_output_path.as_deref() {
        Some(server_path) => normalize_lexical_path(root_path, server_path),
        None => normalize_lexical_path(&output_path, "server"),
    };
    let output_paths = if server_output_path == output_path {
        vec![output_path.clone()]
    } else {
        vec![output_path.clone(), server_output_path.clone()]
    };

    let config_persistent_caching = config.get("persistentCaching").and_then(Value::as_bool);
    let persistent_caching = cache_overrides
        .persistent_caching
        .or(config_persistent_caching)
        .unwrap_or(false);
    if cache_overrides.ignore_persistent_cache && !persistent_caching {
        tracing::warn!(
            "ignorePersistentCache is true but persistentCaching is disabled; ignoring flag"
        );
    }
    let ignore_persistent_cache = cache_overrides.ignore_persistent_cache && persistent_caching;
    let eviction_mode = parse_eviction_mode(config.get("turbopackMemoryEviction"));
    let raw_cache_dir = config
        .get("cacheDirectory")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .unwrap_or(pack_core::config::DEFAULT_CACHE_DIRECTORY)
        .to_string();
    let normalized_cache_dir = normalize_lexical_path(root_path, &raw_cache_dir);
    let cache_dir = persistent_caching.then_some(normalized_cache_dir);
    let cache_limits = PersistentCacheLimits::resolve(
        cache_overrides.max_raw_bytes.or(config_max_raw_bytes),
        cache_overrides
            .max_compressed_bytes
            .or(config_max_compressed_bytes),
    );

    let mut seen = HashSet::<String>::new();
    let mut watch_ignored = Vec::<RcStr>::new();
    let mut push_ignored = |entry: &str| {
        let trimmed = entry.trim().trim_start_matches("./").trim_end_matches('/');
        if !trimmed.is_empty() && seen.insert(trimmed.to_string()) {
            watch_ignored.push(RcStr::from(trimmed.to_string()));
        }
    };

    // `pack-api` already denies exact root-relative output and cache directories via
    // `denied_paths`, and the wasm watcher filters those exact paths. Do not add `cacheDirectory`
    // to component-matched `watch_ignored`, which would hide unrelated source directories such as
    // `src/cache/index.ts`.
    push_ignored("node_modules");
    push_ignored(".git");
    for entry in config_ignored {
        push_ignored(&entry);
    }
    if let Some(extra) = extra_watch_ignored {
        for entry in extra {
            push_ignored(&entry);
        }
    }

    let virtual_output_path = real_to_virtual_with_root(&output_path, root_path);
    rewrite_config_paths_to_virtual(&mut config, root_path);
    let config_json = serde_json::to_string(&config)?;
    serde_json::from_str::<pack_core::config::Config>(&config_json)
        .with_context(|| format!("Invalid utoopack configuration: {config_json}"))?;
    Ok(EffectivePackConfig {
        config_json,
        lazy_dynamic_imports: dev
            && config.pointer("/devServer/lazyDynamicImports") == Some(&Value::Bool(true)),
        output_path,
        virtual_output_path,
        output_paths,
        output_clean,
        watch_ignored,
        persistent_caching,
        ignore_persistent_cache,
        cache_dir,
        cache_limits,
        eviction_mode,
        turbopack_gc,
    })
}

fn validate_clean_output_dir(project_root: &Path, output_path: &Path) -> Result<PathBuf> {
    let normalized_root = normalize_opfs_path(project_root);
    let normalized_output = normalize_opfs_path(output_path);
    let is_strict_descendant = normalized_output != Path::new("/")
        && normalized_output != normalized_root
        && normalized_output
            .strip_prefix(&normalized_root)
            .is_ok_and(|rel| !rel.as_os_str().is_empty());

    if !is_strict_descendant {
        anyhow::bail!(
            "Refusing to clean unsafe output directory outside project root ({}): {}",
            normalized_root.display(),
            normalized_output.display()
        );
    }

    Ok(normalized_output)
}

async fn clean_output_dir(project_root: &Path, output_path: &Path) -> Result<()> {
    let normalized_output = validate_clean_output_dir(project_root, output_path)?;
    let project = crate::pm::project()?;

    let entries = match project.read_dir(&normalized_output).await {
        Ok(entries) => entries,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => return Ok(()),
        Err(err) => return Err(err.into()),
    };

    if entries.is_empty() {
        return Ok(());
    }

    bump_fs_mutation_version();
    futures::future::try_join_all(entries.into_iter().map(|entry| {
        let entry_path = normalized_output.join(entry.file_name());
        let project = project.clone();
        async move {
            if entry.file_type()?.is_dir() {
                project.remove_dir_all(&entry_path).await?;
            } else {
                project.remove_file(&entry_path).await?;
            }
            Ok::<(), std::io::Error>(())
        }
    }))
    .await?;

    Ok(())
}

fn build_project_options(
    effective: &EffectivePackConfig,
    dev: bool,
    watch_enable: bool,
) -> ProjectOptions {
    let virtual_root: RcStr = VIRTUAL_PROJECT_ROOT.into();
    ProjectOptions {
        root_path: virtual_root.clone(),
        project_path: virtual_root.clone(),
        config: effective.config_json.clone().into(),
        build_id: virtual_root,
        watch: WatchOptions {
            enable: watch_enable,
            ignored: effective.watch_ignored.clone(),
            ..Default::default()
        },
        dev,
        pack_path: rcstr!("./"),
        process_env: LOADER_INPUTS.read().clone(),
    }
}

async fn create_pack_project(
    project_root: String,
    effective: &EffectivePackConfig,
    dev: bool,
    watch_enable: bool,
    start_watcher: bool,
    dependency_tracking: bool,
    on_persistent_cache_save: Option<js_sys::Function>,
) -> Result<Arc<PackProject>> {
    let options = build_project_options(effective, dev, watch_enable);
    let container_name: RcStr = if effective.persistent_caching {
        deterministic_container_name(dev, &effective.virtual_output_path)
    } else {
        format!(
            "utoopack-web-{}-{}",
            if dev { "dev" } else { "build" },
            NEXT_CONTAINER_ID.fetch_add(1, Ordering::Relaxed)
        )
        .into()
    };
    let config_json = effective.config_json.clone();
    let lazy_dynamic_imports = effective.lazy_dynamic_imports;
    let watch_ignored = effective.watch_ignored.clone();
    let output_path = effective.output_path.clone();
    let output_paths = effective.output_paths.clone();
    let persistent_caching = effective.persistent_caching;
    let ignore_persistent_cache = effective.ignore_persistent_cache;
    let cache_dir = effective.cache_dir.clone();
    let cache_limits = effective.cache_limits;
    let eviction_mode = effective.eviction_mode;
    let turbopack_gc = effective.turbopack_gc;

    let (cache_store, loaded_snapshot, startup_state, cache_epoch, read_decode_ms) =
        if let Some(ref dir) = cache_dir {
            let store = PersistentCacheStore::get_or_create(dir.clone());
            let read_start = Instant::now();
            let (snap, state, epoch) = store
                .open_and_load(ignore_persistent_cache, cache_limits)
                .await;
            let elapsed = read_start.elapsed().as_secs_f64() * 1000.0;
            if let StartupCacheState::Invalidated { ref reason_code } = state {
                tracing::warn!("{}", format_invalidation_warning(reason_code.as_deref()));
            }
            (Some(store), snap, state, epoch, elapsed)
        } else {
            (None, None, StartupCacheState::NoCache, 0, 0.0)
        };

    tracing::debug!("ProjectOptions: {:?}", options);

    let cache_store_for_cleanup = cache_store.clone();
    let init_task = runtime().spawn(async move {
        let mut failed_snapshot: Option<SnapshotIdentity> = None;
        let mut hydrated_snapshot: Option<SnapshotIdentity> = None;
        let mut open_cache_stats: Option<PersistentCacheOpenStats> = None;
        let turbo_tasks = if persistent_caching {
            let (raw_opt, compressed_len, loaded_identity) = match loaded_snapshot {
                Some(snap) => {
                    let id = snap.identity(cache_epoch);
                    (Some(snap.raw), snap.compressed_len, Some(id))
                }
                None => (None, 0, None),
            };
            let (slot_label, generation) =
                loaded_identity.map_or(("none", 0), |id| (id.slot.as_str(), id.generation));
            let raw_len = raw_opt.as_ref().map_or(0, Vec::len);
            let hydrate_start = Instant::now();
            let (tt, hit) = create_persistent_turbo_tasks(
                dependency_tracking,
                eviction_mode,
                turbopack_gc,
                raw_opt.as_deref(),
            )?;
            let hydrate_failed = !hit && loaded_identity.is_some();
            if hit {
                hydrated_snapshot = loaded_identity;
            } else {
                failed_snapshot = loaded_identity;
            }
            let hydrate_ms = hydrate_start.elapsed().as_secs_f64() * 1000.0;
            let (state_label, invalidation_reason) =
                resolve_open_cache_state(&startup_state, ignore_persistent_cache, hydrate_failed);
            open_cache_stats = Some(PersistentCacheOpenStats {
                enabled: true,
                hit,
                state: state_label.to_string(),
                slot: loaded_identity.map(|id| id.slot.as_str().to_string()),
                generation: loaded_identity.map(|id| id.generation),
                read_decode_ms: Some(read_decode_ms),
                hydrate_ms: Some(hydrate_ms),
                loaded_raw_bytes: (raw_len > 0).then_some(raw_len),
                loaded_compressed_bytes: (compressed_len > 0).then_some(compressed_len),
                invalidation_reason,
            });
            tracing::info!(
                "[persistent-cache] open: hit={}, state={}, slot={}, generation={}, compressed={}, raw={}, read_decode_ms={:.1}, hydrate_ms={:.1}",
                hit,
                startup_state_label(&startup_state),
                slot_label,
                generation,
                compressed_len,
                raw_len,
                read_decode_ms,
                hydrate_ms,
            );
            tt
        } else {
            create_turbo_tasks(dependency_tracking)?
        };
        let container_res = turbo_tasks
            .run(async move {
                let container_op = ProjectContainer::new_operation(container_name, options.dev);
                ProjectContainer::initialize_with_watcher(container_op, options, start_watcher)
                    .await?;

                container_op.resolve().strongly_consistent().await
            })
            .await;

        let container = match container_res {
            Ok(container) => container,
            Err(err) => {
                return Ok::<
                    (
                        Result<PackProject>,
                        Option<SnapshotIdentity>,
                        Option<SnapshotIdentity>,
                    ),
                    anyhow::Error,
                >((Err(err.into()), failed_snapshot, None));
            }
        };

        Ok((
            Ok(PackProject {
                turbo_tasks,
                container,
                dev,
                lazy_dynamic_imports,
                project_root,
                output_path,
                output_paths,
                config_json,
                watch_ignored,
                persistent_caching,
                cache_dir,
                cache_limits,
                cache_store,
                cache_epoch,
                open_cache_stats,
                dev_persist: None,
            }),
            failed_snapshot,
            hydrated_snapshot,
        ))
    });
    let _operation = OperationGuard::track_tokio(&init_task);
    let (pack_result, failed_snapshot, hydrated_snapshot) = init_task
        .await
        .context("fail to initialize pack project")??;
    let mut updated_epoch = None;
    if let Some(failed_id) = failed_snapshot {
        if let Some(ref store) = cache_store_for_cleanup {
            updated_epoch = store.handle_hydrate_failure(failed_id).await;
        }
    }
    let mut pack_context = pack_result?;
    if let Some(next_epoch) = updated_epoch {
        pack_context.cache_epoch = next_epoch;
    }
    if let Some(hydrated_id) = hydrated_snapshot {
        if let Some(ref store) = pack_context.cache_store {
            store.cleanup_inactive_slot(hydrated_id).await;
        }
    }
    if pack_context.dev {
        if let Some(ref store) = pack_context.cache_store {
            pack_context.dev_persist = Some(DevPersistHandle::spawn(
                store.clone(),
                pack_context.turbo_tasks.clone(),
                pack_context.cache_epoch,
                pack_context.cache_limits,
                on_persistent_cache_save,
            ));
        }
    }

    Ok(Arc::new(pack_context))
}

#[turbo_tasks::value(transparent)]
struct ExpectedOutputAssets(Vec<(RcStr, ResolvedVc<Box<dyn OutputAsset>>)>);

#[turbo_tasks::function(operation, root)]
async fn collect_expected_output_assets_operation(
    container: ResolvedVc<ProjectContainer>,
) -> Result<Vc<ExpectedOutputAssets>> {
    let project = container.project();
    let client_root = project.client_root().owned().await?;
    let client_output = project.dist_root().owned().await?;
    let output_fs = project.output_fs().await?;
    let output_root = project.output_fs().root().owned().await?;

    let all_assets_op = all_assets_from_entries(all_output_assets_operation(container).connect());
    let all_assets = all_assets_op.await?;
    let mut out = Vec::with_capacity(all_assets.len());
    for &asset in all_assets.iter() {
        let path = asset.path().await?;
        let emitted_path = if path.is_inside_ref(&output_root) {
            (*path).clone()
        } else if path.is_inside_ref(&client_root) {
            rebase((*path).clone(), client_root.clone(), client_output.clone())
                .owned()
                .await?
        } else {
            continue;
        };
        let sys_path = output_fs.to_sys_path(&emitted_path);
        out.push((
            RcStr::from(
                normalize_opfs_path(&sys_path)
                    .to_string_lossy()
                    .into_owned(),
            ),
            asset,
        ));
    }
    Ok(Vc::cell(out))
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum OutputAssetSyncMode {
    None,
    MissingOnly,
    Verify,
}

// EffectStateStorage remembers what we emitted, not what another OPFS writer
// may have removed or replaced since then. Only reconcile compiler-owned files.
async fn sync_expected_output_assets(
    pack_project: &PackProject,
    expected_assets: &[(RcStr, ResolvedVc<Box<dyn OutputAsset>>)],
    sync_mode: OutputAssetSyncMode,
) -> Result<()> {
    let real_root = Path::new(&pack_project.project_root);
    let project = crate::pm::project()?;
    let mut targets: Vec<(PathBuf, ResolvedVc<Box<dyn OutputAsset>>)> = Vec::new();
    for (path_str, asset) in expected_assets {
        let path = virtual_to_real_with_root(Path::new(path_str.as_str()), real_root);
        let should_write = match sync_mode {
            OutputAssetSyncMode::Verify => true,
            OutputAssetSyncMode::None => false,
            OutputAssetSyncMode::MissingOnly => project.metadata(&path).await.is_err(),
        };
        if should_write {
            targets.push((path, *asset));
        }
    }

    if targets.is_empty() {
        return Ok(());
    }

    let turbo_tasks = pack_project.turbo_tasks.clone();
    let file_contents = runtime()
        .spawn(async move {
            turbo_tasks
                .run(async move {
                    let mut contents = Vec::with_capacity(targets.len());
                    for (path, asset) in targets {
                        let AssetContent::File(file_content) = *asset.content().await? else {
                            continue;
                        };
                        if let FileContent::Content(file) = &*file_content.await? {
                            contents.push((path, file.content().clone()));
                        }
                    }
                    Ok::<_, anyhow::Error>(contents)
                })
                .await
        })
        .await??;

    if !file_contents.is_empty() {
        let output_fs = crate::pm::OPFS_PROJECT
            .read()
            .clone()
            .context("OpfsProject not initialised")?;
        let mut wrote = false;
        for (path, content) in file_contents {
            let bytes = content.to_bytes();
            if sync_mode == OutputAssetSyncMode::Verify {
                match output_fs.read(&path).await {
                    Ok(current) if current.as_ref() == bytes.as_ref() => continue,
                    Ok(_) => {}
                    Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
                    Err(e) => return Err(e.into()),
                }
            }
            wrote = true;
            if let Some(parent) = path.parent() {
                project.create_dir_all(parent).await?;
            }
            project.write(&path, &bytes).await?;
        }
        if wrote {
            bump_fs_mutation_version();
        }
    }

    Ok(())
}

async fn run_entrypoints_build(
    pack_project: Arc<PackProject>,
    sync_mode: OutputAssetSyncMode,
) -> std::result::Result<(JsValue, bool, f64), wasm_bindgen::JsError> {
    use wasm_bindgen::JsError;

    let project_for_build = pack_project.clone();
    let build_task = runtime().spawn(async move {
        let start = Instant::now();
        let turbo_tasks = project_for_build.turbo_tasks.clone();
        let container = project_for_build.container;
        let (issues, expected_assets, has_fatal_issue) = turbo_tasks
            .run(async move {
                let entrypoints_with_issues_op =
                    get_all_written_entrypoints_with_issues_operation(container);
                let entrypoints_with_issues =
                    read_strongly_consistent_and_apply_effects(entrypoints_with_issues_op, |v| {
                        &v.effects
                    })
                    .await?;

                let EntrypointsWithIssues {
                    entrypoints: _,
                    issues,
                    effects: _,
                } = &*entrypoints_with_issues;

                let has_fatal_issue = issues.iter().any(|i| i.severity <= IssueSeverity::Error);
                let expected = if sync_mode == OutputAssetSyncMode::None || has_fatal_issue {
                    None
                } else {
                    Some(
                        collect_expected_output_assets_operation(container)
                            .read_strongly_consistent()
                            .await?,
                    )
                };

                Ok::<_, anyhow::Error>((issues.clone(), expected, has_fatal_issue))
            })
            .await?;

        let compile_ms = start.elapsed().as_secs_f64() * 1000.0;
        tracing::info!("build finished in {:.1}ms", compile_ms);

        let result = {
            let real_root =
                crate::virtual_root::absolute_opfs_root(&project_for_build.project_root);
            TurbopackResult {
                issues: issues
                    .iter()
                    .map(|i| Issue::from_plain_with_root(i, real_root.as_deref()))
                    .collect(),
                persistent_cache_stats: None,
            }
        };
        let json_str =
            serde_json::to_string(&result).map_err(|e| anyhow::anyhow!(e.to_string()))?;
        Ok::<
            (
                String,
                Option<turbo_tasks::ReadRef<ExpectedOutputAssets>>,
                bool,
                f64,
            ),
            anyhow::Error,
        >((json_str, expected_assets, has_fatal_issue, compile_ms))
    });
    let _operation = OperationGuard::track_tokio(&build_task);
    let (json_str, expected_assets, has_fatal_issue, compile_ms) = build_task
        .await
        .map_err(|error| {
            if error.is_cancelled() {
                JsError::new("AbortError: build was disposed")
            } else {
                JsError::new(&crate::virtual_root::unmap_virtual_paths_in_text(&format!(
                    "Failed to run build task: {error:?}"
                )))
            }
        })?
        .map_err(|e| to_pack_js_error(&e))?;

    if let Some(expected_assets) = expected_assets {
        sync_expected_output_assets(&pack_project, &expected_assets, sync_mode)
            .await
            .map_err(|e| to_pack_js_error(&e))?;
    }

    let js_val = js_sys::JSON::parse(&json_str)
        .map_err(|e| JsError::new(&format!("Failed to parse JSON: {:?}", e)))?;
    Ok((js_val, has_fatal_issue, compile_ms))
}

fn watch_ignored_equivalent(a: &[RcStr], b: &[RcStr]) -> bool {
    a.len() == b.len() && a.iter().all(|item| b.contains(item))
}

fn find_and_touch_matching_build_project(
    project_root: &str,
    config_json: &str,
    watch_ignored: &[RcStr],
    persistent_caching: bool,
    cache_dir: &Option<PathBuf>,
    cache_limits: PersistentCacheLimits,
) -> Option<Arc<PackProject>> {
    let matched = {
        let mut build_guard = GLOBAL_BUILD_PROJECTS.write();
        let idx = build_guard.iter().position(|existing| {
            existing.project_root == project_root
                && existing.config_json == config_json
                && watch_ignored_equivalent(&existing.watch_ignored, watch_ignored)
                && existing.persistent_caching == persistent_caching
                && existing.cache_dir == *cache_dir
                && existing.cache_limits == cache_limits
        })?;
        let matched = build_guard.remove(idx);
        build_guard.push(matched.clone());
        matched
    };
    refresh_update_info_target();
    Some(matched)
}

async fn init_and_store_build_project(
    project_root: String,
    effective: &EffectivePackConfig,
) -> Result<Arc<PackProject>> {
    let created =
        create_pack_project(project_root, effective, false, true, true, true, None).await?;

    let evicted = {
        // Always acquire IN_FLIGHT_OUTPUTS -> GLOBAL_DEV_PROJECT -> GLOBAL_BUILD_PROJECTS.
        let mut in_flight = IN_FLIGHT_OUTPUTS.write();
        let mut build_guard = GLOBAL_BUILD_PROJECTS.write();

        let mut removed = Vec::new();
        let mut remaining = Vec::with_capacity(build_guard.len() + 1);
        for existing in build_guard.drain(..) {
            if has_overlapping_paths(&existing.output_paths, &created.output_paths) {
                removed.push(existing);
            } else {
                remaining.push(existing);
            }
        }
        remaining.push(created.clone());
        while remaining.len() > MAX_CACHED_BUILD_PROJECTS {
            removed.push(remaining.remove(0));
        }
        *build_guard = remaining;

        push_draining_reservations_locked(&mut in_flight, removed)
    };
    refresh_update_info_target();

    if let Err(err) = finish_retired_slots(evicted).await {
        tracing::warn!("Failed to shut down evicted build container: {:?}", err);
    }
    Ok(created)
}

/// Build operation.
pub async fn build(options: BuildOptions) -> std::result::Result<JsValue, wasm_bindgen::JsError> {
    bump_fs_mutation_version();
    let project_root = resolve_project_root()
        .await
        .map_err(|e| to_pack_js_error(&e))?;
    let effective = load_effective_config(
        &project_root,
        options.config_string(),
        false,
        options.watch_ignored.clone(),
        PersistentCacheOverrides {
            persistent_caching: options.persistent_caching,
            ignore_persistent_cache: options.ignore_persistent_cache,
            max_raw_bytes: options.persistent_cache_max_raw_bytes,
            max_compressed_bytes: options.persistent_cache_max_compressed_bytes,
        },
    )
    .await
    .map_err(|e| to_pack_js_error(&e))?;

    if effective.output_clean {
        validate_clean_output_dir(Path::new(&project_root), &effective.output_path)
            .map_err(|e| to_pack_js_error(&e))?;
    }

    let reservation =
        reserve_output_paths_waiting(ReservationKind::Build, &effective.output_paths, true)
            .await
            .map_err(|e| to_pack_js_error(&e))?;
    let _reservation_guard = reservation.guard;

    if reservation.other_build_in_flight {
        // Concurrent build mode: use an isolated ephemeral container without dependency tracking,
        // filesystem watching, or persistent cache access so primary cached compilers and live dev
        // sessions stay intact, while keeping `watch.enable = true` so `devServer.hot: true`
        // preserves HMR/Refresh codegen (any ephemeral loader worker is closed on
        // `shutdown_pack_project`).
        stop_overlapping_build_projects(&effective.output_paths)
            .await
            .map_err(|e| to_pack_js_error(&e))?;
        if effective.output_clean {
            clean_output_dir(Path::new(&project_root), &effective.output_path)
                .await
                .map_err(|e| to_pack_js_error(&e))?;
        }
        let ephemeral_effective = EffectivePackConfig {
            config_json: effective.config_json.clone(),
            lazy_dynamic_imports: false,
            output_path: effective.output_path.clone(),
            virtual_output_path: effective.virtual_output_path.clone(),
            output_paths: effective.output_paths.clone(),
            output_clean: effective.output_clean,
            watch_ignored: effective.watch_ignored.clone(),
            persistent_caching: false,
            ignore_persistent_cache: false,
            cache_dir: None,
            cache_limits: effective.cache_limits,
            eviction_mode: effective.eviction_mode,
            turbopack_gc: effective.turbopack_gc,
        };
        let ephemeral_project = create_pack_project(
            project_root,
            &ephemeral_effective,
            false,
            true,
            false,
            false,
            None,
        )
        .await
        .map_err(|e| to_pack_js_error(&e))?;
        let build_res =
            run_entrypoints_build(ephemeral_project.clone(), OutputAssetSyncMode::None).await;
        if let Err(err) = shutdown_pack_project(ephemeral_project).await {
            tracing::warn!("Failed to shut down ephemeral build container: {:?}", err);
        }
        return build_res.map(|(js_val, _, _)| js_val);
    }

    if options.cleanup || effective.ignore_persistent_cache {
        if effective.ignore_persistent_cache {
            tracing::info!(
                "ignorePersistentCache: disposing cached build compiler instances for cold rebuild"
            );
        } else {
            tracing::info!("cleanup: disposing cached build compiler instances");
        }
        stop_build_projects()
            .await
            .map_err(|e| to_pack_js_error(&e))?;
    }

    let (pack_project, sync_mode) = if effective.ignore_persistent_cache {
        if effective.output_clean {
            clean_output_dir(Path::new(&project_root), &effective.output_path)
                .await
                .map_err(|e| to_pack_js_error(&e))?;
        }
        let project = init_and_store_build_project(project_root, &effective)
            .await
            .map_err(|e| to_pack_js_error(&e))?;
        (project, OutputAssetSyncMode::None)
    } else {
        match find_and_touch_matching_build_project(
            &project_root,
            &effective.config_json,
            &effective.watch_ignored,
            effective.persistent_caching,
            &effective.cache_dir,
            effective.cache_limits,
        ) {
            Some(existing) => {
                if effective.output_clean {
                    clean_output_dir(Path::new(&project_root), &effective.output_path)
                        .await
                        .map_err(|e| to_pack_js_error(&e))?;
                }
                (
                    existing,
                    if effective.output_clean {
                        OutputAssetSyncMode::MissingOnly
                    } else {
                        OutputAssetSyncMode::Verify
                    },
                )
            }
            None => {
                stop_different_root_build_projects(&project_root)
                    .await
                    .map_err(|e| to_pack_js_error(&e))?;
                stop_overlapping_build_projects(&effective.output_paths)
                    .await
                    .map_err(|e| to_pack_js_error(&e))?;
                if effective.output_clean {
                    clean_output_dir(Path::new(&project_root), &effective.output_path)
                        .await
                        .map_err(|e| to_pack_js_error(&e))?;
                }
                let project = init_and_store_build_project(project_root, &effective)
                    .await
                    .map_err(|e| to_pack_js_error(&e))?;
                (project, OutputAssetSyncMode::None)
            }
        }
    };

    let (js_result, has_fatal_issue, compile_ms) =
        run_entrypoints_build(pack_project.clone(), sync_mode).await?;
    let mut save_stats: Option<PersistentCacheSaveStats> = None;
    if !has_fatal_issue {
        if let Some(ref cache_store) = pack_project.cache_store {
            let _save_guard = track_in_flight_cache_save();
            match cache_store
                .save_snapshot(
                    &pack_project.turbo_tasks,
                    pack_project.cache_epoch,
                    pack_project.cache_limits,
                )
                .await
            {
                Ok(stats) => save_stats = Some(stats),
                Err(err) => {
                    tracing::warn!("[persistent-cache] failed to save snapshot: {err:?}");
                    save_stats = Some(PersistentCacheSaveStats::failed(err.to_string()));
                }
            }
        }
    } else if pack_project.open_cache_stats.is_some() {
        save_stats = Some(PersistentCacheSaveStats::status_only("skipped"));
    }
    if let Some(ref open_stats) = pack_project.open_cache_stats {
        let stats =
            PersistentCacheStats::from_parts(open_stats, Some(compile_ms), save_stats.as_ref());
        if let Ok(stats_json) = serde_json::to_string(&stats) {
            if let Ok(stats_val) = js_sys::JSON::parse(&stats_json) {
                let _ = js_sys::Reflect::set(
                    &js_result,
                    &JsValue::from_str("persistentCacheStats"),
                    &stats_val,
                );
            }
        }
    }
    Ok(js_result)
}

/// Subscribe to entrypoints changes.
/// This will watch for file changes and automatically rebuild, calling the callback with results.
/// Should be used for dev mode instead of manually calling build after file saves.
/// Returns a RootTask that must be held by JS to keep the subscription active.
pub async fn project_entrypoints_subscribe(
    config: Option<String>,
    watch_ignored: Option<Vec<String>>,
    persistent_caching: Option<bool>,
    ignore_persistent_cache: Option<bool>,
    persistent_cache_max_raw_bytes: Option<f64>,
    persistent_cache_max_compressed_bytes: Option<f64>,
    callback: js_sys::Function,
    on_persistent_cache_save: Option<js_sys::Function>,
) -> Result<RootTask, wasm_bindgen::JsError> {
    use wasm_bindgen::JsError;

    let project_root = resolve_project_root()
        .await
        .map_err(|e| to_pack_js_error(&e))?;
    let effective = load_effective_config(
        &project_root,
        config,
        true,
        watch_ignored,
        PersistentCacheOverrides {
            persistent_caching,
            ignore_persistent_cache: ignore_persistent_cache.unwrap_or(false),
            max_raw_bytes: persistent_cache_max_raw_bytes,
            max_compressed_bytes: persistent_cache_max_compressed_bytes,
        },
    )
    .await
    .map_err(|e| to_pack_js_error(&e))?;

    if effective.output_clean {
        validate_clean_output_dir(Path::new(&project_root), &effective.output_path)
            .map_err(|e| to_pack_js_error(&e))?;
    }

    // Reserve target outputs before stopping any active session so an overlapping in-flight
    // build() is rejected without tearing down a healthy existing dev() session.
    let dev_reservation =
        reserve_output_paths_waiting(ReservationKind::DevStarting, &effective.output_paths, false)
            .await
            .map_err(|e| to_pack_js_error(&e))?
            .guard;

    stop_dev_project().await.map_err(|e| to_pack_js_error(&e))?;
    if effective.ignore_persistent_cache {
        stop_build_projects()
            .await
            .map_err(|e| to_pack_js_error(&e))?;
    } else {
        stop_different_root_build_projects(&project_root)
            .await
            .map_err(|e| to_pack_js_error(&e))?;
        stop_overlapping_build_projects(&effective.output_paths)
            .await
            .map_err(|e| to_pack_js_error(&e))?;
    }

    let dev_init_res: Result<Arc<PackProject>> = async {
        if effective.output_clean {
            clean_output_dir(Path::new(&project_root), &effective.output_path).await?;
        }
        create_pack_project(
            project_root,
            &effective,
            true,
            true,
            true,
            true,
            on_persistent_cache_save,
        )
        .await
    }
    .await;

    let pack_project = match dev_init_res {
        Ok(project) => project,
        Err(err) => {
            return Err(to_pack_js_error(&err));
        }
    };

    let turbo_tasks = pack_project.turbo_tasks.clone();
    let container = pack_project.container;
    let project_root_for_issues = pack_project.project_root.clone();

    let (tx, mut rx) = unbounded_channel::<(String, bool, f64)>();

    let turbo_tasks_clone = turbo_tasks.clone();
    let task_id = match runtime()
        .spawn(async move {
            turbo_tasks_clone.spawn_root_task(move || {
                let tx = tx.clone();
                let project_root_for_issues = project_root_for_issues.clone();
                async move {
                    let start = Instant::now();
                    tracing::info!("dev build started...");
                    bump_fs_mutation_version();

                    let entrypoints_with_issues_op =
                        get_all_written_entrypoints_with_issues_operation(container);
                    let entrypoints_with_issues = read_strongly_consistent_and_apply_effects(
                        entrypoints_with_issues_op,
                        |v| &v.effects,
                    )
                    .await?;
                    let EntrypointsWithIssues {
                        entrypoints: _,
                        issues,
                        effects: _,
                    } = &*entrypoints_with_issues;

                    let compile_ms = start.elapsed().as_secs_f64() * 1000.0;
                    tracing::info!("dev build finished in {:.1}ms", compile_ms);

                    let has_fatal_issue = issues.iter().any(|i| i.severity <= IssueSeverity::Error);
                    let real_root =
                        crate::virtual_root::absolute_opfs_root(&project_root_for_issues);
                    let turbopack_result = TurbopackResult {
                        issues: issues
                            .iter()
                            .map(|i| Issue::from_plain_with_root(i, real_root.as_deref()))
                            .collect(),
                        persistent_cache_stats: None,
                    };

                    // Send result through channel
                    if let Ok(json_str) = serde_json::to_string(&turbopack_result) {
                        if let Err(e) = tx.send((json_str, has_fatal_issue, compile_ms)) {
                            tracing::error!("entrypointsSubscribe failed to send: {:?}", e);
                        }
                    }

                    // Return Completion to keep the task alive for re-execution
                    Ok(Completion::new())
                }
            })
        })
        .await
    {
        Ok(task_id) => task_id,
        Err(e) => {
            let _ = shutdown_pack_project(pack_project).await;
            return Err(JsError::new(
                &crate::virtual_root::unmap_virtual_paths_in_text(&format!(
                    "Failed to spawn root task: {e:?}"
                )),
            ));
        }
    };

    {
        let mut in_flight = IN_FLIGHT_OUTPUTS.write();
        let mut dev_guard = GLOBAL_DEV_PROJECT.write();
        *dev_guard = Some(pack_project.clone());
        in_flight.retain(|r| r.id != dev_reservation.id);
    }
    refresh_update_info_target();

    // Spawn a receiver loop on the MAIN THREAD (local) to forward messages to JS callback.
    // We cannot use runtime().spawn() here because `callback` (js_sys::Function) is !Send.
    let turbo_tasks_for_receiver = turbo_tasks.clone();
    let dev_persist = pack_project.dev_persist.clone();
    let cache_store = pack_project.cache_store.clone();
    let cache_limits = pack_project.cache_limits;
    let open_cache_stats = pack_project.open_cache_stats.clone();
    wasm_bindgen_futures::spawn_local(async move {
        while let Some((json_str, has_fatal_issue, compile_ms)) = rx.recv().await {
            // Decide persistence status once per update before invoking JS `onUpdate` so an
            // immediate `session.close()` inside or right after `onUpdate` still flushes when
            // no circuit breaker is open, while skipping redundant `mark_dirty()` wake-ups once
            // a circuit breaker has already tripped.
            let save_stats = if has_fatal_issue || dev_persist.is_none() {
                PersistentCacheSaveStats::status_only("skipped")
            } else if let Some(circuit_stats) = cache_store
                .as_ref()
                .and_then(|store| store.open_circuit_save_stats(cache_limits))
            {
                circuit_stats
            } else {
                if let Some(ref handle) = dev_persist {
                    handle.mark_dirty();
                }
                PersistentCacheSaveStats::status_only("pending-async")
            };
            // Deliver updates to JS immediately; persistent cache writes run on a debounced
            // background handle and are flushed on `stopDev()`/`dispose()`.
            if let Ok(js_value) = js_sys::JSON::parse(&json_str) {
                if let Some(ref open_stats) = open_cache_stats {
                    let stats = PersistentCacheStats::from_parts(
                        open_stats,
                        Some(compile_ms),
                        Some(&save_stats),
                    );
                    if let Ok(stats_json) = serde_json::to_string(&stats) {
                        if let Ok(stats_val) = js_sys::JSON::parse(&stats_json) {
                            let _ = js_sys::Reflect::set(
                                &js_value,
                                &JsValue::from_str("persistentCacheStats"),
                                &stats_val,
                            );
                        }
                    }
                }
                let _ = callback.call1(&wasm_bindgen::JsValue::NULL, &js_value);
            }
        }
        if let Some(ref handle) = dev_persist {
            handle.flush_and_stop().await;
        }
        drop(turbo_tasks_for_receiver); // Keep turbo_tasks alive until subscription ends
    });
    Ok(RootTask {
        turbo_tasks,
        task_id,
    })
}

// The default ident-based filename stays stable. A [contenthash] suffix
// changes when activation rewrites the manifest requested by the entry.
fn hashed_manifest_stem(path: &str) -> Option<&str> {
    let (stem, hash) = path.strip_suffix(".js")?.rsplit_once('.')?;
    (hash.len() >= 6 && hash.bytes().all(|c| c.is_ascii_hexdigit())).then_some(stem)
}

/// Activate only preview requests inside the current dev output. Return a
/// replacement path when the entry still points to a pre-activation hash.
pub async fn resolve_lazy_chunk(path: &str) -> Result<Option<String>> {
    let Some(project) = GLOBAL_DEV_PROJECT.read().clone() else {
        return Ok(None);
    };
    if !project.lazy_dynamic_imports {
        return Ok(None);
    }
    let root = Path::new(&project.project_root);
    let requested = normalize_lexical_path(root, path);
    let Ok(relative) = requested.strip_prefix(&project.output_path) else {
        return Ok(None);
    };
    let chunk_path = RcStr::from(relative.to_string_lossy().into_owned());
    let container = project.container;
    let turbo_tasks = project.turbo_tasks.clone();
    let virtual_path = real_to_virtual_with_root(&requested, root);
    let task = runtime().spawn(async move {
        turbo_tasks
            .run(async move {
                if !*activate_lazy_chunk_operation(chunk_path)
                    .read_strongly_consistent()
                    .await?
                {
                    return Ok(None);
                }
                read_strongly_consistent_and_apply_effects(
                    get_all_written_entrypoints_with_issues_operation(container),
                    |v| &v.effects,
                )
                .await?;
                let Some(stem) = virtual_path.to_str().and_then(hashed_manifest_stem) else {
                    return Ok(None);
                };
                // Use this compilation's assets, never a stale file from OPFS.
                let current = collect_expected_output_assets_operation(container)
                    .read_strongly_consistent()
                    .await?;
                Ok(current.iter().find_map(|(path, _)| {
                    (hashed_manifest_stem(path) == Some(stem)).then(|| path.to_string())
                }))
            })
            .await
    });
    let _operation = OperationGuard::track_tokio(&task);
    Ok(task.await??)
}

/// Write all entrypoints to disk.
/// Should be called after receiving entrypoints from entrypointsSubscribe callback.
pub fn project_write_all_to_disk(callback: js_sys::Function) {
    wasm_bindgen_futures::spawn_local(async move {
        let pack_project = match GLOBAL_DEV_PROJECT
            .read()
            .as_ref()
            .cloned()
            .or_else(|| GLOBAL_BUILD_PROJECTS.read().last().cloned())
        {
            Some(p) => p,
            None => {
                tracing::warn!("writeAllToDisk: pack project not initialized");
                return;
            }
        };

        let turbo_tasks = pack_project.turbo_tasks.clone();
        let container = pack_project.container;
        let project_root_for_issues = pack_project.project_root.clone();

        let result = runtime()
            .spawn(async move {
                turbo_tasks
                    .run(async move {
                        // Use get_all_written_entrypoints_with_issues_operation to write output to disk
                        let entrypoints_with_issues_op =
                            get_all_written_entrypoints_with_issues_operation(container);
                        let entrypoints_with_issues = read_strongly_consistent_and_apply_effects(
                            entrypoints_with_issues_op,
                            |v| &v.effects,
                        )
                        .await?;
                        let EntrypointsWithIssues {
                            entrypoints: _,
                            issues,
                            effects: _,
                        } = &*entrypoints_with_issues;

                        Ok::<_, anyhow::Error>(issues.clone())
                    })
                    .await
            })
            .await;

        let result = match result {
            Ok(inner) => inner,
            Err(e) => {
                tracing::error!("writeAllToDisk spawn error: {:?}", e);
                return;
            }
        };

        match result {
            Ok(issues) => {
                let real_root = crate::virtual_root::absolute_opfs_root(&project_root_for_issues);
                let turbopack_result = TurbopackResult {
                    issues: issues
                        .iter()
                        .map(|i| Issue::from_plain_with_root(i, real_root.as_deref()))
                        .collect(),
                    persistent_cache_stats: None,
                };

                if let Ok(json_str) = serde_json::to_string(&turbopack_result) {
                    if let Ok(js_value) = js_sys::JSON::parse(&json_str) {
                        let _ = callback.call1(&wasm_bindgen::JsValue::NULL, &js_value);
                    }
                }
            }
            Err(e) => {
                tracing::error!("writeAllToDisk error: {:?}", e);
            }
        }
    });
}

pub async fn project_hmr_events(
    identifier: String,
    callback: js_sys::Function,
    expected_version: Option<String>,
) -> Result<RootTask, wasm_bindgen::JsError> {
    use wasm_bindgen::JsError;

    let identifier: RcStr = identifier.into();
    let expected_version: Option<RcStr> = expected_version.map(Into::into);

    let pack_project = GLOBAL_DEV_PROJECT
        .read()
        .as_ref()
        .cloned()
        .ok_or_else(|| JsError::new("dev pack project not initialized"))?;

    let turbo_tasks = pack_project.turbo_tasks.clone();
    let container = pack_project.container;
    let project_root_for_issues = pack_project.project_root.clone();
    let check_expected_version = Arc::new(AtomicBool::new(expected_version.is_some()));
    let session = TransientInstance::new(expected_version);

    // Create channel for communication between root task and JS callback
    let (tx, mut rx) = unbounded_channel::<String>();

    // Spawn a root task that will be re-executed when dependencies change
    let turbo_tasks_clone = turbo_tasks.clone();
    let task_id = runtime()
        .spawn({
            let identifier = identifier.clone();
            let session = session.clone();
            let check_expected_version = check_expected_version.clone();
            let project_root_for_issues = project_root_for_issues.clone();
            async move {
                turbo_tasks_clone.spawn_root_task(move || {
                    let identifier = identifier.clone();
                    let session = session.clone();
                    let check_expected_version = check_expected_version.clone();
                    let tx = tx.clone();
                    let project_root_for_issues = project_root_for_issues.clone();
                    async move {
                        let err_identifier = identifier.clone();
                        let res: Result<Vc<Completion>> = async move {
                            tracing::debug!("hmrSubscribe root task executing for {}", identifier);

                            let should_check_expected_version =
                                check_expected_version.load(Ordering::Acquire);
                            let subscription = hmr_subscription_state_operation(
                                container,
                                identifier.clone(),
                                session,
                                should_check_expected_version,
                            )
                            .read_strongly_consistent()
                            .await?;
                            let state = subscription.state;

                            let update_op = hmr_update_with_issues_operation(
                                subscription.project,
                                identifier.clone(),
                                state,
                            );
                            let update =
                                read_strongly_consistent_and_apply_effects(update_op, |v| {
                                    &v.effects
                                })
                                .await?;
                            let HmrUpdateWithIssues {
                                update,
                                issues,
                                effects: _,
                            } = &*update;

                            // Advancing the baseline can immediately re-run this task,
                            // before the JS callback receives the initial catch-up.
                            check_expected_version.store(false, Ordering::Release);

                            // Update the version state (same as NAPI)
                            match &**update {
                                Update::Missing | Update::None => {}
                                Update::Total(TotalUpdate { to }) => {
                                    state.set(to.clone()).await?;
                                }
                                Update::Partial(PartialUpdate { to, .. }) => {
                                    state.set(to.clone()).await?;
                                }
                            }

                            // Convert issues to JSON (matching NAPI's NapiIssue format)
                            let real_root =
                                crate::virtual_root::absolute_opfs_root(&project_root_for_issues);
                            let issues_json: Vec<_> = issues
                                .iter()
                                .map(|issue| {
                                    Issue::from_plain_with_root(issue, real_root.as_deref())
                                })
                                .collect();

                            let result_json = match &**update {
                                Update::Partial(PartialUpdate { instruction, .. })
                                    if !subscription.version_mismatch =>
                                {
                                    serde_json::json!({
                                        "type": "partial",
                                        "resource": { "path": identifier.to_string() },
                                        "instruction": *instruction,
                                        "issues": issues_json
                                    })
                                }
                                Update::None if !subscription.version_mismatch => {
                                    serde_json::json!({
                                        "type": "issues",
                                        "resource": { "path": identifier.to_string() },
                                        "issues": issues_json
                                    })
                                }
                                Update::Missing if !subscription.version_mismatch => {
                                    serde_json::json!({
                                        "type": "notFound",
                                        "resource": { "path": identifier.to_string() },
                                        "issues": []
                                    })
                                }
                                _ => serde_json::json!({
                                    "type": "restart",
                                    "resource": { "path": identifier.to_string() },
                                    "issues": issues_json
                                }),
                            };

                            tracing::debug!("hmrSubscribe sending update for {}", identifier);
                            if let Ok(json_str) = serde_json::to_string(&result_json) {
                                let _ = tx.send(json_str);
                            }

                            Ok(Completion::new())
                        }
                        .await;
                        if let Err(ref err) = res {
                            tracing::error!(
                                "hmrSubscribe root task failed for {}: {:?}",
                                err_identifier,
                                err
                            );
                        }
                        res
                    }
                })
            }
        })
        .await
        .map_err(|e| {
            JsError::new(&crate::virtual_root::unmap_virtual_paths_in_text(&format!(
                "Failed to spawn root task: {:?}",
                e
            )))
        })?;

    // Spawn receiver loop on main thread to forward messages to JS callback
    let turbo_tasks_for_receiver = turbo_tasks.clone();
    wasm_bindgen_futures::spawn_local(async move {
        while let Some(json_str) = rx.recv().await {
            tracing::debug!("hmrSubscribe received update, calling JS callback");
            if let Ok(js_value) = js_sys::JSON::parse(&json_str) {
                let _ = callback.call1(&JsValue::NULL, &js_value);
            }
        }
        drop(turbo_tasks_for_receiver);
    });
    Ok(RootTask {
        turbo_tasks,
        task_id,
    })
}

enum UpdateSubscriberPhase {
    Idle,
    Running {
        duration: Duration,
        tasks: usize,
    },
    Aggregating {
        duration: Duration,
        tasks: usize,
        timer_generation: u64,
        _cancel_tx: tokio::sync::oneshot::Sender<()>,
    },
}

struct UpdateInfoSubscriber {
    id: u32,
    aggregation_ms: u32,
    callback: js_sys::Function,
    phase: UpdateSubscriberPhase,
}

#[derive(Default)]
struct UpdateInfoHub {
    next_subscriber_id: u32,
    next_timer_generation: u64,
    reader_running: bool,
    burst_in_progress: bool,
    subscribers: Vec<UpdateInfoSubscriber>,
}

thread_local! {
    static UPDATE_INFO_HUB: RefCell<UpdateInfoHub> = RefCell::new(UpdateInfoHub::default());
}

fn update_start_payload() -> serde_json::Value {
    serde_json::json!({
        "updateType": "start",
        "value": null
    })
}

fn update_end_payload(duration: Duration, tasks: usize) -> serde_json::Value {
    serde_json::json!({
        "updateType": "end",
        "value": {
            "duration": duration.as_millis() as u32,
            "tasks": tasks as u32
        }
    })
}

fn deliver_update_messages(deliveries: Vec<(js_sys::Function, serde_json::Value)>) {
    for (callback, payload) in deliveries {
        if let Ok(json_str) = serde_json::to_string(&payload) {
            if let Ok(js_value) = js_sys::JSON::parse(&json_str) {
                let _ = callback.call1(&JsValue::NULL, &js_value);
            }
        }
    }
}

fn on_update_burst_start() {
    let deliveries = UPDATE_INFO_HUB.with(|hub| {
        let mut h = hub.borrow_mut();
        h.burst_in_progress = true;
        let mut out = Vec::new();
        for sub in &mut h.subscribers {
            match std::mem::replace(&mut sub.phase, UpdateSubscriberPhase::Idle) {
                UpdateSubscriberPhase::Idle => {
                    sub.phase = UpdateSubscriberPhase::Running {
                        duration: Duration::ZERO,
                        tasks: 0,
                    };
                    out.push((sub.callback.clone(), update_start_payload()));
                }
                UpdateSubscriberPhase::Running { duration, tasks }
                | UpdateSubscriberPhase::Aggregating {
                    duration, tasks, ..
                } => {
                    // Dropping `_cancel_tx` from `Aggregating` cancels its pending JS timer and
                    // continues accumulating into the same `start -> end` window.
                    sub.phase = UpdateSubscriberPhase::Running { duration, tasks };
                }
            }
        }
        out
    });
    deliver_update_messages(deliveries);
}

fn on_subscriber_aggregation_elapsed(subscriber_id: u32, expected_generation: u64) {
    let delivery = UPDATE_INFO_HUB.with(|hub| {
        let mut h = hub.borrow_mut();
        let sub = h.subscribers.iter_mut().find(|s| s.id == subscriber_id)?;
        let is_matching = matches!(
            sub.phase,
            UpdateSubscriberPhase::Aggregating {
                timer_generation,
                ..
            } if timer_generation == expected_generation
        );
        if !is_matching {
            return None;
        }
        match std::mem::replace(&mut sub.phase, UpdateSubscriberPhase::Idle) {
            UpdateSubscriberPhase::Aggregating {
                duration, tasks, ..
            } => Some((sub.callback.clone(), update_end_payload(duration, tasks))),
            _ => None,
        }
    });
    if let Some(item) = delivery {
        deliver_update_messages(vec![item]);
    }
}

fn on_update_burst_done(burst_duration: Duration, burst_tasks: usize) {
    let (deliveries, timers_to_arm) = UPDATE_INFO_HUB.with(|hub| {
        let mut h = hub.borrow_mut();
        h.burst_in_progress = false;
        let mut out = Vec::new();
        let mut timers = Vec::new();
        let mut next_gen = h.next_timer_generation;
        for sub in &mut h.subscribers {
            let (prev_duration, prev_tasks) =
                match std::mem::replace(&mut sub.phase, UpdateSubscriberPhase::Idle) {
                    UpdateSubscriberPhase::Idle => continue,
                    UpdateSubscriberPhase::Running { duration, tasks }
                    | UpdateSubscriberPhase::Aggregating {
                        duration, tasks, ..
                    } => (duration, tasks),
                };
            let total_duration = prev_duration.saturating_add(burst_duration);
            let total_tasks = prev_tasks.saturating_add(burst_tasks);
            if sub.aggregation_ms == 0 {
                sub.phase = UpdateSubscriberPhase::Idle;
                out.push((
                    sub.callback.clone(),
                    update_end_payload(total_duration, total_tasks),
                ));
            } else {
                next_gen = next_gen.wrapping_add(1);
                let timer_generation = next_gen;
                let (cancel_tx, cancel_rx) = tokio::sync::oneshot::channel();
                sub.phase = UpdateSubscriberPhase::Aggregating {
                    duration: total_duration,
                    tasks: total_tasks,
                    timer_generation,
                    _cancel_tx: cancel_tx,
                };
                timers.push((sub.id, sub.aggregation_ms, timer_generation, cancel_rx));
            }
        }
        h.next_timer_generation = next_gen;
        (out, timers)
    });

    deliver_update_messages(deliveries);

    for (subscriber_id, aggregation_ms, timer_generation, cancel_rx) in timers_to_arm {
        wasm_bindgen_futures::spawn_local(async move {
            let sleep_fut =
                std::pin::pin!(crate::persistent_cache_dev::sleep_ms_local(aggregation_ms));
            let cancel_fut = std::pin::pin!(cancel_rx);
            if matches!(
                futures::future::select(sleep_fut, cancel_fut).await,
                futures::future::Either::Left(((), _))
            ) {
                on_subscriber_aggregation_elapsed(subscriber_id, timer_generation);
            }
        });
    }
}

pub(crate) fn clear_update_info_subscribers() {
    let dropped_subscribers = UPDATE_INFO_HUB.with(|hub| {
        let mut h = hub.borrow_mut();
        h.burst_in_progress = false;
        std::mem::take(&mut h.subscribers)
    });
    drop(dropped_subscribers);
}

fn on_update_target_switched(disposed: bool) {
    if disposed {
        clear_update_info_subscribers();
        return;
    }
    let deliveries = UPDATE_INFO_HUB.with(|hub| {
        let mut h = hub.borrow_mut();
        h.burst_in_progress = false;
        let mut out = Vec::new();
        for sub in &mut h.subscribers {
            match std::mem::replace(&mut sub.phase, UpdateSubscriberPhase::Idle) {
                UpdateSubscriberPhase::Idle => {}
                UpdateSubscriberPhase::Running { duration, tasks }
                | UpdateSubscriberPhase::Aggregating {
                    duration, tasks, ..
                } => {
                    out.push((sub.callback.clone(), update_end_payload(duration, tasks)));
                }
            }
        }
        out
    });
    deliver_update_messages(deliveries);
}

async fn run_update_info_reader() {
    let mut target_rx = UPDATE_INFO_TARGET.0.subscribe();

    loop {
        let turbo_tasks = {
            let current = target_rx.borrow_and_update().clone();
            match current {
                UpdateInfoTarget::Active(tt) => tt,
                UpdateInfoTarget::Idle | UpdateInfoTarget::Disposed => {
                    if matches!(current, UpdateInfoTarget::Disposed) {
                        on_update_target_switched(true);
                    }
                    if target_rx.changed().await.is_err() {
                        on_update_target_switched(true);
                        break;
                    }
                    continue;
                }
            }
        };

        let tt_for_start = turbo_tasks.clone();
        let mut cancel_rx = target_rx.clone();
        // Always pass `Duration::ZERO` on Tokio worker threads: `wasmtimer` registers JS
        // `setTimeout` on the calling thread, and Tokio WASM worker threads park inside
        // `memory.atomic.wait32` without returning to a JS event loop. Per-subscriber
        // `aggregation_ms` quiet windows are driven locally on `ProjectWorker` instead.
        let start_wait = runtime().spawn(async move {
            tokio::select! {
                biased;
                _ = cancel_rx.wait_for(|target| {
                    !matches!(target, UpdateInfoTarget::Active(active) if Arc::ptr_eq(active, &tt_for_start))
                }) => None,
                info = tt_for_start.aggregated_update_info(Duration::ZERO, Duration::ZERO) => Some(info),
            }
        });

        let update_info = match start_wait.await {
            Ok(Some(info)) => info,
            Ok(None) => {
                let disposed = matches!(*target_rx.borrow(), UpdateInfoTarget::Disposed);
                on_update_target_switched(disposed);
                continue;
            }
            Err(_) => {
                on_update_target_switched(false);
                continue;
            }
        };

        on_update_burst_start();

        let update_info = match update_info {
            Some(info) => info,
            None => {
                let tt_for_end = turbo_tasks;
                let mut cancel_rx = target_rx.clone();
                let end_wait = runtime().spawn(async move {
                    tokio::select! {
                        biased;
                        _ = cancel_rx.wait_for(|target| {
                            !matches!(target, UpdateInfoTarget::Active(active) if Arc::ptr_eq(active, &tt_for_end))
                        }) => None,
                        info = tt_for_end.get_or_wait_aggregated_update_info(Duration::ZERO) => Some(info),
                    }
                });
                match end_wait.await {
                    Ok(Some(info)) => info,
                    Ok(None) => {
                        let disposed = matches!(*target_rx.borrow(), UpdateInfoTarget::Disposed);
                        on_update_target_switched(disposed);
                        continue;
                    }
                    Err(e) => {
                        tracing::error!("updateInfoSubscribe wait error: {:?}", e);
                        on_update_target_switched(false);
                        continue;
                    }
                }
            }
        };

        on_update_burst_done(update_info.duration, update_info.tasks);
    }
}

/// Subscribe to compilation lifecycle events.
/// Emits "start" when computation begins, "end" when idle for aggregation_ms.
/// The callback receives { updateType: "start" | "end", value?: { duration: number, tasks: number } }
pub fn project_update_info_subscribe(aggregation_ms: u32, callback: js_sys::Function) -> u32 {
    let (subscriber_id, immediate_deliveries, should_spawn_reader) = UPDATE_INFO_HUB.with(|hub| {
        let mut h = hub.borrow_mut();
        let mut next_id = h.next_subscriber_id.wrapping_add(1);
        if next_id == 0 {
            next_id = 1;
        }
        h.next_subscriber_id = next_id;
        let id = next_id;
        let mut deliveries = Vec::new();
        let phase = if h.burst_in_progress {
            deliveries.push((callback.clone(), update_start_payload()));
            UpdateSubscriberPhase::Running {
                duration: Duration::ZERO,
                tasks: 0,
            }
        } else {
            UpdateSubscriberPhase::Idle
        };
        h.subscribers.push(UpdateInfoSubscriber {
            id,
            aggregation_ms,
            callback,
            phase,
        });
        let spawn = !h.reader_running;
        if spawn {
            h.reader_running = true;
        }
        (id, deliveries, spawn)
    });

    deliver_update_messages(immediate_deliveries);

    if should_spawn_reader {
        wasm_bindgen_futures::spawn_local(run_update_info_reader());
    }

    subscriber_id
}

pub fn project_update_info_unsubscribe(subscriber_id: u32) -> bool {
    UPDATE_INFO_HUB.with(|hub| {
        let mut h = hub.borrow_mut();
        let before = h.subscribers.len();
        h.subscribers.retain(|s| s.id != subscriber_id);
        h.subscribers.len() != before
    })
}
