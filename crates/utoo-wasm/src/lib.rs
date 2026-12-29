#[cfg(all(
    feature = "persistent-cache-codec",
    any(all(target_family = "wasm", target_os = "unknown"), test)
))]
#[cfg_attr(
    not(all(target_family = "wasm", target_os = "unknown")),
    allow(dead_code)
)]
pub(crate) mod persistent_cache_codec;
#[cfg(any(all(target_family = "wasm", target_os = "unknown"), test))]
#[cfg_attr(
    not(all(target_family = "wasm", target_os = "unknown")),
    allow(dead_code)
)]
pub(crate) mod virtual_root;

#[cfg(all(target_family = "wasm", target_os = "unknown"))]
mod wasm_entry {
    extern crate console_error_panic_hook;

    use std::panic;

    use std::sync::Once;
    use tracing_subscriber::{
        fmt::{
            self,
            format::{FmtSpan, Pretty},
        },
        layer::SubscriberExt,
        registry,
        util::SubscriberInitExt,
        EnvFilter, Layer,
    };

    use tracing_web::{performance_layer, MakeWebConsoleWriter};
    use wasm_bindgen::prelude::wasm_bindgen;

    static TRACING_INIT: Once = Once::new();

    #[global_allocator]
    static ALLOC: turbo_tasks_malloc::TurboMalloc = turbo_tasks_malloc::TurboMalloc;

    #[wasm_bindgen(start)]
    fn init_pack() {
        panic::set_hook(Box::new(|info| {
            console_error_panic_hook::hook(info);
            #[cfg(feature = "utoopack")]
            turbo_tasks::panic_hooks::handle_panic(info);
        }));

        #[cfg(feature = "utoopack")]
        {
            unsafe {
                crate::pack::__wasm_call_ctors();
            }
            wasm_bindgen_futures::spawn_local(turbo_tasks_fs::wasm_fs_offload::server_with_watcher(
                crate::opfs_offload::OpfsOffload,
                crate::opfs_offload::OpfsOffload,
            ))
        }
    }

    #[wasm_bindgen(js_name = "initLogFilter")]
    pub fn init_log_filter(mut filter: String) {
        const DEFAULT_LOG_FILTER: &str = "utoo_wasm=info,pack_api=info,pack_core=info";

        if filter.is_empty() {
            filter.push_str(DEFAULT_LOG_FILTER)
        }
        TRACING_INIT.call_once(|| {
            let filter_str = filter.clone();
            let fmt_layer = fmt::layer()
                .without_time()
                .with_span_events(fmt::format::FmtSpan::NONE)
                // .with_span_events(fmt::format::FmtSpan::CLOSE)
                .with_writer(MakeWebConsoleWriter::new())
                .with_filter(EnvFilter::new(filter));

            registry().with(fmt_layer).init();
        });
    }
}

#[cfg(all(target_family = "wasm", target_os = "unknown"))]
pub use wasm_entry::init_log_filter;

#[cfg(all(target_family = "wasm", target_os = "unknown", feature = "utoopack"))]
pub(crate) mod pack;
#[cfg(all(
    feature = "persistent-cache-codec",
    any(all(target_family = "wasm", target_os = "unknown"), test)
))]
#[cfg_attr(
    not(all(target_family = "wasm", target_os = "unknown")),
    allow(dead_code)
)]
pub(crate) mod persistent_cache;
#[cfg(all(target_family = "wasm", target_os = "unknown", feature = "utoopack"))]
pub(crate) mod persistent_cache_dev;

#[cfg(all(target_family = "wasm", target_os = "unknown"))]
mod deps;
#[cfg(all(target_family = "wasm", target_os = "unknown"))]
pub(crate) mod errors;
#[cfg(all(target_family = "wasm", target_os = "unknown"))]
mod fs;
#[cfg(all(target_family = "wasm", target_os = "unknown"))]
mod operations;
#[cfg(all(target_family = "wasm", target_os = "unknown", feature = "utoopack"))]
mod opfs_offload;
#[cfg(all(target_family = "wasm", target_os = "unknown"))]
mod pm;
#[cfg(all(target_family = "wasm", target_os = "unknown"))]
mod project;
#[cfg(all(target_family = "wasm", target_os = "unknown"))]
mod wasm_shim;

#[cfg(all(target_family = "wasm", target_os = "unknown"))]
pub use fs::{DirEntry, DirEntryType, Fs, Metadata, OpfsGlob};
#[cfg(all(target_family = "wasm", target_os = "unknown"))]
pub(crate) mod tokio_runtime;
#[cfg(all(target_family = "wasm", target_os = "unknown"))]
pub use project::Project;
#[cfg(all(target_family = "wasm", target_os = "unknown"))]
pub use wasm_shim::{get_wasm_memory, get_wasm_module};

#[cfg(test)]
mod opfs_boundary_tests {
    use std::fs;
    use std::path::Path;

    const ALLOWLISTED_FILES: &[&str] = &["persistent_cache.rs"];

