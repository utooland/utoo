use anyhow::{Context, Result};
use pack_api::{
    endpoint::Endpoint,
    entrypoint::{
        all_output_assets_operation, get_all_written_entrypoints_with_issues_operation,
        get_entrypoints_with_issues_operation, EntrypointsWithIssues,
    },
    hmr::{hmr_update_with_issues_operation, HmrUpdateWithIssues},
    project::{ProjectContainer, ProjectOptions, WatchOptions},
    turbo_tasks::UtooTurboTasks,
    utils::StyledStringSerialize,
};
use parking_lot::RwLock;
use serde::{Deserialize, Deserializer, Serialize};
use serde_json::{json, Value};
use std::{
    collections::HashSet,
    ops::Deref,
    path::{Component, Path, PathBuf},
    str::FromStr,
    sync::{
        atomic::{AtomicU64, AtomicUsize, Ordering},
        Arc,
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
use turbo_tasks_backend::{noop_backing_storage, BackendOptions, EvictionMode, TurboTasksBackend};
use turbo_tasks_fs::{rebase, FileContent, FileSystem};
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
use crate::tokio_runtime::runtime;

// https://github.com/dtolnay/inventory/blob/f1be63af0ab00ce41c39f1dd190a624de949c684/src/lib.rs#L105-L148
unsafe extern "C" {
    pub fn __wasm_call_ctors();
}

/// Global dev and build pack project instances are isolated so `build()` can run
/// cleanly while a live `dev()` session remains active. Multiple non-overlapping
/// standalone build containers are cached in MRU order (tail = most recently used)
/// and share a single `TurboTasks` runtime whenever their root and watcher ignores match.
const MAX_CACHED_BUILD_PROJECTS: usize = 2;
/// Hard ceiling on `ProjectContainer` instances allocated inside a single shared
/// `TurboTasks` runtime (at most one active `dev()` container plus `MAX_CACHED_BUILD_PROJECTS`
/// build containers). Because the WASM backend runs with `EvictionMode::Off`, graphs of
/// evicted containers stay alive until their owning runtime is stopped via `stop_and_wait()`.
const MAX_CONTAINERS_PER_SHARED_RUNTIME: usize = MAX_CACHED_BUILD_PROJECTS + 1;
static GLOBAL_DEV_PROJECT: RwLock<Option<Arc<PackProject>>> = RwLock::new(None);
static GLOBAL_BUILD_PROJECTS: RwLock<Vec<Arc<PackProject>>> = RwLock::new(Vec::new());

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
}

type ShutdownCompletion = tokio::sync::watch::Receiver<Option<std::result::Result<(), String>>>;

static NEXT_RESERVATION_ID: AtomicU64 = AtomicU64::new(1);
static IN_FLIGHT_OUTPUTS: RwLock<Vec<OutputReservation>> = RwLock::new(Vec::new());
static NEXT_LEASE_ID: AtomicU64 = AtomicU64::new(1);
static SHARED_RUNTIME_LEASES: RwLock<Vec<(u64, Arc<PackProject>)>> = RwLock::new(Vec::new());
static NEXT_SHUTDOWN_ID: AtomicU64 = AtomicU64::new(1);
static ACTIVE_SHUTDOWNS: RwLock<Vec<(u64, ShutdownCompletion)>> = RwLock::new(Vec::new());

static NEXT_CONTAINER_ID: AtomicU64 = AtomicU64::new(1);

struct SharedRuntimeLease {
    id: u64,
    owner: Arc<PackProject>,
    released: bool,
}

impl SharedRuntimeLease {
    fn owner(&self) -> &PackProject {
        &self.owner
    }
}

fn is_turbo_tasks_referenced_locked(
    turbo_tasks: &UtooTurboTasks,
    dev: Option<&Arc<PackProject>>,
    builds: &[Arc<PackProject>],
    leases: &[(u64, Arc<PackProject>)],
) -> bool {
    dev.is_some_and(|p| Arc::ptr_eq(&p.turbo_tasks, turbo_tasks))
        || builds
            .iter()
            .any(|p| Arc::ptr_eq(&p.turbo_tasks, turbo_tasks))
        || leases
            .iter()
            .any(|(_, p)| Arc::ptr_eq(&p.turbo_tasks, turbo_tasks))
}

fn push_draining_reservations_locked(
    in_flight: &mut Vec<OutputReservation>,
    candidates: impl IntoIterator<Item = Arc<PackProject>>,
    dev: Option<&Arc<PackProject>>,
    builds: &[Arc<PackProject>],
    leases: &[(u64, Arc<PackProject>)],
) -> Vec<(Arc<PackProject>, OutputReservationGuard)> {
    let mut grouped: Vec<(Arc<PackProject>, Vec<PathBuf>)> = Vec::new();
    for project in candidates {
        if is_turbo_tasks_referenced_locked(&project.turbo_tasks, dev, builds, leases) {
            continue;
        }
        if let Some((_, paths)) = grouped
            .iter_mut()
            .find(|(existing, _)| Arc::ptr_eq(&existing.turbo_tasks, &project.turbo_tasks))
        {
            for path in &project.output_paths {
                if !paths.contains(path) {
                    paths.push(path.clone());
                }
            }
        } else {
            let paths = project.output_paths.clone();
            grouped.push((project, paths));
        }
    }

    grouped
        .into_iter()
        .map(|(project, paths)| {
            let id = NEXT_RESERVATION_ID.fetch_add(1, Ordering::Relaxed);
            in_flight.push(OutputReservation {
                id,
                kind: ReservationKind::Draining,
                paths,
            });
            (project, OutputReservationGuard { id })
        })
        .collect()
}

impl Drop for SharedRuntimeLease {
    fn drop(&mut self) {
        if self.released {
            return;
        }
        self.released = true;

        let orphan = {
            let mut in_flight = IN_FLIGHT_OUTPUTS.write();
            let dev_guard = GLOBAL_DEV_PROJECT.read();
            let build_guard = GLOBAL_BUILD_PROJECTS.read();
            let mut leases = SHARED_RUNTIME_LEASES.write();
            let prev_len = leases.len();
            leases.retain(|(id, _)| *id != self.id);
            let was_present = leases.len() != prev_len;
            if was_present {
                push_draining_reservations_locked(
                    &mut in_flight,
                    [self.owner.clone()],
                    dev_guard.as_ref(),
                    &build_guard,
                    &leases,
                )
                .into_iter()
                .next()
            } else {
                None
            }
        };

        if let Some((owner, guard)) = orphan {
            runtime().spawn(async move {
                let _draining_guard = guard;
                if let Err(err) = shutdown_pack_project(owner).await {
                    tracing::warn!("Failed to shut down orphaned shared runtime: {:?}", err);
                }
            });
        }
    }
}

async fn release_shared_runtime_lease(mut lease: SharedRuntimeLease) -> Result<()> {
    lease.released = true;
    let orphan = {
        let mut in_flight = IN_FLIGHT_OUTPUTS.write();
        let dev_guard = GLOBAL_DEV_PROJECT.read();
        let build_guard = GLOBAL_BUILD_PROJECTS.read();
        let mut leases = SHARED_RUNTIME_LEASES.write();
        let prev_len = leases.len();
        leases.retain(|(id, _)| *id != lease.id);
        let was_present = leases.len() != prev_len;
        if was_present {
            push_draining_reservations_locked(
                &mut in_flight,
                [lease.owner.clone()],
                dev_guard.as_ref(),
                &build_guard,
                &leases,
            )
            .into_iter()
            .next()
        } else {
            None
        }
    };

    if let Some((owner, guard)) = orphan {
        finish_retired_slot(RetiredSlot::Drain(owner, guard)).await?;
    }
    Ok(())
}

struct OutputReservationGuard {
    id: u64,
}

impl Drop for OutputReservationGuard {
    fn drop(&mut self) {
        IN_FLIGHT_OUTPUTS.write().retain(|r| r.id != self.id);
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
        self.turbo_tasks.dispose_root_task(self.task_id);
    }
}

pub struct PackProject {
    pub turbo_tasks: UtooTurboTasks,
    pub container: ResolvedVc<ProjectContainer>,
    pub dev: bool,
    pub owns_sources: bool,
    pub project_root: String,
    pub output_path: PathBuf,
    pub output_paths: Vec<PathBuf>,
    pub config_json: String,
    pub watch_ignored: Vec<RcStr>,
    /// Total number of `ProjectContainer` instances ever created on `turbo_tasks`.
    pub shared_container_count: Arc<AtomicUsize>,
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
    /// Does not clean output files; use `config.output.clean` for that.
    #[wasm_bindgen]
    pub cleanup: bool,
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

enum RetiredSlot {
    None,
    DetachedShared,
    Drain(Arc<PackProject>, OutputReservationGuard),
}

async fn finish_retired_slot(retired: RetiredSlot) -> Result<()> {
    match retired {
        RetiredSlot::None | RetiredSlot::DetachedShared => Ok(()),
        RetiredSlot::Drain(project, _draining_guard) => shutdown_pack_project(project).await,
    }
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

fn retire_dev_slot() -> RetiredSlot {
    // Always acquire IN_FLIGHT_OUTPUTS -> GLOBAL_DEV_PROJECT -> GLOBAL_BUILD_PROJECTS -> SHARED_RUNTIME_LEASES.
    let mut in_flight = IN_FLIGHT_OUTPUTS.write();
    let mut dev_guard = GLOBAL_DEV_PROJECT.write();
    let build_guard = GLOBAL_BUILD_PROJECTS.read();
    let leases = SHARED_RUNTIME_LEASES.read();
    let Some(project) = dev_guard.take() else {
        return RetiredSlot::None;
    };
    match push_draining_reservations_locked(&mut in_flight, [project], None, &build_guard, &leases)
        .into_iter()
        .next()
    {
        Some((project, guard)) => RetiredSlot::Drain(project, guard),
        None => RetiredSlot::DetachedShared,
    }
}

fn retire_build_slots<F>(mut predicate: F) -> Vec<(Arc<PackProject>, OutputReservationGuard)>
where
    F: FnMut(&PackProject) -> bool,
{
    // Always acquire IN_FLIGHT_OUTPUTS -> GLOBAL_DEV_PROJECT -> GLOBAL_BUILD_PROJECTS -> SHARED_RUNTIME_LEASES.
    let mut in_flight = IN_FLIGHT_OUTPUTS.write();
    let dev_guard = GLOBAL_DEV_PROJECT.read();
    let mut build_guard = GLOBAL_BUILD_PROJECTS.write();
    let leases = SHARED_RUNTIME_LEASES.read();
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
    push_draining_reservations_locked(
        &mut in_flight,
        removed,
        dev_guard.as_ref(),
        &build_guard,
        &leases,
    )
}

pub async fn stop_dev_project() -> Result<()> {
    finish_retired_slot(retire_dev_slot()).await
}

async fn stop_build_projects() -> Result<()> {
    finish_retired_slots(retire_build_slots(|_| true)).await
}

async fn stop_overlapping_build_projects(output_paths: &[PathBuf]) -> Result<()> {
    finish_retired_slots(retire_build_slots(|p| {
        has_overlapping_paths(&p.output_paths, output_paths)
    }))
    .await
}

async fn stop_incompatible_build_projects(
    project_root: &str,
    watch_ignored: &[RcStr],
) -> Result<()> {
    finish_retired_slots(retire_build_slots(|p| {
        p.project_root != project_root || !watch_ignored_equivalent(&p.watch_ignored, watch_ignored)
    }))
    .await
}

async fn stop_saturated_standalone_build_projects() -> Result<()> {
    let draining = {
        // Always acquire IN_FLIGHT_OUTPUTS -> GLOBAL_DEV_PROJECT -> GLOBAL_BUILD_PROJECTS -> SHARED_RUNTIME_LEASES.
        let mut in_flight = IN_FLIGHT_OUTPUTS.write();
        let dev_guard = GLOBAL_DEV_PROJECT.read();
        let mut build_guard = GLOBAL_BUILD_PROJECTS.write();
        let leases = SHARED_RUNTIME_LEASES.read();

        let saturated_runtimes: Vec<UtooTurboTasks> = build_guard
            .iter()
            .filter(|project| {
                !dev_guard
                    .as_ref()
                    .is_some_and(|dev| Arc::ptr_eq(&dev.turbo_tasks, &project.turbo_tasks))
                    && !leases
                        .iter()
                        .any(|(_, owner)| Arc::ptr_eq(&owner.turbo_tasks, &project.turbo_tasks))
                    && project.shared_container_count.load(Ordering::Relaxed)
                        >= MAX_CACHED_BUILD_PROJECTS
            })
            .map(|project| project.turbo_tasks.clone())
            .collect();

        if saturated_runtimes.is_empty() {
            return Ok(());
        }

        let mut removed = Vec::new();
        let mut remaining = Vec::with_capacity(build_guard.len());
        for project in build_guard.drain(..) {
            if saturated_runtimes
                .iter()
                .any(|rt| Arc::ptr_eq(rt, &project.turbo_tasks))
            {
                removed.push(project);
            } else {
                remaining.push(project);
            }
        }
        *build_guard = remaining;

        push_draining_reservations_locked(
            &mut in_flight,
            removed,
            dev_guard.as_ref(),
            &build_guard,
            &leases,
        )
    };

    finish_retired_slots(draining).await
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
    let draining: Vec<(Arc<PackProject>, OutputReservationGuard)> = {
        let mut in_flight = IN_FLIGHT_OUTPUTS.write();
        let mut dev_guard = GLOBAL_DEV_PROJECT.write();
        let mut build_guard = GLOBAL_BUILD_PROJECTS.write();
        let mut leases = SHARED_RUNTIME_LEASES.write();
        let candidates = dev_guard
            .take()
            .into_iter()
            .chain(build_guard.drain(..))
            .chain(leases.drain(..).map(|(_, project)| project));
        push_draining_reservations_locked(&mut in_flight, candidates, None, &[], &[])
    };

    let mut first_err = finish_retired_slots(draining).await.err();
    if let Err(err) = await_active_shutdowns().await {
        first_err.get_or_insert(err);
    }
    match first_err {
        Some(err) => Err(err),
        None => Ok(()),
    }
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

impl From<&PlainIssue> for Issue {
    fn from(issue: &PlainIssue) -> Self {
        Self {
            description: issue
                .description
                .as_ref()
                .map(|styled| serde_json::to_value(StyledStringSerialize::from(styled)).unwrap()),
            stage: issue.stage.to_string(),
            file_path: issue.file_path.to_string(),
            detail: issue
                .detail
                .as_ref()
                .map(|styled| serde_json::to_value(StyledStringSerialize::from(styled)).unwrap()),
            documentation_link: issue.documentation_link.to_string(),
            severity: issue.severity.as_str().to_string(),
            source: issue.source.as_ref().map(|source| source.into()),
            title: serde_json::to_value(StyledStringSerialize::from(&issue.title)).unwrap(),
            import_traces: serde_json::to_value(&issue.import_traces).unwrap(),
        }
    }
}

#[derive(Serialize, Deserialize)]
pub struct IssueSource {
    pub source: Source,
    pub range: Option<IssueSourceRange>,
}

impl From<&PlainIssueSource> for IssueSource {
    fn from(
        PlainIssueSource {
            asset: source,
            range,
        }: &PlainIssueSource,
    ) -> Self {
        Self {
            source: (&**source).into(),
            range: range.as_ref().map(|range| range.into()),
        }
    }
}

#[derive(Serialize, Deserialize)]
pub struct Source {
    pub ident: String,
    pub content: Option<String>,
}

impl From<&PlainSource> for Source {
    fn from(source: &PlainSource) -> Self {
        Self {
            ident: source.ident.to_string(),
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

fn normalize_opfs_path(path: &Path) -> PathBuf {
    let slash_normalized = path.to_string_lossy().replace('\\', "/");
    let mut normalized = Vec::new();
    for component in Path::new(&slash_normalized).components() {
        match component {
            Component::CurDir => {}
            Component::ParentDir => match normalized.last() {
                Some(Component::RootDir) => {}
                Some(Component::Normal(_)) => {
                    normalized.pop();
                }
                None
                | Some(Component::CurDir)
                | Some(Component::ParentDir)
                | Some(Component::Prefix(_)) => normalized.push(component),
            },
            comp => normalized.push(comp),
        }
    }
    if normalized.is_empty() {
        PathBuf::from("/")
    } else {
        normalized.iter().collect()
    }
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

fn reserve_output_paths(
    kind: ReservationKind,
    output_paths: &[PathBuf],
    check_active_dev: bool,
) -> Result<ReservationOutcome> {
    // Always acquire IN_FLIGHT_OUTPUTS before GLOBAL_DEV_PROJECT to prevent lock-order inversions.
    let mut in_flight = IN_FLIGHT_OUTPUTS.write();
    let active_dev = GLOBAL_DEV_PROJECT.read();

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
                (ReservationKind::DevStarting, ReservationKind::Draining) => {
                    anyhow::bail!(
                        "Cannot start dev() while an overlapping dev() or build() compiler is still shutting down."
                    );
                }
                (ReservationKind::Build, ReservationKind::Draining) => {
                    anyhow::bail!(
                        "Cannot run build() while an overlapping dev() or build() compiler is still shutting down."
                    );
                }
                (ReservationKind::Draining, _) => {
                    unreachable!("reserve_output_paths only requests Build or DevStarting")
                }
            }
        }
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

    let other_build_in_flight = in_flight.iter().any(|r| r.kind == ReservationKind::Build);
    let id = NEXT_RESERVATION_ID.fetch_add(1, Ordering::Relaxed);
    in_flight.push(OutputReservation {
        id,
        kind,
        paths: output_paths.to_vec(),
    });

    Ok(ReservationOutcome {
        guard: OutputReservationGuard { id },
        other_build_in_flight,
    })
}

async fn resolve_project_root() -> Result<String> {
    let cwd = crate::pm::with_project(|p| p.cwd().to_string_lossy().to_string());
    let resolved = if cwd.starts_with('/') {
        PathBuf::from(cwd)
    } else {
        tokio_fs_ext::current_dir()?.join(cwd)
    };
    Ok(normalize_opfs_path(&resolved).to_string_lossy().to_string())
}

struct EffectivePackConfig {
    config_json: String,
    output_path: PathBuf,
    output_paths: Vec<PathBuf>,
    output_clean: bool,
    watch_ignored: Vec<RcStr>,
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

async fn load_effective_config(
    project_root: &str,
    config: Option<String>,
    dev: bool,
    extra_watch_ignored: Option<Vec<String>>,
) -> Result<EffectivePackConfig> {
    let mut config: Value = if let Some(cfg) = config {
        serde_json::from_str(&cfg).context("Invalid JSON configuration provided")?
    } else {
        let config_path = PathBuf::from(project_root).join("utoopack.json");
        if tokio_fs_ext::metadata(&config_path).await.is_ok() {
            let config_str = Fs::read_to_string(&config_path.to_string_lossy())
                .await
                .ok()
                .unwrap_or_default();
            serde_json::from_str(&config_str).unwrap_or(json!({}))
        } else {
            json!({})
        }
    };

    // Extract optional watchOptions before serializing to pack-core `Config`
    // (which enforces `deny_unknown_fields`).
    let mut config_ignored: Vec<String> = Vec::new();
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

    let mut seen = HashSet::<String>::new();
    let mut watch_ignored = Vec::<RcStr>::new();
    let mut push_ignored = |entry: &str| {
        let trimmed = entry.trim().trim_start_matches("./").trim_end_matches('/');
        if !trimmed.is_empty() && seen.insert(trimmed.to_string()) {
            watch_ignored.push(RcStr::from(trimmed.to_string()));
        }
    };

    // `pack-api` already denies exact root-relative output directories via `denied_paths`,
    // so output dir names must not be added to component-matched `watch_ignored` (which would
    // hide unrelated source subdirectories like `src/build/foo.ts`).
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

    let config_json = serde_json::to_string(&config)?;
    serde_json::from_str::<pack_core::config::Config>(&config_json)
        .with_context(|| format!("Invalid utoopack configuration: {config_json}"))?;
    Ok(EffectivePackConfig {
        config_json,
        output_path,
        output_paths,
        output_clean,
        watch_ignored,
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

    let read_dir = match tokio_fs_ext::read_dir(&normalized_output).await {
        Ok(rd) => rd,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => return Ok(()),
        Err(err) => return Err(err.into()),
    };

    let entries = read_dir.collect::<std::io::Result<Vec<_>>>()?;
    if entries.is_empty() {
        return Ok(());
    }

    bump_fs_mutation_version();
    futures::future::try_join_all(entries.into_iter().map(|entry| {
        let entry_path = normalized_output.join(entry.file_name());
        async move {
            if entry.file_type()?.is_dir() {
                tokio_fs_ext::remove_dir_all(&entry_path).await?;
            } else {
                tokio_fs_ext::remove_file(&entry_path).await?;
            }
            Ok::<(), std::io::Error>(())
        }
    }))
    .await?;

    Ok(())
}

fn build_project_options(
    project_root: &str,
    effective: &EffectivePackConfig,
    dev: bool,
    watch_enable: bool,
) -> ProjectOptions {
    let project_path: RcStr = project_root.into();
    ProjectOptions {
        root_path: project_path.clone(),
        project_path: project_path.clone(),
        config: effective.config_json.clone().into(),
        build_id: project_path,
        watch: WatchOptions {
            enable: watch_enable,
            ignored: effective.watch_ignored.clone(),
            ..Default::default()
        },
        dev,
        pack_path: rcstr!("./"),
        process_env: Default::default(),
    }
}

async fn create_pack_project(
    project_root: String,
    effective: &EffectivePackConfig,
    dev: bool,
    watch_enable: bool,
    dependency_tracking: bool,
) -> Result<Arc<PackProject>> {
    let options = build_project_options(&project_root, effective, dev, watch_enable);
    let container_name: RcStr = format!(
        "utoopack-web-{}-{}",
        if dev { "dev" } else { "build" },
        NEXT_CONTAINER_ID.fetch_add(1, Ordering::Relaxed)
    )
    .into();
    let config_json = effective.config_json.clone();
    let watch_ignored = effective.watch_ignored.clone();
    let output_path = effective.output_path.clone();
    let output_paths = effective.output_paths.clone();

    tracing::debug!("ProjectOptions: {:?}", options);

    let init_task = runtime().spawn(async move {
        let turbo_tasks = create_turbo_tasks(dependency_tracking)?;
        let container = turbo_tasks
            .run(async move {
                let container_op = ProjectContainer::new_operation(container_name, options.dev);
                ProjectContainer::initialize(container_op, options).await?;

                container_op.resolve().strongly_consistent().await
            })
            .await?;

        Ok::<PackProject, anyhow::Error>(PackProject {
            turbo_tasks,
            container,
            dev,
            owns_sources: true,
            project_root,
            output_path,
            output_paths,
            config_json,
            watch_ignored,
            shared_container_count: Arc::new(AtomicUsize::new(1)),
        })
    });
    let _operation = OperationGuard::track_tokio(&init_task);
    let pack_context = init_task
        .await
        .context("fail to initialize pack project")??;

    Ok(Arc::new(pack_context))
}

async fn create_shared_pack_project(
    source_owner: &PackProject,
    project_root: String,
    effective: &EffectivePackConfig,
    dev: bool,
) -> Result<Arc<PackProject>> {
    // Keep `watch.enable = true` so shared dev builds still emit HMR/Refresh instrumentation;
    // `initialize_with_shared_sources` reuses the owner's `SourceFileSystems` without a new watcher.
    let options = build_project_options(&project_root, effective, dev, true);
    let container_name: RcStr = format!(
        "utoopack-web-{}-{}",
        if dev { "dev" } else { "build" },
        NEXT_CONTAINER_ID.fetch_add(1, Ordering::Relaxed)
    )
    .into();
    let turbo_tasks = source_owner.turbo_tasks.clone();
    let owner_container = source_owner.container;
    let shared_container_count = source_owner.shared_container_count.clone();
    let config_json = effective.config_json.clone();
    let watch_ignored = effective.watch_ignored.clone();
    let output_path = effective.output_path.clone();
    let output_paths = effective.output_paths.clone();

    let init_task = runtime().spawn(async move {
        // Count conservatively before allocating the container so even a failed initialization
        // counts toward the runtime bound when `EvictionMode::Off` retains partial graph state.
        shared_container_count.fetch_add(1, Ordering::Relaxed);
        let turbo_tasks_for_run = turbo_tasks.clone();
        let container = turbo_tasks_for_run
            .run(async move {
                let container_op = ProjectContainer::new_operation(container_name, options.dev);
                ProjectContainer::initialize_with_shared_sources(
                    container_op,
                    owner_container,
                    options,
                )
                .await?;

                container_op.resolve().strongly_consistent().await
            })
            .await?;

        Ok::<PackProject, anyhow::Error>(PackProject {
            turbo_tasks,
            container,
            dev,
            owns_sources: false,
            project_root,
            output_path,
            output_paths,
            config_json,
            watch_ignored,
            shared_container_count,
        })
    });
    let _operation = OperationGuard::track_tokio(&init_task);
    let pack_context = init_task
        .await
        .context("fail to initialize shared pack project")??;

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
            (&*path).clone()
        } else if path.is_inside_ref(&client_root) {
            rebase((&*path).clone(), client_root.clone(), client_output.clone())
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
    All,
}

// Reconciles OPFS output files when Turbopack's shared `EffectStateStorage` write-dedup
// may have skipped unchanged assets: `MissingOnly` restores files deleted by `output.clean`
// on a reused cached slot, while `All` overwrites stale files on a newly created shared
// container after an overlapping ephemeral build or `dev()` may have touched `output.path`.
async fn sync_expected_output_assets(
    pack_project: &PackProject,
    expected_assets: &[(RcStr, ResolvedVc<Box<dyn OutputAsset>>)],
    sync_mode: OutputAssetSyncMode,
) -> Result<()> {
    let mut targets: Vec<(PathBuf, ResolvedVc<Box<dyn OutputAsset>>)> = Vec::new();
    for (path_str, asset) in expected_assets {
        let path = PathBuf::from(path_str.as_str());
        let should_write = match sync_mode {
            OutputAssetSyncMode::None => false,
            OutputAssetSyncMode::MissingOnly => tokio_fs_ext::metadata(&path).await.is_err(),
            OutputAssetSyncMode::All => true,
        };
        if should_write {
            targets.push((path, *asset));
        }
    }

    if targets.is_empty() {
        return Ok(());
    }

    let turbo_tasks = pack_project.turbo_tasks.clone();
    let file_contents: Vec<(PathBuf, Vec<u8>)> = runtime()
        .spawn(async move {
            turbo_tasks
                .run(async move {
                    let mut contents = Vec::with_capacity(targets.len());
                    for (path, asset) in targets {
                        let AssetContent::File(file_content) = *asset.content().await? else {
                            continue;
                        };
                        if let FileContent::Content(file) = &*file_content.await? {
                            contents.push((path, file.content().to_bytes().into_owned()));
                        }
                    }
                    Ok::<_, anyhow::Error>(contents)
                })
                .await
        })
        .await??;

    if !file_contents.is_empty() {
        for (path, bytes) in file_contents {
            if let Some(parent) = path.parent() {
                tokio_fs_ext::create_dir_all(parent).await?;
            }
            tokio_fs_ext::write(&path, &bytes).await?;
        }
        bump_fs_mutation_version();
    }

    Ok(())
}

async fn run_entrypoints_build(
    pack_project: Arc<PackProject>,
    sync_mode: OutputAssetSyncMode,
) -> std::result::Result<JsValue, wasm_bindgen::JsError> {
    use wasm_bindgen::JsError;

    let project_for_build = pack_project.clone();
    let build_task = runtime().spawn(async move {
        let start = Instant::now();
        let turbo_tasks = project_for_build.turbo_tasks.clone();
        let container = project_for_build.container;
        let (issues, expected_assets) = turbo_tasks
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

                Ok::<_, anyhow::Error>((issues.clone(), expected))
            })
            .await?;

        tracing::info!("build finished in {:?}", start.elapsed());

        let result = TurbopackResult {
            issues: issues.iter().map(|i| Issue::from(&**i)).collect(),
        };
        let json_str =
            serde_json::to_string(&result).map_err(|e| anyhow::anyhow!(e.to_string()))?;
        Ok::<(String, Option<turbo_tasks::ReadRef<ExpectedOutputAssets>>), anyhow::Error>((
            json_str,
            expected_assets,
        ))
    });
    let _operation = OperationGuard::track_tokio(&build_task);
    let (json_str, expected_assets) = build_task
        .await
        .map_err(|error| {
            if error.is_cancelled() {
                JsError::new("AbortError: build was disposed")
            } else {
                JsError::new(&format!("Failed to run build task: {error:?}"))
            }
        })?
        .map_err(|e| JsError::new(&PrettyPrintError(&e).to_string()))?;

    if let Some(expected_assets) = expected_assets {
        sync_expected_output_assets(&pack_project, &expected_assets, sync_mode)
            .await
            .map_err(|e| JsError::new(&PrettyPrintError(&e).to_string()))?;
    }

    js_sys::JSON::parse(&json_str)
        .map_err(|e| JsError::new(&format!("Failed to parse JSON: {:?}", e)))
}

fn watch_ignored_equivalent(a: &[RcStr], b: &[RcStr]) -> bool {
    a.len() == b.len() && a.iter().all(|item| b.contains(item))
}

fn find_and_touch_matching_build_project(
    project_root: &str,
    config_json: &str,
    watch_ignored: &[RcStr],
) -> Option<Arc<PackProject>> {
    let mut build_guard = GLOBAL_BUILD_PROJECTS.write();
    let idx = build_guard.iter().position(|existing| {
        existing.project_root == project_root
            && existing.config_json == config_json
            && watch_ignored_equivalent(&existing.watch_ignored, watch_ignored)
    })?;
    let matched = build_guard.remove(idx);
    build_guard.push(matched.clone());
    Some(matched)
}

fn acquire_shared_owner_for_build(
    project_root: &str,
    watch_ignored: &[RcStr],
) -> Option<SharedRuntimeLease> {
    // Always acquire IN_FLIGHT_OUTPUTS -> GLOBAL_DEV_PROJECT -> GLOBAL_BUILD_PROJECTS -> SHARED_RUNTIME_LEASES.
    let dev_guard = GLOBAL_DEV_PROJECT.read();
    let build_guard = GLOBAL_BUILD_PROJECTS.read();
    let owner = dev_guard
        .as_ref()
        .filter(|dev| {
            dev.project_root == project_root
                && watch_ignored_equivalent(&dev.watch_ignored, watch_ignored)
                && dev.shared_container_count.load(Ordering::Relaxed)
                    < MAX_CONTAINERS_PER_SHARED_RUNTIME
        })
        .or_else(|| {
            build_guard.iter().rev().find(|build| {
                build.project_root == project_root
                    && watch_ignored_equivalent(&build.watch_ignored, watch_ignored)
                    && build.shared_container_count.load(Ordering::Relaxed)
                        < MAX_CACHED_BUILD_PROJECTS
            })
        })?;
    let mut leases = SHARED_RUNTIME_LEASES.write();
    let id = NEXT_LEASE_ID.fetch_add(1, Ordering::Relaxed);
    let owner = owner.clone();
    leases.push((id, owner.clone()));
    Some(SharedRuntimeLease {
        id,
        owner,
        released: false,
    })
}

fn acquire_shared_owner_for_dev(
    project_root: &str,
    watch_ignored: &[RcStr],
) -> Option<SharedRuntimeLease> {
    let build_guard = GLOBAL_BUILD_PROJECTS.read();
    let owner = build_guard.iter().rev().find(|build| {
        build.project_root == project_root
            && watch_ignored_equivalent(&build.watch_ignored, watch_ignored)
            && build.shared_container_count.load(Ordering::Relaxed)
                < MAX_CONTAINERS_PER_SHARED_RUNTIME
    })?;
    let mut leases = SHARED_RUNTIME_LEASES.write();
    let id = NEXT_LEASE_ID.fetch_add(1, Ordering::Relaxed);
    let owner = owner.clone();
    leases.push((id, owner.clone()));
    Some(SharedRuntimeLease {
        id,
        owner,
        released: false,
    })
}

async fn init_and_store_build_project(
    project_root: String,
    effective: &EffectivePackConfig,
) -> Result<(Arc<PackProject>, bool)> {
    let mut lease = acquire_shared_owner_for_build(&project_root, &effective.watch_ignored);
    let (created, reused_output_fs) = match lease.as_ref() {
        Some(active_lease) => {
            match create_shared_pack_project(active_lease.owner(), project_root, effective, false)
                .await
            {
                Ok(project) => (project, true),
                Err(err) => {
                    if let Some(active_lease) = lease.take() {
                        let _ = release_shared_runtime_lease(active_lease).await;
                    }
                    return Err(err);
                }
            }
        }
        None => (
            create_pack_project(project_root, effective, false, true, true).await?,
            false,
        ),
    };

    let evicted = {
        // Always acquire IN_FLIGHT_OUTPUTS -> GLOBAL_DEV_PROJECT -> GLOBAL_BUILD_PROJECTS -> SHARED_RUNTIME_LEASES.
        let mut in_flight = IN_FLIGHT_OUTPUTS.write();
        let dev_guard = GLOBAL_DEV_PROJECT.read();
        let mut build_guard = GLOBAL_BUILD_PROJECTS.write();
        let mut leases = SHARED_RUNTIME_LEASES.write();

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

        if let Some(mut active_lease) = lease.take() {
            leases.retain(|(id, _)| *id != active_lease.id);
            active_lease.released = true;
        }

        push_draining_reservations_locked(
            &mut in_flight,
            removed,
            dev_guard.as_ref(),
            &build_guard,
            &leases,
        )
    };

    if let Err(err) = finish_retired_slots(evicted).await {
        tracing::warn!("Failed to shut down evicted build container: {:?}", err);
    }
    Ok((created, reused_output_fs))
}

/// Build operation.
pub async fn build(options: BuildOptions) -> std::result::Result<JsValue, wasm_bindgen::JsError> {
    use wasm_bindgen::JsError;

    bump_fs_mutation_version();
    let project_root = resolve_project_root()
        .await
        .map_err(|e| JsError::new(&PrettyPrintError(&e).to_string()))?;
    let effective = load_effective_config(
        &project_root,
        options.config_string(),
        false,
        options.watch_ignored.clone(),
    )
    .await
    .map_err(|e| JsError::new(&PrettyPrintError(&e).to_string()))?;

    if effective.output_clean {
        validate_clean_output_dir(Path::new(&project_root), &effective.output_path)
            .map_err(|e| JsError::new(&PrettyPrintError(&e).to_string()))?;
    }

    let reservation = reserve_output_paths(ReservationKind::Build, &effective.output_paths, true)
        .map_err(|e| JsError::new(&PrettyPrintError(&e).to_string()))?;
    let _reservation_guard = reservation.guard;

    if reservation.other_build_in_flight {
        // Concurrent build mode: use an isolated ephemeral container without dependency tracking
        // or filesystem watching so the primary cached compilers and live dev session stay intact.
        stop_overlapping_build_projects(&effective.output_paths)
            .await
            .map_err(|e| JsError::new(&PrettyPrintError(&e).to_string()))?;
        if effective.output_clean {
            clean_output_dir(Path::new(&project_root), &effective.output_path)
                .await
                .map_err(|e| JsError::new(&PrettyPrintError(&e).to_string()))?;
        }
        let ephemeral_project = create_pack_project(project_root, &effective, false, false, false)
            .await
            .map_err(|e| JsError::new(&PrettyPrintError(&e).to_string()))?;
        let build_res =
            run_entrypoints_build(ephemeral_project.clone(), OutputAssetSyncMode::None).await;
        if let Err(err) = shutdown_pack_project(ephemeral_project).await {
            tracing::warn!("Failed to shut down ephemeral build container: {:?}", err);
        }
        return build_res;
    }

    if options.cleanup {
        tracing::info!("cleanup: disposing cached build compiler instances");
        stop_build_projects()
            .await
            .map_err(|e| JsError::new(&PrettyPrintError(&e).to_string()))?;
    }

    if effective.output_clean {
        clean_output_dir(Path::new(&project_root), &effective.output_path)
            .await
            .map_err(|e| JsError::new(&PrettyPrintError(&e).to_string()))?;
    }

    let (pack_project, sync_mode) = match find_and_touch_matching_build_project(
        &project_root,
        &effective.config_json,
        &effective.watch_ignored,
    ) {
        Some(existing) => (
            existing,
            if effective.output_clean {
                OutputAssetSyncMode::MissingOnly
            } else {
                OutputAssetSyncMode::None
            },
        ),
        None => {
            stop_incompatible_build_projects(&project_root, &effective.watch_ignored)
                .await
                .map_err(|e| JsError::new(&PrettyPrintError(&e).to_string()))?;
            stop_overlapping_build_projects(&effective.output_paths)
                .await
                .map_err(|e| JsError::new(&PrettyPrintError(&e).to_string()))?;
            // Reclaim any standalone build runtime that has already allocated its full container
            // quota so evicted `evict = "never"` graphs are freed via `stop_and_wait()`.
            stop_saturated_standalone_build_projects()
                .await
                .map_err(|e| JsError::new(&PrettyPrintError(&e).to_string()))?;
            let (project, reused_output_fs) =
                init_and_store_build_project(project_root, &effective)
                    .await
                    .map_err(|e| JsError::new(&PrettyPrintError(&e).to_string()))?;
            (
                project,
                if reused_output_fs {
                    OutputAssetSyncMode::All
                } else {
                    OutputAssetSyncMode::None
                },
            )
        }
    };

    run_entrypoints_build(pack_project, sync_mode).await
}

/// Subscribe to entrypoints changes.
/// This will watch for file changes and automatically rebuild, calling the callback with results.
/// Should be used for dev mode instead of manually calling build after file saves.
/// Returns a RootTask that must be held by JS to keep the subscription active.
pub async fn project_entrypoints_subscribe(
    config: Option<String>,
    watch_ignored: Option<Vec<String>>,
    callback: js_sys::Function,
) -> Result<RootTask, wasm_bindgen::JsError> {
    use wasm_bindgen::JsError;

    let project_root = resolve_project_root()
        .await
        .map_err(|e| JsError::new(&PrettyPrintError(&e).to_string()))?;
    let effective = load_effective_config(&project_root, config, true, watch_ignored)
        .await
        .map_err(|e| JsError::new(&PrettyPrintError(&e).to_string()))?;

    if effective.output_clean {
        validate_clean_output_dir(Path::new(&project_root), &effective.output_path)
            .map_err(|e| JsError::new(&PrettyPrintError(&e).to_string()))?;
    }

    // Reserve target outputs before stopping any active session so an overlapping in-flight
    // build() is rejected without tearing down a healthy existing dev() session.
    let dev_reservation =
        reserve_output_paths(ReservationKind::DevStarting, &effective.output_paths, false)
            .map_err(|e| JsError::new(&PrettyPrintError(&e).to_string()))?
            .guard;

    stop_dev_project()
        .await
        .map_err(|e| JsError::new(&PrettyPrintError(&e).to_string()))?;
    stop_overlapping_build_projects(&effective.output_paths)
        .await
        .map_err(|e| JsError::new(&PrettyPrintError(&e).to_string()))?;

    let has_in_flight_build = IN_FLIGHT_OUTPUTS
        .read()
        .iter()
        .any(|r| r.kind == ReservationKind::Build);
    let mut build_lease = acquire_shared_owner_for_dev(&project_root, &effective.watch_ignored);
    if build_lease.is_none() && !has_in_flight_build {
        stop_build_projects()
            .await
            .map_err(|e| JsError::new(&PrettyPrintError(&e).to_string()))?;
    }

    let dev_init_res: Result<Arc<PackProject>> = async {
        if effective.output_clean {
            clean_output_dir(Path::new(&project_root), &effective.output_path).await?;
        }
        match build_lease.as_ref() {
            Some(lease) => {
                create_shared_pack_project(lease.owner(), project_root, &effective, true).await
            }
            None => create_pack_project(project_root, &effective, true, true, true).await,
        }
    }
    .await;

    let pack_project = match dev_init_res {
        Ok(project) => project,
        Err(err) => {
            if let Some(lease) = build_lease.take() {
                if let Err(release_err) = release_shared_runtime_lease(lease).await {
                    tracing::warn!(
                        "Failed to release shared runtime lease after dev startup error: {:?}",
                        release_err
                    );
                }
            }
            return Err(JsError::new(&PrettyPrintError(&err).to_string()));
        }
    };
    {
        let mut in_flight = IN_FLIGHT_OUTPUTS.write();
        let mut dev_guard = GLOBAL_DEV_PROJECT.write();
        *dev_guard = Some(pack_project.clone());
        if let Some(mut lease) = build_lease.take() {
            let mut leases = SHARED_RUNTIME_LEASES.write();
            leases.retain(|(id, _)| *id != lease.id);
            lease.released = true;
        }
        in_flight.retain(|r| r.id != dev_reservation.id);
    }

    let turbo_tasks = pack_project.turbo_tasks.clone();
    let container = pack_project.container;

    let (tx, mut rx) = unbounded_channel::<String>();

    let turbo_tasks_clone = turbo_tasks.clone();
    let task_id = runtime()
        .spawn(async move {
            turbo_tasks_clone.spawn_root_task(move || {
                let tx = tx.clone();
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

                    tracing::info!("dev build finished in {:?}", start.elapsed());

                    let turbopack_result = TurbopackResult {
                        issues: issues.iter().map(|i| Issue::from(&**i)).collect(),
                    };

                    // Send result through channel
                    if let Ok(json_str) = serde_json::to_string(&turbopack_result) {
                        if let Err(e) = tx.send(json_str) {
                            tracing::error!("entrypointsSubscribe failed to send: {:?}", e);
                        }
                    }

                    // Return Completion to keep the task alive for re-execution
                    Ok(Completion::new())
                }
            })
        })
        .await
        .map_err(|e| JsError::new(&format!("Failed to spawn root task: {:?}", e)))?;

    // Spawn a receiver loop on the MAIN THREAD (local) to forward messages to JS callback.
    // We cannot use runtime().spawn() here because `callback` (js_sys::Function) is !Send.
    let turbo_tasks_for_receiver = turbo_tasks.clone();
    wasm_bindgen_futures::spawn_local(async move {
        while let Some(json_str) = rx.recv().await {
            if let Ok(js_value) = js_sys::JSON::parse(&json_str) {
                let _ = callback.call1(&wasm_bindgen::JsValue::NULL, &js_value);
            }
        }
        drop(turbo_tasks_for_receiver); // Keep turbo_tasks alive until subscription ends
    });
    Ok(RootTask {
        turbo_tasks,
        task_id,
    })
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
                let turbopack_result = TurbopackResult {
                    issues: issues.iter().map(|i| Issue::from(&**i)).collect(),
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
) -> Result<RootTask, wasm_bindgen::JsError> {
    use wasm_bindgen::JsError;

    let identifier: RcStr = identifier.into();

    let pack_project = GLOBAL_DEV_PROJECT
        .read()
        .as_ref()
        .cloned()
        .ok_or_else(|| JsError::new("dev pack project not initialized"))?;

    let turbo_tasks = pack_project.turbo_tasks.clone();
    let container = pack_project.container;
    let session = TransientInstance::new(None);

    // Create channel for communication between root task and JS callback
    let (tx, mut rx) = unbounded_channel::<String>();

    // Spawn a root task that will be re-executed when dependencies change
    let turbo_tasks_clone = turbo_tasks.clone();
    let task_id = runtime()
        .spawn({
            let identifier = identifier.clone();
            let session = session.clone();
            async move {
                turbo_tasks_clone.spawn_root_task(move || {
                    let identifier = identifier.clone();
                    let session = session.clone();
                    let tx = tx.clone();
                    async move {
                        tracing::debug!("hmrSubscribe root task executing for {}", identifier);

                        let project = container.project().to_resolved().await?;
                        let state = project
                            .hmr_version_state(identifier.clone(), session)
                            .to_resolved()
                            .await?;

                        let update_op =
                            hmr_update_with_issues_operation(project, identifier.clone(), state);
                        let update =
                            read_strongly_consistent_and_apply_effects(update_op, |v| &v.effects)
                                .await?;
                        let HmrUpdateWithIssues {
                            update,
                            issues,
                            effects: _,
                        } = &*update;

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
                        let issues_json: Vec<_> =
                            issues.iter().map(|issue| Issue::from(&**issue)).collect();

                        let result_json = match &**update {
                            Update::Missing => serde_json::json!({
                                "type": "notFound",
                                "resource": { "path": identifier.to_string() },
                                "issues": []
                            }),
                            Update::None => serde_json::json!({
                                "type": "issues",
                                "resource": { "path": identifier.to_string() },
                                "issues": issues_json
                            }),
                            Update::Total(_) => serde_json::json!({
                                "type": "restart",
                                "resource": { "path": identifier.to_string() },
                                "issues": issues_json
                            }),
                            Update::Partial(PartialUpdate { instruction, .. }) => {
                                serde_json::json!({
                                    "type": "partial",
                                    "resource": { "path": identifier.to_string() },
                                    "instruction": *instruction,
                                    "issues": issues_json
                                })
                            }
                        };

                        tracing::debug!("hmrSubscribe sending update for {}", identifier);
                        if let Ok(json_str) = serde_json::to_string(&result_json) {
                            let _ = tx.send(json_str);
                        }

                        Ok(Completion::new())
                    }
                })
            }
        })
        .await
        .map_err(|e| JsError::new(&format!("Failed to spawn root task: {:?}", e)))?;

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

/// Subscribe to compilation lifecycle events.
/// Emits "start" when computation begins, "end" when idle for aggregation_ms.
/// The callback receives { updateType: "start" | "end", value?: { duration: number, tasks: number } }
pub fn project_update_info_subscribe(aggregation_ms: u32, callback: js_sys::Function) {
    wasm_bindgen_futures::spawn_local(async move {
        let pack_project = match GLOBAL_DEV_PROJECT
            .read()
            .as_ref()
            .cloned()
            .or_else(|| GLOBAL_BUILD_PROJECTS.read().last().cloned())
        {
            Some(p) => p,
            None => {
                tracing::warn!("updateInfoSubscribe: pack project not initialized");
                return;
            }
        };

        let turbo_tasks = pack_project.turbo_tasks.clone();

        loop {
            let still_active = GLOBAL_DEV_PROJECT
                .read()
                .as_ref()
                .is_some_and(|p| Arc::ptr_eq(&p.turbo_tasks, &turbo_tasks))
                || GLOBAL_BUILD_PROJECTS
                    .read()
                    .iter()
                    .any(|p| Arc::ptr_eq(&p.turbo_tasks, &turbo_tasks));
            if !still_active {
                break;
            }

            // Wait for update info
            let turbo_tasks_clone = turbo_tasks.clone();
            let update_info = match runtime()
                .spawn(async move {
                    turbo_tasks_clone
                        .aggregated_update_info(Duration::ZERO, Duration::ZERO)
                        .await
                })
                .await
            {
                Ok(info) => info,
                Err(_) => break,
            };

            // Emit start event
            let start_json = serde_json::json!({
                "updateType": "start",
                "value": null
            });
            if let Ok(js_value) =
                js_sys::JSON::parse(&serde_json::to_string(&start_json).unwrap_or_default())
            {
                let _ = callback.call1(&JsValue::NULL, &js_value);
            }

            // Get or wait for update info
            let update_info = match update_info {
                Some(info) => info,
                None => {
                    let turbo_tasks_clone = turbo_tasks.clone();
                    let aggregation_ms = aggregation_ms;
                    match runtime()
                        .spawn(async move {
                            turbo_tasks_clone
                                .get_or_wait_aggregated_update_info(Duration::from_millis(
                                    aggregation_ms.into(),
                                ))
                                .await
                        })
                        .await
                    {
                        Ok(info) => info,
                        Err(e) => {
                            tracing::error!("updateInfoSubscribe wait error: {:?}", e);
                            break;
                        }
                    }
                }
            };

            // Emit end event with duration and tasks
            let end_json = serde_json::json!({
                "updateType": "end",
                "value": {
                    "duration": update_info.duration.as_millis() as u32,
                    "tasks": update_info.tasks as u32
                }
            });
            if let Ok(js_value) =
                js_sys::JSON::parse(&serde_json::to_string(&end_json).unwrap_or_default())
            {
                let _ = callback.call1(&JsValue::NULL, &js_value);
            }
        }
    });
}
