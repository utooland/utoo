use std::{fs, path::Path};

use anyhow::Result;
use pack_api::{
    entrypoint::get_all_written_entrypoints_with_issues_operation,
    project::{ProjectContainer, ProjectOptions, WatchOptions},
};
use turbo_rcstr::{RcStr, rcstr};
use turbo_tasks::{Completion, TurboTasks, read_strongly_consistent_and_apply_effects};
use turbo_tasks_backend::{
    BackendOptions, BackingStorageOptions, EvictionMode, GitVersionInfo, StorageMode,
    TurboTasksBackend, turbo_backing_storage,
};

struct TempDir(std::path::PathBuf);

impl TempDir {
    fn new(label: &str) -> Self {
        let dir = std::env::temp_dir().join(format!(
            "utoo_dev_persist_reload_{}_{}_{}",
            label,
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        Self(dir)
    }

    fn path(&self) -> &Path {
        &self.0
    }
}

impl Drop for TempDir {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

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

fn open_tt(db_path: &Path) -> Result<std::sync::Arc<TurboTasks<TurboTasksBackend>>> {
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

async fn run_session(
    project_root: &Path,
    db_path: &Path,
    container_name: RcStr,
    dev: bool,
    use_root_task: bool,
) -> Result<bool> {
    let tt = open_tt(db_path)?;
    let opts = project_options(project_root, dev);
    let container = tt
        .run(async move {
            let op = ProjectContainer::new_operation(container_name, dev);
            ProjectContainer::initialize_with_watcher(op, opts, false).await?;
            op.resolve().strongly_consistent().await
        })
        .await?;

    let _root_task_id = if use_root_task {
        let (tx, rx) = tokio::sync::oneshot::channel::<()>();
        let tx = std::sync::Arc::new(std::sync::Mutex::new(Some(tx)));
        let id = tt.spawn_root_task(move || {
            let tx = tx.clone();
            async move {
                let op = get_all_written_entrypoints_with_issues_operation(container);
                let res = read_strongly_consistent_and_apply_effects(op, |v| &v.effects).await?;
                assert!(res.issues.is_empty(), "unexpected issues: {:?}", res.issues);
                if let Some(s) = tx.lock().unwrap().take() {
                    let _ = s.send(());
                }
                Ok(Completion::new())
            }
        });
        let _ = rx.await;
        Some(id)
    } else {
        tt.run(async move {
            let op = get_all_written_entrypoints_with_issues_operation(container);
            let res = read_strongly_consistent_and_apply_effects(op, |v| &v.effects).await?;
            assert!(res.issues.is_empty(), "unexpected issues: {:?}", res.issues);
            Ok::<_, anyhow::Error>(())
        })
        .await?;
        None
    };

    let outcome = tt.backend().snapshot_and_evict_for_testing(&tt);
    // Keep the root task alive until `stop_and_wait()` completes so the native
    // `SnapshotReason::Stop` pass does not mark the GC root `FirstStale` after
    // `dispose_root_task`, matching WASM `DevPersistHandle` which snapshots
    // while `RootTask` is still live and skips snapshotting inside `stop()`.
    tt.stop_and_wait().await;
    Ok(outcome.had_new_data)
}

#[tokio::test(flavor = "multi_thread")]
async fn unchanged_reload_skips_persistent_cache_rewrite_in_build_and_dev() -> Result<()> {
    // Build mode baseline (dev = false)
    let root_build = TempDir::new("proj_build");
    let db_build = TempDir::new("db_build");
    seed_project(root_build.path());
    assert!(
        run_session(
            root_build.path(),
            db_build.path(),
            rcstr!("build"),
            false,
            false
        )
        .await?
    );
    assert!(
        !run_session(
            root_build.path(),
            db_build.path(),
            rcstr!("build"),
            false,
            false
        )
        .await?,
        "unchanged build() reload should not report had_new_data=true"
    );

    // Dev mode via tt.run()
    let root_dev_run = TempDir::new("proj_dev_run");
    let db_dev_run = TempDir::new("db_dev_run");
    seed_project(root_dev_run.path());
    assert!(
        run_session(
            root_dev_run.path(),
            db_dev_run.path(),
            rcstr!("dev-run"),
            true,
            false
        )
        .await?
    );
    assert!(
        !run_session(
            root_dev_run.path(),
            db_dev_run.path(),
            rcstr!("dev-run"),
            true,
            false
        )
        .await?,
        "unchanged dev() reload (tt.run) should not report had_new_data=true"
    );

    // Dev mode via spawn_root_task (matches utoo-wasm pack.rs::dev)
    let root_dev_root = TempDir::new("proj_dev_root");
    let db_dev_root = TempDir::new("db_dev_root");
    seed_project(root_dev_root.path());
    assert!(
        run_session(
            root_dev_root.path(),
            db_dev_root.path(),
            rcstr!("dev-root"),
            true,
            true
        )
        .await?
    );
    assert!(
        !run_session(
            root_dev_root.path(),
            db_dev_root.path(),
            rcstr!("dev-root"),
            true,
            true
        )
        .await?,
        "unchanged dev() reload (spawn_root_task) should not report had_new_data=true"
    );

    // Modifying a source file in dev mode must still persist updates.
    fs::write(
        root_dev_root.path().join("src/dep.ts"),
        "export const GREETING = \"hello-utoo-updated\";\nexport function add(a: number, b: number) { return a + b + 1; }\n",
    )?;
    assert!(
        run_session(
            root_dev_root.path(),
            db_dev_root.path(),
            rcstr!("dev-root"),
            true,
            true
        )
        .await?,
        "changed dev() reload must report had_new_data=true"
    );

    Ok(())
}
