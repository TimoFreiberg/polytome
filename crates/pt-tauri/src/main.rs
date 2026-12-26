#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

#[cfg(target_os = "macos")]
mod macos_notifications;
mod mldsa;
mod updater;

use pt_core::{
    Core, CoreOptions, QuitFallbackChoice, QuitFallbackOutcome, QuitProbeStart, StreamFrame,
};
use serde_json::{json, Value};
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, OnceLock, Weak};
use tauri::{
    ipc::Channel,
    menu::{Menu, MenuItem, MenuItemKind, PredefinedMenuItem, Submenu},
    Emitter, Manager, State,
};
use tokio::sync::broadcast::error::RecvError;

const MIN_WINDOW_WIDTH: u32 = 760;
const MIN_WINDOW_HEIGHT: u32 = 520;
const WINDOW_STATE_FILE: &str = "window-state.json";

#[derive(Debug, Clone, PartialEq, Eq)]
struct WindowGeometry {
    x: i32,
    y: i32,
    width: u32,
    height: u32,
    maximized: bool,
    fullscreen: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct MonitorRect {
    x: i32,
    y: i32,
    width: u32,
    height: u32,
}

fn intersection_area(geom: &WindowGeometry, mon: MonitorRect) -> i64 {
    let gx1 = i64::from(geom.x);
    let gy1 = i64::from(geom.y);
    let gx2 = gx1 + i64::from(geom.width);
    let gy2 = gy1 + i64::from(geom.height);
    let mx1 = i64::from(mon.x);
    let my1 = i64::from(mon.y);
    let mx2 = mx1 + i64::from(mon.width);
    let my2 = my1 + i64::from(mon.height);
    let iw = (gx2.min(mx2) - gx1.max(mx1)).max(0);
    let ih = (gy2.min(my2) - gy1.max(my1)).max(0);
    iw.saturating_mul(ih)
}

fn clamp_window_geometry(
    geom: &WindowGeometry,
    monitors: &[MonitorRect],
    min_width: u32,
    min_height: u32,
) -> WindowGeometry {
    if monitors.is_empty() {
        return WindowGeometry {
            x: geom.x,
            y: geom.y,
            width: geom.width.max(min_width),
            height: geom.height.max(min_height),
            maximized: geom.maximized,
            fullscreen: geom.fullscreen,
        };
    }

    let target = monitors
        .iter()
        .copied()
        .max_by_key(|m| intersection_area(geom, *m))
        .filter(|m| intersection_area(geom, *m) > 0)
        .unwrap_or(monitors[0]);

    let max_w = target.width.max(1);
    let max_h = target.height.max(1);
    let min_w = min_width.min(max_w);
    let min_h = min_height.min(max_h);
    let width = geom.width.clamp(min_w, max_w);
    let height = geom.height.clamp(min_h, max_h);
    let max_x = target.x.saturating_add((max_w.saturating_sub(width)) as i32);
    let max_y = target.y.saturating_add((max_h.saturating_sub(height)) as i32);
    let x = geom.x.clamp(target.x, max_x);
    let y = geom.y.clamp(target.y, max_y);

    WindowGeometry {
        x,
        y,
        width,
        height,
        maximized: geom.maximized,
        fullscreen: geom.fullscreen,
    }
}

fn load_window_geometry(path: &Path) -> Option<WindowGeometry> {
    let raw = std::fs::read_to_string(path).ok()?;
    let val: Value = serde_json::from_str(&raw).ok()?;
    let x = i32::try_from(val.get("x")?.as_i64()?).ok()?;
    let y = i32::try_from(val.get("y")?.as_i64()?).ok()?;
    let width = u32::try_from(val.get("width")?.as_u64()?).ok()?;
    let height = u32::try_from(val.get("height")?.as_u64()?).ok()?;
    if width == 0 || height == 0 {
        return None;
    }
    let maximized = val.get("maximized").and_then(Value::as_bool).unwrap_or(false);
    let fullscreen = val.get("fullscreen").and_then(Value::as_bool).unwrap_or(false);
    Some(WindowGeometry {
        x,
        y,
        width,
        height,
        maximized,
        fullscreen,
    })
}

fn save_window_geometry(path: &Path, geom: &WindowGeometry) {
    if let Some(parent) = path.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    let payload = json!({
        "x": geom.x,
        "y": geom.y,
        "width": geom.width,
        "height": geom.height,
        "maximized": geom.maximized,
        "fullscreen": geom.fullscreen,
    });
    if let Ok(text) = serde_json::to_string_pretty(&payload) {
        let tmp = path.with_extension("json.tmp");
        if std::fs::write(&tmp, &text).is_ok() {
            if std::fs::rename(&tmp, path).is_err() {
                let _ = std::fs::remove_file(&tmp);
                let _ = std::fs::write(path, text);
            }
        }
    }
}

fn capture_window_geometry<R: tauri::Runtime>(
    window: &tauri::WebviewWindow<R>,
    previous: Option<&WindowGeometry>,
) -> Option<WindowGeometry> {
    if window.is_minimized().unwrap_or(false) {
        return previous.cloned();
    }
    let fullscreen = window.is_fullscreen().unwrap_or(false);
    let maximized = window.is_maximized().unwrap_or(false);
    if fullscreen || maximized {
        if let Some(prev) = previous {
            return Some(WindowGeometry {
                maximized,
                fullscreen,
                ..prev.clone()
            });
        }
    }
    let pos = window.outer_position().ok()?;
    let size = window.inner_size().ok()?;
    if size.width == 0 || size.height == 0 {
        return previous.cloned();
    }
    Some(WindowGeometry {
        x: pos.x,
        y: pos.y,
        width: size.width,
        height: size.height,
        maximized,
        fullscreen,
    })
}

fn restore_window_geometry<R: tauri::Runtime>(
    window: &tauri::WebviewWindow<R>,
    saved: &WindowGeometry,
) -> WindowGeometry {
    let mut monitors = Vec::new();
    if let Ok(Some(primary)) = window.primary_monitor() {
        let p = primary.position();
        let s = primary.size();
        monitors.push(MonitorRect {
            x: p.x,
            y: p.y,
            width: s.width,
            height: s.height,
        });
    }
    if let Ok(available) = window.available_monitors() {
        for m in available {
            let p = m.position();
            let s = m.size();
            let rect = MonitorRect {
                x: p.x,
                y: p.y,
                width: s.width,
                height: s.height,
            };
            if !monitors.contains(&rect) {
                monitors.push(rect);
            }
        }
    }
    let clamped = clamp_window_geometry(saved, &monitors, MIN_WINDOW_WIDTH, MIN_WINDOW_HEIGHT);
    let _ = window.set_size(tauri::Size::Physical(tauri::PhysicalSize::new(
        clamped.width,
        clamped.height,
    )));
    let _ = window.set_position(tauri::Position::Physical(tauri::PhysicalPosition::new(
        clamped.x,
        clamped.y,
    )));
    if clamped.fullscreen {
        let _ = window.set_fullscreen(true);
    } else if clamped.maximized {
        let _ = window.maximize();
    }
    clamped
}

struct WindowStateStore {
    path: Option<PathBuf>,
    last_geometry: Mutex<Option<WindowGeometry>>,
}

impl WindowStateStore {
    fn new(path: Option<PathBuf>, initial: Option<WindowGeometry>) -> Self {
        Self {
            path,
            last_geometry: Mutex::new(initial),
        }
    }

    fn update_from_window<R: tauri::Runtime>(&self, window: &tauri::WebviewWindow<R>) {
        if let Ok(mut guard) = self.last_geometry.lock() {
            if let Some(next) = capture_window_geometry(window, guard.as_ref()) {
                *guard = Some(next);
            }
        }
    }

