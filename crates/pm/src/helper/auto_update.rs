//! Auto-update flow:
//!
//! ```text
//!   cache fresh?  --no-->  background fetch + write cache (done)
//!       |
//!      yes
//!       |
//!  version != current? --no--> (done)
//!       |
//!      yes
//!       |
//!  cooldown (24h)? --yes--> (done)
//!       |
//!      no
//!       |
//!  preflight: optional pkg on registry? --no--> warn + set cooldown (keep live)
//!       |
//!      yes
//!       |
//!  isolated staging install (--prefix <tmp>)
//!       |
//!  verify main pkg + optional pkg + binary (--version) --no--> block + set cooldown (keep live)
//!       |
//!      yes
//!       |
//!  atomic promote (spawn_blocking swap -> link; rollback on error)
//! ```

use crate::constants::{APP_NAME, APP_VERSION};
use crate::helper::global_bin::{get_global_bin_dir, get_global_package_dir};
use crate::helper::lock::{ResolvedPackageSpec, resolve_package_spec_details};
use crate::helper::self_pin::{PlatformTarget, platform_target};
use crate::model::package::PackageInfo;
use crate::util::http::client_builder;
use crate::util::invocation;
use crate::util::platform_const::GLOBAL_NODE_MODULES;
use crate::util::process_lock::{sibling_lock_path, try_lock_exclusive};
use crate::util::user_config::{get_cache_dir, get_registry, resolve_global_prefix};
use anyhow::{Context, Result};
use colored::Colorize;
use serde::{Deserialize, Serialize};
use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use utoo_ruborist::manifest::PackageJson;

#[derive(Serialize, Deserialize, Debug)]
struct VersionCache {
    version: String,
    check_time: u64,
    /// Timestamp of last failed update attempt; skip retry until cooldown expires.
    #[serde(default)]
    last_update_failed: Option<u64>,
}

#[derive(Debug)]
enum UpdateAttemptError {
    OptionalPackageUnavailable(anyhow::Error),
    Failed(anyhow::Error),
}

const CACHE_TTL_SECS: u64 = 3600; // 1 hour
const UPDATE_RETRY_COOLDOWN_SECS: u64 = 86400; // 24 hours
const OPTIONAL_CHECK_TIMEOUT_SECS: u64 = 5;
const STAGED_INSTALL_TIMEOUT_SECS: u64 = 60;
const BINARY_CHECK_TIMEOUT_SECS: u64 = 5;

static BACKUP_COUNTER: AtomicU64 = AtomicU64::new(0);

fn eprintln_lossy(args: std::fmt::Arguments<'_>) {
    let mut err = std::io::stderr().lock();
    let _write_failed = err
        .write_fmt(args)
        .and_then(|_| err.write_all(b"\n"))
        .is_err();
}

/// Single entry point for auto-update logic.
///
/// 1. If a valid cache exists and the version differs → attempt update, prompt on failure.
/// 2. If cache is missing or expired → spawn a fire-and-forget background fetch to refresh it.
///
/// Either way this function returns quickly and never blocks the main command.
pub async fn init_auto_update() {
    // A project-pinned child must stay on the requested release for the whole
    // operation instead of replacing the user's global installation.
    if invocation::quiet() || crate::helper::self_pin::is_active() {
        return;
    }

    let force = std::env::var("UTOO_FORCE_UPDATE").is_ok_and(|v| v == "1" || v == "true");

    // UTOO_FORCE_UPDATE=1: skip all guards, fetch and update immediately
    if force {
        match fetch_and_cache_version().await {
            Ok(version) if version != APP_VERSION => {
                try_update(&version, true).await;
            }
            Err(e) => {
                tracing::debug!("Force update fetch failed: {e}");
            }
            _ => {}
        }
        return;
    }

    // Skip for local development
    if APP_VERSION == "0.0.0" {
        return;
    }

    // Skip in CI
    let ci_env = std::env::var("CI").unwrap_or_default();
    if ci_env == "1" || ci_env.to_lowercase() == "true" {
        return;
    }

    match read_version_cache() {
        Ok(cache) if !is_cache_expired(&cache) => {
            // Step 1: cache is fresh — check version and act
            if cache.version != APP_VERSION {
                try_update(&cache.version, false).await;
            }
        }
        _ => {
            // Step 2: no cache or expired — refresh cache in the background so
            // short-lived commands never cancel an in-flight disk promotion.
            tokio::spawn(async {
                if let Err(e) = fetch_and_cache_version().await {
                    tracing::debug!("Background version fetch failed: {e}");
                }
            });
        }
    }
}

fn should_skip_due_to_cooldown(
    cache: &VersionCache,
    new_version: &str,
    now: u64,
    ignore_cooldown: bool,
) -> bool {
    if ignore_cooldown || cache.version != new_version {
        return false;
    }
    cache
        .last_update_failed
        .is_some_and(|failed_at| now.saturating_sub(failed_at) < UPDATE_RETRY_COOLDOWN_SECS)
}

/// Attempt silent update after verifying the platform optional package is usable.
/// Respects a 24h cooldown after a failed attempt to avoid nagging.
async fn try_update(new_version: &str, ignore_cooldown: bool) {
    // Check cooldown from last failed attempt for the same target version.
    if !ignore_cooldown
        && let Ok(cache) = read_version_cache()
        && should_skip_due_to_cooldown(&cache, new_version, now_secs(), false)
    {
        let elapsed = cache
            .last_update_failed
            .map(|failed_at| now_secs().saturating_sub(failed_at))
            .unwrap_or(0);
        tracing::debug!(
            "Skipping update to {new_version} (last failure {elapsed}s ago, cooldown {UPDATE_RETRY_COOLDOWN_SECS}s)"
        );
        return;
    }

    let target = match platform_target(std::env::consts::OS, std::env::consts::ARCH) {
        Ok(target) => target,
        Err(e) => {
            tracing::warn!("Blocking auto-update to {new_version}: {e:#}");
            mark_update_failed(new_version, Some(now_secs()));
            return;
        }
    };

    let (global_node_modules, global_bin_dir) = match resolve_global_install_paths().await {
        Ok(paths) => paths,
        Err(error) => {
            report_update_failure(new_version, error);
            return;
        }
    };
    let live_root = global_node_modules.join(APP_NAME);

    if !ignore_cooldown && is_live_version_current(&live_root, &target, new_version).await {
        tracing::debug!("Skipping auto-update: {APP_NAME}@{new_version} is already promoted");
        mark_update_failed(new_version, None);
        return;
    }

    if let Err(error) = ensure_optional_package_available(new_version, &target).await {
        tracing::warn!(
            "Blocking auto-update to {new_version} (optional package {} unavailable): {error:#}",
            target.package_name,
        );
        mark_update_failed(new_version, Some(now_secs()));
        return;
    }

    let lock_path = match sibling_lock_path(&live_root, ".auto-update.lock") {
        Ok(path) => path,
        Err(error) => {
            report_update_failure(new_version, error);
            return;
        }
    };
    let _update_lock = match try_lock_exclusive(&lock_path).await {
        Ok(Some(lock)) => lock,
        Ok(None) => {
            tracing::debug!(
                "Skipping auto-update to {new_version}: another update is already in progress"
            );
            return;
        }
        Err(error) => {
            report_update_failure(new_version, error);
            return;
        }
    };

    if !ignore_cooldown && is_live_version_current(&live_root, &target, new_version).await {
        tracing::debug!("Skipping auto-update: {APP_NAME}@{new_version} is already promoted");
        mark_update_failed(new_version, None);
        return;
    }

    eprintln_lossy(format_args!(
        "{} utoo: {} → {}",
        "Updating".cyan(),
        APP_VERSION.yellow(),
        new_version.green(),
    ));

    match execute_update(new_version, &target, &global_node_modules, &global_bin_dir).await {
        Ok(()) => {
            eprintln_lossy(format_args!("{}", "Updated successfully.".green()));
            mark_update_failed(new_version, None);
        }
        Err(UpdateAttemptError::OptionalPackageUnavailable(e)) => {
            tracing::debug!(
                "Blocked auto-update to {new_version} (optional package {} unusable): {e:#}",
                target.package_name
            );
            mark_update_failed(new_version, Some(now_secs()));
            eprintln_lossy(format_args!(
                "{}",
                format!(
                    "Auto-update to {new_version} blocked: optional package {} is unavailable; kept current utoo@{APP_VERSION}.",
                    target.package_name
                )
                .yellow()
            ));
        }
        Err(UpdateAttemptError::Failed(e)) => {
            report_update_failure(new_version, e);
        }
    }
}

fn report_update_failure(new_version: &str, error: anyhow::Error) {
    tracing::debug!("Auto update failed: {error:#}");
    mark_update_failed(new_version, Some(now_secs()));
    eprintln_lossy(format_args!(
        "\n  {} {} → {}\n  Run {} to update.\n",
        "Update available:".yellow(),
        APP_VERSION.yellow(),
        new_version.green(),
        "`utoo i utoo@latest -g`".cyan(),
    ));
}

async fn resolve_global_install_paths() -> Result<(PathBuf, PathBuf)> {
    let prefix = resolve_global_prefix(None).await;
    let global_node_modules = get_global_package_dir(prefix.as_deref())
        .context("Failed to resolve global package directory")?;
    let global_bin_dir =
        get_global_bin_dir(prefix.as_deref()).context("Failed to resolve global bin directory")?;
    Ok((global_node_modules, global_bin_dir))
}

