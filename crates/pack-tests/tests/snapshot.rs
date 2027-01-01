#![allow(clippy::needless_return)] // tokio macro-generated code doesn't respect this
#![allow(unexpected_cfgs)]
#![cfg(test)]

// Share the Pack integration binary instead of linking a separate copy of the
// bundler and persistence backend for the reload test.
mod persistent_cache;
mod util;

use anyhow::{Context, Result};
use dunce::canonicalize;
use pack_api::{
    endpoint::{Endpoint, OptionEndpoint, get_written_endpoint_with_issues_operation},
    entrypoint::{
        EntrypointsWithIssues, all_output_assets_operation,
        get_all_written_entrypoints_with_issues_operation, get_entrypoints_with_issues_operation,
    },
    paths::all_paths_in_root,
    project::{ProjectContainer, ProjectOptions, WatchOptions},
};
use rustc_hash::FxHashSet;
use std::{
    collections::VecDeque,
    fs, io,
    path::{Path, PathBuf},
    process::Command,
    sync::{LazyLock, Mutex},
};
use turbo_rcstr::{RcStr, rcstr};
use turbo_tasks::{
    Effects, OperationVc, ResolvedVc, TurboTasks, ValueToString, Vc,
    read_strongly_consistent_and_apply_effects, take_effects,
};
use turbo_tasks_backend::{BackendOptions, EvictionMode, TurboTasksBackend, noop_backing_storage};
use turbo_tasks_fs::{DirectoryContent, DirectoryEntry, FileSystemPath};
use turbopack_core::{
    asset::Asset,
    issue::{CollectibleIssuesExt, IssueFilter, IssueSeverity},
    output::{OutputAsset, OutputAssetsReference},
};
use turbopack_test_utils::snapshot::{UPDATE, diff, matches_expected, snapshot_issues};

use crate::util::REPO_ROOT;

static SNAPSHOT_TEST_LOCK: LazyLock<Mutex<()>> = LazyLock::new(|| Mutex::new(()));

#[turbo_tasks::value(transparent)]
struct SnapshotIgnorePrefixes(Vec<RcStr>);

struct SnapshotProjectOptions {
    project: ProjectOptions,
    write_endpoints_individually: bool,
    expected_app_endpoints: Option<usize>,
    expected_individual_app_output_paths: Option<Vec<String>>,
}

struct SnapshotConfig {
    user_config: serde_json::Value,
    runtime_type_override: Option<String>,
    watch_enabled: bool,
    write_endpoints_individually: bool,
    expected_app_endpoints: Option<usize>,
    expected_individual_app_output_paths: Option<Vec<String>>,
}

#[turbo_tasks::function(operation, root)]
async fn endpoint_all_output_paths_operation(
    endpoint: OperationVc<OptionEndpoint>,
) -> Result<Vc<Vec<RcStr>>> {
    let Some(endpoint) = *endpoint.connect().await? else {
        return Ok(Vc::cell(Vec::new()));
    };
    let output = endpoint.output().await?;
    Ok(all_paths_in_root(
        *output.output_assets,
        output.project.dist_root(),
    ))
}

fn snapshot_ignore_prefixes(resource: &Path) -> Result<Vec<RcStr>> {
    let ignore_path = resource.join(".snapshotignore");
    if !ignore_path.try_exists()? {
        return Ok(Vec::new());
    }

    Ok(fs::read_to_string(ignore_path)?
        .lines()
        .map(str::trim)
        .filter(|line| !line.is_empty() && !line.starts_with('#'))
        .map(|line| line.trim_start_matches("./").replace('\\', "/").into())
        .collect())
}

fn default_config() -> String {
    r#"{
        "config": {
            "entry": [
                {
                    "import": "input/index.js",
                    "name": "main"
                }
            ],
            "output": {
                "path": "output"
            },
            "mode": "production",
            "optimization": {
                "minify": false,
                "moduleIds": "named"
            }
        },
        "runtimeType": "dummy"
    }"#
    .to_string()
}