    const DISALLOWED_SYMBOLS: &[&str] = &[
        "read",
        "read_to_string",
        "read_dir",
        "metadata",
        "symlink_metadata",
        "try_exists",
        "canonicalize",
        "read_link",
        "write",
        "copy",
        "create_dir",
        "create_dir_all",
        "remove_file",
        "remove_dir",
        "remove_dir_all",
        "rename",
        "symlink",
        "current_dir",
        "set_current_dir",
        "File",
        "OpenOptions",
        "DirBuilder",
    ];

    const ALLOWED_IMPORTS: &[&str] = &[
        "DirEntry",
        "FileType",
        "Metadata",
        "ReadDir",
        "ReadDirStream",
        "offload",
        "watch",
    ];

    /// Strip line/block comments and string/char literals, and truncate at `#[cfg(test)]`
    /// so boundary checks inspect production code without being confused by `"src/*"`,
    /// `"https://..."`, comments, or unit tests.
    fn production_code(source: &str) -> String {
        let truncated = source
            .lines()
            .take_while(|line| line.trim() != "#[cfg(test)]")
            .collect::<Vec<_>>()
            .join("\n");
        let bytes = truncated.as_bytes();
        let mut out = String::with_capacity(truncated.len());
        let mut i = 0usize;
        let mut block_depth = 0usize;

        while i < bytes.len() {
            if block_depth > 0 {
                if bytes[i] == b'/' && i + 1 < bytes.len() && bytes[i + 1] == b'*' {
                    block_depth += 1;
                    i += 2;
                    continue;
                }
                if bytes[i] == b'*' && i + 1 < bytes.len() && bytes[i + 1] == b'/' {
                    block_depth -= 1;
                    i += 2;
                    continue;
                }
                if bytes[i] == b'\n' {
                    out.push('\n');
                }
                i += 1;
                continue;
            }

            // Line comment `// ...`
            if bytes[i] == b'/' && i + 1 < bytes.len() && bytes[i + 1] == b'/' {
                while i < bytes.len() && bytes[i] != b'\n' {
                    i += 1;
                }
                continue;
            }

            // Block comment `/* ... */` (supports Rust nesting)
            if bytes[i] == b'/' && i + 1 < bytes.len() && bytes[i + 1] == b'*' {
                block_depth = 1;
                i += 2;
                continue;
            }

            // Raw string literal: `r"..."`, `r#"..."#`, `br#"..."#`, `cr#"..."#`
            let raw_start = if bytes[i] == b'r' {
                Some(i + 1)
            } else if matches!(bytes[i], b'b' | b'c') && i + 1 < bytes.len() && bytes[i + 1] == b'r'
            {
                Some(i + 2)
            } else {
                None
            };
            if let Some(mut j) = raw_start {
                let prev_is_ident =
                    i > 0 && (bytes[i - 1].is_ascii_alphanumeric() || bytes[i - 1] == b'_');
                if !prev_is_ident {
                    let mut hashes = 0usize;
                    while j < bytes.len() && bytes[j] == b'#' {
                        hashes += 1;
                        j += 1;
                    }
                    if j < bytes.len() && bytes[j] == b'"' {
                        j += 1;
                        while j < bytes.len() {
                            if bytes[j] == b'"'
                                && j + hashes < bytes.len()
                                && bytes[j + 1..j + 1 + hashes].iter().all(|&b| b == b'#')
                            {
                                j += 1 + hashes;
                                break;
                            }
                            if bytes[j] == b'\n' {
                                out.push('\n');
                            }
                            j += 1;
                        }
                        out.push(' ');
                        i = j;
                        continue;
                    }
                }
            }

            // Normal / byte string literal: `"..."` / `b"..."`
            if bytes[i] == b'"' {
                i += 1;
                while i < bytes.len() {
                    if bytes[i] == b'\\' {
                        i += 2.min(bytes.len() - i);
                        continue;
                    }
                    if bytes[i] == b'"' {
                        i += 1;
                        break;
                    }
                    if bytes[i] == b'\n' {
                        out.push('\n');
                    }
                    i += 1;
                }
                out.push(' ');
                continue;
            }

            // Character literal (avoid treating lifetimes like `'a` as char literals)
            if bytes[i] == b'\'' && i + 1 < bytes.len() {
                if bytes[i + 1] == b'\\' {
                    let mut j = i + 2;
                    while j < bytes.len() && j < i + 12 {
                        if bytes[j] == b'\'' {
                            i = j + 1;
                            out.push(' ');
                            break;
                        }
                        j += 1;
                    }
                    if j == i + 1 {
                        continue;
                    }
                } else if i + 2 < bytes.len() && bytes[i + 2] == b'\'' {
                    i += 3;
                    out.push(' ');
                    continue;
                }
            }

            // Copy one UTF-8 character verbatim
            let ch = truncated[i..].chars().next().unwrap();
            out.push(ch);
            i += ch.len_utf8();
        }
        out
    }

