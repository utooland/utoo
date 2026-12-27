//! Maps a project's real OPFS root to a stable virtual absolute path (`/__utoo_project__`)
//! so Turbopack task graphs and persistent snapshots stay independent of the physical directory.

use std::borrow::Cow;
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

fn is_boundary_punctuation(c: char) -> bool {
    c.is_whitespace()
        || matches!(
            c,
            '"' | '\''
                | '`'
                | '('
                | ')'
                | '['
                | ']'
                | '{'
                | '}'
                | '<'
                | '>'
                | ','
                | ';'
                | ':'
                | '='
        )
}

fn is_valid_left_boundary(prefix: &str) -> bool {
    let candidate = prefix
        .strip_suffix("file://localhost")
        .or_else(|| prefix.strip_suffix("file://"))
        .unwrap_or(prefix);
    candidate.is_empty()
        || candidate
            .chars()
            .next_back()
            .is_some_and(is_boundary_punctuation)
}

fn is_right_delimiter(c: char) -> bool {
    c.is_whitespace()
        || matches!(
            c,
            '"' | '\'' | '`' | ')' | ']' | '}' | '>' | ',' | ';' | ':'
        )
}

fn is_cur_dir_segment(segment: &str) -> bool {
    segment == "." || segment.eq_ignore_ascii_case("%2e")
}

fn is_parent_dir_segment(segment: &str) -> bool {
    segment == ".."
        || segment.eq_ignore_ascii_case("%2e%2e")
        || segment.eq_ignore_ascii_case("%2e.")
        || segment.eq_ignore_ascii_case(".%2e")
}

fn is_valid_right_boundary(rest: &str) -> Option<bool> {
    let Some(first) = rest.chars().next() else {
        return Some(false);
    };
    if first == '/' || first == '\\' {
        // Walk the path token up to the next delimiter to reject any traversal escaping the root.
        let token_end = rest
            .char_indices()
            .find(|(_, c)| is_right_delimiter(*c))
            .map_or(rest.len(), |(idx, _)| idx);
        let mut depth: isize = 0;
        for segment in rest[..token_end].split(['/', '\\']) {
            if segment.is_empty() || is_cur_dir_segment(segment) {
                continue;
            }
            if is_parent_dir_segment(segment) {
                depth -= 1;
                if depth < 0 {
                    return None;
                }
            } else {
                depth += 1;
            }
        }
        // Only treat an immediately following POSIX `/` as already supplying the root slash.
        return Some(first == '/');
    }
    if is_right_delimiter(first) {
        return Some(false);
    }
    None
}

/// Normalizes a project root string into an absolute OPFS path starting with `/`.
#[cfg(any(
    all(target_family = "wasm", target_os = "unknown"),
    feature = "utoopack",
    test
))]
pub(crate) fn absolute_opfs_root(root: &str) -> Option<PathBuf> {
    if root.is_empty() {
        return None;
    }
    let abs = if root.starts_with('/') {
        PathBuf::from(root)
    } else {
        PathBuf::from("/").join(root)
    };
    Some(normalize_opfs_path(&abs))
}

/// Rewrites `VIRTUAL_PROJECT_ROOT` occurrences in diagnostic/error text back to `real_root`,
/// guarding both token boundaries and multi-segment `..` traversal without allocating on misses.
pub(crate) fn rewrite_virtual_paths_in_text<'a>(text: &'a str, real_root: &Path) -> Cow<'a, str> {
    if !text.contains(VIRTUAL_PROJECT_ROOT) {
        return Cow::Borrowed(text);
    }

    let norm_root = normalize_opfs_path(real_root);
    let root_cow = norm_root.to_string_lossy();
    let is_fs_root = root_cow == "/";
    let clean_root = root_cow.trim_end_matches('/');

    let mut out = String::with_capacity(text.len());
    let mut cursor = 0;
    let mut changed = false;

    while let Some(rel_idx) = text[cursor..].find(VIRTUAL_PROJECT_ROOT) {
        let start = cursor + rel_idx;
        let end = start + VIRTUAL_PROJECT_ROOT.len();
        out.push_str(&text[cursor..start]);

        let prefix = &text[..start];
        let rest = &text[end..];
        if is_valid_left_boundary(prefix) {
            if let Some(has_posix_sep) = is_valid_right_boundary(rest) {
                if is_fs_root {
                    if !has_posix_sep {
                        out.push('/');
                    }
                } else {
                    out.push_str(clean_root);
                }
                changed = true;
                cursor = end;
                continue;
            }
        }

        out.push_str(VIRTUAL_PROJECT_ROOT);
        cursor = end;
    }

    if !changed {
        return Cow::Borrowed(text);
    }
    out.push_str(&text[cursor..]);
    Cow::Owned(out)
}

