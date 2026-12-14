use anyhow::{Context, Result};
use colored::Colorize;
use std::io::{self, Write};
use std::path::{Path, PathBuf};

use crate::helper::workspace::init_project_root;
use crate::model::RunMode;
use crate::model::cli_output::{
    PackFile, PackOutput, PackResult as CliPackResult, WorkspacePackResult,
};
use crate::service::pm_pack as pack_service;
use crate::service::script::ScriptOutput;
use crate::service::workspace::{ResolvedWorkspaces, WorkspaceFilter, WorkspaceService};
use crate::util::format_print::print_pack_details;
use crate::util::invocation;
use crate::util::presenter::emit;
use crate::util::user_config::get_or_load_package_json;

pub async fn pack(
    path: Option<String>,
    pack_destination: Option<PathBuf>,
    filter: WorkspaceFilter,
    skip_private: bool,
    mode: RunMode,
) -> Result<()> {
    let current_dir = std::env::current_dir()?;
    let destination = pack_destination.map(|p| current_dir.join(p));
    let output = if invocation::json() {
        ScriptOutput::Machine
    } else {
        ScriptOutput::Verbose
    };

    if matches!(filter, WorkspaceFilter::Current) {
        let package_root = if let Some(p) = path {
            PathBuf::from(p)
        } else {
            current_dir.clone()
        };
        let (result, tarball_path) =
            pack_one(&package_root, destination.as_deref(), mode, output).await?;

        if !invocation::json() {
            print_human_pack_result(&result, tarball_path.as_deref())?;
            return Ok(());
        }

        let cli_result = build_cli_pack_result(result, tarball_path, mode, &current_dir);
        return emit("pack", &PackOutput::Single(cli_result), || Ok(()));
    }

    if path.is_some() {
        anyhow::bail!(
            "Cannot combine a positional package path with --recursive/-r or --filter/--workspace"
        );
    }

    let roots = resolve_pack_roots(&current_dir, filter, skip_private).await?;
    let mut packages = Vec::with_capacity(roots.len());

    for package_root in roots {
        let (result, tarball_path) =
            pack_one(&package_root, destination.as_deref(), mode, output).await?;

        if !invocation::json() {
            print_human_pack_result(&result, tarball_path.as_deref())?;
        } else {
            packages.push(build_cli_pack_result(
                result,
                tarball_path,
                mode,
                &current_dir,
            ));
        }
    }

    if !invocation::json() {
        return Ok(());
    }

    let output = WorkspacePackResult {
        dry_run: mode == RunMode::DryRun,
        packages,
    };
    emit("pack", &PackOutput::Workspace(output), || Ok(()))
}

async fn pack_one(
    package_root: &Path,
    destination: Option<&Path>,
    mode: RunMode,
    output: ScriptOutput,
) -> Result<(pack_service::PackResult, Option<PathBuf>)> {
    let result = pack_service::pack(package_root, output).await?;

    let tarball_path = match mode {
        RunMode::DryRun => None,
        RunMode::Live => {
            let output_dir = destination.unwrap_or(package_root);
            if destination.is_some() {
                crate::fs::create_dir_all(output_dir)
                    .await
                    .with_context(|| {
                        format!("Failed to create pack destination {}", output_dir.display())
                    })?;
            }
            let tarball_path = output_dir.join(result.tarball_filename());
            crate::fs::write(&tarball_path, &result.tarball_data)
                .await
                .with_context(|| {
                    format!("Failed to write tarball to {}", tarball_path.display())
                })?;
            Some(tarball_path)
        }
    };

    Ok((result, tarball_path))
}

async fn resolve_pack_roots(
    cwd: &Path,
    filter: WorkspaceFilter,
    skip_private: bool,
) -> Result<Vec<PathBuf>> {
    let is_selected = matches!(filter, WorkspaceFilter::Selected(_));
    let root = init_project_root(cwd).await?;
    let candidates = match WorkspaceService::resolve_layers(&root, filter).await? {
        ResolvedWorkspaces::Current => vec![root],
        ResolvedWorkspaces::Layers { layers, paths } => {
            let roots: Vec<PathBuf> = layers
                .into_iter()
                .flatten()
                .filter_map(|name| paths.get(&name).cloned())
                .collect();
            if roots.is_empty() {
                if is_selected {
                    anyhow::bail!("No workspace packages matched the given --filter");
                }
                anyhow::bail!("No workspace packages found");
            }
            roots
        }
    };

    if !skip_private {
        return Ok(candidates);
    }

    let mut publishable = Vec::with_capacity(candidates.len());
    for candidate in candidates {
        let pkg = get_or_load_package_json(&candidate).await?;
        if pkg.private.unwrap_or(false) {
            continue;
        }
        publishable.push(candidate);
    }

    if publishable.is_empty() {
        anyhow::bail!("No publishable workspace packages found");
    }

    Ok(publishable)
}

fn print_human_pack_result(
    result: &pack_service::PackResult,
    tarball_path: Option<&Path>,
) -> io::Result<()> {
    let mut stdout = io::stdout().lock();
    print_pack_details(&mut stdout, result, None)?;
    match tarball_path {
        None => writeln!(
            stdout,
            "{}",
            "(dry run) Tarball not written to disk".yellow()
        )?,
        Some(path) => writeln!(stdout, "{} {}", "Tarball:".dimmed(), path.display())?,
    }
    Ok(())
}

fn build_cli_pack_result(
    result: pack_service::PackResult,
    tarball_path: Option<PathBuf>,
    mode: RunMode,
    current_dir: &Path,
) -> CliPackResult {
    let mut files = result
        .files
        .iter()
        .map(|(path, size)| PackFile {
            path: path.replace('\\', "/"),
            size: *size,
        })
        .collect::<Vec<_>>();
    files.sort_unstable_by(|a, b| a.path.cmp(&b.path));
    let tarball_path = tarball_path.map(|path| {
        let path = if path.is_absolute() {
            path
        } else {
            current_dir.join(path)
        };
        path.to_string_lossy().into_owned()
    });
    CliPackResult {
        name: result.name.clone(),
        version: result.version.clone(),
        filename: result.tarball_filename(),
        files,
        unpacked_size: result.unpacked_size,
        packed_size: result.packed_size,
        integrity: result.integrity.clone(),
        dry_run: mode == RunMode::DryRun,
        tarball_path,
    }
}
