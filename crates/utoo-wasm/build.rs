use std::{
    fs,
    path::{Path, PathBuf},
    process::Command,
    time::{SystemTime, UNIX_EPOCH},
};

fn git_stdout(dir: &Path, args: &[&str]) -> Option<String> {
    let output = Command::new("git")
        .arg("-C")
        .arg(dir)
        .args(args)
        .output()
        .ok()?;
    if !output.status.success() {
        return None;
    }
    Some(String::from_utf8_lossy(&output.stdout).trim().to_string())
}

fn resolve_git_dir(repo_dir: &Path) -> Option<PathBuf> {
    let dot_git = repo_dir.join(".git");
    if dot_git.is_dir() {
        return Some(dot_git);
    }
    if dot_git.is_file() {
        let content = fs::read_to_string(&dot_git).ok()?;
        let raw_gitdir = content.trim().strip_prefix("gitdir:")?.trim();
        let gitdir = Path::new(raw_gitdir);
        return Some(if gitdir.is_absolute() {
            gitdir.to_path_buf()
        } else {
            repo_dir.join(gitdir)
        });
    }
    None
}

fn main() {
    println!("cargo:rerun-if-env-changed=CI");

    let emit_fallback = || {
        println!("cargo:rustc-env=VERGEN_GIT_SHA=unknown");
        println!("cargo:rustc-env=VERGEN_GIT_DIRTY=false");
    };

    let result = (|| -> Result<(), Box<dyn std::error::Error>> {
        let cargo = vergen_gitcl::CargoBuilder::default()
            .target_triple(true)
            .build()?;
        let git = vergen_gitcl::GitclBuilder::default()
            .dirty(true)
            .sha(true)
            .build()?;
        vergen_gitcl::Emitter::default()
            .add_instructions(&cargo)?
            .add_instructions(&git)?
            .fail_on_error()
            .emit()?;
        Ok(())
    })();

    if let Err(err) = result {
        println!("cargo:warning=vergen-gitcl fallback used in utoo-wasm: {err}");
        emit_fallback();
    }

    // Track the `next.js` submodule commit/dirty state so local engine changes cannot silently
    // reuse an incompatible persistent cache snapshot.
    let nextjs_dir = Path::new("../../next.js");
    if let Some(git_dir) = resolve_git_dir(nextjs_dir) {
        let head_path = git_dir.join("HEAD");
        if head_path.exists() {
            println!("cargo:rerun-if-changed={}", head_path.display());
            if let Ok(head_content) = fs::read_to_string(&head_path) {
                if let Some(raw_ref) = head_content.trim().strip_prefix("ref:") {
                    let ref_path = git_dir.join(raw_ref.trim());
                    if ref_path.exists() {
                        println!("cargo:rerun-if-changed={}", ref_path.display());
                    }
                }
            }
        }
        let index_path = git_dir.join("index");
        if index_path.exists() {
            println!("cargo:rerun-if-changed={}", index_path.display());
        }
        // Track engine source edits made without staging so Cargo reruns this build script and
        // refreshes the dirty flag/fingerprint instead of reusing stale metadata.
        let turbopack_crates = nextjs_dir.join("turbopack/crates");
        if turbopack_crates.is_dir() {
            println!("cargo:rerun-if-changed={}", turbopack_crates.display());
        }
        if let Some(head) = git_stdout(nextjs_dir, &["rev-parse", "HEAD"]) {
            println!("cargo:rustc-env=UTOO_NEXTJS_GIT_SHA={head}");
        } else {
            println!("cargo:rustc-env=UTOO_NEXTJS_GIT_SHA=unknown");
        }
        let is_dirty =
            git_stdout(nextjs_dir, &["status", "--porcelain"]).is_some_and(|out| !out.is_empty());
        println!("cargo:rustc-env=UTOO_NEXTJS_GIT_DIRTY={is_dirty}");
    } else {
        println!("cargo:rustc-env=UTOO_NEXTJS_GIT_SHA=unknown");
        println!("cargo:rustc-env=UTOO_NEXTJS_GIT_DIRTY=false");
    }

    let build_stamp = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    println!("cargo:rustc-env=UTOO_WASM_BUILD_STAMP={build_stamp}");
}
