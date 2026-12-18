#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use pt_core::{Core, StreamFrame};
use serde_json::{json, Value};
use std::sync::Arc;
use tauri::{
    ipc::Channel,
    menu::{Menu, PredefinedMenuItem, Submenu},
    Emitter, Manager, State,
};
use tokio::sync::broadcast::error::RecvError;

#[tauri::command]
async fn pt_rpc(core: State<'_, Arc<Core>>, req: Value) -> Result<Value, String> {
    Ok(core.rpc(req).await)
}

#[tauri::command]
async fn pt_stream_subscribe(
    core: State<'_, Arc<Core>>,
    stream: String,
    on_frame: Channel<StreamFrame>,
) -> Result<u64, String> {
    let mut sub = core.streams().subscribe(stream);
    let sub_id = sub.id();
    tauri::async_runtime::spawn(async move {
        while let Some(frame) = sub.recv().await {
            if on_frame.send(frame).is_err() {
                break;
            }
        }
    });
    Ok(sub_id)
}

#[tauri::command]
async fn pt_stream_unsubscribe(
    core: State<'_, Arc<Core>>,
    subscription_id: u64,
) -> Result<(), String> {
    core.streams().unsubscribe(subscription_id);
    Ok(())
}

fn build_app_menu<R: tauri::Runtime>(app: &tauri::AppHandle<R>) -> tauri::Result<Menu<R>> {
    // Explicit macOS application menu omitting File -> Print (Cmd+P) so Cmd+P stays free for Project Picker.
    let app_menu = Submenu::with_items(
        app,
        "Polytoken",
        true,
        &[
            &PredefinedMenuItem::about(app, Some("About Polytoken GUI"), None)?,
            &PredefinedMenuItem::separator(app)?,
            &PredefinedMenuItem::services(app, None)?,
            &PredefinedMenuItem::separator(app)?,
            &PredefinedMenuItem::hide(app, None)?,
            &PredefinedMenuItem::hide_others(app, None)?,
            &PredefinedMenuItem::show_all(app, None)?,
            &PredefinedMenuItem::separator(app)?,
            &PredefinedMenuItem::quit(app, None)?,
        ],
    )?;
    let edit_menu = Submenu::with_items(
        app,
        "Edit",
        true,
        &[
            &PredefinedMenuItem::undo(app, None)?,
            &PredefinedMenuItem::redo(app, None)?,
            &PredefinedMenuItem::separator(app)?,
            &PredefinedMenuItem::cut(app, None)?,
            &PredefinedMenuItem::copy(app, None)?,
            &PredefinedMenuItem::paste(app, None)?,
            &PredefinedMenuItem::select_all(app, None)?,
        ],
    )?;
    let window_menu = Submenu::with_items(
        app,
        "Window",
        true,
        &[
            &PredefinedMenuItem::minimize(app, None)?,
            &PredefinedMenuItem::maximize(app, None)?,
            &PredefinedMenuItem::separator(app)?,
            &PredefinedMenuItem::close_window(app, None)?,
        ],
    )?;
    Menu::with_items(app, &[&app_menu, &edit_menu, &window_menu])
}

fn is_allowed_main_navigation(url: &tauri::Url, dev_origin: Option<&tauri::Url>) -> bool {
    let is_packaged = match url.scheme() {
        "tauri" => url.host_str() == Some("localhost") && url.port().is_none(),
        "http" | "https" => url.host_str() == Some("tauri.localhost") && url.port().is_none(),
        _ => false,
    };
    if is_packaged {
        return true;
    }
    if let Some(dev) = dev_origin {
        return dev.host_str().is_some()
            && url.scheme() == dev.scheme()
            && url.host_str() == dev.host_str()
            && url.port_or_known_default() == dev.port_or_known_default();
    }
    false
}