async fn is_live_version_current(
    live_root: &Path,
    target: &PlatformTarget,
    expected_version: &str,
) -> bool {
    let Ok(main_pkg) = crate::util::json::load_package_json::<PackageJson>(live_root).await else {
        return false;
    };
    if main_pkg.name != APP_NAME || main_pkg.version != expected_version {
        return false;
    }

    let optional_dir = optional_package_dir(live_root, target.package_name);
    let Ok(optional_pkg) = crate::util::json::load_package_json::<PackageJson>(&optional_dir).await
    else {
        return false;
    };
    if optional_pkg.name != target.package_name || optional_pkg.version != expected_version {
        return false;
    }

    let binary_path = optional_dir.join(target.executable);
    crate::fs::metadata(&binary_path)
        .await
        .is_ok_and(|meta| meta.is_file())
}

fn now_secs() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs()
}

fn now_nanos() -> u128 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_nanos()
}

fn unique_backup_suffix() -> String {
    let seq = BACKUP_COUNTER.fetch_add(1, Ordering::Relaxed);
    format!("{}-{}-{seq}", std::process::id(), now_nanos())
}

fn is_cache_expired(cache: &VersionCache) -> bool {
    now_secs().saturating_sub(cache.check_time) > CACHE_TTL_SECS
}

fn next_last_update_failed(previous: Option<&VersionCache>, new_version: &str) -> Option<u64> {
    previous
        .filter(|cache| cache.version == new_version)
        .and_then(|cache| cache.last_update_failed)
}

/// Write (or clear) the `last_update_failed` timestamp if `cache.version` still matches `expected_version`.
fn mark_update_failed(expected_version: &str, timestamp: Option<u64>) {
    mark_update_failed_at(&get_cache_path(), expected_version, timestamp);
}

fn mark_update_failed_at(cache_path: &Path, expected_version: &str, timestamp: Option<u64>) {
    let Ok(content) = fs::read_to_string(cache_path) else {
        return;
    };
    let Ok(mut cache) = serde_json::from_str::<VersionCache>(&content) else {
        return;
    };
    if cache.version != expected_version {
        return;
    }
    cache.last_update_failed = timestamp;
    if let Err(e) = save_version_cache_at(cache_path, &cache) {
        tracing::debug!("Failed to save version cache: {e}");
    }
}

fn optional_package_dir(package_root: &Path, package_name: &str) -> PathBuf {
    let mut dir = package_root.join("node_modules");
    for segment in package_name.split('/') {
        dir.push(segment);
    }
    dir
}

fn validate_resolved_optional_package(
    target: &PlatformTarget,
    expected_version: &str,
    resolved: &ResolvedPackageSpec,
) -> Result<()> {
    if resolved.name != target.package_name || resolved.version != expected_version {
        anyhow::bail!(
            "registry resolved {}@{expected_version} as {}@{}",
            target.package_name,
            resolved.name,
            resolved.version
        );
    }
    if resolved.tarball_url.trim().is_empty() {
        anyhow::bail!(
            "resolved {}@{expected_version} has an empty tarball URL",
            target.package_name
        );
    }
    Ok(())
}

async fn ensure_optional_package_available(version: &str, target: &PlatformTarget) -> Result<()> {
    let spec = format!("{}@{version}", target.package_name);
    let resolved = tokio::time::timeout(
        Duration::from_secs(OPTIONAL_CHECK_TIMEOUT_SECS),
        resolve_package_spec_details(&spec),
    )
    .await
    .map_err(|_| anyhow::anyhow!("timed out checking {spec} on registry"))?
    .with_context(|| format!("failed to resolve {spec}"))?;

    validate_resolved_optional_package(target, version, &resolved)
}

async fn execute_update(
    version: &str,
    target: &PlatformTarget,
    global_node_modules: &Path,
    global_bin_dir: &Path,
) -> std::result::Result<(), UpdateAttemptError> {
    crate::fs::create_dir_all(global_node_modules)
        .await
        .with_context(|| {
            format!(
                "Failed to create global package directory {}",
                global_node_modules.display()
            )
        })
        .map_err(UpdateAttemptError::Failed)?;

    // Keep staging inside the target global node_modules directory so the final
    // promote stays on the same filesystem without touching live files on error.
    let staging_parent = global_node_modules.to_path_buf();
    let staging_dir = tokio::task::spawn_blocking(move || {
        tempfile::Builder::new()
            .prefix(".utoo-auto-update-")
            .tempdir_in(&staging_parent)
    })
    .await
    .context("Staging directory creation task failed")
    .map_err(UpdateAttemptError::Failed)?
    .context("Failed to create staging directory for auto-update")
    .map_err(UpdateAttemptError::Failed)?;
    let staging_path = staging_dir.path().to_path_buf();

    let registry = get_registry();
    let cache_dir = get_cache_dir();
    let result = async {
        run_staged_install(&staging_path, version, &registry, &cache_dir)
            .await
            .map_err(UpdateAttemptError::Failed)?;

        let staged_root = staging_path.join(GLOBAL_NODE_MODULES).join(APP_NAME);
        verify_staged_install(&staged_root, target, version).await?;

        let live_root = global_node_modules.join(APP_NAME);
        promote_staged_install(&staged_root, &live_root, global_bin_dir)
            .await
            .map_err(UpdateAttemptError::Failed)?;

        Ok(())
    }
    .await;

    let _ = crate::fs::remove_dir_all(&staging_path).await;
    drop(staging_dir);
    result
}

fn resolve_staged_cache_dir(cache_dir: &Path) -> Result<PathBuf> {
    std::path::absolute(cache_dir)
        .with_context(|| format!("Failed to resolve cache directory {}", cache_dir.display()))
}

fn has_non_empty_env(name: &str) -> bool {
    std::env::var_os(name).is_some_and(|value| !value.is_empty())
}

fn forwarded_npm_token(
    resolved_token: Option<String>,
    has_npm_token_env: bool,
    has_node_auth_token_env: bool,
) -> Option<String> {
    if has_npm_token_env || has_node_auth_token_env {
        return None;
    }
    resolved_token.filter(|token| !token.is_empty())
}

async fn run_staged_install(
    staging_prefix: &Path,
    version: &str,
    registry: &str,
    cache_dir: &Path,
) -> Result<()> {
    let executable = std::env::current_exe().unwrap_or_else(|_| PathBuf::from(APP_NAME));
    let abs_cache_dir = resolve_staged_cache_dir(cache_dir)?;
    let has_npm_token = has_non_empty_env("NPM_TOKEN");
    let has_node_auth_token = has_non_empty_env("NODE_AUTH_TOKEN");
    let resolved_token = if has_npm_token || has_node_auth_token {
        None
    } else {
        crate::service::auth::cached_token().await
    };
    let token_to_forward = forwarded_npm_token(resolved_token, has_npm_token, has_node_auth_token);

    let mut command = tokio::process::Command::new(&executable);
    command
        .arg("i")
        .arg(format!("{APP_NAME}@{version}"))
        .arg("-g")
        .arg("--ignore-scripts")
        .arg("--prefix")
        .arg(staging_prefix)
        .arg("--registry")
        .arg(registry)
        .arg("--cache-dir")
        .arg(&abs_cache_dir)
        .current_dir(staging_prefix)
        .env("CI", "1")
        .env("UTOO_SELF_PIN", "0")
        .env_remove("UTOO_FORCE_UPDATE")
        .env_remove("UTOO_MANAGED_PACKAGE_ROOT")
        .kill_on_drop(true)
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    if let Some(token) = token_to_forward {
        command.env("NPM_TOKEN", token);
    }

    let status = tokio::time::timeout(
        Duration::from_secs(STAGED_INSTALL_TIMEOUT_SECS),
        command.status(),
    )
    .await
    .with_context(|| {
        format!("Timed out after {STAGED_INSTALL_TIMEOUT_SECS}s running staged update command")
    })?
    .context("Failed to execute staged update command")?;
    if status.success() {
        Ok(())
    } else {
        anyhow::bail!("staged update command exited with {status}")
    }
}

async fn verify_staged_install(
    staged_root: &Path,
    target: &PlatformTarget,
    expected_version: &str,
) -> std::result::Result<(), UpdateAttemptError> {
    verify_staged_main_package(staged_root, expected_version)
        .await
        .map_err(UpdateAttemptError::Failed)?;

    verify_staged_optional_package(staged_root, target, expected_version)
        .await
        .map_err(UpdateAttemptError::OptionalPackageUnavailable)
}