fn is_empty_dir_tree(dir_entries: impl IntoIterator<Item = io::Result<fs::DirEntry>>) -> bool {
    for entry in dir_entries {
        let entry = entry.unwrap();
        if !entry.file_type().unwrap().is_dir()
            || !is_empty_dir_tree(fs::read_dir(entry.path()).unwrap())
        {
            return false;
        }
    }
    true
}

#[testing::fixture("tests/snapshot/*/*/", exclude("node_modules"))]
fn test(resource: PathBuf) {
    if !resource.exists() {
        return;
    }
    let resource = canonicalize(resource).unwrap();

    // Skip non-directory resources (like config.json files)
    if !resource.is_dir() {
        return;
    }

    let mut has_output_dir = false;
    let contents = fs::read_dir(&resource)
        .unwrap()
        .filter(|entry| {
            if entry.as_ref().unwrap().file_name() == "output" {
                has_output_dir = true;
                false
            } else {
                true
            }
        })
        .collect::<Vec<_>>();

    if is_empty_dir_tree(contents) {
        // a directory without output and config is not a test case
        if *UPDATE {
            fs::remove_dir_all(&resource).unwrap();
        } else if has_output_dir {
            let output_dir = resource.join("output");
            if !is_empty_dir_tree(fs::read_dir(output_dir).unwrap()) {
                panic!("{resource:?} contains a non-empty output directory, but no input files");
            }
        }
    }

    let _guard = SNAPSHOT_TEST_LOCK.lock().unwrap();
    let expected_error = resource.join("expected-error.txt");
    if expected_error.exists() {
        let expected = fs::read_to_string(expected_error).unwrap();
        let output = resource.join("output");
        let error = run(resource).expect_err("fixture must fail before producing output");
        assert!(
            format!("{error:#}").contains(expected.trim()),
            "unexpected build failure: {error:#}"
        );
        assert!(
            !output.exists(),
            "rejected fixture must not emit browser assets"
        );
        return;
    }
    let project_path = run(resource).unwrap();
    run_assertion(&project_path).unwrap();
}

fn run_assertion(resource: &Path) -> Result<()> {
    let assertion = resource.join("assert.js");
    if !assertion.try_exists()? {
        return Ok(());
    }

    let output = Command::new("node")
        .arg("assert.js")
        .current_dir(resource)
        .output()
        .context("Failed to execute snapshot assertion")?;

    anyhow::ensure!(
        output.status.success(),
        "Snapshot assertion failed for {}\nstdout:\n{}\nstderr:\n{}",
        resource.display(),
        String::from_utf8_lossy(&output.stdout),
        String::from_utf8_lossy(&output.stderr),
    );

    Ok(())
}

