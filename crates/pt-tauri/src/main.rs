#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use pt_core::Core;
use serde_json::{json, Value};
use std::sync::Arc;
use tauri::{Emitter, Manager, State};
use tokio::sync::broadcast::error::RecvError;

#[tauri::command]
async fn pt_rpc(core: State<'_, Arc<Core>>, req: Value) -> Result<Value, String> {
    Ok(core.rpc(req).await)
}

fn main() {
    tauri::Builder::default()
        .invoke_handler(tauri::generate_handler![pt_rpc])
        .setup(|app| {
            let core = Arc::new(tauri::async_runtime::block_on(Core::new())?);
            let mut rx = core.subscribe();
            app.manage(core);
            let window = app.get_webview_window("main").expect("main webview");
            tauri::async_runtime::spawn(async move {
                loop {
                    let event = match rx.recv().await {
                        Ok(v) => v,
                        Err(RecvError::Lagged(_)) => json!({"type":"bridge_lagged"}),
                        Err(RecvError::Closed) => break,
                    };
                    if window.emit("pt_event", event).is_err() {
                        break;
                    }
                }
            });
            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("desktop runtime failed");
}