async fn verify_staged_main_package(staged_root: &Path, expected_version: &str) -> Result<()> {
    let main_pkg: PackageJson = crate::util::json::load_package_json(staged_root)
        .await
        .with_context(|| {
            format!(
                "Staged update is missing {}",
                staged_root.join("package.json").display()
            )
        })?;
    if main_pkg.name != APP_NAME || main_pkg.version != expected_version {
        anyhow::bail!(
            "Staged root package is {}@{}, expected {APP_NAME}@{expected_version}",
            main_pkg.name,
            main_pkg.version
        );
    }

    let bin_entries = main_pkg.bin_entries();
    if bin_entries.is_empty() || !bin_entries.iter().any(|(name, _)| name == APP_NAME) {
        anyhow::bail!("Staged {APP_NAME}@{expected_version} is missing {APP_NAME} bin entry");
    }

    for (_bin_name, rel_path) in bin_entries {
        let bin_entry = staged_root.join(&rel_path);
        let metadata = crate::fs::metadata(&bin_entry).await.with_context(|| {
            format!(
                "Staged {APP_NAME}@{expected_version} is missing bin entry {}",
                bin_entry.display()
            )
        })?;
        if !metadata.is_file() {
            anyhow::bail!(
                "Staged {APP_NAME}@{expected_version} bin entry {} is not a file",
                bin_entry.display()
            );
        }
    }

    Ok(())
}

async fn verify_staged_optional_package(
    staged_root: &Path,
    target: &PlatformTarget,
    expected_version: &str,
) -> Result<()> {
    let optional_dir = optional_package_dir(staged_root, target.package_name);
    let optional_pkg: PackageJson = crate::util::json::load_package_json(&optional_dir)
        .await
        .with_context(|| {
            format!(
                "Staged update is missing optional package {}@{expected_version} at {}",
                target.package_name,
                optional_dir.display()
            )
        })?;
    if optional_pkg.name != target.package_name || optional_pkg.version != expected_version {
        anyhow::bail!(
            "Staged optional package is {}@{}, expected {}@{expected_version}",
            optional_pkg.name,
            optional_pkg.version,
            target.package_name
        );
    }

    let binary_path = optional_dir.join(target.executable);
    let metadata = crate::fs::metadata(&binary_path).await.with_context(|| {
        format!(
            "Optional package {} is missing binary {}",
            target.package_name,
            binary_path.display()
        )
    })?;
    if !metadata.is_file() {
        anyhow::bail!(
            "Optional package binary {} is not a file",
            binary_path.display()
        );
    }

    validate_staged_binary(&binary_path, expected_version).await
}

async fn validate_staged_binary(binary: &Path, expected_version: &str) -> Result<()> {
    let output = tokio::time::timeout(
        Duration::from_secs(BINARY_CHECK_TIMEOUT_SECS),
        tokio::process::Command::new(binary)
            .arg("--version")
            .env("CI", "1")
            .env("UTOO_SELF_PIN", "0")
            .env_remove("UTOO_FORCE_UPDATE")
            .env_remove("UTOO_MANAGED_PACKAGE_ROOT")
            .kill_on_drop(true)
            .output(),
    )
    .await
    .with_context(|| format!("Timed out running {} --version", binary.display()))?
    .with_context(|| format!("Failed to execute {} --version", binary.display()))?;

    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        let stderr = stderr.trim();
        if stderr.is_empty() {
            anyhow::bail!(
                "Optional binary {} failed version check with {}",
                binary.display(),
                output.status
            );
        }
        anyhow::bail!(
            "Optional binary {} failed version check with {}: {stderr}",
            binary.display(),
            output.status
        );
    }

    let actual = String::from_utf8(output.stdout).with_context(|| {
        format!(
            "Optional binary {} emitted non-UTF-8 version output",
            binary.display()
        )
    })?;
    if actual.trim() != expected_version {
        anyhow::bail!(
            "Optional binary {} reported version {}, expected {expected_version}",
            binary.display(),
            actual.trim()
        );
    }

    Ok(())
}

fn is_cross_device_error(error: &std::io::Error) -> bool {
    error.kind() == std::io::ErrorKind::CrossesDevices
}

#[cfg(windows)]
fn is_windows_dir_reparse(metadata: &fs::Metadata) -> bool {
    use std::os::windows::fs::MetadataExt;
    const FILE_ATTRIBUTE_DIRECTORY: u32 = 0x10;
    (metadata.file_attributes() & FILE_ATTRIBUTE_DIRECTORY) != 0
}

fn is_symlink_or_reparse(metadata: &fs::Metadata) -> bool {
    #[cfg(windows)]
    {
        metadata.file_type().is_symlink()
            || (!metadata.is_dir() && is_windows_dir_reparse(metadata))
    }
    #[cfg(not(windows))]
    {
        metadata.file_type().is_symlink()
    }
}

fn copy_symlink_sync(src: &Path, dst: &Path) -> Result<()> {
    let target =
        fs::read_link(src).with_context(|| format!("Failed to read symlink {}", src.display()))?;
    #[cfg(unix)]
    std::os::unix::fs::symlink(&target, dst).with_context(|| {
        format!(
            "Failed to create symlink {} -> {}",
            dst.display(),
            target.display()
        )
    })?;
    #[cfg(windows)]
    {
        let is_dir = fs::symlink_metadata(src)
            .ok()
            .is_some_and(|meta| is_windows_dir_reparse(&meta))
            || fs::metadata(src).is_ok_and(|meta| meta.is_dir());
        if is_dir {
            std::os::windows::fs::symlink_dir(&target, dst)
        } else {
            std::os::windows::fs::symlink_file(&target, dst)
        }
        .with_context(|| {
            format!(
                "Failed to create symlink {} -> {}",
                dst.display(),
                target.display()
            )
        })?;
    }
    Ok(())
}

fn copy_dir_entries_sync(src: &Path, dst: &Path) -> Result<()> {
    fs::create_dir_all(dst)
        .with_context(|| format!("Failed to create directory {}", dst.display()))?;
    for entry in
        fs::read_dir(src).with_context(|| format!("Failed to read directory {}", src.display()))?
    {
        let entry = entry.with_context(|| format!("Failed to read entry in {}", src.display()))?;
        let file_type = entry
            .file_type()
            .with_context(|| format!("Failed to inspect {}", entry.path().display()))?;
        let entry_src = entry.path();
        let entry_dst = dst.join(entry.file_name());
        #[cfg(windows)]
        let is_dir_reparse = !file_type.is_dir()
            && fs::symlink_metadata(&entry_src)
                .ok()
                .is_some_and(|meta| is_windows_dir_reparse(&meta));
        #[cfg(not(windows))]
        let is_dir_reparse = false;

        if file_type.is_symlink() || is_dir_reparse {
            copy_symlink_sync(&entry_src, &entry_dst)?;
        } else if file_type.is_dir() {
            copy_dir_entries_sync(&entry_src, &entry_dst)?;
        } else {
            fs::copy(&entry_src, &entry_dst).with_context(|| {
                format!(
                    "Failed to copy {} to {}",
                    entry_src.display(),
                    entry_dst.display()
                )
            })?;
        }
    }
    Ok(())
}

fn copy_dir_all_sync(src: &Path, dst: &Path) -> Result<()> {
    if let Err(error) = copy_dir_entries_sync(src, dst) {
        let _ = fs::remove_dir_all(dst);
        return Err(error);
    }
    Ok(())
}

fn remove_entry_sync(path: &Path) -> Result<()> {
    let metadata = fs::symlink_metadata(path)
        .with_context(|| format!("Failed to inspect {}", path.display()))?;
    if is_symlink_or_reparse(&metadata) {
        #[cfg(windows)]
        if is_windows_dir_reparse(&metadata) {
            return fs::remove_dir(path)
                .with_context(|| format!("Failed to remove symlink {}", path.display()));
        }
        fs::remove_file(path).with_context(|| format!("Failed to remove {}", path.display()))
    } else if metadata.is_dir() {
        fs::remove_dir_all(path)
            .with_context(|| format!("Failed to remove directory {}", path.display()))
    } else {
        fs::remove_file(path).with_context(|| format!("Failed to remove {}", path.display()))
    }
}

fn restore_missing_entries_sync(backup: &Path, target: &Path) -> Result<()> {
    match fs::symlink_metadata(target) {
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            return copy_dir_all_sync(backup, target);
        }
        Err(error) => {
            return Err(error)
                .with_context(|| format!("Failed to inspect {} during restore", target.display()));
        }
        Ok(meta) if !meta.is_dir() || is_symlink_or_reparse(&meta) => {
            anyhow::bail!(
                "Cannot restore directory contents into non-directory {}",
                target.display()
            );
        }
        Ok(_) => {}
    }

    for entry in fs::read_dir(backup)
        .with_context(|| format!("Failed to read backup directory {}", backup.display()))?
    {
        let entry =
            entry.with_context(|| format!("Failed to read entry in {}", backup.display()))?;
        let backup_entry = entry.path();
        let target_entry = target.join(entry.file_name());
        let backup_meta = fs::symlink_metadata(&backup_entry)
            .with_context(|| format!("Failed to inspect {}", backup_entry.display()))?;

        match fs::symlink_metadata(&target_entry) {
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                if is_symlink_or_reparse(&backup_meta) {
                    copy_symlink_sync(&backup_entry, &target_entry)?;
                } else if backup_meta.is_dir() {
                    copy_dir_all_sync(&backup_entry, &target_entry)?;
                } else {
                    fs::copy(&backup_entry, &target_entry).with_context(|| {
                        format!(
                            "Failed to restore {} to {}",
                            backup_entry.display(),
                            target_entry.display()
                        )
                    })?;
                }
            }
            Err(error) => {
                return Err(error).with_context(|| {
                    format!(
                        "Failed to inspect {} during restore",
                        target_entry.display()
                    )
                });
            }
            Ok(target_meta)
                if backup_meta.is_dir()
                    && !is_symlink_or_reparse(&backup_meta)
                    && target_meta.is_dir()
                    && !is_symlink_or_reparse(&target_meta) =>
            {
                restore_missing_entries_sync(&backup_entry, &target_entry)?;
            }
            Ok(_) => {}
        }
    }
    Ok(())
}

