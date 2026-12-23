#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

#[cfg(target_os = "macos")]
mod macos_notifications;

use pt_core::{Core, CoreOptions, StreamFrame};
use serde_json::{json, Value};
#[cfg(target_os = "macos")]
use std::sync::{OnceLock, Weak};
use std::sync::Arc;
use tauri::{
    ipc::Channel,
    menu::{Menu, MenuItem, PredefinedMenuItem, Submenu},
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

fn menu_action_for_id(id: &str) -> Option<&'static str> {
    match id {
        "openAppearance" => Some("openAppearance"),
        "newSession" => Some("newSession"),
        "projectPicker" => Some("projectPicker"),
        "closeTab" => Some("closeTab"),
        "toggleSidebar" => Some("toggleSidebar"),
        "zoomIn" => Some("zoomIn"),
        "zoomOut" => Some("zoomOut"),
        "zoomReset" => Some("zoomReset"),
        _ => None,
    }
}

fn build_app_menu<R: tauri::Runtime>(app: &tauri::AppHandle<R>) -> tauri::Result<Menu<R>> {
    // Explicit macOS application menu omitting File -> Print (Cmd+P) and Window -> Close (Cmd+W)
    // so Cmd+P stays free for Project Picker and Cmd+W closes the active tab or transcript.
    let settings = MenuItem::with_id(app, "openAppearance", "Settings…", true, Some("CmdOrCtrl+,"))?;
    let app_menu = Submenu::with_items(
        app,
        "Polytome",
        true,
        &[
            &PredefinedMenuItem::about(app, Some("About Polytome"), None)?,
            &PredefinedMenuItem::separator(app)?,
            &settings,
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
    let new_session = MenuItem::with_id(app, "newSession", "New Session", true, Some("CmdOrCtrl+N"))?;
    let open_project =
        MenuItem::with_id(app, "projectPicker", "Open Project", true, Some("CmdOrCtrl+O"))?;
    let close_tab = MenuItem::with_id(app, "closeTab", "Close Tab", true, Some("CmdOrCtrl+W"))?;
    let file_menu = Submenu::with_items(
        app,
        "File",
        true,
        &[
            &new_session,
            &open_project,
            &PredefinedMenuItem::separator(app)?,
            &close_tab,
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
    let toggle_sidebar = MenuItem::with_id(
        app,
        "toggleSidebar",
        "Toggle Sidebar",
        true,
        Some("CmdOrCtrl+B"),
    )?;
    let zoom_in = MenuItem::with_id(app, "zoomIn", "Zoom In", true, Some("CmdOrCtrl+Plus"))?;
    let zoom_out = MenuItem::with_id(app, "zoomOut", "Zoom Out", true, Some("CmdOrCtrl+-"))?;
    let zoom_reset = MenuItem::with_id(app, "zoomReset", "Reset Zoom", true, Some("CmdOrCtrl+0"))?;
    let view_menu = Submenu::with_items(
        app,
        "View",
        true,
        &[
            &toggle_sidebar,
            &PredefinedMenuItem::separator(app)?,
            &zoom_in,
            &zoom_out,
            &zoom_reset,
            &PredefinedMenuItem::separator(app)?,
            &PredefinedMenuItem::fullscreen(app, None)?,
        ],
    )?;
    let window_menu = Submenu::with_items(
        app,
        "Window",
        true,
        &[
            &PredefinedMenuItem::minimize(app, None)?,
            &PredefinedMenuItem::maximize(app, None)?,
        ],
    )?;
    Menu::with_items(
        app,
        &[&app_menu, &file_menu, &edit_menu, &view_menu, &window_menu],
    )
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

#[cfg(any(target_os = "macos", test))]
fn run_command_with_timeout(
    mut cmd: std::process::Command,
    timeout: std::time::Duration,
) -> bool {
    let Ok(mut child) = cmd
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .spawn()
    else {
        return false;
    };
    let deadline = std::time::Instant::now() + timeout;
    loop {
        match child.try_wait() {
            Ok(Some(status)) => return status.success(),
            Ok(None) => {
                let now = std::time::Instant::now();
                if now >= deadline {
                    let _ = child.kill();
                    let _ = child.wait();
                    return false;
                }
                let remaining = deadline.saturating_duration_since(now);
                std::thread::sleep(remaining.min(std::time::Duration::from_millis(15)));
            }
            Err(_) => {
                let _ = child.kill();
                let _ = child.wait();
                return false;
            }
        }
    }
}

#[cfg(target_os = "macos")]
fn apply_badge_count<R: tauri::Runtime>(
    window: &tauri::WebviewWindow<R>,
    count: usize,
) -> bool {
    let badge = if count > 0 { Some(count as i64) } else { None };
    window.set_badge_count(badge).is_ok()
}

#[cfg(target_os = "macos")]
fn focus_main_window<R: tauri::Runtime>(app: &tauri::AppHandle<R>) {
    let handle = app.clone();
    let _ = app.run_on_main_thread(move || {
        if let Some(win) = handle.get_webview_window("main") {
            let _ = win.unminimize();
            let _ = win.show();
            let _ = win.set_focus();
        }
    });
}

#[cfg(target_os = "macos")]
fn wire_macos_notification_activation(
    core_slot: Arc<OnceLock<Weak<Core>>>,
    on_focus: Arc<dyn Fn() + Send + Sync>,
) -> macos_notifications::ActivationCallback {
    Arc::new(move |session_key: String| {
        on_focus();
        if let Some(core) = core_slot.get().and_then(Weak::upgrade) {
            core.activate_notification(session_key);
        }
    })
}

fn main() {
    if let Some(code) = pt_core::maybe_run_env_probe_cli() {
        std::process::exit(code);
    }
    tauri::Builder::default()
        .menu(build_app_menu)
        .on_menu_event(|app, event| {
            if let Some(action) = menu_action_for_id(event.id().as_ref()) {
                if let Some(core) = app.try_state::<Arc<Core>>() {
                    core.trigger_menu_action(action);
                }
            }
        })
        .invoke_handler(tauri::generate_handler![
            pt_rpc,
            pt_stream_subscribe,
            pt_stream_unsubscribe
        ])
        .setup(|app| {
            let mut options = CoreOptions::default();
            #[cfg(target_os = "macos")]
            let core_slot: Arc<OnceLock<Weak<Core>>> = Arc::new(OnceLock::new());
            #[cfg(target_os = "macos")]
            {
                let handle = app.handle().clone();
                options.on_badge_count_change = Some(Arc::new(move |count: usize| {
                    if let Some(win) = handle.get_webview_window("main") {
                        apply_badge_count(&win, count)
                    } else {
                        false
                    }
                }));
                let focus_handle = app.handle().clone();
                let on_activate = wire_macos_notification_activation(
                    Arc::clone(&core_slot),
                    Arc::new(move || focus_main_window(&focus_handle)),
                );
                let notification_bridge =
                    Arc::new(macos_notifications::MacosNotificationBridge::new(on_activate));
                options.on_desktop_notification =
                    Some(Arc::new(move |req| notification_bridge.deliver(req)));
            }
            let core = Arc::new(tauri::async_runtime::block_on(Core::with_options(options))?);
            #[cfg(target_os = "macos")]
            {
                let _ = core_slot.set(Arc::downgrade(&core));
            }
            let mut rx = core.subscribe();
            app.manage(Arc::clone(&core));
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
            let mut builder = tauri::WebviewWindowBuilder::from_config(app, &win_cfg)?
                .on_navigation(move |url| is_allowed_main_navigation(url, dev_origin.as_ref()))
                .on_new_window(|_url, _features| tauri::webview::NewWindowResponse::Deny);
            #[cfg(target_os = "macos")]
            {
                builder = builder
                    .accept_first_mouse(true)
                    .traffic_light_position(tauri::LogicalPosition::new(14.0, 21.0));
            }
            let window = builder.build()?;
            #[cfg(target_os = "macos")]
            {
                let _ = apply_badge_count(&window, core.current_attention_badge_count());
                core.sync_badge_count();
            }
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

    #[cfg(unix)]
    #[test]
    fn notification_command_timeout_kills_and_reaps_stalled_child() {
        let mut stalled = std::process::Command::new("/bin/sleep");
        stalled.arg("10");
        let start = std::time::Instant::now();
        let ok = super::run_command_with_timeout(stalled, std::time::Duration::from_millis(150));
        let elapsed = start.elapsed();
        assert!(!ok, "stalled command must return false on timeout");
        assert!(
            elapsed < std::time::Duration::from_secs(2),
            "stalled command took too long to time out: {elapsed:?}"
        );

        let fast_ok = std::process::Command::new("/usr/bin/true");
        assert!(super::run_command_with_timeout(
            fast_ok,
            std::time::Duration::from_secs(2),
        ));

        let fast_err = std::process::Command::new("/usr/bin/false");
        assert!(!super::run_command_with_timeout(
            fast_err,
            std::time::Duration::from_secs(2),
        ));
    }

    #[cfg(target_os = "macos")]
    #[tokio::test]
    async fn macos_notification_delegate_activates_core_and_emits_bridge_event() {
        use super::macos_notifications::test_support::{
            default_action_identifier, dismiss_action_identifier, dispatch_delegate_response,
        };
        use std::sync::{
            atomic::{AtomicUsize, Ordering},
            Arc, OnceLock, Weak,
        };

        let tmp = std::env::temp_dir().join(format!(
            "pt-tauri-macos-notif-{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&tmp);
        std::fs::create_dir_all(&tmp).expect("create tempdir");

        let core_slot: Arc<OnceLock<Weak<pt_core::Core>>> = Arc::new(OnceLock::new());
        let focus_calls = Arc::new(AtomicUsize::new(0));
        let focus_counter = Arc::clone(&focus_calls);
        let on_activate = super::wire_macos_notification_activation(
            Arc::clone(&core_slot),
            Arc::new(move || {
                focus_counter.fetch_add(1, Ordering::SeqCst);
            }),
        );

        let delegate = super::macos_notifications::PtUserNotificationDelegate::new(
            Arc::clone(&on_activate),
        );
        let bridge = super::macos_notifications::MacosNotificationBridge::new(on_activate);

        let options = pt_core::CoreOptions {
            state_dir_override: Some(tmp.join("state")),
            polytoken_data_dir_override: Some(tmp.join("data")),
            ..Default::default()
        };
        let core = Arc::new(pt_core::Core::with_options(options).await.expect("core init"));
        let _ = core_slot.set(Arc::downgrade(&core));
        let mut rx = core.subscribe();

        let expect_bundled = std::env::var("PT_EXPECT_MACOS_BUNDLE").as_deref() == Ok("1");
        let is_bundled = super::macos_notifications::has_macos_app_bundle();
        if expect_bundled {
            assert!(
                is_bundled,
                "expected to run inside a real macOS .app bundle"
            );
            assert!(bridge.is_bundled(), "bridge should be bundled");
            assert!(
                bridge.has_delegate(),
                "bridge should register PtUserNotificationDelegate on UNUserNotificationCenter"
            );
            // In a headless/unauthorized bundled test app, native delivery must
            // cleanly fall back to `false` without panicking or hanging.
            assert!(!bridge.deliver(pt_core::DesktopNotificationRequest {
                title: "Turn completed".to_string(),
                body: "Done".to_string(),
                session_key: Some("local:session-99".to_string()),
                sound: Some("none".to_string()),
                require_interaction: false,
            }));
        } else {
            // In unbundled cargo test, native delivery must gracefully fall back to `false`
            // without throwing an ObjC NSInternalInconsistencyException.
            assert!(!is_bundled);
            assert!(!bridge.is_bundled());
            assert!(!bridge.deliver(pt_core::DesktopNotificationRequest {
                title: "Turn completed".to_string(),
                body: "Done".to_string(),
                session_key: Some("local:session-99".to_string()),
                sound: Some("none".to_string()),
                require_interaction: false,
            }));
        }

        // Dismissal routed through real ObjC delegate must invoke completion handler
        // without focusing or emitting BridgeEvent::NotificationActivated.
        assert!(dispatch_delegate_response(
            &delegate,
            is_bundled,
            dismiss_action_identifier(),
            Some("local:session-99"),
        ));
        assert_eq!(focus_calls.load(Ordering::SeqCst), 0);
        assert!(
            tokio::time::timeout(std::time::Duration::from_millis(100), rx.recv())
                .await
                .is_err(),
            "dismissal must not emit NotificationActivated"
        );

        // Whitespace userInfo routed through real ObjC delegate must invoke completion handler
        // without focusing or emitting.
        assert!(dispatch_delegate_response(
            &delegate,
            is_bundled,
            default_action_identifier(),
            Some("   "),
        ));
        assert_eq!(focus_calls.load(Ordering::SeqCst), 0);

        // Click activation routed through real ObjC delegate invokes completion handler,
        // focuses the window, and triggers Core::activate_notification -> BridgeEvent.
        assert!(dispatch_delegate_response(
            &delegate,
            is_bundled,
            default_action_identifier(),
            Some("local:session-99"),
        ));
        assert_eq!(focus_calls.load(Ordering::SeqCst), 1);

        let raw = tokio::time::timeout(std::time::Duration::from_secs(2), rx.recv())
            .await
            .expect("notification_activated event within timeout")
            .expect("event payload");
        let parsed: pt_core::BridgeEvent =
            serde_json::from_value(raw).expect("valid BridgeEvent");
        assert_eq!(
            parsed,
            pt_core::BridgeEvent::NotificationActivated {
                session_key: "local:session-99".to_string()
            }
        );

        let _ = std::fs::remove_dir_all(&tmp);
    }

    #[tokio::test]
    async fn native_menu_actions_route_through_core_as_bridge_events() {
        for expected in [
            "openAppearance",
            "newSession",
            "projectPicker",
            "closeTab",
            "toggleSidebar",
            "zoomIn",
            "zoomOut",
            "zoomReset",
        ] {
            assert_eq!(super::menu_action_for_id(expected), Some(expected));
        }
        assert_eq!(super::menu_action_for_id("unknown_item"), None);

        let tmp = std::env::temp_dir().join(format!(
            "pt-tauri-menu-action-{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&tmp);
        std::fs::create_dir_all(&tmp).expect("create tempdir");

        let options = pt_core::CoreOptions {
            state_dir_override: Some(tmp.join("state")),
            polytoken_data_dir_override: Some(tmp.join("data")),
            ..Default::default()
        };
        let core = pt_core::Core::with_options(options).await.expect("core init");
        let mut rx = core.subscribe();

        core.trigger_menu_action("openAppearance");
        let raw = tokio::time::timeout(std::time::Duration::from_secs(2), rx.recv())
            .await
            .expect("menu_action event within timeout")
            .expect("event payload");
        let parsed: pt_core::BridgeEvent =
            serde_json::from_value(raw).expect("valid BridgeEvent");
        assert_eq!(
            parsed,
            pt_core::BridgeEvent::MenuAction {
                action: "openAppearance".to_string(),
            }
        );

        let _ = std::fs::remove_dir_all(&tmp);
    }
}