#[tokio::main(flavor = "multi_thread", worker_threads = 2)]
async fn run(resource: PathBuf) -> Result<PathBuf> {
    let expect_build_error = resource.join("expected-error.txt").exists();
    let snapshot_ignore_prefixes = snapshot_ignore_prefixes(&resource)?;
    let SnapshotProjectOptions {
        project: project_options,
        write_endpoints_individually,
        expected_app_endpoints,
        expected_individual_app_output_paths,
    } = project_options_from_resource(&resource)?;
    let project_path = PathBuf::from(project_options.project_path.as_str());
    let tt = TurboTasks::new(TurboTasksBackend::new(
        BackendOptions {
            storage_mode: None,
            // Snapshot writes and filesystem watchers can both invalidate tasks.
            dependency_tracking: *UPDATE || project_options.watch.enable,
            eviction_mode: EvictionMode::Off,
            ..Default::default()
        },
        noop_backing_storage(),
    ));
    tt.run_once(async move {
        let container_op = ProjectContainer::new_operation(rcstr!("project"), project_options.dev);
        ProjectContainer::initialize(container_op, project_options).await?;

        if write_endpoints_individually
            || expected_app_endpoints.is_some()
            || expected_individual_app_output_paths.is_some()
        {
            let project_container = container_op.resolve().strongly_consistent().await?;
            let entrypoints_with_issues = read_strongly_consistent_and_apply_effects(
                get_entrypoints_with_issues_operation(project_container),
                |value| &value.effects,
            )
            .await?;

            if let Some(expected) = expected_app_endpoints {
                anyhow::ensure!(
                    entrypoints_with_issues.entrypoints.apps.len() == expected,
                    "expected {expected} app endpoint(s), got {}",
                    entrypoints_with_issues.entrypoints.apps.len()
                );
            }

            if write_endpoints_individually || expected_individual_app_output_paths.is_some() {
                for (index, endpoint) in entrypoints_with_issues.entrypoints.apps.iter().enumerate()
                {
                    let written_endpoint = get_written_endpoint_with_issues_operation(*endpoint)
                        .read_strongly_consistent()
                        .await?;
                    let error_count = written_endpoint
                        .issues
                        .iter()
                        .filter(|issue| issue.severity <= IssueSeverity::Error)
                        .count();
                    anyhow::ensure!(
                        error_count == 0,
                        "writing an endpoint to disk produced {error_count} error issue(s)"
                    );

                    if let Some(expected_paths) = &expected_individual_app_output_paths {
                        let output_paths = endpoint_all_output_paths_operation(*endpoint)
                            .read_strongly_consistent()
                            .await?;
                        for expected_path in expected_paths {
                            anyhow::ensure!(
                                output_paths.iter().any(|path| path == expected_path),
                                "app endpoint {index} is missing expected path `{expected_path}`; \
                                 got {output_paths:?}"
                            );
                        }
                    }
                }

                if write_endpoints_individually {
                    for endpoint in &entrypoints_with_issues.entrypoints.libraries {
                        let written_endpoint =
                            get_written_endpoint_with_issues_operation(*endpoint)
                                .read_strongly_consistent()
                                .await?;
                        let error_count = written_endpoint
                            .issues
                            .iter()
                            .filter(|issue| issue.severity <= IssueSeverity::Error)
                            .count();
                        anyhow::ensure!(
                            error_count == 0,
                            "writing an endpoint to disk produced {error_count} error issue(s)"
                        );
                    }
                }

                if write_endpoints_individually {
                    return Ok(());
                }
                // Keep running the normal snapshot assertion after checking the
                // output of each app endpoint in isolation.
            }
        }

        #[turbo_tasks::function(operation, root)]
        async fn snapshot_issues_operation(out_op: OperationVc<FileSystemPath>) -> Result<Vc<()>> {
            let out_path = out_op
                .resolve()
                .strongly_consistent()
                .await?
                .owned()
                .await?;
            let plain_issues = out_op
                .peek_issues()
                .get_plain_issues(&IssueFilter::everything())
                .await?;
            snapshot_issues(plain_issues, out_path.join("issues")?, &REPO_ROOT)
                .await
                .context("Unable to handle issues")?;
            Ok(Default::default())
        }

        #[turbo_tasks::function(operation, root)]
        async fn snapshot_effects_operation(
            out_op: OperationVc<FileSystemPath>,
        ) -> Result<Vc<Effects>> {
            let snap_op = snapshot_issues_operation(out_op);
            snap_op.read_strongly_consistent().await?;
            Ok(take_effects(snap_op).await?.cell())
        }

        #[turbo_tasks::function(operation, root)]
        async fn output_effects_operation(
            out_op: OperationVc<FileSystemPath>,
        ) -> Result<Vc<Effects>> {
            out_op.resolve().strongly_consistent().await?;
            Ok(take_effects(out_op).await?.cell())
        }

        let snapshot_ignore_prefixes = Vc::<SnapshotIgnorePrefixes>::cell(snapshot_ignore_prefixes)
            .to_resolved()
            .await?;
        let out_op = run_test_operation(container_op, snapshot_ignore_prefixes, expect_build_error);
        read_strongly_consistent_and_apply_effects(snapshot_effects_operation(out_op), |e| e)
            .await?;
        read_strongly_consistent_and_apply_effects(output_effects_operation(out_op), |e| e).await?;

        Ok(())
    })
    .await?;

    Ok(project_path)
}