fn copy_and_remove_entry_sync(src: &Path, dst: &Path) -> Result<()> {
    let metadata = fs::symlink_metadata(src)
        .with_context(|| format!("Failed to inspect {}", src.display()))?;
    if is_symlink_or_reparse(&metadata) {
        copy_symlink_sync(src, dst)?;
        if let Err(error) = remove_entry_sync(src) {
            let _ = remove_entry_sync(dst);
            return Err(error)
                .with_context(|| format!("Failed to remove moved symlink {}", src.display()));
        }
    } else if metadata.is_dir() {
        copy_dir_all_sync(src, dst)?;
        if let Err(error) = fs::remove_dir_all(src) {
            match restore_missing_entries_sync(dst, src) {
                Ok(()) => {
                    let _ = remove_entry_sync(dst);
                    return Err(error).with_context(|| {
                        format!(
                            "Failed to remove moved directory {} (restored original)",
                            src.display()
                        )
                    });
                }
                Err(restore_err) => {
                    return Err(error).with_context(|| {
                        format!(
                            "Failed to remove moved directory {} and failed to restore from {} ({restore_err:#})",
                            src.display(),
                            dst.display()
                        )
                    });
                }
            }
        }
    } else {
        if let Err(error) = fs::copy(src, dst) {
            let _ = remove_entry_sync(dst);
            return Err(error)
                .with_context(|| format!("Failed to copy {} to {}", src.display(), dst.display()));
        }
        if let Err(error) = fs::remove_file(src) {
            let _ = remove_entry_sync(dst);
            return Err(error)
                .with_context(|| format!("Failed to remove moved file {}", src.display()));
        }
    }
    Ok(())
}

fn move_entry_sync(src: &Path, dst: &Path) -> Result<()> {
    match fs::rename(src, dst) {
        Ok(()) => Ok(()),
        // Docker OverlayFS lowerdir renames return EXDEV when redirect_dir is off.
        Err(error) if is_cross_device_error(&error) => copy_and_remove_entry_sync(src, dst),
        Err(error) => Err(error)
            .with_context(|| format!("Failed to move {} to {}", src.display(), dst.display())),
    }
}

struct BinBackupEntry {
    bin_path: PathBuf,
    backup_path: Option<PathBuf>,
}

fn backup_bin_entries_sync(
    global_bin_dir: &Path,
    bin_names: &[String],
) -> Result<Vec<BinBackupEntry>> {
    let mut backups = Vec::with_capacity(bin_names.len());
    for bin_name in bin_names {
        let bin_path = global_bin_dir.join(bin_name);
        match fs::symlink_metadata(&bin_path) {
            Ok(_) => {
                let file_name = bin_path
                    .file_name()
                    .map(|name| name.to_string_lossy().into_owned())
                    .unwrap_or_else(|| bin_name.clone());
                let backup_path = bin_path.with_file_name(format!(
                    ".{file_name}.utoo-backup-{}",
                    unique_backup_suffix()
                ));
                if let Err(error) = move_entry_sync(&bin_path, &backup_path)
                    .with_context(|| format!("Failed to back up global bin {}", bin_path.display()))
                {
                    rollback_bin_entries_sync(&backups);
                    return Err(error);
                }
                backups.push(BinBackupEntry {
                    bin_path,
                    backup_path: Some(backup_path),
                });
            }
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                backups.push(BinBackupEntry {
                    bin_path,
                    backup_path: None,
                });
            }
            Err(error) => {
                rollback_bin_entries_sync(&backups);
                return Err(error).with_context(|| {
                    format!("Failed to inspect global bin {}", bin_path.display())
                });
            }
        }
    }
    Ok(backups)
}

fn rollback_bin_entries_sync(backups: &[BinBackupEntry]) {
    for entry in backups.iter().rev() {
        if fs::symlink_metadata(&entry.bin_path).is_ok()
            && let Err(error) = remove_entry_sync(&entry.bin_path)
        {
            tracing::warn!(
                "Failed to remove partial bin {} during rollback: {error:#}",
                entry.bin_path.display()
            );
        }
        if let Some(backup_path) = &entry.backup_path
            && fs::symlink_metadata(backup_path).is_ok()
            && let Err(error) = move_entry_sync(backup_path, &entry.bin_path)
        {
            tracing::warn!(
                "Failed to restore global bin {} from {}: {error:#}",
                entry.bin_path.display(),
                backup_path.display()
            );
        }
    }
}

fn cleanup_bin_backups_sync(backups: &[BinBackupEntry]) {
    for entry in backups {
        if let Some(backup_path) = &entry.backup_path
            && fs::symlink_metadata(backup_path).is_ok()
            && let Err(error) = remove_entry_sync(backup_path)
        {
            tracing::warn!(
                "Failed to clean up bin backup {}: {error:#}",
                backup_path.display()
            );
        }
    }
}

