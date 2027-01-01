use std::{fs, path::Path, sync::Arc, time::Duration};

use anyhow::{Context, Result, ensure};
use pack_api::{
    entrypoint::get_all_written_entrypoints_with_issues_operation,
    project::{ProjectContainer, ProjectOptions, WatchOptions},
};
use turbo_rcstr::{RcStr, rcstr};
use turbo_tasks::{Completion, ResolvedVc, TurboTasks, read_strongly_consistent_and_apply_effects};
use turbo_tasks_backend::{
    BackendOptions, BackingStorageOptions, EvictionMode, GitVersionInfo, StorageMode,
    TurboTasksBackend, turbo_backing_storage,
};

fn seed_project(root: &Path) {
    fs::create_dir_all(root.join("src")).unwrap();
    fs::write(
        root.join("package.json"),
        r#"{"name":"dev-persist-reload","private":true,"version":"1.0.0"}"#,
    )
    .unwrap();
    fs::write(
        root.join("src/dep.ts"),
        "export const GREETING = \"hello-utoo\";\nexport function add(a: number, b: number) { return a + b; }\n",
    )
    .unwrap();
    fs::write(
        root.join("src/index.ts"),
        "import { GREETING, add } from \"./dep\";\nconsole.log(GREETING, add(1, 2));\n",
    )
    .unwrap();
}

fn project_options(root: &Path, dev: bool) -> ProjectOptions {
    let root_rc: RcStr = root.to_string_lossy().into_owned().into();
    let config = serde_json::json!({
        "entry": [{ "import": "./src/index.ts" }],
        "output": { "path": "./dist", "filename": "[name].js" }
    })
    .to_string();
    ProjectOptions {
        root_path: root_rc.clone(),
        project_path: root_rc,
        config: config.into(),
        build_id: rcstr!("test-build-id"),
        watch: WatchOptions {
            enable: true,
            ..Default::default()
        },
        dev,
        pack_path: rcstr!("./"),
        process_env: Vec::new(),
    }
}

fn open_tt(db_path: &Path) -> Result<Arc<TurboTasks<TurboTasksBackend>>> {
    let version = GitVersionInfo {
        describe: "dev-persist-reload",
        dirty: false,
    };
    let (backing, _state) = turbo_backing_storage(
        db_path,
        &version,
        BackingStorageOptions {
            is_ci: false,
            is_short_session: true,
            skip_compaction: true,
        },
    )?;
    Ok(TurboTasks::new(TurboTasksBackend::new(
        BackendOptions {
            storage_mode: Some(StorageMode::ReadWriteOnShutdown),
            dependency_tracking: true,
            eviction_mode: EvictionMode::Auto,
            gc: Some(true),
            ..Default::default()
        },
        backing,
    )))
}

#[derive(Clone, Copy, Debug)]
enum Mode {
    Build,
    Dev,
    DevRoot,
}

async fn write_entries(container: ResolvedVc<ProjectContainer>) -> Result<()> {
    let op = get_all_written_entrypoints_with_issues_operation(container);
    let res = read_strongly_consistent_and_apply_effects(op, |v| &v.effects).await?;
    ensure!(res.issues.is_empty(), "unexpected issues: {:?}", res.issues);
    Ok(())
}

async fn run_session(project_root: &Path, db_path: &Path, mode: Mode) -> Result<bool> {
    let dev = !matches!(mode, Mode::Build);
    let tt = open_tt(db_path)?;
    let opts = project_options(project_root, dev);
    let container = tt
        .run(async move {
            let op = ProjectContainer::new_operation(rcstr!("reload"), dev);
            ProjectContainer::initialize_with_watcher(op, opts, false).await?;
            op.resolve().strongly_consistent().await
        })
        .await?;

    if matches!(mode, Mode::DevRoot) {
        let (tx, mut rx) = tokio::sync::mpsc::channel(1);
        tt.spawn_root_task(move || {
            let tx = tx.clone();
            async move {
                // Only the initial build is needed. A subsequent invalidation
                // must not block on a receiver that has already gone away.
                let _ = tx.try_send(write_entries(container).await);
                Ok(Completion::new())
            }
        });
        tokio::time::timeout(Duration::from_secs(60), rx.recv())
            .await?
            .context("root task stopped before reporting the build result")??;
    } else {
        tt.run(write_entries(container)).await?;
    }

    // Snapshot while the dev root is live. Disposing it earlier changes the
    // persisted GC roots and would hide the effect of repopulating the map.
    let outcome = tt.backend().snapshot_and_evict_for_testing(&tt);
    tt.stop_and_wait().await;
    Ok(outcome.had_new_data)
}

#[test]
fn unchanged_reload_skips_persistent_cache_rewrite_in_build_and_dev() -> Result<()> {
    let _guard = crate::SNAPSHOT_TEST_LOCK.lock().unwrap();
    check_reloads()
}

#[tokio::main(flavor = "multi_thread")]
async fn check_reloads() -> Result<()> {
    for mode in [Mode::Build, Mode::Dev, Mode::DevRoot] {
        let root = tempfile::tempdir()?;
        let db = tempfile::tempdir()?;
        seed_project(root.path());
        let reload = || run_session(root.path(), db.path(), mode);
        assert!(reload().await?, "{mode:?} must persist the initial build");
        assert!(!reload().await?, "{mode:?} rewrote an unchanged snapshot");

        fs::write(
            root.path().join("src/dep.ts"),
            "export const GREETING = \"hello-utoo-updated\";\nexport function add(a: number, b: number) { return a + b + 1; }\n",
        )?;
        assert!(reload().await?, "{mode:?} missed a source edit");
        assert!(!reload().await?, "{mode:?} rewrote the saved edit");
    }
    Ok(())
}