fn project_options_from_resource(resource: &Path) -> Result<SnapshotProjectOptions> {
    let test_path = canonicalize(resource)?;
    assert!(test_path.exists(), "{} does not exist", resource.display());
    assert!(
        test_path.is_dir(),
        "{} is not a directory. Snapshot tests only support directories",
        test_path.to_string_lossy()
    );

    // Check if config.json exists in the current directory
    let config_path = test_path.join("config.json");
    let (project_path, config_content) = if config_path.exists() {
        // config.json is in the current directory, use current directory as project path
        let config_content = fs::read_to_string(&config_path)?;
        (test_path.clone(), config_content)
    } else {
        // config.json might be in the parent directory
        let parent_path = test_path.parent().unwrap();
        let parent_config_path = parent_path.join("config.json");
        if parent_config_path.exists() {
            // config.json is in the parent directory, use parent directory as project path
            let config_content = fs::read_to_string(&parent_config_path)?;
            (parent_path.to_path_buf(), config_content)
        } else {
            // No config.json found, use default config
            (test_path.clone(), default_config())
        }
    };

    // Parse config content and determine if it's in development or production mode
    let SnapshotConfig {
        mut user_config,
        runtime_type_override,
        watch_enabled,
        write_endpoints_individually,
        expected_app_endpoints,
        expected_individual_app_output_paths,
    } = if config_content.trim().is_empty() {
        SnapshotConfig {
            user_config: serde_json::from_str(&default_config())?,
            runtime_type_override: None,
            watch_enabled: false,
            write_endpoints_individually: false,
            expected_app_endpoints: None,
            expected_individual_app_output_paths: None,
        }
    } else {
        let raw_root: serde_json::Value = serde_json::from_str(&config_content)?;
        let runtime_type_from_root = raw_root
            .get("runtimeType")
            .and_then(|v| v.as_str())
            .map(|s| s.to_string());
        let watch_enabled = raw_root
            .get("watch")
            .and_then(|v| v.as_bool())
            .unwrap_or(false);
        let write_endpoints_individually = raw_root
            .get("writeEndpointsIndividually")
            .and_then(|v| v.as_bool())
            .unwrap_or(false);
        let expected_app_endpoints = raw_root
            .get("expectedAppEndpoints")
            .and_then(|v| v.as_u64())
            .map(|value| value as usize);
        let expected_individual_app_output_paths = raw_root
            .get("expectedIndividualAppOutputPaths")
            .and_then(|value| value.as_array())
            .map(|paths| {
                paths
                    .iter()
                    .map(|path| {
                        path.as_str()
                            .context("expectedIndividualAppOutputPaths must contain strings")
                            .map(str::to_owned)
                    })
                    .collect::<Result<Vec<_>>>()
            })
            .transpose()?;
        let user_cfg = raw_root
            .get("config")
            .cloned()
            .expect("config.json must contain a top-level `config` object");
        SnapshotConfig {
            user_config: user_cfg,
            runtime_type_override: runtime_type_from_root,
            watch_enabled,
            write_endpoints_individually,
            expected_app_endpoints,
            expected_individual_app_output_paths,
        }
    };

    // Ensure default output configuration is present
    if user_config.get("output").is_none() {
        let default_output = serde_json::json!({
            "path": "output"
        });
        user_config["output"] = default_output;
    } else {
        let output = user_config.get("output").unwrap();
        if output.get("path").is_none() {
            user_config["output"]["path"] = serde_json::Value::String("output".to_string());
        }
    }

    // Ensure default mode is present
    if user_config.get("mode").is_none() {
        user_config["mode"] = serde_json::Value::String("production".to_string());
    }

    // Snapshot tests share a process-wide Node evaluation pool across test cases.
    // Use child processes so plugin transforms don't reuse worker-thread state
    // between concurrently running fixtures.
    if user_config.get("pluginRuntimeStrategy").is_none() {
        user_config["pluginRuntimeStrategy"] =
            serde_json::Value::String("childProcesses".to_string());
    }

    // Ensure optimization is present (minify default to false for snapshots)
    if user_config.get("optimization").is_none() {
        let default_optimization = serde_json::json!({
            "minify": false,
            "moduleIds": "named",
        });
        user_config["optimization"] = default_optimization;
    }

    // Propagate runtimeType into inner bundler config so downstream can read it
    if let Some(rt) = &runtime_type_override {
        user_config["runtimeType"] = serde_json::Value::String(rt.clone());
    }

    let is_production = user_config
        .get("mode")
        .and_then(|m| m.as_str())
        .map(|m| m == "production")
        .unwrap_or(true);

    // Convert the merged inner bundler config back to string for ProjectOptions
    let final_config_content = serde_json::to_string_pretty(&user_config)?;

    let project_options = ProjectOptions {
        root_path: Path::new(&*REPO_ROOT)
            .join("crates/pack-tests/tests/snapshot")
            .to_string_lossy()
            .to_string()
            .into(),
        project_path: project_path.to_string_lossy().into(),
        config: final_config_content.into(),
        process_env: vec![
            (
                "NODE_ENV".into(),
                if is_production {
                    "production".into()
                } else {
                    "development".into()
                },
            ),
            ("TURBOPACK".into(), "1".into()),
        ],

        watch: WatchOptions {
            enable: watch_enabled,
            ..Default::default()
        },
        dev: !is_production,
        build_id: "test".into(),
        pack_path: Path::new(&*REPO_ROOT)
            .join("node_modules/@utoo/pack")
            .to_string_lossy()
            .to_string()
            .into(),
    };

    Ok(SnapshotProjectOptions {
        project: project_options,
        write_endpoints_individually,
        expected_app_endpoints,
        expected_individual_app_output_paths,
    })
}