/// Rewrites string leaf values inside `StyledStringSerialize` JSON payloads (`text`/`code`/`strong`)
/// and recurses through `line`/`stack` arrays without mutating unrelated fields.
#[cfg(any(feature = "utoopack", test))]
pub(crate) fn rewrite_styled_string_json_to_real(value: &mut Value, real_root: &Path) {
    let Some(obj) = value.as_object_mut() else {
        return;
    };
    let kind = obj.get("type").and_then(Value::as_str);
    match kind {
        Some("text" | "code" | "strong") => {
            if let Some(Value::String(text)) = obj.get_mut("value") {
                if let Cow::Owned(mapped) = rewrite_virtual_paths_in_text(text, real_root) {
                    *text = mapped;
                }
            }
        }
        Some("line" | "stack") => {
            if let Some(Value::Array(items)) = obj.get_mut("value") {
                for item in items {
                    rewrite_styled_string_json_to_real(item, real_root);
                }
            }
        }
        _ => {}
    }
}

/// Rewrites `path` entries inside serialized `import_traces` arrays back to `real_root`.
#[cfg(any(feature = "utoopack", test))]
pub(crate) fn rewrite_import_traces_json_to_real(value: &mut Value, real_root: &Path) {
    match value {
        Value::Array(items) => {
            for item in items {
                rewrite_import_traces_json_to_real(item, real_root);
            }
        }
        Value::Object(map) => {
            if let Some(Value::String(path)) = map.get_mut("path") {
                if let Cow::Owned(mapped) = rewrite_virtual_paths_in_text(path, real_root) {
                    *path = mapped;
                }
            }
        }
        _ => {}
    }
}

