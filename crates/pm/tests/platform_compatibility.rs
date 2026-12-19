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

fn serve_package(
    server: &mut mockito::Server,
    name: &str,
    incompatible: bool,
) -> [mockito::Mock; 3] {
    let mut pkg = json!({"name": name, "version": "1.0.0"});
    if incompatible {
        pkg["os"] = json!(["never-matching-os"]);
    }
    let tarball = build_tgz(&[("package.json", &pkg.to_string(), 0o644)]);
    pkg["dist"] = json!({"tarball": format!("{}/{name}.tgz", server.url())});
    [
        server
            .mock("GET", format!("/{name}").as_str())
            .with_body(
                json!({
                    "name": name, "dist-tags": {"latest":"1.0.0"}, "versions":{"1.0.0":pkg}
                })
                .to_string(),
            )
            .create(),
        server
            .mock("GET", format!("/{name}/1.0.0").as_str())
            .with_body(pkg.to_string())
            .create(),
        server
            .mock("GET", format!("/{name}.tgz").as_str())
            .with_body(tarball)
            .create(),
    ]
}

fn write_workspace(root: &Path, mut project: serde_json::Value, mut member: serde_json::Value) {
    let app = root.join("packages/app");
    fs::create_dir_all(&app).unwrap();
    project["name"] = json!("root");
    project["version"] = json!("1.0.0");
    project["workspaces"] = json!(["packages/*"]);
    member["name"] = json!("app");
    member["version"] = json!("1.0.0");
    fs::write(root.join("package.json"), project.to_string()).unwrap();
    fs::write(app.join("package.json"), member.to_string()).unwrap();
    fs::write(
        root.join(".utoo.toml"),
        "[values]\nlegacy-peer-deps = \"false\"\n",
    )
    .unwrap();
}

#[test]
fn workspace_dev_dependency_keeps_non_dev_install_paths() {
    let mut server = mockito::Server::new();
    let _peer = serve_package(&mut server, "shared-peer", false);
    let _optional = serve_package(&mut server, "shared-optional", false);
    let project = tempdir().unwrap();
    let cache = tempdir().unwrap();
    let root = project.path();
    write_workspace(
        root,
        json!({
            "peerDependencies": {"shared-peer": "1.0.0"},
            "optionalDependencies": {"shared-optional": "1.0.0"}
        }),
        json!({
            "devDependencies": {"shared-peer": "1.0.0", "shared-optional": "1.0.0"}
        }),
    );
    let output = utoo_cmd(root, cache.path())
        .args([
            "install",
            "--registry",
            &server.url(),
            "--omit=dev",
            "--ignore-scripts",
        ])
        .output()
        .unwrap();
    assert!(output.status.success(), "{output:?}");
    let lock: serde_json::Value =
        serde_json::from_slice(&fs::read(root.join("package-lock.json")).unwrap()).unwrap();
    for name in ["shared-peer", "shared-optional"] {
        let path = format!("node_modules/{name}");
        assert!(
            root.join(&path).join("package.json").is_file(),
            "missing {name}: {lock}"
        );
        let entry = &lock["packages"][path];
        assert!(entry["dev"].is_null() && entry["peer"].is_null() && entry["optional"].is_null());
        assert_eq!(entry["devOptional"] == true, name == "shared-optional");
    }
}

#[test]
fn dev_optional_platform_check_respects_active_install_paths() {
    let mut server = mockito::Server::new();
    let _native = serve_package(&mut server, "native", true);
    let project = tempdir().unwrap();
    let cache = tempdir().unwrap();
    let root = project.path();
    write_workspace(
        root,
        json!({"optionalDependencies": {"native":"1.0.0"}}),
        json!({"devDependencies": {"native":"1.0.0"}}),
    );
    let install = |flags: &[&str]| {
        utoo_cmd(root, cache.path())
            .args(["install", "--registry", &server.url(), "--ignore-scripts"])
            .args(flags)
            .output()
            .unwrap()
    };
    let skipped = install(&["--omit=dev"]);
    assert!(skipped.status.success(), "{skipped:?}");
    assert!(!root.join("node_modules/native").exists());
    let lock: serde_json::Value =
        serde_json::from_slice(&fs::read(root.join("package-lock.json")).unwrap()).unwrap();
    assert_eq!(lock["packages"]["node_modules/native"]["devOptional"], true);
    for flags in [&[][..], &["--omit=optional"][..]] {
        let output = install(flags);
        assert!(!output.status.success(), "{output:?}");
        let error = String::from_utf8_lossy(&output.stderr);
        assert!(
            error.contains("EBADPLATFORM") && error.contains("native@1.0.0"),
            "{error}"
        );
    }
}

#[test]
fn optional_overrides_dependencies_in_root_and_member_manifests() {
    let mut server = mockito::Server::new();
    let _native = serve_package(&mut server, "native", true);
    let project = tempdir().unwrap();
    let cache = tempdir().unwrap();
    let root = project.path();
    let both =
        json!({"dependencies":{"native":"1.0.0"}, "optionalDependencies":{"native":"1.0.0"}});
    write_workspace(root, both.clone(), both.clone());
    let output = utoo_cmd(root, cache.path())
        .args(["install", "--registry", &server.url(), "--ignore-scripts"])
        .output()
        .unwrap();
    assert!(output.status.success(), "{output:?}");
    assert!(!root.join("node_modules/native").exists());
    let lock: serde_json::Value =
        serde_json::from_slice(&fs::read(root.join("package-lock.json")).unwrap()).unwrap();
    for path in ["", "packages/app"] {
        let importer = &lock["packages"][path];
        assert_eq!(importer["optionalDependencies"]["native"], "1.0.0");
        assert!(importer["dependencies"]["native"].is_null());
    }

    // A separate required path must still reject the incompatible package.
    write_workspace(root, json!({"dependencies":{"native":"1.0.0"}}), both);
    let required = utoo_cmd(root, cache.path())
        .args(["install", "--registry", &server.url(), "--ignore-scripts"])
        .output()
        .unwrap();
    assert!(!required.status.success(), "{required:?}");
    assert!(
        String::from_utf8_lossy(&required.stderr).contains("EBADPLATFORM"),
        "{required:?}"
    );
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
