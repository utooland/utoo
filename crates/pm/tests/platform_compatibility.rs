use std::fs;
use std::io::Write;
use std::path::Path;
use std::process::Command;

use flate2::Compression;
use flate2::write::GzEncoder;
use serde_json::json;
use tempfile::tempdir;

fn build_tgz(files: &[(&str, &str, u32)]) -> Vec<u8> {
    let mut encoder = GzEncoder::new(Vec::new(), Compression::default());
    {
        let mut tar = tar::Builder::new(&mut encoder);
        for (rel_path, content, mode) in files {
            let bytes = content.as_bytes();
            let mut header = tar::Header::new_gnu();
            header.set_size(bytes.len() as u64);
            header.set_mode(*mode);
            header.set_cksum();
            tar.append_data(&mut header, format!("package/{rel_path}"), bytes)
                .unwrap();
        }
        tar.finish().unwrap();
    }
    encoder.flush().unwrap();
    encoder.finish().unwrap()
}

fn utoo_cmd(cwd: &Path, cache: &Path) -> Command {
    let mut cmd = Command::new(env!("CARGO_BIN_EXE_utoo"));
    cmd.current_dir(cwd)
        .env("UTOO_CACHE_DIR", cache)
        .env("NO_UPDATE_NOTIFIER", "1")
        .env("NO_PROXY", "127.0.0.1,localhost")
        .env("no_proxy", "127.0.0.1,localhost");
    cmd
}

#[test]
fn global_upgrade_preserves_previous_version_on_incompatible_transitive_dep() {
    let mut server = mockito::Server::new();
    let base_url = server.url();

    let tool_v1_tgz = build_tgz(&[
        (
            "package.json",
            &json!({
                "name": "tool",
                "version": "1.0.0",
                "bin": { "tool": "bin/tool.js" }
            })
            .to_string(),
            0o644,
        ),
        (
            "bin/tool.js",
            "#!/usr/bin/env node\nconsole.log('tool-1.0.0');\n",
            0o755,
        ),
    ]);
    let tool_v2_tgz = build_tgz(&[
        (
            "package.json",
            &json!({
                "name": "tool",
                "version": "2.0.0",
                "bin": { "tool": "bin/tool.js" },
                "dependencies": { "bad-native": "1.0.0" }
            })
            .to_string(),
            0o644,
        ),
        (
            "bin/tool.js",
            "#!/usr/bin/env node\nconsole.log('tool-2.0.0');\n",
            0o755,
        ),
    ]);
    let bad_native_tgz = build_tgz(&[(
        "package.json",
        &json!({
            "name": "bad-native",
            "version": "1.0.0",
            "os": ["never-matching-os"]
        })
        .to_string(),
        0o644,
    )]);

    let tool_v1_manifest = json!({
        "name": "tool",
        "version": "1.0.0",
        "bin": { "tool": "bin/tool.js" },
        "dist": { "tarball": format!("{base_url}/tool-1.0.0.tgz") }
    });
    let tool_v2_manifest = json!({
        "name": "tool",
        "version": "2.0.0",
        "bin": { "tool": "bin/tool.js" },
        "dependencies": { "bad-native": "1.0.0" },
        "dist": { "tarball": format!("{base_url}/tool-2.0.0.tgz") }
    });
    let bad_native_manifest = json!({
        "name": "bad-native",
        "version": "1.0.0",
        "os": ["never-matching-os"],
        "dist": { "tarball": format!("{base_url}/bad-native-1.0.0.tgz") }
    });

    let _m1 = server
        .mock("GET", "/tool")
        .with_status(200)
        .with_header("content-type", "application/json")
        .with_body(
            json!({
                "name": "tool",
                "dist-tags": { "latest": "2.0.0" },
                "versions": {
                    "1.0.0": tool_v1_manifest,
                    "2.0.0": tool_v2_manifest
                }
            })
            .to_string(),
        )
        .create();
    let _m2 = server
        .mock("GET", "/tool/1.0.0")
        .with_status(200)
        .with_header("content-type", "application/json")
        .with_body(tool_v1_manifest.to_string())
        .create();
    let _m3 = server
        .mock("GET", "/tool/2.0.0")
        .with_status(200)
        .with_header("content-type", "application/json")
        .with_body(tool_v2_manifest.to_string())
        .create();
    let _m4 = server
        .mock("GET", "/bad-native")
        .with_status(200)
        .with_header("content-type", "application/json")
        .with_body(
            json!({
                "name": "bad-native",
                "dist-tags": { "latest": "1.0.0" },
                "versions": { "1.0.0": bad_native_manifest }
            })
            .to_string(),
        )
        .create();
    let _m5 = server
        .mock("GET", "/bad-native/1.0.0")
        .with_status(200)
        .with_header("content-type", "application/json")
        .with_body(bad_native_manifest.to_string())
        .create();
    let _m6 = server
        .mock("GET", "/tool-1.0.0.tgz")
        .with_status(200)
        .with_body(tool_v1_tgz)
        .create();
    let _m7 = server
        .mock("GET", "/tool-2.0.0.tgz")
        .with_status(200)
        .with_body(tool_v2_tgz)
        .create();
    let _m8 = server
        .mock("GET", "/bad-native-1.0.0.tgz")
        .with_status(200)
        .with_body(bad_native_tgz)
        .create();

    let workdir = tempdir().unwrap();
    let prefix = tempdir().unwrap();
    let cache = tempdir().unwrap();

    // 1. Install compatible tool@1.0.0 globally into temporary --prefix.
    let v1_out = utoo_cmd(workdir.path(), cache.path())
        .args([
            "install",
            "-g",
            "tool@1.0.0",
            "--prefix",
            prefix.path().to_str().unwrap(),
            "--registry",
            &base_url,
            "--ignore-scripts",
        ])
        .output()
        .unwrap();
    assert!(
        v1_out.status.success(),
        "tool@1.0.0 install failed: stdout={}, stderr={}",
        String::from_utf8_lossy(&v1_out.stdout),
        String::from_utf8_lossy(&v1_out.stderr)
    );

    let bin_path = if cfg!(windows) {
        prefix.path().join("tool")
    } else {
        prefix.path().join("bin").join("tool")
    };
    assert!(
        bin_path.exists(),
        "expected global bin at {}",
        bin_path.display()
    );

    let assert_tool_v1 = || {
        // Global bins are symlinks. Windows needs Node to run the linked JS file.
        let output = if cfg!(windows) {
            Command::new("node").arg(&bin_path).output()
        } else {
            Command::new(&bin_path).output()
        }
        .unwrap();
        assert!(output.status.success(), "{output:?}");
        assert_eq!(String::from_utf8_lossy(&output.stdout).trim(), "tool-1.0.0");
    };
    assert_tool_v1();

    // 2. Attempt upgrade to tool@2.0.0 whose required dependency is incompatible.
    let v2_out = utoo_cmd(workdir.path(), cache.path())
        .args([
            "install",
            "-g",
            "tool@2.0.0",
            "--prefix",
            prefix.path().to_str().unwrap(),
            "--registry",
            &base_url,
            "--ignore-scripts",
        ])
        .output()
        .unwrap();
    assert!(
        !v2_out.status.success(),
        "tool@2.0.0 upgrade should fail with EBADPLATFORM"
    );
    let combined = format!(
        "{}{}",
        String::from_utf8_lossy(&v2_out.stdout),
        String::from_utf8_lossy(&v2_out.stderr)
    );
    assert!(combined.contains("EBADPLATFORM"), "got: {combined}");
    assert!(combined.contains("bad-native@1.0.0"), "got: {combined}");

    // 3. The previously installed tool@1.0.0 must still exist and run cleanly.
    assert_tool_v1();
}