fn main() {
    tauri::Builder::default()
        .menu(build_app_menu)
        .invoke_handler(tauri::generate_handler![
            pt_rpc,
            pt_stream_subscribe,
            pt_stream_unsubscribe
        ])
        .setup(|app| {
            let core = Arc::new(tauri::async_runtime::block_on(Core::new())?);
            let mut rx = core.subscribe();
            app.manage(core);
            let win_cfg = app
                .config()
                .app
                .windows
                .iter()
                .find(|w| w.label == "main")
                .cloned()
                .expect("main window config");
            let dev_origin = cfg!(debug_assertions)
                .then(|| app.config().build.dev_url.clone())
                .flatten();
            let window = tauri::WebviewWindowBuilder::from_config(app, &win_cfg)?
                .on_navigation(move |url| is_allowed_main_navigation(url, dev_origin.as_ref()))
                .on_new_window(|_url, _features| tauri::webview::NewWindowResponse::Deny)
                .build()?;
            tauri::async_runtime::spawn(async move {
                loop {
                    let event = match rx.recv().await {
                        Ok(v) => v,
                        Err(RecvError::Lagged(_)) => {
                            serde_json::to_value(pt_core::BridgeEvent::BridgeLagged)
                                .unwrap_or_else(|_| json!({"type":"bridge_lagged"}))
                        }
                        Err(RecvError::Closed) => break,
                    };
                    if window.emit("pt_event", event).is_err() {
                        break;
                    }
                }
            });
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("desktop runtime build failed")
        .run(|app_handle, event| {
            if let tauri::RunEvent::Exit = event {
                if let Some(core) = app_handle.try_state::<Arc<Core>>() {
                    core.close_all_terminals();
                }
            }
        });
}

#[cfg(test)]
mod tests {
    use serde_json::Value;

    #[test]
    fn stream_commands_are_registered_in_acl_and_capability() {
        let config: Value =
            serde_json::from_str(include_str!("../tauri.conf.json")).expect("valid tauri.conf.json");
        let capabilities = config["app"]["security"]["capabilities"]
            .as_array()
            .expect("app.security.capabilities array");
        let main_local = capabilities
            .iter()
            .find(|cap| cap["identifier"].as_str() == Some("main-local"))
            .expect("main-local capability");
        let granted: Vec<&str> = main_local["permissions"]
            .as_array()
            .expect("main-local permissions array")
            .iter()
            .filter_map(Value::as_str)
            .collect();

        let acl_manifests: Value =
            serde_json::from_str(include_str!(concat!(env!("OUT_DIR"), "/acl-manifests.json")))
                .expect("valid generated acl-manifests.json");
        let app_permissions = acl_manifests["__app-acl__"]["permissions"]
            .as_object()
            .expect("__app-acl__.permissions object");

        for (perm, cmd) in [
            ("allow-pt-rpc", "pt_rpc"),
            ("allow-pt-stream-subscribe", "pt_stream_subscribe"),
            ("allow-pt-stream-unsubscribe", "pt_stream_unsubscribe"),
        ] {
            assert!(
                granted.contains(&perm),
                "main-local capability missing permission {perm}; got {granted:?}"
            );
            let entry = app_permissions
                .get(perm)
                .unwrap_or_else(|| panic!("generated ACL manifest missing permission {perm}"));
            let allowed_cmds: Vec<&str> = entry["commands"]["allow"]
                .as_array()
                .expect("permission commands.allow array")
                .iter()
                .filter_map(Value::as_str)
                .collect();
            assert!(
                allowed_cmds.contains(&cmd),
                "generated ACL permission {perm} does not allow command {cmd}; got {allowed_cmds:?}"
            );
        }
    }

    #[test]
    fn main_webview_navigation_guard_allows_only_app_origins() {
        let dev_localhost = tauri::Url::parse("http://localhost:5187").expect("valid dev url");
        let dev_loopback = tauri::Url::parse("http://127.0.0.1:5187").expect("valid dev url");

        for allowed in [
            "tauri://localhost/",
            "tauri://localhost/index.html",
            "http://tauri.localhost/",
            "https://tauri.localhost/",
        ] {
            let url = tauri::Url::parse(allowed).expect("valid url");
            assert!(
                super::is_allowed_main_navigation(&url, None),
                "should allow packaged origin {allowed}"
            );
            assert!(
                super::is_allowed_main_navigation(&url, Some(&dev_localhost)),
                "should allow packaged origin {allowed} with dev origin"
            );
        }

        // Configured dev origin matches exact scheme + host + port only.
        for (allowed, dev) in [
            ("http://localhost:5187/", &dev_localhost),
            ("http://localhost:5187/index.html", &dev_localhost),
            ("http://127.0.0.1:5187/", &dev_loopback),
        ] {
            let url = tauri::Url::parse(allowed).expect("valid url");
            assert!(
                super::is_allowed_main_navigation(&url, Some(dev)),
                "should allow configured dev origin {allowed}"
            );
            assert!(
                !super::is_allowed_main_navigation(&url, None),
                "should deny dev origin {allowed} when no dev origin is configured"
            );
        }

        for denied in [
            "tauri://evil",
            "tauri://evil/index.html",
            "http://localhost:9999/",
            "http://127.0.0.1:8080/",
            "http://127.0.0.1:5187/",
            "https://localhost:5187/",
            "http://tauri.localhost:9999/",
            "https://example.com/",
            "http://evil.example.com/",
            "file:///etc/passwd",
            "javascript:alert(1)",
            "data:text/html,<script>alert(1)</script>",
            "https://localhost/",
        ] {
            let url = tauri::Url::parse(denied).expect("valid url");
            assert!(
                !super::is_allowed_main_navigation(&url, Some(&dev_localhost)),
                "should deny {denied} with dev_localhost"
            );
            assert!(
                !super::is_allowed_main_navigation(&url, None),
                "should deny {denied} with no dev origin"
            );
        }

        let config: Value =
            serde_json::from_str(include_str!("../tauri.conf.json")).expect("valid tauri.conf.json");
        assert_eq!(config["app"]["windows"][0]["create"], Value::Bool(false));
    }
}