    fn persist(&self) {
        let Some(path) = self.path.as_deref() else {
            return;
        };
        if let Ok(guard) = self.last_geometry.lock() {
            if let Some(geom) = guard.as_ref() {
                save_window_geometry(path, geom);
            }
        }
    }
}

struct CustomMenuItemSpec {
    id: &'static str,
    label: &'static str,
    accelerator: Option<&'static str>,
}

// Custom menu items start with accelerator: None and are synced dynamically
// from keys.ts via the sync_menu_accelerators RPC (and cleared while recording
// a shortcut in Settings -> Shortcuts so AppKit never hijacks key capture).
const CUSTOM_MENU_ITEMS: &[CustomMenuItemSpec] = &[
    CustomMenuItemSpec {
        id: "checkForUpdates",
        label: "Check for Updates…",
        accelerator: None,
    },
    CustomMenuItemSpec {
        id: "openAppearance",
        label: "Settings…",
        accelerator: None,
    },
    CustomMenuItemSpec {
        id: "newSession",
        label: "New Session",
        accelerator: None,
    },
    CustomMenuItemSpec {
        id: "newTab",
        label: "New Tab",
        accelerator: None,
    },
    CustomMenuItemSpec {
        id: "projectPicker",
        label: "Open Project",
        accelerator: None,
    },
    CustomMenuItemSpec {
        id: "closeTab",
        label: "Close Tab",
        accelerator: None,
    },
    CustomMenuItemSpec {
        id: "find",
        label: "Find",
        accelerator: None,
    },
    CustomMenuItemSpec {
        id: "search",
        label: "Command Palette",
        accelerator: None,
    },
    CustomMenuItemSpec {
        id: "toggleSidebar",
        label: "Toggle Sidebar",
        accelerator: None,
    },
    CustomMenuItemSpec {
        id: "toggleDrawer",
        label: "Toggle Right Sidebar",
        accelerator: None,
    },
    CustomMenuItemSpec {
        id: "toggleTerminal",
        label: "Toggle Terminal",
        accelerator: None,
    },
    CustomMenuItemSpec {
        id: "back",
        label: "Back",
        accelerator: None,
    },
    CustomMenuItemSpec {
        id: "forward",
        label: "Forward",
        accelerator: None,
    },
    CustomMenuItemSpec {
        id: "zoomIn",
        label: "Zoom In",
        accelerator: None,
    },
    CustomMenuItemSpec {
        id: "zoomOut",
        label: "Zoom Out",
        accelerator: None,
    },
    CustomMenuItemSpec {
        id: "zoomReset",
        label: "Reset Zoom",
        accelerator: None,
    },
    CustomMenuItemSpec {
        id: "shortcuts",
        label: "Keyboard Shortcuts",
        accelerator: None,
    },
];

fn format_tauri_accelerator(chord: &str) -> Option<String> {
    let trimmed = chord.trim();
    if trimmed.is_empty() {
        return None;
    }
    let parts: Vec<&str> = trimmed.split('+').map(str::trim).collect();
    if parts.len() < 2 {
        return None;
    }
    let raw_code = *parts.last()?;
    if raw_code.is_empty() {
        return None;
    }

    let mut mods: Vec<&'static str> = Vec::with_capacity(parts.len() - 1);
    for &part in &parts[..parts.len() - 1] {
        let mapped = match part {
            "Meta" => "Super",
            "Ctrl" => "Control",
            "Alt" => "Alt",
            "Shift" => "Shift",
            _ => return None,
        };
        if mods.contains(&mapped) {
            return None;
        }
        mods.push(mapped);
    }

    let has_primary = mods.iter().any(|m| *m == "Super" || *m == "Control" || *m == "Alt");
    if !has_primary {
        return None;
    }

    let key = if let Some(ch) = raw_code.strip_prefix("Key") {
        if ch.len() == 1 && ch.bytes().all(|b| b.is_ascii_uppercase()) {
            ch
        } else {
            return None;
        }
    } else if let Some(d) = raw_code.strip_prefix("Digit") {
        if d.len() == 1 && d.bytes().all(|b| b.is_ascii_digit()) {
            d
        } else {
            return None;
        }
    } else {
        match raw_code {
            "BracketLeft" => "BracketLeft",
            "BracketRight" => "BracketRight",
            "Backslash" => "Backslash",
            "Backquote" => "Backquote",
            "Comma" => "Comma",
            "Period" => "Period",
            "Slash" => "Slash",
            "Semicolon" => "Semicolon",
            "Quote" => "Quote",
            "Minus" => "Minus",
            "Equal" => "Equal",
            "Tab" => "Tab",
            "Enter" => "Enter",
            "Escape" => "Escape",
            "Space" => "Space",
            "Backspace" => "Backspace",
            "Delete" => "Delete",
            "Home" => "Home",
            "End" => "End",
            "PageUp" => "PageUp",
            "PageDown" => "PageDown",
            "ArrowUp" => "ArrowUp",
            "ArrowDown" => "ArrowDown",
            "ArrowLeft" => "ArrowLeft",
            "ArrowRight" => "ArrowRight",
            "NumpadAdd" => "NumpadAdd",
            "NumpadSubtract" => "NumpadSubtract",
            "NumpadMultiply" => "NumpadMultiply",
            "NumpadDivide" => "NumpadDivide",
            "NumpadDecimal" => "NumpadDecimal",
            "NumpadEnter" => "NumpadEnter",
            "NumpadEqual" => "NumpadEqual",
            _ if raw_code.starts_with('F')
                && raw_code[1..]
                    .parse::<u8>()
                    .is_ok_and(|n| (1..=24).contains(&n)) =>
            {
                raw_code
            }
            _ => return None,
        }
    };

    let mut out = mods.join("+");
    out.push('+');
    out.push_str(key);
    Some(out)
}

#[cfg(target_os = "macos")]
fn find_menu_item_in_submenu<R: tauri::Runtime>(
    submenu: &Submenu<R>,
    id: &str,
) -> Option<MenuItem<R>> {
    let items = submenu.items().ok()?;
    for item in items {
        match item {
            MenuItemKind::MenuItem(mi) if mi.id().as_ref() == id => return Some(mi),
            MenuItemKind::Submenu(sub) => {
                if let Some(found) = find_menu_item_in_submenu(&sub, id) {
                    return Some(found);
                }
            }
            _ => {}
        }
    }
    None
}

#[cfg(target_os = "macos")]
fn find_menu_item<R: tauri::Runtime>(menu: &Menu<R>, id: &str) -> Option<MenuItem<R>> {
    let items = menu.items().ok()?;
    for item in items {
        match item {
            MenuItemKind::MenuItem(mi) if mi.id().as_ref() == id => return Some(mi),
            MenuItemKind::Submenu(sub) => {
                if let Some(found) = find_menu_item_in_submenu(&sub, id) {
                    return Some(found);
                }
            }
            _ => {}
        }
    }
    None
}

struct MenuAcceleratorSyncGate {
    last_applied: Mutex<(u64, u64)>,
}

impl MenuAcceleratorSyncGate {
    fn new() -> Self {
        Self {
            last_applied: Mutex::new((0, 0)),
        }
    }

    fn try_claim(&self, epoch: u64, generation: u64) -> bool {
        let mut current = self
            .last_applied
            .lock()
            .unwrap_or_else(|err| err.into_inner());
        let incoming = (epoch, generation);
        if incoming < *current {
            return false;
        }
        *current = incoming;
        true
    }
}

fn should_sync_native_menu_accelerators_for_os(target_os: &str) -> bool {
    target_os == "macos"
}

fn apply_menu_accelerator_snapshot(
    gate: &MenuAcceleratorSyncGate,
    target_os: &str,
    epoch: u64,
    generation: u64,
    apply: impl FnOnce(),
) -> bool {
    if !should_sync_native_menu_accelerators_for_os(target_os) {
        return false;
    }
    if !gate.try_claim(epoch, generation) {
        return false;
    }
    apply();
    true
}

#[cfg(target_os = "macos")]
fn sync_menu_accelerators_on_menu<R: tauri::Runtime>(
    menu: &Menu<R>,
    accelerators: &BTreeMap<String, String>,
) {
    for spec in CUSTOM_MENU_ITEMS {
        if let Some(item) = find_menu_item(menu, spec.id) {
            let formatted = accelerators
                .get(spec.id)
                .and_then(|chord| format_tauri_accelerator(chord));
            let _ = item.set_accelerator(formatted.as_deref());
        }
    }
}

fn custom_menu_item<R: tauri::Runtime>(
    app: &tauri::AppHandle<R>,
    id: &str,
) -> tauri::Result<MenuItem<R>> {
    let spec = CUSTOM_MENU_ITEMS
        .iter()
        .find(|item| item.id == id)
        .expect("known custom menu item id");
    MenuItem::with_id(app, spec.id, spec.label, true, spec.accelerator)
}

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
    CUSTOM_MENU_ITEMS
        .iter()
        .find(|item| item.id == id)
        .map(|item| item.id)
}