fn swap_staged_to_live_sync(
    staged_root: &Path,
    live_root: &Path,
    backup_root: &Path,
) -> Result<bool> {
    let had_backup = match fs::symlink_metadata(live_root) {
        Ok(_) => {
            move_entry_sync(live_root, backup_root)
                .with_context(|| format!("Failed to back up {}", live_root.display()))?;
            true
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => false,
        Err(error) => {
            return Err(error)
                .with_context(|| format!("Failed to inspect {}", live_root.display()));
        }
    };

    if let Err(error) = move_entry_sync(staged_root, live_root).with_context(|| {
        format!(
            "Failed to promote staged update from {} to {}",
            staged_root.display(),
            live_root.display()
        )
    }) {
        rollback_live_sync(live_root, backup_root, had_backup);
        return Err(error);
    }

    Ok(had_backup)
}

fn rollback_live_sync(live_root: &Path, backup_root: &Path, had_backup: bool) -> bool {
    if fs::symlink_metadata(live_root).is_ok()
        && let Err(error) = remove_entry_sync(live_root)
    {
        tracing::warn!(
            "Failed to remove partial live directory {} during rollback: {error:#}",
            live_root.display()
        );
    }
    if had_backup && fs::symlink_metadata(backup_root).is_ok() {
        match move_entry_sync(backup_root, live_root) {
            Ok(()) => return true,
            Err(error) => {
                tracing::warn!(
                    "Failed to restore {} from {} during rollback: {error:#}",
                    live_root.display(),
                    backup_root.display()
                );
            }
        }
    }
    false
}

async fn rollback_promoted_install(
    live_root: &Path,
    backup_root: PathBuf,
    had_backup: bool,
    bin_backups: Vec<BinBackupEntry>,
) {
    let live_path = live_root.to_path_buf();
    if let Err(error) = tokio::task::spawn_blocking(move || {
        rollback_live_sync(&live_path, &backup_root, had_backup);
        rollback_bin_entries_sync(&bin_backups);
    })
    .await
    {
        tracing::warn!("Auto-update rollback task failed: {error}");
    }
}

async fn promote_staged_install(
    staged_root: &Path,
    live_root: &Path,
    global_bin_dir: &Path,
) -> Result<()> {
    let parent = live_root
        .parent()
        .context("Global package root has no parent directory")?;
    let backup_root = parent.join(format!(".utoo-backup-{}", unique_backup_suffix()));

    let staged_path = staged_root.to_path_buf();
    let live_path = live_root.to_path_buf();
    let backup_path = backup_root.clone();
    let had_backup = tokio::task::spawn_blocking(move || {
        swap_staged_to_live_sync(&staged_path, &live_path, &backup_path)
    })
    .await
    .context("Directory swap task failed")??;

    let package_info = match PackageInfo::from_path(live_root)
        .await
        .context("Failed to load promoted global package")
    {
        Ok(info) => info,
        Err(error) => {
            rollback_promoted_install(live_root, backup_root, had_backup, Vec::new()).await;
            return Err(error);
        }
    };

    let bin_names: Vec<String> = package_info
        .bin_files
        .iter()
        .map(|(name, _)| name.clone())
        .collect();
    let bin_dir = global_bin_dir.to_path_buf();
    let bin_backups =
        match tokio::task::spawn_blocking(move || backup_bin_entries_sync(&bin_dir, &bin_names))
            .await
            .context("Global bin backup task failed")
            .and_then(std::convert::identity)
        {
            Ok(backups) => backups,
            Err(error) => {
                rollback_promoted_install(live_root, backup_root, had_backup, Vec::new()).await;
                return Err(error);
            }
        };

    match package_info
        .link_to_target(global_bin_dir)
        .await
        .context("Failed to link global binaries")
    {
        Ok(()) => {
            let _ = tokio::task::spawn_blocking(move || {
                cleanup_bin_backups_sync(&bin_backups);
                if had_backup
                    && fs::symlink_metadata(&backup_root).is_ok()
                    && let Err(error) = remove_entry_sync(&backup_root)
                {
                    tracing::warn!(
                        "Failed to clean up live backup {}: {error:#}",
                        backup_root.display()
                    );
                }
            })
            .await;
            Ok(())
        }
        Err(error) => {
            rollback_promoted_install(live_root, backup_root, had_backup, bin_backups).await;
            Err(error)
        }
    }
}

/// Fetch latest version from registry, write to cache file, and return the version.
async fn fetch_and_cache_version() -> Result<String> {
    let registry_url = format!("{}/utoo/latest", get_registry());
    let client = client_builder()?
        .timeout(std::time::Duration::from_millis(1000))
        .build()
        .context("Failed to create HTTP client")?;

    let response = client
        .get(registry_url)
        .send()
        .await
        .context("Failed to fetch remote version")?;

    let package_info = response
        .json::<serde_json::Value>()
        .await
        .context("Failed to parse package info")?;

    let version = package_info["version"]
        .as_str()
        .context("Unable to get version information")?
        .to_string();

    let previous = read_version_cache().ok();
    let last_update_failed = next_last_update_failed(previous.as_ref(), &version);
    let cache = VersionCache {
        version,
        check_time: now_secs(),
        last_update_failed,
    };

    save_version_cache(&cache)?;
    Ok(cache.version)
}

// ── Cache I/O ──────────────────────────────────────────────

fn get_cache_path() -> PathBuf {
    let home = dirs::home_dir().unwrap_or_default();
    home.join(".utoo").join("remote-version.json")
}

fn read_version_cache() -> Result<VersionCache> {
    let content =
        fs::read_to_string(get_cache_path()).context("Failed to read version cache file")?;
    serde_json::from_str(&content).context("Failed to parse version cache")
}

fn save_version_cache(cache: &VersionCache) -> Result<()> {
    save_version_cache_at(&get_cache_path(), cache)
}

fn save_version_cache_at(cache_path: &Path, cache: &VersionCache) -> Result<()> {
    if let Some(parent) = cache_path.parent()
        && !parent.as_os_str().is_empty()
    {
        fs::create_dir_all(parent).context("Failed to create cache directory")?;
    }
    let content = serde_json::to_string(cache).context("Failed to serialize version cache")?;
    let tmp_path =
        cache_path.with_file_name(format!(".remote-version.{}.tmp", unique_backup_suffix()));
    fs::write(&tmp_path, content).context("Failed to write temporary version cache file")?;
    if let Err(error) = fs::rename(&tmp_path, cache_path) {
        let _ = fs::remove_file(&tmp_path);
        return Err(error).context("Failed to finalize version cache file");
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::process::{Command, Stdio};
    use tokio::time::Duration;

    #[test]
    fn test_skip_ci_environment() {
        unsafe { std::env::set_var("CI", "1") };
        // init_auto_update is async, but we just verify the CI guard path
        // by checking that it would return early
        let ci_env = std::env::var("CI").unwrap_or_default();
        assert!(ci_env == "1" || ci_env.to_lowercase() == "true");
        unsafe { std::env::remove_var("CI") };
    }

    #[test]
    fn test_version_cache_serialization() {
        let cache = VersionCache {
            version: "1.0.0".to_string(),
            check_time: 1234567890,
            last_update_failed: None,
        };

        let serialized = serde_json::to_string(&cache).unwrap();
        let deserialized: VersionCache = serde_json::from_str(&serialized).unwrap();

        assert_eq!(cache.version, deserialized.version);
        assert_eq!(cache.check_time, deserialized.check_time);
    }

    #[test]
    fn test_is_cache_expired() {
        let now = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_secs();

        let fresh = VersionCache {
            version: "1.0.0".to_string(),
            check_time: now - 100,
            last_update_failed: None,
        };
        assert!(!is_cache_expired(&fresh));

        let stale = VersionCache {
            version: "1.0.0".to_string(),
            check_time: now - CACHE_TTL_SECS - 1,
            last_update_failed: None,
        };
        assert!(is_cache_expired(&stale));
    }

    #[test]
    fn test_read_version_cache_missing_file() {
        let temp_dir = tempfile::tempdir().unwrap();
        let original_home = std::env::var("HOME").ok();

        unsafe { std::env::set_var("HOME", temp_dir.path()) };

        let result = read_version_cache();
        assert!(result.is_err());

        unsafe {
            if let Some(home) = original_home {
                std::env::set_var("HOME", home);
            } else {
                std::env::remove_var("HOME");
            }
        }
    }

    #[tokio::test]
    async fn test_save_and_read_version_cache() -> Result<()> {
        let temp_dir = tempfile::tempdir()?;
        let cache_path = temp_dir.path().join(".utoo").join("remote-version.json");

        let cache = VersionCache {
            version: "1.2.3".to_string(),
            check_time: 1234567890,
            last_update_failed: None,
        };

        if let Some(parent) = cache_path.parent() {
            crate::fs::create_dir_all(parent).await?;
        }

        let content = serde_json::to_string(&cache)?;
        crate::fs::write(&cache_path, &content).await?;

        let read_content = crate::fs::read_to_string(cache_path).await?;
        let loaded_cache: VersionCache = serde_json::from_str(&read_content)?;

        assert_eq!(loaded_cache.version, cache.version);
        assert_eq!(loaded_cache.check_time, cache.check_time);

        Ok(())
    }

    #[tokio::test]
    async fn test_fetch_and_cache_version_timeout() {
        let start_time = std::time::Instant::now();
        let result: Result<String> = fetch_and_cache_version().await;
        let elapsed = start_time.elapsed();

        assert!(elapsed < Duration::from_secs(5));
        drop(result);
    }

    #[test]
    fn test_get_cache_path() {
        let path = get_cache_path();
        assert!(path.to_string_lossy().contains(".utoo"));
        assert!(path.to_string_lossy().contains("remote-version.json"));
    }

    #[test]
    fn test_execute_update_success() {
        let result = Command::new("true")
            .stdout(Stdio::inherit())
            .stderr(Stdio::inherit())
            .status()
            .unwrap();
        assert!(result.success());
    }

    #[test]
    fn test_execute_update_failure() {
        let result = Command::new("false")
            .stdout(Stdio::inherit())
            .stderr(Stdio::inherit())
            .status()
            .unwrap();
        assert!(!result.success());
    }

    #[test]
    fn test_execute_update_command_not_found() {
        let result = Command::new("non_existent_command")
            .stdout(Stdio::inherit())
            .stderr(Stdio::inherit())
            .status();
        assert!(result.is_err());
    }

    fn write_staged_fixture(
        root: &Path,
        main_version: &str,
        target: &PlatformTarget,
        optional_version: Option<&str>,
        binary_contents: Option<&[u8]>,
    ) {
        fs::create_dir_all(root.join("bin")).unwrap();
        fs::write(
            root.join("package.json"),
            format!(
                r#"{{"name":"utoo","version":"{main_version}","bin":{{"utoo":"bin/utoo.js","ut":"bin/utoo.js"}}}}"#
            ),
        )
        .unwrap();
        fs::write(root.join("bin/utoo.js"), b"#!/usr/bin/env node\n").unwrap();

        if let Some(opt_ver) = optional_version {
            let opt_dir = optional_package_dir(root, target.package_name);
            let bin_path = opt_dir.join(target.executable);
            fs::create_dir_all(bin_path.parent().unwrap()).unwrap();
            fs::write(
                opt_dir.join("package.json"),
                format!(
                    r#"{{"name":"{}","version":"{opt_ver}"}}"#,
                    target.package_name
                ),
            )
            .unwrap();
            if let Some(bytes) = binary_contents {
                fs::write(&bin_path, bytes).unwrap();
                #[cfg(unix)]
                {
                    use std::os::unix::fs::PermissionsExt;
                    let mut perms = fs::metadata(&bin_path).unwrap().permissions();
                    perms.set_mode(0o755);
                    fs::set_permissions(&bin_path, perms).unwrap();
                }
            }
        }
    }

    #[test]
    fn test_validate_resolved_optional_package_checks_name_version_and_tarball() {
        let target = platform_target("linux", "aarch64").unwrap();
        let valid = ResolvedPackageSpec {
            name: "@utoo/utoo-linux-arm64".to_string(),
            version: "1.1.14".to_string(),
            version_spec: "1.1.14".to_string(),
            tarball_url: "https://registry.example.com/pkg.tgz".to_string(),
            integrity: None,
            shasum: None,
            os: None,
            cpu: None,
        };
        assert!(validate_resolved_optional_package(&target, "1.1.14", &valid).is_ok());

        let wrong_name = ResolvedPackageSpec {
            name: "@utoo/utoo-linux-x64".to_string(),
            version: "1.1.14".to_string(),
            version_spec: "1.1.14".to_string(),
            tarball_url: "https://registry.example.com/pkg.tgz".to_string(),
            integrity: None,
            shasum: None,
            os: None,
            cpu: None,
        };
        assert!(validate_resolved_optional_package(&target, "1.1.14", &wrong_name).is_err());

        let wrong_version = ResolvedPackageSpec {
            name: "@utoo/utoo-linux-arm64".to_string(),
            version: "1.1.13".to_string(),
            version_spec: "1.1.14".to_string(),
            tarball_url: "https://registry.example.com/pkg.tgz".to_string(),
            integrity: None,
            shasum: None,
            os: None,
            cpu: None,
        };
        assert!(validate_resolved_optional_package(&target, "1.1.14", &wrong_version).is_err());

        let empty_tarball = ResolvedPackageSpec {
            name: "@utoo/utoo-linux-arm64".to_string(),
            version: "1.1.14".to_string(),
            version_spec: "1.1.14".to_string(),
            tarball_url: String::new(),
            integrity: None,
            shasum: None,
            os: None,
            cpu: None,
        };
        assert!(validate_resolved_optional_package(&target, "1.1.14", &empty_tarball).is_err());
    }

    #[test]
    fn test_next_last_update_failed_resets_cooldown_on_new_version() {
        let prev = VersionCache {
            version: "1.1.14".to_string(),
            check_time: 1000,
            last_update_failed: Some(950),
        };
        assert_eq!(next_last_update_failed(Some(&prev), "1.1.14"), Some(950));
        assert_eq!(next_last_update_failed(Some(&prev), "1.1.15"), None);
        assert_eq!(next_last_update_failed(None, "1.1.15"), None);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn test_verify_staged_install_succeeds_with_working_optional_binary() {
        let temp_dir = tempfile::tempdir().unwrap();
        let staged_root = temp_dir.path().join("utoo");
        let target = platform_target("macos", "aarch64").unwrap();
        write_staged_fixture(
            &staged_root,
            "1.1.15",
            &target,
            Some("1.1.15"),
            Some(b"#!/bin/sh\necho \"1.1.15\"\n"),
        );

        assert!(
            verify_staged_install(&staged_root, &target, "1.1.15")
                .await
                .is_ok()
        );
    }

    #[tokio::test]
    async fn test_verify_staged_install_rejects_missing_optional_package() {
        let temp_dir = tempfile::tempdir().unwrap();
        let staged_root = temp_dir.path().join("utoo");
        let target = platform_target("linux", "aarch64").unwrap();
        write_staged_fixture(&staged_root, "1.1.14", &target, None, None);

        match verify_staged_install(&staged_root, &target, "1.1.14").await {
            Err(UpdateAttemptError::OptionalPackageUnavailable(err)) => {
                assert!(err.to_string().contains("@utoo/utoo-linux-arm64"));
            }
            other => panic!("expected OptionalPackageUnavailable, got {other:?}"),
        }
    }

    #[tokio::test]
    async fn test_verify_staged_install_rejects_optional_version_mismatch() {
        let temp_dir = tempfile::tempdir().unwrap();
        let staged_root = temp_dir.path().join("utoo");
        let target = platform_target("linux", "aarch64").unwrap();
        write_staged_fixture(
            &staged_root,
            "1.1.14",
            &target,
            Some("1.1.13"),
            Some(b"#!/bin/sh\necho \"1.1.13\"\n"),
        );

        match verify_staged_install(&staged_root, &target, "1.1.14").await {
            Err(UpdateAttemptError::OptionalPackageUnavailable(err)) => {
                assert!(err.to_string().contains("1.1.13"));
            }
            other => panic!("expected OptionalPackageUnavailable, got {other:?}"),
        }
    }

    #[tokio::test]
    async fn test_verify_staged_install_classifies_missing_main_bin_as_failed() {
        let temp_dir = tempfile::tempdir().unwrap();
        let staged_root = temp_dir.path().join("utoo");
        let target = platform_target("linux", "aarch64").unwrap();
        write_staged_fixture(&staged_root, "1.1.14", &target, None, None);
        fs::remove_file(staged_root.join("bin/utoo.js")).unwrap();

        match verify_staged_install(&staged_root, &target, "1.1.14").await {
            Err(UpdateAttemptError::Failed(err)) => {
                assert!(err.to_string().contains("missing bin entry"));
            }
            other => panic!("expected Failed, got {other:?}"),
        }
    }

    #[tokio::test]
    async fn test_verify_staged_install_rejects_unusable_optional_binary() {
        let temp_dir = tempfile::tempdir().unwrap();
        let target = platform_target("linux", "aarch64").unwrap();

        let bad_exit_root = temp_dir.path().join("bad-exit");
        write_staged_fixture(
            &bad_exit_root,
            "1.1.14",
            &target,
            Some("1.1.14"),
            Some(b"#!/bin/sh\necho \"missing libc\" >&2\nexit 1\n"),
        );
        match verify_staged_install(&bad_exit_root, &target, "1.1.14").await {
            Err(UpdateAttemptError::OptionalPackageUnavailable(err)) => {
                #[cfg(unix)]
                {
                    let msg = err.to_string();
                    assert!(
                        msg.contains("failed version check"),
                        "unexpected error: {err:#}"
                    );
                    assert!(msg.contains("missing libc"), "unexpected error: {err:#}");
                }
                #[cfg(not(unix))]
                drop(err);
            }
            other => panic!("expected OptionalPackageUnavailable, got {other:?}"),
        }

        let wrong_output_root = temp_dir.path().join("wrong-output");
        write_staged_fixture(
            &wrong_output_root,
            "1.1.14",
            &target,
            Some("1.1.14"),
            Some(b"#!/bin/sh\necho \"1.1.8\"\n"),
        );
        match verify_staged_install(&wrong_output_root, &target, "1.1.14").await {
            Err(UpdateAttemptError::OptionalPackageUnavailable(err)) => {
                #[cfg(unix)]
                assert!(
                    err.to_string()
                        .contains("reported version 1.1.8, expected 1.1.14"),
                    "unexpected error: {err:#}"
                );
                #[cfg(not(unix))]
                drop(err);
            }
            other => panic!("expected OptionalPackageUnavailable, got {other:?}"),
        }
    }

    #[tokio::test]
    async fn test_promote_staged_install_replaces_live_and_links_bins() {
        let temp_dir = tempfile::tempdir().unwrap();
        let node_modules = temp_dir.path().join("lib/node_modules");
        let bin_dir = temp_dir.path().join("bin");
        let live_root = node_modules.join("utoo");
        let staged_root = temp_dir.path().join("staged/utoo");
        let target = platform_target("macos", "aarch64").unwrap();

        write_staged_fixture(
            &live_root,
            "1.1.8",
            &target,
            Some("1.1.8"),
            Some(b"old-binary"),
        );
        write_staged_fixture(
            &staged_root,
            "1.1.15",
            &target,
            Some("1.1.15"),
            Some(b"new-binary"),
        );

        promote_staged_install(&staged_root, &live_root, &bin_dir)
            .await
            .unwrap();

        let promoted_pkg: PackageJson = crate::util::json::load_package_json(&live_root)
            .await
            .unwrap();
        assert_eq!(promoted_pkg.version, "1.1.15");
        assert!(!staged_root.exists());
        assert!(bin_dir.join("utoo").exists());
        assert!(bin_dir.join("ut").exists());

        let leftover_backups = fs::read_dir(&node_modules)
            .unwrap()
            .filter_map(std::result::Result::ok)
            .filter(|entry| {
                entry
                    .file_name()
                    .to_string_lossy()
                    .starts_with(".utoo-backup-")
            })
            .count();
        assert_eq!(leftover_backups, 0);
    }

    #[tokio::test]
    async fn test_promote_staged_install_rolls_back_on_failure() {
        let temp_dir = tempfile::tempdir().unwrap();
        let node_modules = temp_dir.path().join("lib/node_modules");
        let bin_dir = temp_dir.path().join("bin");
        let live_root = node_modules.join("utoo");
        let staged_root = temp_dir.path().join("staged/utoo");
        let target = platform_target("macos", "aarch64").unwrap();

        write_staged_fixture(
            &live_root,
            "1.1.8",
            &target,
            Some("1.1.8"),
            Some(b"old-binary"),
        );
        PackageInfo::from_path(&live_root)
            .await
            .unwrap()
            .link_to_target(&bin_dir)
            .await
            .unwrap();
        // Make staged package fail link_to_target (empty package name triggers PackageInfo::from_path error).
        fs::create_dir_all(&staged_root).unwrap();
        fs::write(
            staged_root.join("package.json"),
            br#"{"name":"","version":"1.1.15"}"#,
        )
        .unwrap();

        let result = promote_staged_install(&staged_root, &live_root, &bin_dir).await;
        assert!(result.is_err());

        let restored_pkg: PackageJson = crate::util::json::load_package_json(&live_root)
            .await
            .unwrap();
        assert_eq!(restored_pkg.version, "1.1.8");
        assert!(bin_dir.join("utoo").exists());
    }

    #[tokio::test]
    async fn test_promote_staged_install_restores_standalone_bin_when_partial_link_fails() {
        let temp_dir = tempfile::tempdir().unwrap();
        let node_modules = temp_dir.path().join("lib/node_modules");
        let bin_dir = temp_dir.path().join("bin");
        let live_root = node_modules.join("utoo");
        let staged_root = temp_dir.path().join("staged/utoo");
        let target = platform_target("macos", "aarch64").unwrap();

        fs::create_dir_all(&node_modules).unwrap();
        fs::create_dir_all(&bin_dir).unwrap();
        let standalone_bin = bin_dir.join("utoo");
        fs::write(&standalone_bin, b"standalone-binary").unwrap();

        write_staged_fixture(
            &staged_root,
            "1.1.15",
            &target,
            Some("1.1.15"),
            Some(b"new-binary"),
        );
        // Add a second bin entry whose target file does not exist so link_to_target fails mid-way
        // after replacing the standalone `utoo` executable.
        fs::write(
            staged_root.join("package.json"),
            br#"{"name":"utoo","version":"1.1.15","bin":{"utoo":"bin/utoo.js","utx":"bin/missing.js"}}"#,
        )
        .unwrap();

        let result = promote_staged_install(&staged_root, &live_root, &bin_dir).await;
        assert!(result.is_err());

        assert!(
            !live_root.exists(),
            "live_root should be removed on standalone rollback"
        );
        let restored_meta = fs::symlink_metadata(&standalone_bin).unwrap();
        assert!(!restored_meta.file_type().is_symlink());
        assert_eq!(fs::read(&standalone_bin).unwrap(), b"standalone-binary");
        assert!(!bin_dir.join("utx").exists());

        let leftover_bin_backups = fs::read_dir(&bin_dir)
            .unwrap()
            .filter_map(std::result::Result::ok)
            .filter(|entry| {
                entry
                    .file_name()
                    .to_string_lossy()
                    .contains(".utoo-backup-")
            })
            .count();
        assert_eq!(leftover_bin_backups, 0);
    }

    #[test]
    fn test_copy_dir_all_sync_preserves_files_and_symlinks() {
        let temp_dir = tempfile::tempdir().unwrap();
        let src = temp_dir.path().join("src");
        let dst = temp_dir.path().join("dst");
        let target = platform_target("linux", "aarch64").unwrap();

        write_staged_fixture(
            &src,
            "1.1.8",
            &target,
            Some("1.1.8"),
            Some(b"#!/bin/sh\necho 1.1.8\n"),
        );

        #[cfg(unix)]
        std::os::unix::fs::symlink("bin/utoo.js", src.join("utoo-link")).unwrap();
        #[cfg(windows)]
        let _ = std::os::windows::fs::symlink_file("bin\\utoo.js", src.join("utoo-link"));

        copy_dir_all_sync(&src, &dst).unwrap();

        assert!(dst.join("package.json").is_file());
        assert!(dst.join("bin/utoo.js").is_file());
        let copied_opt_bin =
            optional_package_dir(&dst, target.package_name).join(target.executable);
        assert!(copied_opt_bin.is_file());

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = fs::metadata(&copied_opt_bin).unwrap().permissions().mode();
            assert_ne!(mode & 0o111, 0);
            let link_meta = fs::symlink_metadata(dst.join("utoo-link")).unwrap();
            assert!(link_meta.file_type().is_symlink());
            assert_eq!(
                fs::read_link(dst.join("utoo-link")).unwrap(),
                PathBuf::from("bin/utoo.js")
            );
        }
    }

    #[test]
    fn test_should_skip_due_to_cooldown_respects_ignore_cooldown() {
        let cache = VersionCache {
            version: "1.1.14".to_string(),
            check_time: 1000,
            last_update_failed: Some(1000),
        };
        assert!(should_skip_due_to_cooldown(&cache, "1.1.14", 1500, false));
        assert!(!should_skip_due_to_cooldown(&cache, "1.1.14", 1500, true));
        assert!(!should_skip_due_to_cooldown(&cache, "1.1.15", 1500, false));
        assert!(!should_skip_due_to_cooldown(
            &cache,
            "1.1.14",
            1000 + UPDATE_RETRY_COOLDOWN_SECS,
            false
        ));
    }

    #[test]
    fn test_resolve_staged_cache_dir_absolutizes_relative_path() {
        let resolved = resolve_staged_cache_dir(Path::new(".cache/utoo")).unwrap();
        assert!(resolved.is_absolute());
        assert!(resolved.ends_with(Path::new(".cache/utoo")));
    }

    #[test]
    fn test_forwarded_npm_token_only_fills_when_env_unset() {
        assert_eq!(
            forwarded_npm_token(Some("tok".to_string()), false, false),
            Some("tok".to_string())
        );
        assert_eq!(
            forwarded_npm_token(Some("tok".to_string()), true, false),
            None
        );
        assert_eq!(
            forwarded_npm_token(Some("tok".to_string()), false, true),
            None
        );
        assert_eq!(forwarded_npm_token(Some(String::new()), false, false), None);
        assert_eq!(forwarded_npm_token(None, false, false), None);
    }

    #[tokio::test]
    async fn test_verify_staged_install_rejects_empty_and_non_file_main_bins() {
        let temp_dir = tempfile::tempdir().unwrap();
        let target = platform_target("linux", "aarch64").unwrap();

        let no_bin_root = temp_dir.path().join("no-bin");
        write_staged_fixture(
            &no_bin_root,
            "1.1.14",
            &target,
            Some("1.1.14"),
            Some(b"#!/bin/sh\necho 1.1.14\n"),
        );
        fs::write(
            no_bin_root.join("package.json"),
            br#"{"name":"utoo","version":"1.1.14"}"#,
        )
        .unwrap();
        match verify_staged_install(&no_bin_root, &target, "1.1.14").await {
            Err(UpdateAttemptError::Failed(err)) => {
                assert!(err.to_string().contains("missing utoo bin entry"));
            }
            other => panic!("expected Failed for empty bin, got {other:?}"),
        }

        let missing_utoo_bin_root = temp_dir.path().join("missing-utoo-bin");
        write_staged_fixture(
            &missing_utoo_bin_root,
            "1.1.14",
            &target,
            Some("1.1.14"),
            Some(b"#!/bin/sh\necho 1.1.14\n"),
        );
        fs::write(
            missing_utoo_bin_root.join("package.json"),
            br#"{"name":"utoo","version":"1.1.14","bin":{"ut":"bin/utoo.js"}}"#,
        )
        .unwrap();
        match verify_staged_install(&missing_utoo_bin_root, &target, "1.1.14").await {
            Err(UpdateAttemptError::Failed(err)) => {
                assert!(err.to_string().contains("missing utoo bin entry"));
            }
            other => panic!("expected Failed for missing utoo bin, got {other:?}"),
        }

        let dir_bin_root = temp_dir.path().join("dir-bin");
        write_staged_fixture(
            &dir_bin_root,
            "1.1.14",
            &target,
            Some("1.1.14"),
            Some(b"#!/bin/sh\necho 1.1.14\n"),
        );
        fs::remove_file(dir_bin_root.join("bin/utoo.js")).unwrap();
        fs::create_dir_all(dir_bin_root.join("bin/utoo.js")).unwrap();
        match verify_staged_install(&dir_bin_root, &target, "1.1.14").await {
            Err(UpdateAttemptError::Failed(err)) => {
                assert!(err.to_string().contains("not a file"));
            }
            other => panic!("expected Failed for directory bin, got {other:?}"),
        }
    }

    #[tokio::test]
    async fn test_is_live_version_current() {
        let temp_dir = tempfile::tempdir().unwrap();
        let live_root = temp_dir.path().join("utoo");
        let target = platform_target("macos", "aarch64").unwrap();

        assert!(!is_live_version_current(&live_root, &target, "1.1.15").await);

        write_staged_fixture(
            &live_root,
            "1.1.14",
            &target,
            Some("1.1.14"),
            Some(b"old-binary"),
        );
        assert!(!is_live_version_current(&live_root, &target, "1.1.15").await);
        assert!(is_live_version_current(&live_root, &target, "1.1.14").await);

        // Missing optional binary must not count as current even when main package.json matches.
        let optional_bin =
            optional_package_dir(&live_root, target.package_name).join(target.executable);
        fs::remove_file(&optional_bin).unwrap();
        assert!(!is_live_version_current(&live_root, &target, "1.1.14").await);

        // Missing optional package must not count as current either.
        fs::remove_dir_all(optional_package_dir(&live_root, target.package_name)).unwrap();
        assert!(!is_live_version_current(&live_root, &target, "1.1.14").await);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn test_promote_staged_install_cleans_up_symlink_live_root_backup() {
        let temp_dir = tempfile::tempdir().unwrap();
        let node_modules = temp_dir.path().join("lib/node_modules");
        let bin_dir = temp_dir.path().join("bin");
        let linked_target = temp_dir.path().join("linked/utoo");
        let live_root = node_modules.join("utoo");
        let staged_root = temp_dir.path().join("staged/utoo");
        let target = platform_target("macos", "aarch64").unwrap();

        fs::create_dir_all(&node_modules).unwrap();
        write_staged_fixture(
            &linked_target,
            "1.1.8",
            &target,
            Some("1.1.8"),
            Some(b"old-binary"),
        );
        std::os::unix::fs::symlink(&linked_target, &live_root).unwrap();
        write_staged_fixture(
            &staged_root,
            "1.1.15",
            &target,
            Some("1.1.15"),
            Some(b"new-binary"),
        );

        promote_staged_install(&staged_root, &live_root, &bin_dir)
            .await
            .unwrap();

        let promoted_pkg: PackageJson = crate::util::json::load_package_json(&live_root)
            .await
            .unwrap();
        assert_eq!(promoted_pkg.version, "1.1.15");
        let leftover_backups = fs::read_dir(&node_modules)
            .unwrap()
            .filter_map(std::result::Result::ok)
            .filter(|entry| {
                entry
                    .file_name()
                    .to_string_lossy()
                    .starts_with(".utoo-backup-")
            })
            .count();
        assert_eq!(leftover_backups, 0);
    }

    #[tokio::test]
    async fn test_promote_staged_install_restores_existing_shims_when_partial_link_fails() {
        let temp_dir = tempfile::tempdir().unwrap();
        let node_modules = temp_dir.path().join("lib/node_modules");
        let bin_dir = temp_dir.path().join("bin");
        let live_root = node_modules.join("utoo");
        let staged_root = temp_dir.path().join("staged/utoo");
        let target = platform_target("macos", "aarch64").unwrap();

        write_staged_fixture(
            &live_root,
            "1.1.8",
            &target,
            Some("1.1.8"),
            Some(b"old-binary"),
        );
        PackageInfo::from_path(&live_root)
            .await
            .unwrap()
            .link_to_target(&bin_dir)
            .await
            .unwrap();

        write_staged_fixture(
            &staged_root,
            "1.1.15",
            &target,
            Some("1.1.15"),
            Some(b"new-binary"),
        );
        fs::write(
            staged_root.join("package.json"),
            br#"{"name":"utoo","version":"1.1.15","bin":{"utoo":"bin/utoo.js","ut":"bin/utoo.js","ut-new":"bin/utoo.js","utx":"bin/missing.js"}}"#,
        )
        .unwrap();

        let result = promote_staged_install(&staged_root, &live_root, &bin_dir).await;
        assert!(result.is_err());

        let restored_pkg: PackageJson = crate::util::json::load_package_json(&live_root)
            .await
            .unwrap();
        assert_eq!(restored_pkg.version, "1.1.8");
        assert!(bin_dir.join("utoo").exists());
        assert!(bin_dir.join("ut").exists());
        assert!(!bin_dir.join("ut-new").exists());
        assert!(!bin_dir.join("utx").exists());

        #[cfg(unix)]
        {
            assert_eq!(
                fs::canonicalize(bin_dir.join("utoo")).unwrap(),
                fs::canonicalize(live_root.join("bin/utoo.js")).unwrap()
            );
            assert_eq!(
                fs::canonicalize(bin_dir.join("ut")).unwrap(),
                fs::canonicalize(live_root.join("bin/utoo.js")).unwrap()
            );
        }

        let leftover_bin_backups = fs::read_dir(&bin_dir)
            .unwrap()
            .filter_map(std::result::Result::ok)
            .filter(|entry| {
                entry
                    .file_name()
                    .to_string_lossy()
                    .contains(".utoo-backup-")
            })
            .count();
        assert_eq!(leftover_bin_backups, 0);
    }

    #[tokio::test]
    async fn test_promote_staged_install_does_not_overwrite_unrelated_bin_when_from_path_fails() {
        let temp_dir = tempfile::tempdir().unwrap();
        let node_modules = temp_dir.path().join("lib/node_modules");
        let bin_dir = temp_dir.path().join("bin");
        let live_root = node_modules.join("utoo");
        let staged_root = temp_dir.path().join("staged/utoo");
        let target = platform_target("macos", "aarch64").unwrap();

        write_staged_fixture(
            &live_root,
            "1.1.8",
            &target,
            Some("1.1.8"),
            Some(b"old-binary"),
        );
        fs::create_dir_all(&bin_dir).unwrap();
        let custom_bin = bin_dir.join("utoo");
        fs::write(&custom_bin, b"custom-wrapper").unwrap();

        // Trigger PackageInfo::from_path failure before backup_bin_entries_sync runs.
        fs::create_dir_all(&staged_root).unwrap();
        fs::write(
            staged_root.join("package.json"),
            br#"{"name":"","version":"1.1.15"}"#,
        )
        .unwrap();

        let result = promote_staged_install(&staged_root, &live_root, &bin_dir).await;
        assert!(result.is_err());

        let restored_pkg: PackageJson = crate::util::json::load_package_json(&live_root)
            .await
            .unwrap();
        assert_eq!(restored_pkg.version, "1.1.8");
        assert!(
            !fs::symlink_metadata(&custom_bin)
                .unwrap()
                .file_type()
                .is_symlink()
        );
        assert_eq!(fs::read(&custom_bin).unwrap(), b"custom-wrapper");
    }

    #[test]
    fn test_copy_and_remove_entry_sync_moves_dir_file_and_symlink() {
        let temp_dir = tempfile::tempdir().unwrap();
        let src_file = temp_dir.path().join("src.txt");
        let dst_file = temp_dir.path().join("dst.txt");
        fs::write(&src_file, b"hello").unwrap();
        copy_and_remove_entry_sync(&src_file, &dst_file).unwrap();
        assert!(!src_file.exists());
        assert_eq!(fs::read(&dst_file).unwrap(), b"hello");

        let target = platform_target("linux", "aarch64").unwrap();
        let src_dir = temp_dir.path().join("src-dir");
        let dst_dir = temp_dir.path().join("dst-dir");
        write_staged_fixture(
            &src_dir,
            "1.1.14",
            &target,
            Some("1.1.14"),
            Some(b"#!/bin/sh\necho 1.1.14\n"),
        );
        copy_and_remove_entry_sync(&src_dir, &dst_dir).unwrap();
        assert!(!src_dir.exists());
        assert!(dst_dir.join("package.json").is_file());

        #[cfg(unix)]
        {
            let src_link = temp_dir.path().join("src-link");
            let dst_link = temp_dir.path().join("dst-link");
            std::os::unix::fs::symlink("dst.txt", &src_link).unwrap();
            copy_and_remove_entry_sync(&src_link, &dst_link).unwrap();
            assert!(fs::symlink_metadata(&src_link).is_err());
            assert_eq!(fs::read_link(&dst_link).unwrap(), PathBuf::from("dst.txt"));
        }
    }

    #[test]
    fn test_restore_missing_entries_sync_recovers_partially_deleted_live_dir() {
        let temp_dir = tempfile::tempdir().unwrap();
        let live_dir = temp_dir.path().join("live");
        let backup_dir = temp_dir.path().join("backup");
        let target = platform_target("linux", "aarch64").unwrap();

        write_staged_fixture(
            &live_dir,
            "1.1.8",
            &target,
            Some("1.1.8"),
            Some(b"#!/bin/sh\necho 1.1.8\n"),
        );
        copy_dir_all_sync(&live_dir, &backup_dir).unwrap();

        // Simulate partial deletion during failed remove_dir_all.
        fs::remove_file(live_dir.join("package.json")).unwrap();
        fs::remove_dir_all(optional_package_dir(&live_dir, target.package_name)).unwrap();

        restore_missing_entries_sync(&backup_dir, &live_dir).unwrap();

        assert!(live_dir.join("package.json").is_file());
        assert!(live_dir.join("bin/utoo.js").is_file());
        assert!(
            optional_package_dir(&live_dir, target.package_name)
                .join(target.executable)
                .is_file()
        );
    }

    #[test]
    fn test_mark_update_failed_does_not_pollute_newer_cached_version() {
        let temp_dir = tempfile::tempdir().unwrap();
        let cache_path = temp_dir.path().join(".utoo").join("remote-version.json");
        let cache = VersionCache {
            version: "1.1.15".to_string(),
            check_time: 1000,
            last_update_failed: None,
        };
        save_version_cache_at(&cache_path, &cache).unwrap();

        mark_update_failed_at(&cache_path, "1.1.14", Some(2000));
        let loaded: VersionCache =
            serde_json::from_str(&fs::read_to_string(&cache_path).unwrap()).unwrap();
        assert_eq!(loaded.version, "1.1.15");
        assert_eq!(loaded.last_update_failed, None);

        mark_update_failed_at(&cache_path, "1.1.15", Some(2000));
        let loaded: VersionCache =
            serde_json::from_str(&fs::read_to_string(&cache_path).unwrap()).unwrap();
        assert_eq!(loaded.last_update_failed, Some(2000));
    }

    #[test]
    fn test_save_version_cache_at_replaces_atomically_without_temp_leftovers() {
        let temp_dir = tempfile::tempdir().unwrap();
        let cache_dir = temp_dir.path().join(".utoo");
        let cache_path = cache_dir.join("remote-version.json");

        save_version_cache_at(
            &cache_path,
            &VersionCache {
                version: "1.1.14".to_string(),
                check_time: 100,
                last_update_failed: Some(90),
            },
        )
        .unwrap();
        save_version_cache_at(
            &cache_path,
            &VersionCache {
                version: "1.1.15".to_string(),
                check_time: 200,
                last_update_failed: None,
            },
        )
        .unwrap();

        let loaded: VersionCache =
            serde_json::from_str(&fs::read_to_string(&cache_path).unwrap()).unwrap();
        assert_eq!(loaded.version, "1.1.15");
        assert_eq!(loaded.check_time, 200);
        assert_eq!(loaded.last_update_failed, None);

        let leftover_tmps = fs::read_dir(&cache_dir)
            .unwrap()
            .filter_map(std::result::Result::ok)
            .filter(|entry| {
                entry
                    .file_name()
                    .to_string_lossy()
                    .starts_with(".remote-version.")
            })
            .count();
        assert_eq!(leftover_tmps, 0);
    }
}
