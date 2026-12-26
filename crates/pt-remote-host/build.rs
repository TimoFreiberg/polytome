use std::{
    env, fs,
    io::Write,
    path::{Path, PathBuf},
};

fn collect_files(root: &Path, dir: &Path, out: &mut Vec<(String, PathBuf)>) {
    let entries = fs::read_dir(dir)
        .unwrap_or_else(|e| panic!("Failed to read {}: {e}", dir.display()));
    let mut paths: Vec<PathBuf> = entries
        .map(|e| e.expect("Failed to read dir entry").path())
        .collect();
    paths.sort();
    for path in paths {
        let meta = fs::symlink_metadata(&path)
            .unwrap_or_else(|e| panic!("Failed to stat {}: {e}", path.display()));
        if meta.file_type().is_symlink() {
            panic!(
                "Refusing to embed symlink inside ui/dist: {}",
                path.display()
            );
        }
        if meta.is_dir() {
            collect_files(root, &path, out);
        } else if meta.is_file() {
            let rel = path
                .strip_prefix(root)
                .unwrap_or_else(|e| panic!("Path {} outside root: {e}", path.display()));
            let rel_str = rel
                .components()
                .map(|c| c.as_os_str().to_string_lossy())
                .collect::<Vec<_>>()
                .join("/");
            out.push((rel_str, path));
        }
    }
}

fn generate_updater_config(manifest_dir: &Path, out_dir: &Path) {
    let tauri_conf_path = manifest_dir.join("../pt-tauri/tauri.conf.json");
    println!("cargo:rerun-if-changed={}", tauri_conf_path.display());
    println!("cargo:rerun-if-changed={}", manifest_dir.join("../pt-tauri/ml-dsa-65.pub").display());
    println!("cargo:rerun-if-env-changed=PT_REMOTE_HOST_UPDATER_PUBKEY");
    println!("cargo:rerun-if-env-changed=PT_REMOTE_HOST_MLDSA65_PUBKEY");
    println!("cargo:rerun-if-env-changed=PT_REMOTE_HOST_UPDATE_ENDPOINT");
    println!("cargo:rerun-if-env-changed=PT_REMOTE_HOST_DISABLE_UPDATER");
    println!("cargo:rerun-if-env-changed=POLYTOME_DISABLE_UPDATER");
    println!("cargo:rerun-if-env-changed=PT_REMOTE_HOST_VERSION");
    println!("cargo:rerun-if-env-changed=APP_VERSION");
    println!("cargo:rerun-if-env-changed=POLYTOME_GIT_SHA");

    let raw = fs::read_to_string(&tauri_conf_path).unwrap_or_else(|e| {
        panic!("Failed to read {}: {e}", tauri_conf_path.display());
    });
    let conf: serde_json::Value = serde_json::from_str(&raw).unwrap_or_else(|e| {
        panic!("Failed to parse {}: {e}", tauri_conf_path.display());
    });

    let pubkey = conf
        .pointer("/plugins/updater/pubkey")
        .and_then(serde_json::Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .expect("crates/pt-tauri/tauri.conf.json is missing plugins.updater.pubkey");

    let tauri_endpoint = conf
        .pointer("/plugins/updater/endpoints/0")
        .and_then(serde_json::Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .expect("crates/pt-tauri/tauri.conf.json is missing plugins.updater.endpoints[0]");

    let remote_host_endpoint = tauri_endpoint
        .strip_suffix("/latest.json")
        .map(|base| format!("{base}/remote-host-latest.json"))
        .unwrap_or_else(|| {
            panic!(
                "Expected plugins.updater.endpoints[0] to end with /latest.json, got {tauri_endpoint:?}"
            )
        });

    let dest = out_dir.join("updater_config.rs");
    let mut f = fs::File::create(&dest).unwrap();
    writeln!(f, "pub const DEFAULT_UPDATER_PUBKEY: &str = {pubkey:?};").unwrap();
    writeln!(
        f,
        "pub const DEFAULT_UPDATE_ENDPOINT: &str = {remote_host_endpoint:?};"
    )
    .unwrap();
}

fn main() {
    let manifest_dir = PathBuf::from(env::var("CARGO_MANIFEST_DIR").unwrap());
    let dist_dir = manifest_dir.join("../../ui/dist");
    println!("cargo:rerun-if-changed={}", dist_dir.display());
    println!("cargo:rerun-if-env-changed=PT_REMOTE_HOST_EMBED_DIST");

    let mut files = Vec::new();
    let disable = env::var("PT_REMOTE_HOST_EMBED_DIST")
        .ok()
        .is_some_and(|v| matches!(v.as_str(), "0" | "false" | "no"));

    if !disable {
        if let Ok(meta) = fs::symlink_metadata(&dist_dir) {
            if meta.file_type().is_symlink() {
                panic!(
                    "Refusing to embed symlinked ui/dist directory: {}",
                    dist_dir.display()
                );
            }
            if meta.is_dir() && dist_dir.join("index.html").is_file() {
                collect_files(&dist_dir, &dist_dir, &mut files);
                // Sort by flattened URL key so binary_search in assets.rs is always valid.
                files.sort_by(|a, b| a.0.cmp(&b.0));
                for (_, path) in &files {
                    println!("cargo:rerun-if-changed={}", path.display());
                }
            }
        }
    }

    let out_dir = PathBuf::from(env::var("OUT_DIR").unwrap());
    let dest = out_dir.join("embedded_dist.rs");
    let mut f = fs::File::create(&dest).unwrap();
    writeln!(f, "pub const EMBEDDED_DIST: &[(&str, &[u8])] = &[").unwrap();
    for (rel, path) in &files {
        let abs = path.canonicalize().unwrap();
        writeln!(f, "    ({rel:?}, include_bytes!({abs:?})),").unwrap();
    }
    writeln!(f, "];").unwrap();

    generate_updater_config(&manifest_dir, &out_dir);
}