#[cfg(all(target_family = "wasm", target_os = "unknown"))]
pub(crate) fn current_real_root() -> Option<PathBuf> {
    let guard = crate::pm::OPFS_PROJECT.read();
    let project = guard.as_ref()?;
    let cwd = project.cwd().to_string_lossy().to_string();
    absolute_opfs_root(&cwd)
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

#[cfg(all(target_family = "wasm", target_os = "unknown"))]
pub(crate) fn unmap_virtual_paths_in_text(text: &str) -> String {
    match current_real_root() {
        Some(real_root) => rewrite_virtual_paths_in_text(text, &real_root).into_owned(),
        None => text.to_string(),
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

    #[test]
    fn rewrites_virtual_paths_in_diagnostic_text_with_boundaries() {
        let root = Path::new("/workspaces/app-a");
        let text = [
            "CssSyntaxError: /__utoo_project__/src/index.css:92:15: Unknown class.",
            "    [at Input.error (/__utoo_project__/node_modules/postcss/lib/input.js:135:16)]",
            "uri=file:///__utoo_project__/src/App.tsx:10:2",
            "localhost=file://localhost/__utoo_project__/src/Main.tsx",
            "bare=/__utoo_project__",
            "ellipsis=/__utoo_project__/...",
            "collision=/__utoo_project__2/src/App.tsx",
            "nested=/other/__utoo_project__/src/App.tsx",
            "relprefix=foo/__utoo_project__/src/App.tsx",
            "escape=/__utoo_project__/../outside/secret.ts",
            "escape_end=/__utoo_project__/..",
            "escape_dot=/__utoo_project__/./../outside.ts",
            "escape_double_sep=/__utoo_project__//../outside.ts",
            "escape_multi=/__utoo_project__/src/../../outside.ts",
            "escape_encoded=file:///__utoo_project__/%2e%2e/outside.ts",
            "escape_encoded_upper=file:///__utoo_project__/%2E./outside.ts",
            "escape_encoded_dot=file:///__utoo_project__/%2e/%2e%2e/outside.ts",
            "bad_scheme=xfile:///__utoo_project__/src/App.tsx",
            "bad_localhost=profile://localhost/__utoo_project__/src/App.tsx",
            "safe_nested_dot=/__utoo_project__/src/../index.ts",
        ]
        .join("\n");

        let rewritten = rewrite_virtual_paths_in_text(&text, root);
        assert_eq!(
            rewritten,
            [
                "CssSyntaxError: /workspaces/app-a/src/index.css:92:15: Unknown class.",
                "    [at Input.error (/workspaces/app-a/node_modules/postcss/lib/input.js:135:16)]",
                "uri=file:///workspaces/app-a/src/App.tsx:10:2",
                "localhost=file://localhost/workspaces/app-a/src/Main.tsx",
                "bare=/workspaces/app-a",
                "ellipsis=/workspaces/app-a/...",
                "collision=/__utoo_project__2/src/App.tsx",
                "nested=/other/__utoo_project__/src/App.tsx",
                "relprefix=foo/__utoo_project__/src/App.tsx",
                "escape=/__utoo_project__/../outside/secret.ts",
                "escape_end=/__utoo_project__/..",
                "escape_dot=/__utoo_project__/./../outside.ts",
                "escape_double_sep=/__utoo_project__//../outside.ts",
                "escape_multi=/__utoo_project__/src/../../outside.ts",
                "escape_encoded=file:///__utoo_project__/%2e%2e/outside.ts",
                "escape_encoded_upper=file:///__utoo_project__/%2E./outside.ts",
                "escape_encoded_dot=file:///__utoo_project__/%2e/%2e%2e/outside.ts",
                "bad_scheme=xfile:///__utoo_project__/src/App.tsx",
                "bad_localhost=profile://localhost/__utoo_project__/src/App.tsx",
                "safe_nested_dot=/workspaces/app-a/src/../index.ts",
            ]
            .join("\n")
        );
    }

    #[test]
    fn rewrites_virtual_paths_for_fs_root_without_double_slash() {
        let root = Path::new("/");
        assert_eq!(
            rewrite_virtual_paths_in_text("at /__utoo_project__/src/index.css:1:1", root),
            "at /src/index.css:1:1"
        );
        assert_eq!(
            rewrite_virtual_paths_in_text("file:///__utoo_project__/src/App.tsx", root),
            "file:///src/App.tsx"
        );
        assert_eq!(
            rewrite_virtual_paths_in_text("root=/__utoo_project__", root),
            "root=/"
        );
        assert_eq!(
            rewrite_virtual_paths_in_text("file:///__utoo_project__", root),
            "file:///"
        );
        assert_eq!(
            rewrite_virtual_paths_in_text(r"win=/__utoo_project__\src\a.ts", root),
            r"win=/\src\a.ts"
        );
        assert!(matches!(
            rewrite_virtual_paths_in_text("no virtual root here", root),
            Cow::Borrowed(_)
        ));
    }

    #[test]
    fn rewrites_styled_string_and_import_traces_json() {
        let root = Path::new("/muse-tech");
        let mut styled = json!({
            "type": "stack",
            "value": [
                {
                    "type": "line",
                    "value": [
                        { "type": "text", "value": "CssSyntaxError: /__utoo_project__/src/index.css:1:1" },
                        { "type": "code", "value": "at /__utoo_project__/node_modules/postcss/lib/input.js" }
                    ]
                },
                { "type": "strong", "value": "/__utoo_project__/src/App.tsx" },
                { "type": "other", "value": "/__utoo_project__/untouched" }
            ]
        });
        rewrite_styled_string_json_to_real(&mut styled, root);
        assert_eq!(
            styled["value"][0]["value"][0]["value"],
            "CssSyntaxError: /muse-tech/src/index.css:1:1"
        );
        assert_eq!(
            styled["value"][0]["value"][1]["value"],
            "at /muse-tech/node_modules/postcss/lib/input.js"
        );
        assert_eq!(styled["value"][1]["value"], "/muse-tech/src/App.tsx");
        assert_eq!(styled["value"][2]["value"], "/__utoo_project__/untouched");

        let mut traces = json!([[
            { "fsName": "project", "path": "/__utoo_project__/src/App.tsx" },
            { "fsName": "project", "path": "/__utoo_project__2/src/Other.tsx" },
            { "fsName": "project", "path": "src/main.tsx" }
        ]]);
        rewrite_import_traces_json_to_real(&mut traces, root);
        assert_eq!(traces[0][0]["path"], "/muse-tech/src/App.tsx");
        assert_eq!(traces[0][1]["path"], "/__utoo_project__2/src/Other.tsx");
        assert_eq!(traces[0][2]["path"], "src/main.tsx");
    }
}