#[turbo_tasks::function(operation, root)]
async fn run_test_operation(
    container_op: OperationVc<ProjectContainer>,
    snapshot_ignore_prefixes: ResolvedVc<SnapshotIgnorePrefixes>,
    expect_build_error: bool,
) -> Result<Vc<FileSystemPath>> {
    let project_container = container_op.resolve().strongly_consistent().await?;

    // Run bundling operation using the same pattern as build.rs
    let entrypoints_with_issues_op =
        get_all_written_entrypoints_with_issues_operation(project_container);
    let EntrypointsWithIssues {
        entrypoints: _,
        issues,
        effects: _,
    } = &*entrypoints_with_issues_op
        .read_strongly_consistent()
        .await?;

    if expect_build_error {
        // Match compiler diagnostics, never snapshot mismatch text. Do not apply
        // output effects for rejected builds, matching the public build command.
        let errors = issues
            .iter()
            .filter(|issue| issue.severity <= IssueSeverity::Error)
            .collect::<Vec<_>>();
        anyhow::ensure!(
            !errors.is_empty(),
            "expected compiler error diagnostics but build succeeded"
        );
        anyhow::bail!("compiler error diagnostics: {errors:?}");
    }

    // Get output assets and walk through them
    let project = project_container.project();
    let dist_root = project.dist_root().owned().await?;
    let server_dist_root = project.server_dist_root().owned().await?;

    // Determine snapshot comparison root:
    // If server output is inside client dist_root (e.g. dist/ + dist/server),
    // use dist_root. Otherwise they're siblings (e.g. output/client + output/server),
    // so use the parent directory.
    let output_path = if server_dist_root.is_inside_ref(&dist_root) {
        dist_root.clone()
    } else {
        dist_root.parent()
    };
    let snapshot_ignore_prefixes = snapshot_ignore_prefixes.await?;

    // Get expected output files from the output directory (recursive)
    let expected_paths = expected_recursive(output_path.clone()).await?;

    let output_assets = all_output_assets_operation(project_container)
        .connect()
        .await?;

    // Walk through all assets for snapshot comparison
    let mut seen = FxHashSet::default();
    let mut queue = VecDeque::new();

    // Add all output assets to queue
    for asset in output_assets.iter() {
        queue.push_back(*asset);
    }

    // Process all assets
    while let Some(asset) = queue.pop_front() {
        walk_asset(
            asset,
            &output_path,
            &dist_root,
            &snapshot_ignore_prefixes,
            &mut seen,
            &mut queue,
        )
        .await
        .context(format!(
            "Failed to walk asset {}",
            asset.path().to_string().await.context("to_string failed")?
        ))?;
    }

    // Verify that actual assets match expected assets
    matches_expected(expected_paths, seen)
        .await
        .context("Actual assets don't match with expected assets")?;

    // Return the project path for further processing
    Ok(project.project_path().owned().await?.cell())
}