fn build_app_menu<R: tauri::Runtime>(app: &tauri::AppHandle<R>) -> tauri::Result<Menu<R>> {
    // Explicit macOS application menu omitting File -> Print (Cmd+P) and Window -> Close (Cmd+W)
    // so Cmd+P stays free for Project Picker and Cmd+W closes the active tab or transcript.
    // Custom items start without hardcoded accelerators and sync live bindings from keys.ts.
    let check_for_updates = custom_menu_item(app, "checkForUpdates")?;
    let settings = custom_menu_item(app, "openAppearance")?;
    let app_menu = Submenu::with_items(
        app,
        "Polytome",
        true,
        &[
            &PredefinedMenuItem::about(app, Some("About Polytome"), None)?,
            &check_for_updates,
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
    let new_session = custom_menu_item(app, "newSession")?;
    let new_tab = custom_menu_item(app, "newTab")?;
    let open_project = custom_menu_item(app, "projectPicker")?;
    let close_tab = custom_menu_item(app, "closeTab")?;
    let file_menu = Submenu::with_items(
        app,
        "File",
        true,
        &[
            &new_session,
            &new_tab,
            &open_project,
            &PredefinedMenuItem::separator(app)?,
            &close_tab,
        ],
    )?;
    let find_item = custom_menu_item(app, "find")?;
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
            &PredefinedMenuItem::separator(app)?,
            &find_item,
        ],
    )?;
    let command_palette = custom_menu_item(app, "search")?;
    let toggle_sidebar = custom_menu_item(app, "toggleSidebar")?;
    let toggle_drawer = custom_menu_item(app, "toggleDrawer")?;
    let toggle_terminal = custom_menu_item(app, "toggleTerminal")?;
    let back_item = custom_menu_item(app, "back")?;
    let forward_item = custom_menu_item(app, "forward")?;
    let zoom_in = custom_menu_item(app, "zoomIn")?;
    let zoom_out = custom_menu_item(app, "zoomOut")?;
    let zoom_reset = custom_menu_item(app, "zoomReset")?;
    let view_menu = Submenu::with_items(
        app,
        "View",
        true,
        &[
            &command_palette,
            &PredefinedMenuItem::separator(app)?,
            &toggle_sidebar,
            &toggle_drawer,
            &toggle_terminal,
            &PredefinedMenuItem::separator(app)?,
            &back_item,
            &forward_item,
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
    let shortcuts_item = custom_menu_item(app, "shortcuts")?;
    let help_menu = Submenu::with_items(app, "Help", true, &[&shortcuts_item])?;
    Menu::with_items(
        app,
        &[
            &app_menu,
            &file_menu,
            &edit_menu,
            &view_menu,
            &window_menu,
            &help_menu,
        ],
    )
}

// wry's `.on_navigation` policy fires for both main-frame and subframe/iframe
// navigations on WKWebView, so the bound loopback sandbox origin must be
// permitted alongside the app origin for `<agent-embed>` and artifact iframes.
fn is_allowed_main_navigation(
    url: &tauri::Url,
    dev_origin: Option<&tauri::Url>,
    sandbox_port: Option<u16>,
) -> bool {
    let is_packaged = match url.scheme() {
        "tauri" => url.host_str() == Some("localhost") && url.port().is_none(),
        "http" | "https" => url.host_str() == Some("tauri.localhost") && url.port().is_none(),
        _ => false,
    };
    if is_packaged {
        return true;
    }
    if let Some(port) = sandbox_port.filter(|&port| port != 0) {
        if url.scheme() == "http"
            && url.username().is_empty()
            && url.password().is_none()
            && url.host_str() == Some("127.0.0.1")
            && url.port() == Some(port)
            && url.path().starts_with("/sandbox/")
        {
            return true;
        }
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

fn dispatch_menu_event<F>(id: &str, core: Option<&Core>, focus_window: F)
where
    F: FnOnce(),
{
    if let Some(action) = menu_action_for_id(id) {
        focus_window();
        if let Some(core) = core {
            core.trigger_menu_action(action);
        }
    }
}

const QUIT_PROBE_FALLBACK_TIMEOUT: std::time::Duration = std::time::Duration::from_millis(1800);
const UNRESPONSIVE_QUIT_ARM_WINDOW: std::time::Duration = std::time::Duration::from_secs(15);

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum CloseRequestAction {
    AllowClose,
    HideWindow,
    RequestRendererQuit,
}

#[derive(Default)]
struct UnresponsiveQuitArm {
    armed_until: std::sync::Mutex<Option<std::time::Instant>>,
}

impl UnresponsiveQuitArm {
    fn new() -> Self {
        Self::default()
    }

    fn clear(&self) {
        if let Ok(mut guard) = self.armed_until.lock() {
            *guard = None;
        }
    }

    /// Returns `true` if a prior unavailable-dialog quit attempt armed force-quit
    /// within the window (consuming the arm); otherwise arms for `window` and returns `false`.
    fn consume_if_armed_or_arm(
        &self,
        now: std::time::Instant,
        window: std::time::Duration,
    ) -> bool {
        if let Ok(mut guard) = self.armed_until.lock() {
            if let Some(deadline) = *guard {
                if now <= deadline {
                    *guard = None;
                    return true;
                }
            }
            *guard = Some(now + window);
        }
        false
    }
}

fn close_request_action(
    is_macos: bool,
    is_quitting: bool,
    has_live_window: bool,
    dirty_buffer_count: usize,
) -> CloseRequestAction {
    if is_quitting {
        return CloseRequestAction::AllowClose;
    }
    if is_macos {
        return CloseRequestAction::HideWindow;
    }
    if has_live_window || dirty_buffer_count > 0 {
        CloseRequestAction::RequestRendererQuit
    } else {
        CloseRequestAction::AllowClose
    }
}

fn should_intercept_exit_request(
    is_quitting: bool,
    has_live_window: bool,
    dirty_buffer_count: usize,
) -> bool {
    !is_quitting && (has_live_window || dirty_buffer_count > 0)
}

fn quit_fallback_dialog_message(dirty_buffer_count: usize) -> String {
    if dirty_buffer_count > 0 {
        format!(
            "The Polytome window did not respond to the quit request, and {} unsaved {} may be lost. Quit anyway?",
            dirty_buffer_count,
            if dirty_buffer_count == 1 { "file" } else { "files" }
        )
    } else {
        "The Polytome window did not respond to the quit request. Any unsaved changes may be lost. Quit anyway?".to_string()
    }
}

fn show_native_quit_fallback_dialog(dirty_buffer_count: usize) -> QuitFallbackChoice {
    let message = quit_fallback_dialog_message(dirty_buffer_count);
    #[cfg(target_os = "macos")]
    {
        let script = r#"on run argv
    set msg to item 1 of argv
    display alert "Quit Polytome?" message msg as warning buttons {"Cancel", "Quit Anyway"} default button "Cancel" cancel button "Cancel"
end run"#;
        let output = std::process::Command::new("/usr/bin/osascript")
            .arg("-e")
            .arg(script)
            .arg(&message)
            .stdin(std::process::Stdio::null())
            .output();
        return match output {
            Ok(out)
                if out.status.success()
                    && String::from_utf8_lossy(&out.stdout).contains("Quit Anyway") =>
            {
                QuitFallbackChoice::QuitAnyway
            }
            Ok(_) => QuitFallbackChoice::Cancel,
            Err(_) => QuitFallbackChoice::DialogUnavailable,
        };
    }
    #[cfg(target_os = "linux")]
    {
        if let Ok(status) = std::process::Command::new("zenity")
            .args([
                "--question",
                "--title=Quit Polytome?",
                "--ok-label=Quit Anyway",
                "--cancel-label=Cancel",
                "--default-cancel",
            ])
            .arg(format!("--text={message}"))
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .status()
        {
            return if status.success() {
                QuitFallbackChoice::QuitAnyway
            } else {
                QuitFallbackChoice::Cancel
            };
        }
        if let Ok(status) = std::process::Command::new("kdialog")
            .args([
                "--warningyesno",
                &message,
                "--yes-label",
                "Quit Anyway",
                "--no-label",
                "Cancel",
                "--title",
                "Quit Polytome?",
            ])
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .status()
        {
            return if status.success() {
                QuitFallbackChoice::QuitAnyway
            } else {
                QuitFallbackChoice::Cancel
            };
        }
        for bin in ["gxmessage", "xmessage"] {
            if let Ok(status) = std::process::Command::new(bin)
                .args([
                    "-title",
                    "Quit Polytome?",
                    "-buttons",
                    "Cancel:1,Quit Anyway:0",
                    "-default",
                    "Cancel",
                    &message,
                ])
                .stdin(std::process::Stdio::null())
                .stdout(std::process::Stdio::null())
                .stderr(std::process::Stdio::null())
                .status()
            {
                return if status.code() == Some(0) {
                    QuitFallbackChoice::QuitAnyway
                } else {
                    QuitFallbackChoice::Cancel
                };
            }
        }
        return QuitFallbackChoice::DialogUnavailable;
    }
    #[cfg(not(any(target_os = "macos", target_os = "linux")))]
    {
        let _ = message;
        QuitFallbackChoice::DialogUnavailable
    }
}

struct CoreFallbackDialogGuard {
    core: Arc<Core>,
    resolved: bool,
}

impl Drop for CoreFallbackDialogGuard {
    fn drop(&mut self) {
        if !self.resolved {
            self.core.release_quit_fallback_dialog();
        }
    }
}

struct FallbackDialogGuard(Arc<AtomicBool>);

impl Drop for FallbackDialogGuard {
    fn drop(&mut self) {
        self.0.store(false, Ordering::SeqCst);
    }
}

async fn run_quit_probe_fallback<F, E>(
    timeout: std::time::Duration,
    probe_gen: u64,
    sync_seq_before: u64,
    core: Arc<Core>,
    prompt_user: F,
    exit_app: E,
) -> QuitFallbackOutcome
where
    F: FnOnce(usize) -> QuitFallbackChoice + Send + 'static,
    E: FnOnce(),
{
    tokio::time::sleep(timeout).await;
    let Some(dirty_count) = core.try_enter_quit_fallback_dialog(probe_gen, sync_seq_before) else {
        return QuitFallbackOutcome::Skipped;
    };
    let mut guard = CoreFallbackDialogGuard {
        core: Arc::clone(&core),
        resolved: false,
    };
    let choice = tokio::task::spawn_blocking(move || prompt_user(dirty_count))
        .await
        .unwrap_or(QuitFallbackChoice::Cancel);

    // Atomically revalidate probe_gen, sync_seq, and is_quitting, clear
    // fallback_dialog_open, and commit is_quitting = true (or cancel/arm)
    // under Core's single QuitState mutex.
    let outcome = core.resolve_quit_fallback_choice(
        probe_gen,
        sync_seq_before,
        choice,
        std::time::Instant::now(),
        UNRESPONSIVE_QUIT_ARM_WINDOW,
    );
    guard.resolved = true;

    match outcome {
        QuitFallbackOutcome::ConfirmedQuit => {
            exit_app();
        }
        QuitFallbackOutcome::ArmedForRepeatQuit => {
            eprintln!(
                "Polytome window did not respond to quit request and no native dialog helper is available; repeat quit within {}s to force exit.",
                UNRESPONSIVE_QUIT_ARM_WINDOW.as_secs()
            );
        }
        QuitFallbackOutcome::Skipped | QuitFallbackOutcome::Cancelled => {}
    }
    outcome
}

fn trigger_renderer_quit_probe<R: tauri::Runtime>(
    app_handle: &tauri::AppHandle<R>,
    core: &Arc<Core>,
    install_critical_section: &Arc<updater::InstallCriticalSection>,
) {
    focus_main_window(app_handle);
    let (probe_gen, sync_seq_before) = match core.begin_quit_probe() {
        QuitProbeStart::Started {
            probe_gen,
            sync_seq_before,
        } => (probe_gen, sync_seq_before),
        QuitProbeStart::Coalesced { .. } | QuitProbeStart::AlreadyQuitting => return,
    };
    core.trigger_menu_action_with_probe_gen("requestQuit", Some(probe_gen));

    let app_handle = app_handle.clone();
    let core = Arc::clone(core);
    let install_critical_section = Arc::clone(install_critical_section);
    tauri::async_runtime::spawn(async move {
        let _ = run_quit_probe_fallback(
            QUIT_PROBE_FALLBACK_TIMEOUT,
            probe_gen,
            sync_seq_before,
            core,
            show_native_quit_fallback_dialog,
            move || {
                if install_critical_section.try_commit_exit()
                    == updater::InstallExitAction::DeferUntilInstallFinishes
                {
                    return;
                }
                app_handle.exit(0);
            },
        )
        .await;
    });
}

fn trigger_quit_fallback_without_core<R: tauri::Runtime>(
    app_handle: &tauri::AppHandle<R>,
    is_quitting: &Arc<AtomicBool>,
    fallback_dialog_open: &Arc<AtomicBool>,
    unresponsive_quit_arm: &Arc<UnresponsiveQuitArm>,
    install_critical_section: &Arc<updater::InstallCriticalSection>,
) {
    if is_quitting.load(Ordering::SeqCst)
        || fallback_dialog_open
            .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
            .is_err()
    {
        return;
    }
    let app_handle = app_handle.clone();
    let is_quitting = Arc::clone(is_quitting);
    let fallback_dialog_open = Arc::clone(fallback_dialog_open);
    let unresponsive_quit_arm = Arc::clone(unresponsive_quit_arm);
    let install_critical_section = Arc::clone(install_critical_section);
    tauri::async_runtime::spawn(async move {
        let _guard = FallbackDialogGuard(fallback_dialog_open);
        let choice = tokio::task::spawn_blocking(|| show_native_quit_fallback_dialog(0))
            .await
            .unwrap_or(QuitFallbackChoice::Cancel);
        match choice {
            QuitFallbackChoice::QuitAnyway => {
                unresponsive_quit_arm.clear();
                if install_critical_section.try_commit_exit()
                    == updater::InstallExitAction::DeferUntilInstallFinishes
                {
                    return;
                }
                if !is_quitting.swap(true, Ordering::SeqCst) {
                    app_handle.exit(0);
                }
            }
            QuitFallbackChoice::Cancel => {
                unresponsive_quit_arm.clear();
            }
            QuitFallbackChoice::DialogUnavailable => {
                if unresponsive_quit_arm.consume_if_armed_or_arm(
                    std::time::Instant::now(),
                    UNRESPONSIVE_QUIT_ARM_WINDOW,
                ) {
                    if install_critical_section.try_commit_exit()
                        == updater::InstallExitAction::DeferUntilInstallFinishes
                    {
                        return;
                    }
                    if !is_quitting.swap(true, Ordering::SeqCst) {
                        app_handle.exit(0);
                    }
                }
            }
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

fn commit_update_restart_state(
    is_quitting: &AtomicBool,
    relaunch_bundle_path: &Mutex<Option<PathBuf>>,
    core: Option<&Core>,
    bundle_path: PathBuf,
) {
    if let Ok(mut slot) = relaunch_bundle_path.lock() {
        *slot = Some(bundle_path);
    }
    is_quitting.store(true, Ordering::SeqCst);
    if let Some(core) = core {
        core.mark_quitting();
    }
}

fn commit_deferred_normal_exit_state(
    is_quitting: &AtomicBool,
    relaunch_bundle_path: &Mutex<Option<PathBuf>>,
    core: Option<&Core>,
) {
    if let Ok(mut slot) = relaunch_bundle_path.lock() {
        *slot = None;
    }
    is_quitting.store(true, Ordering::SeqCst);
    if let Some(core) = core {
        core.mark_quitting();
    }
}

fn should_defer_exit_for_install(
    is_quitting: bool,
    install_critical_section: &updater::InstallCriticalSection,
) -> bool {
    !is_quitting
        && install_critical_section.try_defer_exit()
            == updater::InstallExitAction::DeferUntilInstallFinishes
}

fn resolve_bundled_helper_dir_from_exe(exe_path: Option<&Path>) -> Option<PathBuf> {
    let contents_dir = exe_path?.parent()?.parent()?;
    let candidate = contents_dir.join("Resources").join("ssh-helper");
    candidate.is_dir().then_some(candidate)
}

fn resolve_bundled_helper_dir() -> Option<PathBuf> {
    if let Some(override_dir) = std::env::var_os("POLYTOME_HELPER_DIR").filter(|v| !v.is_empty()) {
        return Some(PathBuf::from(override_dir));
    }
    resolve_bundled_helper_dir_from_exe(std::env::current_exe().ok().as_deref())
}

fn main() {
    if let Some(code) = pt_core::maybe_run_env_probe_cli() {
        std::process::exit(code);
    }
    pt_core::enable_login_shell_path_probe();
    let is_quitting = Arc::new(AtomicBool::new(false));
    let is_quitting_for_setup = Arc::clone(&is_quitting);
    let relaunch_bundle_path: Arc<Mutex<Option<PathBuf>>> = Arc::new(Mutex::new(None));
    let relaunch_bundle_path_for_setup = Arc::clone(&relaunch_bundle_path);
    let install_critical_section = Arc::new(updater::InstallCriticalSection::new());
    let install_cs_for_setup = Arc::clone(&install_critical_section);
    let fallback_dialog_open = Arc::new(AtomicBool::new(false));
    let unresponsive_quit_arm = Arc::new(UnresponsiveQuitArm::new());

    tauri::Builder::default()
        .plugin(tauri_plugin_updater::Builder::new().build())
        .menu(build_app_menu)
        .on_menu_event(|app, event| {
            let core = app.try_state::<Arc<Core>>();
            dispatch_menu_event(event.id().as_ref(), core.as_deref().map(Arc::as_ref), || {
                focus_main_window(app);
            });
        })
        .invoke_handler(tauri::generate_handler![
            pt_rpc,
            pt_stream_subscribe,
            pt_stream_unsubscribe
        ])
        .setup(move |app| {
            let mut options = CoreOptions::default();
            options.helper_dir = resolve_bundled_helper_dir();
            let core_slot: Arc<OnceLock<Weak<Core>>> = Arc::new(OnceLock::new());
            {
                let quit_handle = app.handle().clone();
                let quitting_flag = Arc::clone(&is_quitting_for_setup);
                let install_cs = Arc::clone(&install_cs_for_setup);
                options.on_confirm_quit = Some(Arc::new(move || {
                    if install_cs.try_commit_exit()
                        == updater::InstallExitAction::DeferUntilInstallFinishes
                    {
                        return;
                    }
                    quitting_flag.store(true, Ordering::SeqCst);
                    quit_handle.exit(0);
                }));
            }
            let updater_service = {
                let core_slot_emit = Arc::clone(&core_slot);
                let core_slot_restart = Arc::clone(&core_slot);
                let core_slot_deferred_exit = Arc::clone(&core_slot);
                let quitting_flag = Arc::clone(&is_quitting_for_setup);
                let quitting_flag_deferred = Arc::clone(&is_quitting_for_setup);
                let relaunch_slot = Arc::clone(&relaunch_bundle_path_for_setup);
                let relaunch_slot_deferred = Arc::clone(&relaunch_bundle_path_for_setup);
                let restart_handle = app.handle().clone();
                let deferred_exit_handle = app.handle().clone();
                updater::UpdaterService::new(
                    app.handle().clone(),
                    Arc::clone(&install_cs_for_setup),
                    Arc::new(move |state| {
                        if let Some(core) = core_slot_emit.get().and_then(Weak::upgrade) {
                            core.emit_update_state_changed(state);
                        }
                    }),
                    Arc::new(move |bundle_path| {
                        let core = core_slot_restart.get().and_then(Weak::upgrade);
                        commit_update_restart_state(
                            &quitting_flag,
                            &relaunch_slot,
                            core.as_deref(),
                            bundle_path,
                        );
                        restart_handle.exit(0);
                    }),
                    Arc::new(move || {
                        let core = core_slot_deferred_exit.get().and_then(Weak::upgrade);
                        commit_deferred_normal_exit_state(
                            &quitting_flag_deferred,
                            &relaunch_slot_deferred,
                            core.as_deref(),
                        );
                        deferred_exit_handle.exit(0);
                    }),
                )
            };
            {
                let svc = Arc::clone(&updater_service);
                options.on_get_update_state = Some(Arc::new(move || svc.get_state()));
            }
            {
                let svc = Arc::clone(&updater_service);
                options.on_check_for_update = Some(Arc::new(move || svc.check_for_update()));
            }
            {
                let svc = Arc::clone(&updater_service);
                options.on_install_update = Some(Arc::new(move || svc.install_update()));
            }
            {
                let svc = Arc::clone(&updater_service);
                options.on_commit_update_install =
                    Some(Arc::new(move || svc.commit_update_install()));
            }
            {
                let svc = Arc::clone(&updater_service);
                options.on_abort_update_install =
                    Some(Arc::new(move |reason| svc.abort_update_install(reason)));
            }
            {
                let hide_handle = app.handle().clone();
                options.on_hide_window = Some(Arc::new(move || {
                    if let Some(win) = hide_handle.get_webview_window("main") {
                        win.hide().is_ok()
                    } else {
                        false
                    }
                }));
            }
            #[cfg(target_os = "macos")]
            {
                let menu_handle = app.handle().clone();
                let accel_gate = Arc::new(MenuAcceleratorSyncGate::new());
                options.on_sync_menu_accelerators =
                    Some(Arc::new(move |epoch, generation, accelerators| {
                        let handle = menu_handle.clone();
                        let gate = Arc::clone(&accel_gate);
                        let _ = menu_handle.run_on_main_thread(move || {
                            apply_menu_accelerator_snapshot(
                                &gate,
                                std::env::consts::OS,
                                epoch,
                                generation,
                                || {
                                    if let Some(menu) = handle.menu() {
                                        sync_menu_accelerators_on_menu(&menu, &accelerators);
                                    }
                                },
                            );
                        });
                    }));
            }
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
                let deliver_bridge = Arc::clone(&notification_bridge);
                options.on_desktop_notification =
                    Some(Arc::new(move |req| deliver_bridge.deliver(req)));
                let clear_bridge = Arc::clone(&notification_bridge);
                options.on_clear_session_notifications =
                    Some(Arc::new(move |session_key| clear_bridge.clear_for_session(&session_key)));
                let preview_bridge = Arc::clone(&notification_bridge);
                options.on_preview_notification_sound =
                    Some(Arc::new(move |sound| preview_bridge.preview_sound(&sound)));
            }
            let core = Arc::new(tauri::async_runtime::block_on(Core::with_options(options))?);
            let _ = core_slot.set(Arc::downgrade(&core));
            app.manage(Arc::clone(&updater_service));
            updater_service.start_background_checks();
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
            let sandbox_port = (core.sandbox_port() != 0).then_some(core.sandbox_port());
            let mut builder = tauri::WebviewWindowBuilder::from_config(app, &win_cfg)?
                .disable_drag_drop_handler()
                .on_navigation(move |url| {
                    is_allowed_main_navigation(url, dev_origin.as_ref(), sandbox_port)
                })
                .on_new_window(|_url, _features| tauri::webview::NewWindowResponse::Deny);
            #[cfg(target_os = "macos")]
            {
                builder = builder
                    .accept_first_mouse(true)
                    .traffic_light_position(tauri::LogicalPosition::new(14.0, 21.0));
            }
            let window = builder.build()?;
            let window_state_path = app
                .path()
                .app_data_dir()
                .ok()
                .map(|dir| dir.join(WINDOW_STATE_FILE));
            let restored = window_state_path
                .as_deref()
                .and_then(load_window_geometry)
                .map(|saved| restore_window_geometry(&window, &saved));
            let window_state = Arc::new(WindowStateStore::new(window_state_path, restored));
            window_state.update_from_window(&window);
            app.manage(Arc::clone(&window_state));
            {
                let win_for_events = window.clone();
                let state_for_events = Arc::clone(&window_state);
                let core_for_events = Arc::clone(&core);
                let app_handle_for_events = app.handle().clone();
                let install_cs_for_events = Arc::clone(&install_cs_for_setup);
                window.on_window_event(move |event| match event {
                    tauri::WindowEvent::Moved(_) | tauri::WindowEvent::Resized(_) => {
                        state_for_events.update_from_window(&win_for_events);
                    }
                    tauri::WindowEvent::Focused(false) => {
                        state_for_events.update_from_window(&win_for_events);
                        state_for_events.persist();
                    }
                    tauri::WindowEvent::CloseRequested { api, .. } => {
                        state_for_events.update_from_window(&win_for_events);
                        state_for_events.persist();
                        if install_cs_for_events.is_install_in_progress() {
                            api.prevent_close();
                            return;
                        }
                        let dirty_count = core_for_events.dirty_buffer_count();
                        match close_request_action(
                            cfg!(target_os = "macos"),
                            core_for_events.is_quitting(),
                            true,
                            dirty_count,
                        ) {
                            CloseRequestAction::AllowClose => {}
                            CloseRequestAction::HideWindow => {
                                api.prevent_close();
                                let _ = win_for_events.hide();
                            }
                            CloseRequestAction::RequestRendererQuit => {
                                api.prevent_close();
                                trigger_renderer_quit_probe(
                                    &app_handle_for_events,
                                    &core_for_events,
                                    &install_cs_for_events,
                                );
                            }
                        }
                    }
                    _ => {}
                });
            }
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
        .run(move |app_handle, event| match event {
            tauri::RunEvent::ExitRequested { api, .. } => {
                if should_defer_exit_for_install(
                    is_quitting.load(Ordering::SeqCst),
                    &install_critical_section,
                ) {
                    api.prevent_exit();
                    return;
                }
                let has_live_window = app_handle.get_webview_window("main").is_some();
                let core = app_handle.try_state::<Arc<Core>>().map(|s| Arc::clone(&*s));
                let dirty_count = core
                    .as_ref()
                    .map(|c| c.dirty_buffer_count())
                    .unwrap_or(0);
                let quitting_now = core
                    .as_ref()
                    .map(|c| c.is_quitting())
                    .unwrap_or_else(|| is_quitting.load(Ordering::SeqCst));
                if should_intercept_exit_request(
                    quitting_now,
                    has_live_window,
                    dirty_count,
                ) {
                    api.prevent_exit();
                    if let Some(core) = core {
                        trigger_renderer_quit_probe(app_handle, &core, &install_critical_section);
                    } else {
                        focus_main_window(app_handle);
                        trigger_quit_fallback_without_core(
                            app_handle,
                            &is_quitting,
                            &fallback_dialog_open,
                            &unresponsive_quit_arm,
                            &install_critical_section,
                        );
                    }
                } else {
                    if install_critical_section.try_commit_exit()
                        == updater::InstallExitAction::DeferUntilInstallFinishes
                    {
                        api.prevent_exit();
                        return;
                    }
                    is_quitting.store(true, Ordering::SeqCst);
                    if let Some(core) = core {
                        core.mark_quitting();
                    }
                }
            }
            #[cfg(target_os = "macos")]
            tauri::RunEvent::Reopen { .. } => {
                focus_main_window(app_handle);
            }
            tauri::RunEvent::Exit => {
                is_quitting.store(true, Ordering::SeqCst);
                if let Some(state) = app_handle.try_state::<Arc<WindowStateStore>>() {
                    if let Some(win) = app_handle.get_webview_window("main") {
                        state.update_from_window(&win);
                    }
                    state.persist();
                }
                if let Some(core) = app_handle.try_state::<Arc<Core>>() {
                    core.mark_quitting();
                    core.close_all_terminals();
                }
                if let Some(bundle_path) = relaunch_bundle_path
                    .lock()
                    .ok()
                    .and_then(|mut slot| slot.take())
                {
                    let _ = updater::spawn_relaunch_app(&bundle_path);
                }
            }
            _ => {}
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
                super::is_allowed_main_navigation(&url, None, None),
                "should allow packaged origin {allowed}"
            );
            assert!(
                super::is_allowed_main_navigation(&url, Some(&dev_localhost), None),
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
                super::is_allowed_main_navigation(&url, Some(dev), None),
                "should allow configured dev origin {allowed}"
            );
            assert!(
                !super::is_allowed_main_navigation(&url, None, None),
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
                !super::is_allowed_main_navigation(&url, Some(&dev_localhost), None),
                "should deny {denied} with dev_localhost"
            );
            assert!(
                !super::is_allowed_main_navigation(&url, None, None),
                "should deny {denied} with no dev origin"
            );
        }

        let config: Value =
            serde_json::from_str(include_str!("../tauri.conf.json")).expect("valid tauri.conf.json");
        assert_eq!(config["app"]["windows"][0]["create"], Value::Bool(false));
    }

    #[test]
    fn main_webview_navigation_guard_allows_only_bound_sandbox_iframe_urls() {
        let dev_localhost = tauri::Url::parse("http://localhost:5187").expect("valid dev url");
        let bound_port = 43210;

        for allowed in [
            "http://127.0.0.1:43210/sandbox/ticket-123/index.html",
            "http://127.0.0.1:43210/sandbox/ticket-123/nested/page.html?x=1#section",
        ] {
            let url = tauri::Url::parse(allowed).expect("valid url");
            assert!(
                super::is_allowed_main_navigation(&url, None, Some(bound_port)),
                "should allow bound sandbox url {allowed}"
            );
            assert!(
                super::is_allowed_main_navigation(&url, Some(&dev_localhost), Some(bound_port)),
                "should allow bound sandbox url {allowed} with dev origin"
            );
            assert!(
                !super::is_allowed_main_navigation(&url, None, None),
                "should deny sandbox url {allowed} when sandbox port is unbound"
            );
            assert!(
                !super::is_allowed_main_navigation(&url, None, Some(0)),
                "should deny sandbox url {allowed} when sandbox port is 0"
            );
        }

        for denied in [
            "http://127.0.0.1:43211/sandbox/ticket-123/index.html",
            "http://localhost:43210/sandbox/ticket-123/index.html",
            "https://127.0.0.1:43210/sandbox/ticket-123/index.html",
            "http://user:pass@127.0.0.1:43210/sandbox/ticket-123/index.html",
            "http://127.0.0.1:43210/",
            "http://127.0.0.1:43210/sandbox",
            "http://127.0.0.1:43210/sandbox/../other",
            "http://127.0.0.1:43210/__pt_vendor/tailwind-play.js",
            "http://127.0.0.1:43210/other",
            "https://example.com/sandbox/ticket-123/index.html",
        ] {
            let url = tauri::Url::parse(denied).expect("valid url");
            assert!(
                !super::is_allowed_main_navigation(&url, None, Some(bound_port)),
                "should deny {denied} even when sandbox port is bound"
            );
            assert!(
                !super::is_allowed_main_navigation(&url, Some(&dev_localhost), Some(bound_port)),
                "should deny {denied} with dev origin when sandbox port is bound"
            );
        }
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
                title: "Build session".to_string(),
                subtitle: Some("Completed".to_string()),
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
                title: "Build session".to_string(),
                subtitle: Some("Completed".to_string()),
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
                probe_gen: None,
            }
        );

        let _ = std::fs::remove_dir_all(&tmp);
    }

    #[test]
    fn menu_items_map_to_actions_and_omit_hardcoded_accelerators() {
        for expected in [
            ("openAppearance", "Settings…"),
            ("newSession", "New Session"),
            ("newTab", "New Tab"),
            ("projectPicker", "Open Project"),
            ("closeTab", "Close Tab"),
            ("find", "Find"),
            ("search", "Command Palette"),
            ("toggleSidebar", "Toggle Sidebar"),
            ("toggleDrawer", "Toggle Right Sidebar"),
            ("toggleTerminal", "Toggle Terminal"),
            ("back", "Back"),
            ("forward", "Forward"),
            ("zoomIn", "Zoom In"),
            ("zoomOut", "Zoom Out"),
            ("zoomReset", "Reset Zoom"),
            ("shortcuts", "Keyboard Shortcuts"),
        ] {
            let spec = super::CUSTOM_MENU_ITEMS
                .iter()
                .find(|item| item.id == expected.0)
                .unwrap_or_else(|| panic!("missing custom menu item {}", expected.0));
            assert_eq!(spec.label, expected.1);
        }
        for item in super::CUSTOM_MENU_ITEMS {
            assert_eq!(
                super::menu_action_for_id(item.id),
                Some(item.id),
                "custom menu item {} must map to a menu action",
                item.id
            );
            assert_eq!(
                item.accelerator, None,
                "rebindable menu item {} must not set a hardcoded native accelerator",
                item.id
            );
        }
    }

    #[test]
    fn format_tauri_accelerator_translates_keys_chords_and_clears_invalid() {
        for (input, expected) in [
            ("Meta+KeyF", Some("Super+F")),
            ("Meta+KeyT", Some("Super+T")),
            ("Meta+KeyK", Some("Super+K")),
            ("Meta+KeyJ", Some("Super+J")),
            ("Meta+Shift+KeyB", Some("Super+Shift+B")),
            ("Meta+BracketLeft", Some("Super+BracketLeft")),
            ("Meta+BracketRight", Some("Super+BracketRight")),
            ("Meta+Alt+BracketLeft", Some("Super+Alt+BracketLeft")),
            ("Meta+Comma", Some("Super+Comma")),
            ("Meta+Slash", Some("Super+Slash")),
            ("Meta+Equal", Some("Super+Equal")),
            ("Meta+Minus", Some("Super+Minus")),
            ("Meta+Digit0", Some("Super+0")),
            ("Ctrl+Shift+Tab", Some("Control+Shift+Tab")),
            ("Meta+F12", Some("Super+F12")),
            ("", None),
            ("   ", None),
            ("KeyF", None),
            ("Shift+KeyF", None),
            ("Meta+Meta+KeyF", None),
            ("Meta+UnknownKey", None),
        ] {
            assert_eq!(
                super::format_tauri_accelerator(input).as_deref(),
                expected,
                "input={input:?}"
            );
        }
    }

    #[tokio::test]
    async fn sync_menu_accelerators_rpc_forwards_bindings_and_clearing() {
        use std::collections::BTreeMap;
        use std::sync::{Arc, Mutex};

        let tmp = std::env::temp_dir().join(format!(
            "pt-tauri-sync-menu-acc-{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&tmp);
        std::fs::create_dir_all(&tmp).expect("create tempdir");

        let received: Arc<Mutex<Vec<(u64, u64, BTreeMap<String, String>)>>> =
            Arc::new(Mutex::new(Vec::new()));
        let rec_cb = Arc::clone(&received);
        let options = pt_core::CoreOptions {
            state_dir_override: Some(tmp.join("state")),
            polytoken_data_dir_override: Some(tmp.join("data")),
            on_sync_menu_accelerators: Some(Arc::new(move |epoch, generation, acc| {
                rec_cb.lock().expect("lock").push((epoch, generation, acc));
            })),
            ..Default::default()
        };
        let core = pt_core::Core::with_options(options).await.expect("core init");

        let res1 = core
            .rpc(serde_json::json!({
                "type": "sync_menu_accelerators",
                "accelerators": {
                    "find": "Meta+KeyF",
                    "newTab": "Meta+KeyT",
                    "toggleDrawer": "Meta+Shift+KeyB"
                }
            }))
            .await;
        assert_eq!(res1["ok"], serde_json::json!(true));

        // Recording a shortcut sends an empty map to clear all native menu accelerators.
        let res2 = core
            .rpc(serde_json::json!({
                "type": "sync_menu_accelerators",
                "accelerators": {}
            }))
            .await;
        assert_eq!(res2["ok"], serde_json::json!(true));

        // Stale explicit generation must be dropped before reaching the native handler.
        let res3 = core
            .rpc(serde_json::json!({
                "type": "sync_menu_accelerators",
                "generation": 1,
                "accelerators": {
                    "find": "Meta+KeyF"
                }
            }))
            .await;
        assert_eq!(res3["ok"], serde_json::json!(true));

        let log = received.lock().expect("lock");
        assert_eq!(log.len(), 2);
        assert_eq!((log[0].0, log[0].1), (0, 1));
        assert_eq!(log[0].2.get("find").map(String::as_str), Some("Meta+KeyF"));
        assert_eq!(log[0].2.get("newTab").map(String::as_str), Some("Meta+KeyT"));
        assert_eq!(
            log[0].2.get("toggleDrawer").map(String::as_str),
            Some("Meta+Shift+KeyB")
        );
        assert_eq!((log[1].0, log[1].1), (0, 2));
        assert!(log[1].2.is_empty(), "recording mode must clear all accelerators");

        let _ = std::fs::remove_dir_all(&tmp);
    }

    #[test]
    fn menu_accelerator_sync_gate_rejects_out_of_order_generations_and_accepts_reload_epoch() {
        let gate = super::MenuAcceleratorSyncGate::new();
        let mut applied: Vec<(u64, u64)> = Vec::new();

        // Newer snapshot (e.g. clearing while recording) finishes on main thread first.
        assert!(super::apply_menu_accelerator_snapshot(
            &gate,
            "macos",
            1,
            2,
            || applied.push((1, 2)),
        ));
        // Older snapshot in the same epoch arrives late and must be rejected.
        assert!(!super::apply_menu_accelerator_snapshot(
            &gate,
            "macos",
            1,
            1,
            || applied.push((1, 1)),
        ));
        // Subsequent newer snapshot in the same epoch is accepted.
        assert!(super::apply_menu_accelerator_snapshot(
            &gate,
            "macos",
            1,
            3,
            || applied.push((1, 3)),
        ));
        // Stale snapshot in the same epoch is again rejected.
        assert!(!super::apply_menu_accelerator_snapshot(
            &gate,
            "macos",
            1,
            2,
            || applied.push((1, 2)),
        ));
        // Webview reload issues a higher epoch with generation reset to 1; must be accepted.
        assert!(super::apply_menu_accelerator_snapshot(
            &gate,
            "macos",
            2,
            1,
            || applied.push((2, 1)),
        ));
        // Late snapshot from previous epoch with a larger generation must be rejected.
        assert!(!super::apply_menu_accelerator_snapshot(
            &gate,
            "macos",
            1,
            99,
            || applied.push((1, 99)),
        ));
        // Newer generation in the new epoch is accepted, then older generation rejected.
        assert!(super::apply_menu_accelerator_snapshot(
            &gate,
            "macos",
            2,
            2,
            || applied.push((2, 2)),
        ));
        assert!(!super::apply_menu_accelerator_snapshot(
            &gate,
            "macos",
            2,
            1,
            || applied.push((2, 1)),
        ));

        assert_eq!(applied, vec![(1, 2), (1, 3), (2, 1), (2, 2)]);
    }

    #[test]
    fn menu_accelerator_sync_is_restricted_to_macos() {
        let gate = super::MenuAcceleratorSyncGate::new();
        let mut applied = 0usize;

        assert!(!super::should_sync_native_menu_accelerators_for_os("linux"));
        assert!(!super::should_sync_native_menu_accelerators_for_os("windows"));
        assert!(super::should_sync_native_menu_accelerators_for_os("macos"));

        assert!(!super::apply_menu_accelerator_snapshot(
            &gate,
            "linux",
            1,
            1,
            || applied += 1,
        ));
        assert!(!super::apply_menu_accelerator_snapshot(
            &gate,
            "windows",
            2,
            2,
            || applied += 1,
        ));
        assert_eq!(applied, 0);

        // Non-macOS rejections must not advance the gate.
        assert!(super::apply_menu_accelerator_snapshot(
            &gate,
            "macos",
            1,
            1,
            || applied += 1,
        ));
        assert_eq!(applied, 1);
    }

    #[test]
    fn tauri_config_disables_native_drag_drop_and_allows_toggle_maximize() {
        let config: Value =
            serde_json::from_str(include_str!("../tauri.conf.json")).expect("valid tauri.conf.json");
        assert_eq!(
            config["app"]["windows"][0]["dragDropEnabled"],
            Value::Bool(false)
        );
        let permissions: Vec<&str> = config["app"]["security"]["capabilities"][0]["permissions"]
            .as_array()
            .expect("permissions array")
            .iter()
            .filter_map(Value::as_str)
            .collect();
        assert!(
            permissions.contains(&"core:window:allow-toggle-maximize"),
            "missing core:window:allow-toggle-maximize permission"
        );
        assert!(
            permissions.contains(&"core:window:allow-internal-toggle-maximize"),
            "missing core:window:allow-internal-toggle-maximize permission"
        );
    }

    #[test]
    fn tauri_csp_keeps_style_src_safe_for_codemirror_style_mod() {
        let config: Value =
            serde_json::from_str(include_str!("../tauri.conf.json")).expect("valid tauri.conf.json");
        let security = &config["app"]["security"];
        let csp = security["csp"]
            .as_str()
            .expect("app.security.csp string");
        let style_src = csp
            .split(';')
            .map(str::trim)
            .find(|directive| directive.starts_with("style-src "))
            .expect("style-src directive in CSP");
        assert!(
            style_src.split_whitespace().any(|tok| tok == "'unsafe-inline'"),
            "style-src must include 'unsafe-inline' for CodeMirror style-mod; got: {style_src}"
        );

        let disabled = &security["dangerousDisableAssetCspModification"];
        let disables_style_src = disabled.as_bool() == Some(true)
            || disabled
                .as_array()
                .map(|arr| arr.iter().any(|v| v.as_str() == Some("style-src")))
                .unwrap_or(false);
        assert!(
            disables_style_src,
            "dangerousDisableAssetCspModification must disable style-src hash injection; got: {disabled}"
        );

        let index_html = include_str!("../../../ui/index.html");
        assert!(
            !index_html.to_ascii_lowercase().contains("<style"),
            "ui/index.html must not contain an inline <style> block that would trigger CSP style-src hashes"
        );
        assert!(
            index_html.contains("/theme-boot.css"),
            "ui/index.html must link the external /theme-boot.css stylesheet"
        );
    }

    #[tokio::test]
    async fn menu_event_focuses_main_window_before_triggering_action() {
        use std::sync::{
            atomic::{AtomicUsize, Ordering},
            Arc,
        };

        let tmp = std::env::temp_dir().join(format!(
            "pt-tauri-menu-focus-{}",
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

        let focus_calls = Arc::new(AtomicUsize::new(0));
        let focus_counter = Arc::clone(&focus_calls);
        super::dispatch_menu_event("newSession", Some(&core), move || {
            focus_counter.fetch_add(1, Ordering::SeqCst);
        });
        assert_eq!(focus_calls.load(Ordering::SeqCst), 1);

        let raw = tokio::time::timeout(std::time::Duration::from_secs(2), rx.recv())
            .await
            .expect("menu_action event within timeout")
            .expect("event payload");
        let parsed: pt_core::BridgeEvent =
            serde_json::from_value(raw).expect("valid BridgeEvent");
        assert_eq!(
            parsed,
            pt_core::BridgeEvent::MenuAction {
                action: "newSession".to_string(),
                probe_gen: None,
            }
        );

        // Unknown menu IDs must neither focus nor emit.
        let focus_counter_unknown = Arc::clone(&focus_calls);
        super::dispatch_menu_event("unknown_item", Some(&core), move || {
            focus_counter_unknown.fetch_add(1, Ordering::SeqCst);
        });
        assert_eq!(focus_calls.load(Ordering::SeqCst), 1);

        let _ = std::fs::remove_dir_all(&tmp);
    }

    #[test]
    fn exit_request_guard_asks_live_renderer_and_protects_dirty_buffers() {
        // With a live window, always ask the renderer first so in-flight edits
        // cannot race async dirty-count IPC.
        assert!(super::should_intercept_exit_request(false, true, 0));
        assert!(super::should_intercept_exit_request(false, true, 1));
        assert!(super::should_intercept_exit_request(false, true, 3));
        // Without a live window, only intercept if dirty buffers are still recorded.
        assert!(!super::should_intercept_exit_request(false, false, 0));
        assert!(super::should_intercept_exit_request(false, false, 1));
        // Once quit is confirmed, never intercept.
        assert!(!super::should_intercept_exit_request(true, true, 1));
        assert!(!super::should_intercept_exit_request(true, true, 0));
        assert!(!super::should_intercept_exit_request(true, false, 0));
    }

    #[test]
    fn non_macos_close_request_intercepts_before_window_destruction() {
        // Non-macOS must prevent close and ask the renderer while the window is alive,
        // both when dirty buffers are already known and when an edit may be in flight.
        assert_eq!(
            super::close_request_action(false, false, true, 2),
            super::CloseRequestAction::RequestRendererQuit
        );
        assert_eq!(
            super::close_request_action(false, false, true, 0),
            super::CloseRequestAction::RequestRendererQuit
        );
        assert_eq!(
            super::close_request_action(false, false, false, 1),
            super::CloseRequestAction::RequestRendererQuit
        );
        assert_eq!(
            super::close_request_action(false, false, false, 0),
            super::CloseRequestAction::AllowClose
        );
        assert_eq!(
            super::close_request_action(false, true, true, 2),
            super::CloseRequestAction::AllowClose
        );

        // macOS keeps standard hide-on-close until quit is confirmed.
        assert_eq!(
            super::close_request_action(true, false, true, 0),
            super::CloseRequestAction::HideWindow
        );
        assert_eq!(
            super::close_request_action(true, false, true, 2),
            super::CloseRequestAction::HideWindow
        );
        assert_eq!(
            super::close_request_action(true, true, true, 0),
            super::CloseRequestAction::AllowClose
        );
    }

    #[tokio::test]
    async fn live_window_quit_requires_explicit_confirm_quit_not_silence() {
        use std::sync::{
            atomic::{AtomicBool, Ordering},
            Arc,
        };

        let tmp = std::env::temp_dir().join(format!(
            "pt-tauri-explicit-confirm-quit-{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&tmp);
        std::fs::create_dir_all(&tmp).expect("create tempdir");

        let confirmed = Arc::new(AtomicBool::new(false));
        let confirmed_cb = Arc::clone(&confirmed);
        let options = pt_core::CoreOptions {
            state_dir_override: Some(tmp.join("state")),
            polytoken_data_dir_override: Some(tmp.join("data")),
            on_confirm_quit: Some(Arc::new(move || {
                confirmed_cb.store(true, Ordering::SeqCst);
            })),
            ..Default::default()
        };
        let core = pt_core::Core::with_options(options).await.expect("core init");
        let mut rx = core.subscribe();

        // Even when Rust still sees 0 dirty buffers, a live window must intercept exit
        // and request renderer confirmation rather than auto-exiting on silence.
        assert_eq!(core.dirty_buffer_count(), 0);
        assert!(super::should_intercept_exit_request(false, true, 0));
        let pt_core::QuitProbeStart::Started { probe_gen, .. } = core.begin_quit_probe() else {
            panic!("expected Started quit probe");
        };
        core.trigger_menu_action_with_probe_gen("requestQuit", Some(probe_gen));

        let raw = tokio::time::timeout(std::time::Duration::from_secs(2), rx.recv())
            .await
            .expect("requestQuit event within timeout")
            .expect("event payload");
        let parsed: pt_core::BridgeEvent =
            serde_json::from_value(raw).expect("valid BridgeEvent");
        assert_eq!(
            parsed,
            pt_core::BridgeEvent::MenuAction {
                action: "requestQuit".to_string(),
                probe_gen: Some(probe_gen),
            }
        );
        assert!(!confirmed.load(Ordering::SeqCst));

        // Only explicit confirm_quit with matching probe_gen allows native exit.
        let res = core
            .rpc(serde_json::json!({ "type": "confirm_quit", "probe_gen": probe_gen }))
            .await;
        assert_eq!(res["ok"], serde_json::json!(true));
        assert!(confirmed.load(Ordering::SeqCst));
        assert!(core.is_quitting());
        assert!(!super::should_intercept_exit_request(core.is_quitting(), true, 0));

        let _ = std::fs::remove_dir_all(&tmp);
    }

    #[tokio::test]
    async fn unanswered_quit_probe_shows_fallback_dialog_and_never_auto_exits_on_cancel() {
        use std::sync::{
            atomic::{AtomicUsize, Ordering},
            Arc,
        };
        use std::time::Duration;

        let tmp = std::env::temp_dir().join(format!(
            "pt-tauri-quit-fallback-{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&tmp);
        std::fs::create_dir_all(&tmp).expect("create tempdir");

        let confirm_quit_calls = Arc::new(AtomicUsize::new(0));
        let cq = Arc::clone(&confirm_quit_calls);
        let options = pt_core::CoreOptions {
            state_dir_override: Some(tmp.join("state")),
            polytoken_data_dir_override: Some(tmp.join("data")),
            on_confirm_quit: Some(Arc::new(move || {
                cq.fetch_add(1, Ordering::SeqCst);
            })),
            ..Default::default()
        };
        let core = Arc::new(pt_core::Core::with_options(options).await.expect("core init"));

        // Case 1: Unresponsive renderer -> Cancel -> never exits, clears dialog guard,
        // and rejects any stale ack_quit_probe / confirm_quit from that cancelled probe.
        let prompt_calls = Arc::new(AtomicUsize::new(0));
        let exit_calls = Arc::new(AtomicUsize::new(0));

        let pt_core::QuitProbeStart::Started {
            probe_gen: probe1,
            sync_seq_before: sync1,
        } = core.begin_quit_probe()
        else {
            panic!("expected Started for probe1");
        };
        let pc = Arc::clone(&prompt_calls);
        let ec = Arc::clone(&exit_calls);
        let outcome = super::run_quit_probe_fallback(
            Duration::from_millis(15),
            probe1,
            sync1,
            Arc::clone(&core),
            move |dirty_count| {
                assert_eq!(dirty_count, 0);
                pc.fetch_add(1, Ordering::SeqCst);
                pt_core::QuitFallbackChoice::Cancel
            },
            move || {
                ec.fetch_add(1, Ordering::SeqCst);
            },
        )
        .await;
        assert_eq!(outcome, pt_core::QuitFallbackOutcome::Cancelled);
        assert_eq!(prompt_calls.load(Ordering::SeqCst), 1);
        assert_eq!(exit_calls.load(Ordering::SeqCst), 0);
        assert!(!core.is_quitting());
        assert!(!core.is_fallback_dialog_open());
        assert!(core.quit_probe_gen() > probe1);

        // Stale confirm_quit after Cancel must be rejected and must NOT invoke on_confirm_quit.
        let stale_confirm = core
            .rpc(serde_json::json!({ "type": "confirm_quit", "probe_gen": probe1 }))
            .await;
        assert_eq!(stale_confirm["ok"], serde_json::json!(false));
        assert_eq!(stale_confirm["error"]["code"], serde_json::json!("quit_cancelled"));
        assert_eq!(confirm_quit_calls.load(Ordering::SeqCst), 0);

        // Even an unversioned stale confirm_quit is rejected.
        let stale_unversioned = core
            .rpc(serde_json::json!({ "type": "confirm_quit" }))
            .await;
        assert_eq!(stale_unversioned["ok"], serde_json::json!(false));
        assert_eq!(confirm_quit_calls.load(Ordering::SeqCst), 0);

        // Case 2: Renderer responds before timeout (via ack_quit_probe with matching gen) -> skipped.
        let pt_core::QuitProbeStart::Started {
            probe_gen: probe2,
            sync_seq_before: sync2,
        } = core.begin_quit_probe()
        else {
            panic!("expected Started for probe2");
        };
        let core_responder = Arc::clone(&core);
        tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(5)).await;
            let ack = core_responder
                .rpc(serde_json::json!({ "type": "ack_quit_probe", "probe_gen": probe2 }))
                .await;
            assert_eq!(ack["ok"], serde_json::json!(true));
            assert_eq!(ack["data"]["acknowledged"], serde_json::json!(true));
            assert_eq!(ack["data"]["probe_gen"], serde_json::json!(probe2));
        });
        let pc2 = Arc::clone(&prompt_calls);
        let ec2 = Arc::clone(&exit_calls);
        let outcome2 = super::run_quit_probe_fallback(
            Duration::from_millis(40),
            probe2,
            sync2,
            Arc::clone(&core),
            move |_| {
                pc2.fetch_add(1, Ordering::SeqCst);
                pt_core::QuitFallbackChoice::QuitAnyway
            },
            move || {
                ec2.fetch_add(1, Ordering::SeqCst);
            },
        )
        .await;
        assert_eq!(outcome2, pt_core::QuitFallbackOutcome::Skipped);
        assert_eq!(prompt_calls.load(Ordering::SeqCst), 1);
        assert_eq!(exit_calls.load(Ordering::SeqCst), 0);

        // Set dirty count to 2 for Case 3.
        let _ = core
            .rpc(serde_json::json!({ "type": "set_dirty_buffer_count", "count": 2 }))
            .await;

        // Case 3: Unresponsive renderer even with dirty_count == 2 -> Quit Anyway -> exits once.
        let pt_core::QuitProbeStart::Started {
            probe_gen: probe3,
            sync_seq_before: sync3,
        } = core.begin_quit_probe()
        else {
            panic!("expected Started for probe3");
        };
        let observed_dirty = Arc::new(AtomicUsize::new(0));
        let od = Arc::clone(&observed_dirty);
        let pc3 = Arc::clone(&prompt_calls);
        let ec3 = Arc::clone(&exit_calls);
        let outcome3 = super::run_quit_probe_fallback(
            Duration::from_millis(15),
            probe3,
            sync3,
            Arc::clone(&core),
            move |dirty_count| {
                od.store(dirty_count, Ordering::SeqCst);
                pc3.fetch_add(1, Ordering::SeqCst);
                pt_core::QuitFallbackChoice::QuitAnyway
            },
            move || {
                ec3.fetch_add(1, Ordering::SeqCst);
            },
        )
        .await;
        assert_eq!(outcome3, pt_core::QuitFallbackOutcome::ConfirmedQuit);
        assert_eq!(observed_dirty.load(Ordering::SeqCst), 2);
        assert_eq!(prompt_calls.load(Ordering::SeqCst), 2);
        assert_eq!(exit_calls.load(Ordering::SeqCst), 1);
        assert!(core.is_quitting());
        assert!(!core.is_fallback_dialog_open());

        let _ = std::fs::remove_dir_all(&tmp);
    }

    #[tokio::test]
    async fn fallback_dialog_revalidates_atomically_and_coalesces_overlapping_dialogs() {
        use std::sync::{
            atomic::{AtomicUsize, Ordering},
            Arc,
        };
        use std::time::Duration;

        let tmp = std::env::temp_dir().join(format!(
            "pt-tauri-quit-fallback-revalidate-{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&tmp);
        std::fs::create_dir_all(&tmp).expect("create tempdir");

        let options = pt_core::CoreOptions {
            state_dir_override: Some(tmp.join("state")),
            polytoken_data_dir_override: Some(tmp.join("data")),
            ..Default::default()
        };
        let core = Arc::new(pt_core::Core::with_options(options).await.expect("core init"));

        let exit_calls = Arc::new(AtomicUsize::new(0));

        // Case A: Late renderer ack with matching probe_gen arrives WHILE the fallback dialog
        // is open AND an overlapping fallback dialog attempts to open ->
        // overlapping dialog is coalesced/skipped, and stale dialog MUST NOT exit.
        let pt_core::QuitProbeStart::Started {
            probe_gen: probe_a,
            sync_seq_before: sync_a,
        } = core.begin_quit_probe()
        else {
            panic!("expected Started for probe_a");
        };
        let (entered_tx, entered_rx) = tokio::sync::oneshot::channel::<()>();
        let (release_tx, release_rx) = std::sync::mpsc::channel::<()>();
        let ec_a = Arc::clone(&exit_calls);
        let task_a = tokio::spawn(super::run_quit_probe_fallback(
            Duration::from_millis(5),
            probe_a,
            sync_a,
            Arc::clone(&core),
            move |_| {
                let _ = entered_tx.send(());
                let _ = release_rx.recv();
                pt_core::QuitFallbackChoice::QuitAnyway
            },
            move || {
                ec_a.fetch_add(1, Ordering::SeqCst);
            },
        ));
        entered_rx.await.expect("dialog opened");
        assert!(core.is_fallback_dialog_open());

        // Overlapping fallback dialog and concurrent begin_quit_probe must coalesce.
        let overlapping = super::run_quit_probe_fallback(
            Duration::from_millis(1),
            probe_a,
            sync_a,
            Arc::clone(&core),
            |_| panic!("overlapping fallback dialog must never open"),
            || panic!("overlapping fallback dialog must never exit"),
        )
        .await;
        assert_eq!(overlapping, pt_core::QuitFallbackOutcome::Skipped);
        assert_eq!(
            core.begin_quit_probe(),
            pt_core::QuitProbeStart::Coalesced { probe_gen: probe_a }
        );

        // Stale ack (wrong generation) while dialog is open must NOT suppress the dialog.
        let stale_ack = core
            .rpc(serde_json::json!({ "type": "ack_quit_probe", "probe_gen": probe_a + 99 }))
            .await;
        assert_eq!(stale_ack["data"]["acknowledged"], serde_json::json!(false));

        // Matching renderer ack arrives while dialog is open.
        let ack = core
            .rpc(serde_json::json!({ "type": "ack_quit_probe", "probe_gen": probe_a }))
            .await;
        assert_eq!(ack["ok"], serde_json::json!(true));
        assert_eq!(ack["data"]["acknowledged"], serde_json::json!(true));
        let _ = release_tx.send(());
        let outcome_a = task_a.await.expect("task_a");
        assert_eq!(outcome_a, pt_core::QuitFallbackOutcome::Skipped);
        assert_eq!(exit_calls.load(Ordering::SeqCst), 0);
        assert!(!core.is_quitting());
        assert!(!core.is_fallback_dialog_open());

        // Case B: confirm_quit races while fallback dialog is open ->
        // confirm_quit commits is_quitting atomically and fallback returns Skipped (no double exit).
        let pt_core::QuitProbeStart::Started {
            probe_gen: probe_b,
            sync_seq_before: sync_b,
        } = core.begin_quit_probe()
        else {
            panic!("expected Started reusing probe_a");
        };
        assert_eq!(probe_b, probe_a);
        let (entered_tx2, entered_rx2) = tokio::sync::oneshot::channel::<()>();
        let (release_tx2, release_rx2) = std::sync::mpsc::channel::<()>();
        let ec_b = Arc::clone(&exit_calls);
        let task_b = tokio::spawn(super::run_quit_probe_fallback(
            Duration::from_millis(5),
            probe_b,
            sync_b,
            Arc::clone(&core),
            move |_| {
                let _ = entered_tx2.send(());
                let _ = release_rx2.recv();
                pt_core::QuitFallbackChoice::QuitAnyway
            },
            move || {
                ec_b.fetch_add(1, Ordering::SeqCst);
            },
        ));
        entered_rx2.await.expect("dialog B opened");
        let confirm = core
            .rpc(serde_json::json!({ "type": "confirm_quit", "probe_gen": probe_b }))
            .await;
        assert_eq!(confirm["ok"], serde_json::json!(true));
        assert!(core.is_quitting());
        let _ = release_tx2.send(());
        let outcome_b = task_b.await.expect("task_b");
        assert_eq!(outcome_b, pt_core::QuitFallbackOutcome::Skipped);
        assert_eq!(exit_calls.load(Ordering::SeqCst), 0);
        assert!(!core.is_fallback_dialog_open());

        let _ = std::fs::remove_dir_all(&tmp);
    }

    #[tokio::test]
    async fn unavailable_fallback_dialog_arms_then_exits_on_repeat_quit() {
        use std::sync::{
            atomic::{AtomicUsize, Ordering},
            Arc,
        };
        use std::time::Duration;

        let tmp = std::env::temp_dir().join(format!(
            "pt-tauri-quit-fallback-unavailable-{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&tmp);
        std::fs::create_dir_all(&tmp).expect("create tempdir");

        let options = pt_core::CoreOptions {
            state_dir_override: Some(tmp.join("state")),
            polytoken_data_dir_override: Some(tmp.join("data")),
            ..Default::default()
        };
        let core = Arc::new(pt_core::Core::with_options(options).await.expect("core init"));

        let exit_calls = Arc::new(AtomicUsize::new(0));

        // First unresponsive attempt with no dialog binary arms force-quit without exiting.
        let pt_core::QuitProbeStart::Started {
            probe_gen: probe1,
            sync_seq_before: sync1,
        } = core.begin_quit_probe()
        else {
            panic!("expected Started for probe1");
        };
        let ec1 = Arc::clone(&exit_calls);
        let outcome1 = super::run_quit_probe_fallback(
            Duration::from_millis(5),
            probe1,
            sync1,
            Arc::clone(&core),
            |_| pt_core::QuitFallbackChoice::DialogUnavailable,
            move || {
                ec1.fetch_add(1, Ordering::SeqCst);
            },
        )
        .await;
        assert_eq!(outcome1, pt_core::QuitFallbackOutcome::ArmedForRepeatQuit);
        assert_eq!(exit_calls.load(Ordering::SeqCst), 0);
        assert!(!core.is_quitting());

        // Second unresponsive attempt within arm window exits cleanly instead of deadlocking.
        let pt_core::QuitProbeStart::Started {
            probe_gen: probe2,
            sync_seq_before: sync2,
        } = core.begin_quit_probe()
        else {
            panic!("expected Started for probe2");
        };
        let ec2 = Arc::clone(&exit_calls);
        let outcome2 = super::run_quit_probe_fallback(
            Duration::from_millis(5),
            probe2,
            sync2,
            Arc::clone(&core),
            |_| pt_core::QuitFallbackChoice::DialogUnavailable,
            move || {
                ec2.fetch_add(1, Ordering::SeqCst);
            },
        )
        .await;
        assert_eq!(outcome2, pt_core::QuitFallbackOutcome::ConfirmedQuit);
        assert_eq!(exit_calls.load(Ordering::SeqCst), 1);
        assert!(core.is_quitting());

        let _ = std::fs::remove_dir_all(&tmp);
    }

    #[tokio::test]
    async fn dirty_buffer_sync_seq_advances_on_dirty_count_and_confirm_quit() {
        let tmp = std::env::temp_dir().join(format!(
            "pt-tauri-dirty-seq-{}",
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
        assert_eq!(core.dirty_buffer_count(), 0);
        let seq0 = core.dirty_buffer_sync_seq();

        let _ = core
            .rpc(serde_json::json!({ "type": "set_dirty_buffer_count", "count": 2 }))
            .await;
        assert_eq!(core.dirty_buffer_count(), 2);
        let seq1 = core.dirty_buffer_sync_seq();
        assert!(seq1 > seq0);

        let pt_core::QuitProbeStart::Started { probe_gen, .. } = core.begin_quit_probe() else {
            panic!("expected Started");
        };
        let res = core
            .rpc(serde_json::json!({ "type": "confirm_quit", "probe_gen": probe_gen }))
            .await;
        assert_eq!(res["ok"], serde_json::json!(true));
        assert_eq!(core.dirty_buffer_count(), 0);
        let seq2 = core.dirty_buffer_sync_seq();
        assert!(seq2 > seq1);

        let _ = std::fs::remove_dir_all(&tmp);
    }

    #[test]
    fn window_geometry_clamps_offscreen_monitors_and_roundtrips_disk() {
        let primary = super::MonitorRect {
            x: 0,
            y: 0,
            width: 1920,
            height: 1080,
        };
        let secondary = super::MonitorRect {
            x: 1920,
            y: 0,
            width: 2560,
            height: 1440,
        };

        // Valid window on secondary monitor stays on secondary monitor.
        let on_secondary = super::WindowGeometry {
            x: 2100,
            y: 120,
            width: 1200,
            height: 800,
            maximized: false,
            fullscreen: false,
        };
        assert_eq!(
            super::clamp_window_geometry(&on_secondary, &[primary, secondary], 760, 520),
            on_secondary
        );

        // When secondary monitor is unplugged, window clamps onto primary monitor.
        let clamped = super::clamp_window_geometry(&on_secondary, &[primary], 760, 520);
        assert_eq!(clamped.x, 720);
        assert_eq!(clamped.y, 120);
        assert_eq!(clamped.width, 1200);
        assert_eq!(clamped.height, 800);

        // Undersized / oversized windows clamp to [min, monitor] bounds and keep flags.
        let extreme = super::WindowGeometry {
            x: -500,
            y: -200,
            width: 4000,
            height: 300,
            maximized: true,
            fullscreen: false,
        };
        let clamped_extreme = super::clamp_window_geometry(&extreme, &[primary], 760, 520);
        assert_eq!(
            clamped_extreme,
            super::WindowGeometry {
                x: 0,
                y: 0,
                width: 1920,
                height: 520,
                maximized: true,
                fullscreen: false,
            }
        );

        // Round-trip save/load.
        let tmp = std::env::temp_dir().join(format!("pt-tauri-win-geom-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&tmp);
        let path = tmp.join("window-state.json");
        super::save_window_geometry(&path, &clamped_extreme);
        assert_eq!(super::load_window_geometry(&path), Some(clamped_extreme));
        let _ = std::fs::remove_dir_all(&tmp);
    }

    #[test]
    fn check_for_updates_menu_item_and_update_commit_restart_state() {
        assert_eq!(
            super::menu_action_for_id("checkForUpdates"),
            Some("checkForUpdates")
        );

        let is_quitting = std::sync::atomic::AtomicBool::new(false);
        let relaunch_slot: std::sync::Mutex<Option<std::path::PathBuf>> =
            std::sync::Mutex::new(None);
        assert!(!is_quitting.load(std::sync::atomic::Ordering::SeqCst));
        assert!(relaunch_slot.lock().unwrap().is_none());

        super::commit_update_restart_state(
            &is_quitting,
            &relaunch_slot,
            None,
            std::path::PathBuf::from("/Applications/Polytome.app"),
        );
        assert!(is_quitting.load(std::sync::atomic::Ordering::SeqCst));
        assert_eq!(
            relaunch_slot.lock().unwrap().as_deref(),
            Some(std::path::Path::new("/Applications/Polytome.app"))
        );
    }

    #[test]
    fn ordinary_exit_is_deferred_during_install_and_cleared_for_deferred_normal_exit() {
        let cs = super::updater::InstallCriticalSection::new();
        assert!(!super::should_defer_exit_for_install(false, &cs));

        assert!(cs.enter_install());
        assert!(super::should_defer_exit_for_install(false, &cs));
        // Coordinated exit after install sets is_quitting=true and is never deferred.
        assert!(!super::should_defer_exit_for_install(true, &cs));

        assert_eq!(
            cs.finish_install_failure(),
            super::updater::InstallFinishAction::CompleteDeferredExit
        );
        assert!(!super::should_defer_exit_for_install(false, &cs));

        let is_quitting = std::sync::atomic::AtomicBool::new(false);
        let relaunch_slot: std::sync::Mutex<Option<std::path::PathBuf>> =
            std::sync::Mutex::new(Some(std::path::PathBuf::from("/Applications/Polytome.app")));
        super::commit_deferred_normal_exit_state(&is_quitting, &relaunch_slot, None);
        assert!(is_quitting.load(std::sync::atomic::Ordering::SeqCst));
        assert!(relaunch_slot.lock().unwrap().is_none());
    }

    #[test]
    fn resolves_bundled_ssh_helper_dir_from_app_bundle_exe() {
        let tmp = std::env::temp_dir().join(format!(
            "pt-tauri-helper-dir-{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&tmp);
        let macos_dir = tmp.join("Polytome.app/Contents/MacOS");
        let helper_dir = tmp.join("Polytome.app/Contents/Resources/ssh-helper");
        std::fs::create_dir_all(&macos_dir).unwrap();
        let exe = macos_dir.join("pt-tauri");

        // Absent before Resources/ssh-helper exists.
        assert_eq!(super::resolve_bundled_helper_dir_from_exe(Some(&exe)), None);

        // Present once Resources/ssh-helper directory exists.
        std::fs::create_dir_all(&helper_dir).unwrap();
        assert_eq!(
            super::resolve_bundled_helper_dir_from_exe(Some(&exe)),
            Some(helper_dir)
        );
        let _ = std::fs::remove_dir_all(&tmp);
    }
}