#[test]
fn required_peer_with_optional_peer_consumer_still_rejects_incompatible_platform() {
    let mut server = mockito::Server::new();
    let base_url = server.url();

    let lib_tgz = build_tgz(&[(
        "package.json",
        &json!({
            "name": "lib",
            "version": "1.0.0",
            "peerDependencies": { "native": "*" },
            "peerDependenciesMeta": { "native": { "optional": true } }
        })
        .to_string(),
        0o644,
    )]);
    let native_tgz = build_tgz(&[(
        "package.json",
        &json!({
            "name": "native",
            "version": "1.0.0",
            "os": ["never-matching-os"]
        })
        .to_string(),
        0o644,
    )]);

    let lib_manifest = json!({
        "name": "lib",
        "version": "1.0.0",
        "peerDependencies": { "native": "*" },
        "peerDependenciesMeta": { "native": { "optional": true } },
        "dist": { "tarball": format!("{base_url}/lib-1.0.0.tgz") }
    });
    let native_manifest = json!({
        "name": "native",
        "version": "1.0.0",
        "os": ["never-matching-os"],
        "dist": { "tarball": format!("{base_url}/native-1.0.0.tgz") }
    });

    let _m1 = server
        .mock("GET", "/lib")
        .with_status(200)
        .with_header("content-type", "application/json")
        .with_body(
            json!({
                "name": "lib",
                "dist-tags": { "latest": "1.0.0" },
                "versions": { "1.0.0": lib_manifest }
            })
            .to_string(),
        )
        .create();
    let _m2 = server
        .mock("GET", "/lib/1.0.0")
        .with_status(200)
        .with_header("content-type", "application/json")
        .with_body(lib_manifest.to_string())
        .create();
    let _m3 = server
        .mock("GET", "/native")
        .with_status(200)
        .with_header("content-type", "application/json")
        .with_body(
            json!({
                "name": "native",
                "dist-tags": { "latest": "1.0.0" },
                "versions": { "1.0.0": native_manifest }
            })
            .to_string(),
        )
        .create();
    let _m4 = server
        .mock("GET", "/native/1.0.0")
        .with_status(200)
        .with_header("content-type", "application/json")
        .with_body(native_manifest.to_string())
        .create();
    let _m5 = server
        .mock("GET", "/lib-1.0.0.tgz")
        .with_status(200)
        .with_body(lib_tgz)
        .create();
    let _m6 = server
        .mock("GET", "/native-1.0.0.tgz")
        .with_status(200)
        .with_body(native_tgz)
        .create();

    let project = tempdir().unwrap();
    let cache = tempdir().unwrap();
    fs::write(
        project.path().join(".utoo.toml"),
        "[values]\nlegacy-peer-deps = \"false\"\n",
    )
    .unwrap();
    fs::write(
        project.path().join("package.json"),
        json!({
            "name": "root",
            "version": "1.0.0",
            "dependencies": { "lib": "1.0.0" },
            "peerDependencies": { "native": "*" }
        })
        .to_string(),
    )
    .unwrap();

    let output = utoo_cmd(project.path(), cache.path())
        .args(["install", "--registry", &base_url, "--ignore-scripts"])
        .output()
        .unwrap();
    assert!(
        !output.status.success(),
        "install must reject required peer with EBADPLATFORM"
    );
    let combined = format!(
        "{}{}",
        String::from_utf8_lossy(&output.stdout),
        String::from_utf8_lossy(&output.stderr)
    );
    assert!(combined.contains("EBADPLATFORM"), "got: {combined}");
    assert!(combined.contains("native@1.0.0"), "got: {combined}");
}
