use std::process::Command;

fn main() {
    println!("cargo:rerun-if-env-changed=POLYTOME_GIT_SHA");
    println!("cargo:rerun-if-env-changed=POLYTOME_DISABLE_UPDATER");
    println!("cargo:rerun-if-env-changed=POLYTOME_MLDSA65_PUBKEY");
    println!("cargo:rerun-if-changed=ml-dsa-65.pub");
    let sha = std::env::var("POLYTOME_GIT_SHA")
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .or_else(|| {
            Command::new("git")
                .args(["rev-parse", "--short", "HEAD"])
                .output()
                .ok()
                .filter(|o| o.status.success())
                .and_then(|o| String::from_utf8(o.stdout).ok())
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty())
        })
        .unwrap_or_default();
    println!("cargo:rustc-env=POLYTOME_GIT_SHA={sha}");

    let disable_updater = std::env::var("POLYTOME_DISABLE_UPDATER").unwrap_or_default();
    println!("cargo:rustc-env=POLYTOME_DISABLE_UPDATER={disable_updater}");

    let mldsa_pubkey = std::env::var("POLYTOME_MLDSA65_PUBKEY").unwrap_or_default();
    println!("cargo:rustc-env=POLYTOME_MLDSA65_PUBKEY={mldsa_pubkey}");

    tauri_build::try_build(
        tauri_build::Attributes::new().app_manifest(tauri_build::AppManifest::new().commands(&[
            "pt_rpc",
            "pt_stream_subscribe",
            "pt_stream_unsubscribe",
        ])),
    )
    .expect("desktop configuration");
}
