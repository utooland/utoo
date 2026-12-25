//! Maps a project's real OPFS root to a stable virtual absolute path (`/__utoo_project__`)
//! so Turbopack task graphs and persistent snapshots stay independent of the physical directory.

use std::path::{Component, Path, PathBuf};

use serde_json::Value;

pub(crate) const VIRTUAL_PROJECT_ROOT: &str = "/__utoo_project__";

pub(crate) fn normalize_opfs_path(path: &Path) -> PathBuf {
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

/// On `wasm32-unknown-unknown`, `Path::is_absolute()` returns `false` for `/...` paths
/// because `cfg!(unix)` is false and there is no Windows drive prefix.
fn is_opfs_absolute(path: &Path) -> bool {
    path.has_root() || path.to_string_lossy().starts_with('/')
}

pub(crate) fn is_virtual_path(path: &Path) -> bool {
    if !is_opfs_absolute(path) {
        return false;
    }
    normalize_opfs_path(path)
        .strip_prefix(VIRTUAL_PROJECT_ROOT)
        .is_ok()
}

pub(crate) fn virtual_to_real_with_root(path: &Path, real_root: &Path) -> PathBuf {
    if !is_opfs_absolute(path) {
        return path.to_path_buf();
    }
    let normalized = normalize_opfs_path(path);
    if let Ok(rel) = normalized.strip_prefix(VIRTUAL_PROJECT_ROOT) {
        if rel.as_os_str().is_empty() {
            normalize_opfs_path(real_root)
        } else {
            normalize_opfs_path(&real_root.join(rel))
        }
    } else {
        path.to_path_buf()
    }
}

pub(crate) fn real_to_virtual_with_root(path: &Path, real_root: &Path) -> PathBuf {
    let norm_root = normalize_opfs_path(real_root);
    let relative = if is_opfs_absolute(path) {
        let norm_path = normalize_opfs_path(path);
        norm_path
            .strip_prefix(&norm_root)
            .ok()
            .map(Path::to_path_buf)
    } else {
        let rel_root = norm_root.strip_prefix("/").unwrap_or(&norm_root);
        let norm_path = normalize_opfs_path(path);
        norm_path.strip_prefix(rel_root).ok().map(Path::to_path_buf)
    };
    match relative {
        Some(rel) if rel.as_os_str().is_empty() => PathBuf::from(VIRTUAL_PROJECT_ROOT),
        Some(rel) => Path::new(VIRTUAL_PROJECT_ROOT).join(rel),
        None => path.to_path_buf(),
    }
}

fn rewrite_string_value_to_virtual(value: &mut Value, real_root: &Path) {
    if let Some(raw) = value.as_str() {
        let candidate = Path::new(raw);
        if is_opfs_absolute(candidate) {
            let mapped = real_to_virtual_with_root(candidate, real_root);
            if mapped != candidate {
                *value = Value::String(mapped.to_string_lossy().into_owned());
            }
        }
    }
}

fn rewrite_entry_value_to_virtual(value: &mut Value, real_root: &Path) {
    match value {
        Value::String(_) => rewrite_string_value_to_virtual(value, real_root),
        Value::Array(items) => {
            for item in items {
                rewrite_entry_value_to_virtual(item, real_root);
            }
        }
        Value::Object(map) => {
            if let Some(import_val) = map.get_mut("import") {
                rewrite_entry_value_to_virtual(import_val, real_root);
            }
        }
        _ => {}
    }
}

/// Rewrites known absolute path fields in `utoopack` JSON config that live under `real_root`
/// to their `VIRTUAL_PROJECT_ROOT` equivalents without touching arbitrary strings such as `define`.
pub(crate) fn rewrite_config_paths_to_virtual(config: &mut Value, real_root: &Path) {
    let Some(obj) = config.as_object_mut() else {
        return;
    };

    if let Some(output) = obj.get_mut("output").and_then(Value::as_object_mut) {
        if let Some(path_val) = output.get_mut("path") {
            rewrite_string_value_to_virtual(path_val, real_root);
        }
        if let Some(server_path_val) = output.get_mut("serverPath") {
            rewrite_string_value_to_virtual(server_path_val, real_root);
        }
    }

    if let Some(cache_dir) = obj.get_mut("cacheDirectory") {
        rewrite_string_value_to_virtual(cache_dir, real_root);
    }

    if let Some(entry) = obj.get_mut("entry") {
        rewrite_entry_value_to_virtual(entry, real_root);
    }

    if let Some(aliases) = obj
        .get_mut("resolve")
        .and_then(Value::as_object_mut)
        .and_then(|r| r.get_mut("alias"))
        .and_then(Value::as_object_mut)
    {
        for alias_val in aliases.values_mut() {
            match alias_val {
                Value::String(_) => rewrite_string_value_to_virtual(alias_val, real_root),
                Value::Array(items) => {
                    for item in items {
                        rewrite_string_value_to_virtual(item, real_root);
                    }
                }
                _ => {}
            }
        }
    }
}

#[cfg(all(target_family = "wasm", target_os = "unknown"))]
pub(crate) fn current_real_root() -> Option<PathBuf> {
    let guard = crate::pm::OPFS_PROJECT.read();
    let project = guard.as_ref()?;
    let cwd = project.cwd().to_string_lossy().to_string();
    if cwd.is_empty() {
        return None;
    }
    let abs = if cwd.starts_with('/') {
        PathBuf::from(cwd)
    } else {
        PathBuf::from("/").join(cwd)
    };
    Some(normalize_opfs_path(&abs))
}

#[cfg(all(target_family = "wasm", target_os = "unknown"))]
pub(crate) fn resolve_virtual_path(path: impl AsRef<Path>) -> PathBuf {
    let path = path.as_ref();
    if !is_virtual_path(path) {
        return path.to_path_buf();
    }
    match current_real_root() {
        Some(real_root) => virtual_to_real_with_root(path, &real_root),
        None => path.to_path_buf(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn maps_virtual_root_and_children() {
        let root = Path::new("/workspaces/app-a");
        assert!(is_virtual_path(Path::new("/__utoo_project__")));
        assert!(is_virtual_path(Path::new("/__utoo_project__/src/App.tsx")));
        assert!(!is_virtual_path(Path::new(
            "/__utoo_project__2/src/App.tsx"
        )));
        assert!(!is_virtual_path(Path::new("src/App.tsx")));

        assert_eq!(
            virtual_to_real_with_root(Path::new("/__utoo_project__"), root),
            PathBuf::from("/workspaces/app-a")
        );
        assert_eq!(
            virtual_to_real_with_root(Path::new("/__utoo_project__/src/App.tsx"), root),
            PathBuf::from("/workspaces/app-a/src/App.tsx")
        );
    }

    #[test]
    fn handles_parent_dir_normalization_and_non_virtual_passthrough() {
        let root = Path::new("/workspaces/app-a");
        assert_eq!(
            virtual_to_real_with_root(Path::new("/__utoo_project__/src/../index.ts"), root),
            PathBuf::from("/workspaces/app-a/index.ts")
        );
        // Traversing above VIRTUAL_PROJECT_ROOT must not map into real_root.
        assert_eq!(
            virtual_to_real_with_root(Path::new("/__utoo_project__/../outside/file.ts"), root),
            PathBuf::from("/__utoo_project__/../outside/file.ts")
        );
        assert_eq!(
            virtual_to_real_with_root(Path::new("/__utoo_project__2/a"), root),
            PathBuf::from("/__utoo_project__2/a")
        );
        assert_eq!(
            virtual_to_real_with_root(Path::new("/other/root/file.ts"), root),
            PathBuf::from("/other/root/file.ts")
        );
        assert_eq!(
            virtual_to_real_with_root(Path::new("./src/App.tsx"), root),
            PathBuf::from("./src/App.tsx")
        );
    }

    #[test]
    fn maps_real_watcher_paths_with_or_without_leading_slash() {
        let root = Path::new("/workspaces/app-a");
        assert_eq!(
            real_to_virtual_with_root(Path::new("/workspaces/app-a"), root),
            PathBuf::from("/__utoo_project__")
        );
        assert_eq!(
            real_to_virtual_with_root(Path::new("/workspaces/app-a/src/App.tsx"), root),
            PathBuf::from("/__utoo_project__/src/App.tsx")
        );
        assert_eq!(
            real_to_virtual_with_root(Path::new("workspaces/app-a/src/App.tsx"), root),
            PathBuf::from("/__utoo_project__/src/App.tsx")
        );
        assert_eq!(
            real_to_virtual_with_root(Path::new("/workspaces/app-b/src/App.tsx"), root),
            PathBuf::from("/workspaces/app-b/src/App.tsx")
        );
        assert_eq!(
            real_to_virtual_with_root(Path::new("/workspaces/app-ab/src/App.tsx"), root),
            PathBuf::from("/workspaces/app-ab/src/App.tsx")
        );
    }

    #[test]
    fn rewrites_known_config_path_fields_without_mutating_define() {
        let root = Path::new("/workspaces/app-a");
        let mut config = json!({
            "output": {
                "path": "/workspaces/app-a/dist",
                "serverPath": "/workspaces/app-a/dist-server"
            },
            "cacheDirectory": "/workspaces/app-a/.custom-cache",
            "entry": [
                "/workspaces/app-a/src/main.tsx",
                { "import": "./src/alt.tsx" },
                { "import": ["/workspaces/app-a/src/a.ts", "/external/b.ts"] }
            ],
            "resolve": {
                "alias": {
                    "@": "/workspaces/app-a/src",
                    "@multi": ["/workspaces/app-a/lib", "./fallback"],
                    "@ext": "/shared/pkg"
                }
            },
            "define": {
                "__APP_ROOT__": "\"/workspaces/app-a\""
            }
        });

        rewrite_config_paths_to_virtual(&mut config, root);

        assert_eq!(config["output"]["path"], "/__utoo_project__/dist");
        assert_eq!(
            config["output"]["serverPath"],
            "/__utoo_project__/dist-server"
        );
        assert_eq!(config["cacheDirectory"], "/__utoo_project__/.custom-cache");
        assert_eq!(config["entry"][0], "/__utoo_project__/src/main.tsx");
        assert_eq!(config["entry"][1]["import"], "./src/alt.tsx");
        assert_eq!(
            config["entry"][2]["import"][0],
            "/__utoo_project__/src/a.ts"
        );
        assert_eq!(config["entry"][2]["import"][1], "/external/b.ts");
        assert_eq!(config["resolve"]["alias"]["@"], "/__utoo_project__/src");
        assert_eq!(
            config["resolve"]["alias"]["@multi"][0],
            "/__utoo_project__/lib"
        );
        assert_eq!(config["resolve"]["alias"]["@multi"][1], "./fallback");
        assert_eq!(config["resolve"]["alias"]["@ext"], "/shared/pkg");
        assert_eq!(config["define"]["__APP_ROOT__"], "\"/workspaces/app-a\"");
    }
}
