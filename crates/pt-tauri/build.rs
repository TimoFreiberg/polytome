fn main() {
    tauri_build::try_build(
        tauri_build::Attributes::new().app_manifest(tauri_build::AppManifest::new().commands(&[
            "pt_rpc",
            "pt_stream_subscribe",
            "pt_stream_unsubscribe",
        ])),
    )
    .expect("desktop configuration");
}