    fn scan_import_group(group: &str, violations: &mut Vec<String>) {
        for raw_item in group.split(',') {
            let item = raw_item.trim();
            if item.is_empty() || item == "self" {
                continue;
            }
            if item == "*" {
                violations.push("glob import `tokio_fs_ext::*` is forbidden".to_string());
                continue;
            }
            let head = item
                .split(" as ")
                .next()
                .unwrap_or(item)
                .split("::")
                .next()
                .unwrap_or(item)
                .trim();
            if DISALLOWED_SYMBOLS.contains(&head) || !ALLOWED_IMPORTS.contains(&head) {
                violations.push(format!("forbidden import `tokio_fs_ext::{item}`"));
            }
        }
    }

    fn find_violations(source: &str) -> Vec<String> {
        let code = production_code(source);
        let mut violations = Vec::new();
        let needle = "tokio_fs_ext::";
        let mut cursor = 0;

        while let Some(rel) = code[cursor..].find(needle) {
            let abs = cursor + rel;
            let after = &code[abs + needle.len()..];
            cursor = abs + needle.len();

            if after.starts_with('*') {
                violations.push("glob import `tokio_fs_ext::*` is forbidden".to_string());
                continue;
            }

            if let Some(rest) = after.strip_prefix('{') {
                if let Some(end) = rest.find('}') {
                    scan_import_group(&rest[..end], &mut violations);
                    cursor = abs + needle.len() + 1 + end;
                }
                continue;
            }

            let ident_len = after
                .find(|c: char| !(c.is_ascii_alphanumeric() || c == '_'))
                .unwrap_or(after.len());
            let ident = &after[..ident_len];
            if DISALLOWED_SYMBOLS.contains(&ident) {
                violations.push(format!(
                    "direct bypass `tokio_fs_ext::{ident}` is forbidden; use OpfsProject"
                ));
            }
        }

        violations
    }

    #[test]
    fn no_production_file_bypasses_opfs_project() {
        let src_dir = Path::new(env!("CARGO_MANIFEST_DIR")).join("src");
        for allowlisted in ALLOWLISTED_FILES {
            assert!(
                src_dir.join(allowlisted).is_file(),
                "allowlisted file {allowlisted} no longer exists"
            );
        }

        let mut all_violations = Vec::new();
        let mut stack = vec![src_dir.clone()];
        while let Some(dir) = stack.pop() {
            for entry in fs::read_dir(&dir).expect("read src dir") {
                let entry = entry.expect("read dir entry");
                let path = entry.path();
                if path.is_dir() {
                    stack.push(path);
                    continue;
                }
                if path.extension().and_then(|s| s.to_str()) != Some("rs") {
                    continue;
                }
                let rel = path
                    .strip_prefix(&src_dir)
                    .expect("strip prefix")
                    .to_string_lossy()
                    .replace('\\', "/");
                if ALLOWLISTED_FILES.contains(&rel.as_str()) {
                    continue;
                }
                let source = fs::read_to_string(&path).expect("read rs file");
                for v in find_violations(&source) {
                    all_violations.push(format!("{rel}: {v}"));
                }
            }
        }

        assert!(
            all_violations.is_empty(),
            "Found direct tokio_fs_ext bypasses in utoo-wasm:\n{}",
            all_violations.join("\n")
        );
    }

    #[test]
    fn clippy_toml_matches_disallowed_symbols() {
        let clippy_toml_path = Path::new(env!("CARGO_MANIFEST_DIR")).join("clippy.toml");
        let clippy_toml =
            fs::read_to_string(&clippy_toml_path).expect("crates/utoo-wasm/clippy.toml must exist");
        for sym in DISALLOWED_SYMBOLS {
            let expected = format!("\"tokio_fs_ext::{sym}\"");
            assert!(
                clippy_toml.contains(&expected),
                "clippy.toml is missing disallowed entry {expected}"
            );
        }
        for extra in [
            "\"tokio_fs_ext::DirEntry::metadata\"",
            "\"tokio_fs_ext::offload::FsOffloadDefault\"",
        ] {
            assert!(
                clippy_toml.contains(extra),
                "clippy.toml is missing disallowed entry {extra}"
            );
        }
    }

    #[test]
    fn scanner_detects_bypasses_and_allows_types_and_watch() {
        let direct = "async fn f() { tokio_fs_ext::metadata(\"a\").await; }";
        assert_eq!(find_violations(direct).len(), 1);

        let aliased = "use tokio_fs_ext::{metadata as raw_meta, Metadata};";
        assert_eq!(find_violations(aliased).len(), 1);

        let glob = "use tokio_fs_ext::*;";
        assert_eq!(find_violations(glob).len(), 1);

        let allowed = "use tokio_fs_ext::{offload, watch, Metadata, DirEntry, ReadDir};";
        assert!(find_violations(allowed).is_empty());

        let commented = "// tokio_fs_ext::write(\"a\", b\"\")\n#[cfg(test)]\nmod t { fn x() { tokio_fs_ext::read(\"a\"); } }";
        assert!(find_violations(commented).is_empty());

        let strings_and_glob = r##"
            fn f<'a>() {
                let g = "src/*";
                let u = "https://example.com";
                let msg = "tokio_fs_ext::read(\"ignored\")";
                let raw = r#"/* tokio_fs_ext::write("ignored") */"#;
                tokio_fs_ext::read("real");
            }
        "##;
        assert_eq!(find_violations(strings_and_glob).len(), 1);
    }
}
