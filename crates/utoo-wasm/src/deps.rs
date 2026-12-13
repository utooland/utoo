//! Dependency resolution module.
//!
//! Uses ruborist's unified `build_deps` API with OPFS file system.

use std::sync::Arc;

use anyhow::{Context, Result};
use utoo_ruborist::builder::PeerDeps;
use utoo_ruborist::lock::PackageLock;
use utoo_ruborist::manifest::PackageJson;
use utoo_ruborist::progress::NoopReceiver;
use utoo_ruborist::service::{
    build_deps, read_root_manifest, BuildDepsOptions, NoopStore, UnifiedRegistry,
};
use utoo_ruborist::workspace::WorkspaceDiscovery;

use crate::fs::OpfsGlob;

/// Default registry URL.
const DEFAULT_REGISTRY: &str = "https://registry.npmmirror.com";

/// Default concurrency for browser environment.
const DEFAULT_CONCURRENCY: usize = 20;

/// Build dependency lock from package.json in the given directory (or an explicit
/// in-memory `package_json` manifest string).
///
/// Uses ruborist's unified API. Persistence is opt-in: the browser build
/// uses [`NoopStore`] (no manifest cache), so every cold resolve hits the
/// network. The host can swap in an OPFS-backed store later.
///
/// # Arguments
/// * `cwd` - Current working directory containing package.json
/// * `registry_url` - Optional registry URL (defaults to npmmirror)
/// * `concurrency` - Optional concurrency limit (defaults to 20)
/// * `package_json` - Optional in-memory `package.json` JSON string (bypasses reading disk)
pub async fn build_deps_from_file(
    cwd: &std::path::Path,
    registry_url: Option<&str>,
    concurrency: Option<usize>,
    package_json: Option<&str>,
) -> Result<PackageLock> {
    let (root_path, pkg) = match package_json {
        Some(raw) => {
            let pkg: PackageJson =
                serde_json::from_str(raw).context("Failed to parse provided packageJson string")?;
            let discovery = WorkspaceDiscovery::new(OpfsGlob);
            let root_path = discovery
                .find_root_path(cwd)
                .await
                .unwrap_or_else(|_| cwd.to_path_buf());
            (root_path, pkg)
        }
        None => read_root_manifest(cwd, OpfsGlob).await?,
    };
    // Browser builds have no private-registry auth (no env/config token source),
    // so the registry is constructed without a token.
    let options = BuildDepsOptions {
        cwd: root_path,
        registry: UnifiedRegistry::builder()
            .registry(registry_url.unwrap_or(DEFAULT_REGISTRY))
            .store(Arc::new(NoopStore))
            .build(),
        cache_dir: None,
        concurrency: concurrency.unwrap_or(DEFAULT_CONCURRENCY),
        peer_deps: PeerDeps::Skip,
        glob: OpfsGlob,
        receiver: NoopReceiver,
        catalogs: std::collections::HashMap::new(),
        // Browser builds always cold-resolve for now; wiring the OPFS lockfile
        // in as a baseline is a follow-up.
        baseline: None,
    };

    build_deps(options, pkg).await
}