/// Like `expected()` from turbopack_test_utils but recursively descends into subdirectories.
async fn expected_recursive(dir: FileSystemPath) -> Result<FxHashSet<FileSystemPath>> {
    let mut result = FxHashSet::default();
    let entries = dir.read_dir().await?;
    if let DirectoryContent::Entries(entries) = &*entries {
        for (_name, entry) in entries {
            match entry {
                DirectoryEntry::File(file) => {
                    result.insert(file.clone());
                }
                DirectoryEntry::Directory(sub_dir) => {
                    let sub_files = Box::pin(expected_recursive(sub_dir.clone())).await?;
                    result.extend(sub_files);
                }
                _ => {} // skip symlinks etc.
            }
        }
    }
    Ok(result)
}

async fn walk_asset(
    asset: ResolvedVc<Box<dyn OutputAsset>>,
    output_path: &FileSystemPath,
    dist_root: &FileSystemPath,
    snapshot_ignore_prefixes: &[RcStr],
    seen: &mut FxHashSet<FileSystemPath>,
    queue: &mut VecDeque<ResolvedVc<Box<dyn OutputAsset>>>,
) -> Result<()> {
    let path = asset.path().owned().await?;

    let full_path = if let Some(relative_path) = output_path.get_path_to(&path) {
        // Path is on the output FS, inside output_path (e.g. server chunks)
        output_path.join(relative_path)?
    } else {
        // Path is on a different FS (client virtual FS).
        // Rebase to dist_root to match real emit behavior.
        let path_str = path.to_string();
        if path_str.starts_with('/') {
            let filename = Path::new(&path_str)
                .file_name()
                .and_then(|f| f.to_str())
                .unwrap_or(&path_str);
            dist_root.join(filename)?
        } else {
            dist_root.join(&path_str)?
        }
    };

    let relative_path = output_path
        .get_path_to(&full_path)
        .expect("snapshot output is rebased inside the comparison root");
    let ignored = snapshot_ignore_prefixes
        .iter()
        .any(|prefix| relative_path.starts_with(prefix.as_str()));

    if !ignored {
        seen.insert(full_path.clone());
        diff(full_path, asset.content()).await?;
    } else if relative_path == "_turbopack__runtime.js" {
        // Materialize the ignored Node runtime for executable assertions.
        seen.insert(full_path.clone());
        asset.content().write(full_path).await?;
    }

    queue.extend(asset.references().all_assets().await?.iter().copied());

    Ok(())
}
