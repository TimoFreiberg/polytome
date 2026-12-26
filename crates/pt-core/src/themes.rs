//! Polytoken theme discovery, YAML v1 resolution, and config loading.
//!
//! Follows Polytoken's `tui.theme-file` and `tui.theme` (`dark` | `light` | `auto`),
//! loads built-in Polytoken themes from the installed `polytoken` binary (cached
//! once per binary path, with a single honest `default` fallback when unavailable)
//! and user YAML theme files from `<config_dir>/themes/*.yaml`.

use std::collections::{BTreeMap, HashMap};
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::{Mutex, OnceLock};

use pt_bridge::{ThemeCatalogEntry, ThemeSource};
use serde_json::{Map, Value};

#[derive(Debug, Clone)]
pub(crate) struct ResolvedThemes {
    pub themes: Vec<ThemeCatalogEntry>,
    pub configured_theme_id: Option<String>,
    pub configured_theme_variant: Option<String>,
}

static BUILTIN_THEME_CACHE: OnceLock<Mutex<HashMap<PathBuf, Vec<ThemeCatalogEntry>>>> =
    OnceLock::new();

/// Discover Polytoken themes and configured theme/variant from config.yaml.
/// Intended to be invoked off the async executor (e.g. via `tokio::task::spawn_blocking`).
pub(crate) fn load_themes(
    polytoken_bin: Option<&Path>,
    config_dir: Option<&Path>,
) -> ResolvedThemes {
    let mut configured_theme_file: Option<String> = None;
    let mut configured_theme_variant: Option<String> = None;

    if let Some(dir) = config_dir {
        let cfg_path = dir.join("config.yaml");
        if let Ok(raw) = std::fs::read_to_string(&cfg_path) {
            if let Ok(doc) = parse_yaml(&raw) {
                if let Some(tui) = doc.get("tui").and_then(Value::as_object) {
                    if let Some(tf) = tui
                        .get("theme-file")
                        .or_else(|| tui.get("theme_file"))
                        .and_then(Value::as_str)
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                    {
                        configured_theme_file = Some(tf.to_string());
                    }
                    if let Some(tv) = tui
                        .get("theme")
                        .and_then(Value::as_str)
                        .map(|s| s.trim().to_ascii_lowercase())
                        .filter(|s| matches!(s.as_str(), "dark" | "light" | "auto"))
                    {
                        configured_theme_variant = Some(tv);
                    }
                }
            }
        }
    }

    let mut by_id: BTreeMap<String, ThemeCatalogEntry> = BTreeMap::new();

    // 1. Built-in Polytoken themes from the installed binary (cached once per binary path).
    //    If unavailable, expose a single honest Polytoken Default fallback.
    let builtins = load_cached_builtin_themes(polytoken_bin);
    if builtins.is_empty() {
        let fallback = fallback_default_theme();
        by_id.insert(fallback.id.clone(), fallback);
    } else {
        for entry in builtins {
            by_id.insert(entry.id.clone(), entry);
        }
    }

    // Apply Polytome's default surface/focus overrides (soft dark grey ramp + high-contrast
    // light selection/focus ring) before user YAML themes load, so a user's themes/default.yaml
    // still takes precedence and overrides do not leak into other themes.
    if let Some(entry) = by_id.get_mut("default") {
        apply_polytome_default_overrides(entry);
    }

    // 2. User YAML themes in <config_dir>/themes/*.yaml / *.yml.
    if let Some(dir) = config_dir {
        let themes_dir = dir.join("themes");
        if let Ok(entries) = std::fs::read_dir(&themes_dir) {
            let mut paths: Vec<PathBuf> = entries
                .filter_map(|e| e.ok().map(|e| e.path()))
                .filter(|p| {
                    p.is_file()
                        && matches!(
                            p.extension().and_then(|s| s.to_str()),
                            Some("yaml" | "yml")
                        )
                })
                .collect();
            paths.sort();
            for path in paths {
                if let Some(id) = path.file_stem().and_then(|s| s.to_str()) {
                    if let Ok(raw) = std::fs::read_to_string(&path) {
                        if let Some(entry) =
                            parse_polytoken_theme_yaml(id, ThemeSource::PolytokenUser, &raw)
                        {
                            by_id.insert(entry.id.clone(), entry);
                        }
                    }
                }
            }
        }
    }

    // 3. Resolve configured `tui.theme-file`: either a discovered identity or an explicit YAML file path.
    let mut configured_theme_id = None;
    if let Some(tf) = configured_theme_file.as_deref() {
        if by_id.contains_key(tf) {
            configured_theme_id = Some(tf.to_string());
        } else {
            let candidate = expand_tilde_or_relative(tf, config_dir);
            if candidate.is_file() {
                if let Ok(raw) = std::fs::read_to_string(&candidate) {
                    let id = candidate
                        .file_stem()
                        .and_then(|s| s.to_str())
                        .unwrap_or("custom")
                        .to_string();
                    if let Some(entry) =
                        parse_polytoken_theme_yaml(&id, ThemeSource::PolytokenUser, &raw)
                    {
                        configured_theme_id = Some(entry.id.clone());
                        by_id.insert(entry.id.clone(), entry);
                    }
                }
            }
        }
    }

    // Order: `default` first, then other built-ins, then user themes alphabetically.
    let mut themes = Vec::with_capacity(by_id.len());
    if let Some(def) = by_id.remove("default") {
        themes.push(def);
    }
    let mut builtin_rest = Vec::new();
    let mut users = Vec::new();
    for (_, entry) in by_id {
        if entry.source == ThemeSource::PolytokenBuiltin {
            builtin_rest.push(entry);
        } else {
            users.push(entry);
        }
    }
    themes.extend(builtin_rest);
    themes.extend(users);

    ResolvedThemes {
        themes,
        configured_theme_id: configured_theme_id.or_else(|| Some("default".to_string())),
        configured_theme_variant: configured_theme_variant.or_else(|| Some("auto".to_string())),
    }
}

/// Resolve the Polytoken config directory used for theme discovery.
///
/// Precedence:
/// 1. When `polytoken_data_dir_override` is `Some`, check only the isolated sibling `<data>/../config`
///    directory (if it exists) and never read ambient operator config env vars.
/// 2. Otherwise preserve `themes.rs`'s distinct `POLYTOKEN_CONFIG_DIR` override when nonblank.
/// 3. Otherwise delegate to [`pt_fleet::resolve_polytoken_config_root_with_env`]
///    (`POLYTOKEN_CONFIG_PATH` literally -> `XDG_CONFIG_HOME/polytoken` -> `HOME/.config/polytoken`).
pub(crate) fn default_polytoken_config_dir(
    polytoken_data_dir_override: Option<&Path>,
) -> Option<PathBuf> {
    if polytoken_data_dir_override.is_some() {
        return default_polytoken_config_dir_with_env(
            polytoken_data_dir_override,
            None,
            &pt_fleet::AmbientConfigEnv::default(),
        );
    }
    let config_dir_env = std::env::var("POLYTOKEN_CONFIG_DIR").ok();
    default_polytoken_config_dir_with_env(
        None,
        config_dir_env.as_deref(),
        &pt_fleet::AmbientConfigEnv::from_process(),
    )
}

fn default_polytoken_config_dir_with_env(
    polytoken_data_dir_override: Option<&Path>,
    polytoken_config_dir_env: Option<&str>,
    ambient: &pt_fleet::AmbientConfigEnv,
) -> Option<PathBuf> {
    // In isolated test runs with a custom data dir, do not touch the operator's ~/.config/polytoken.
    if let Some(data_dir) = polytoken_data_dir_override {
        return data_dir
            .parent()
            .map(|p| p.join("config"))
            .filter(|p| p.is_dir());
    }
    if let Some(explicit) = polytoken_config_dir_env
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        return Some(PathBuf::from(explicit));
    }
    pt_fleet::resolve_polytoken_config_root_with_env(None, None, ambient)
        .map(|resolved| resolved.config_dir)
}

fn expand_tilde_or_relative(raw: &str, config_dir: Option<&Path>) -> PathBuf {
    if let Some(rest) = raw.strip_prefix("~/") {
        if let Some(home) = std::env::var_os("HOME") {
            return PathBuf::from(home).join(rest);
        }
    }
    let p = PathBuf::from(raw);
    if p.is_absolute() {
        p
    } else if let Some(dir) = config_dir {
        dir.join(p)
    } else {
        p
    }
}

fn load_cached_builtin_themes(polytoken_bin: Option<&Path>) -> Vec<ThemeCatalogEntry> {
    let Some(bin) = polytoken_bin else {
        return Vec::new();
    };
    let resolved = pt_fleet::resolve_executable(bin, "polytoken");
    if !resolved.is_file() {
        return Vec::new();
    }
    let cache = BUILTIN_THEME_CACHE.get_or_init(|| Mutex::new(HashMap::new()));
    if let Ok(guard) = cache.lock() {
        if let Some(cached) = guard.get(&resolved) {
            return cached.clone();
        }
    }
    let loaded = load_builtin_themes_from_binary(&resolved);
    if !loaded.is_empty() {
        if let Ok(mut guard) = cache.lock() {
            guard.insert(resolved, loaded.clone());
        }
    }
    loaded
}

fn load_builtin_themes_from_binary(bin: &Path) -> Vec<ThemeCatalogEntry> {
    let ids = discover_builtin_theme_ids(bin).unwrap_or_else(|| {
        vec![
            "default".to_string(),
            "boringcyberpunk".to_string(),
            "rose-pine".to_string(),
        ]
    });
    let augmented_path = pt_fleet::augmented_path_os();
    let mut out = Vec::new();
    for id in ids {
        let uri = format!("polytoken://themes/{id}.yaml");
        let Ok(cmd_out) = Command::new(bin)
            .env("PATH", &augmented_path)
            .args(["vfs", "cat", &uri])
            .output()
        else {
            continue;
        };
        if !cmd_out.status.success() {
            continue;
        }
        let Ok(yaml) = String::from_utf8(cmd_out.stdout) else {
            continue;
        };
        if let Some(entry) = parse_polytoken_theme_yaml(&id, ThemeSource::PolytokenBuiltin, &yaml) {
            out.push(entry);
        }
    }
    out
}

fn discover_builtin_theme_ids(bin: &Path) -> Option<Vec<String>> {
    let output = Command::new(bin)
        .env("PATH", pt_fleet::augmented_path_os())
        .args(["theme", "list", "--format", "json"])
        .output()
        .ok()?;
    if !output.status.success() {
        return None;
    }
    let parsed: Value = serde_json::from_slice(&output.stdout).ok()?;
    let ids: Vec<String> = parsed
        .as_array()?
        .iter()
        .filter(|item| item.get("source").and_then(Value::as_str) == Some("built-in"))
        .filter_map(|item| item.get("identity").and_then(Value::as_str))
        .map(str::to_string)
        .collect();
    if ids.is_empty() {
        None
    } else {
        Some(ids)
    }
}

fn parse_yaml(raw: &str) -> Result<Value, serde_yaml_ng::Error> {
    serde_yaml_ng::from_str::<Value>(raw)
}

/// Parse a Polytoken v1 YAML theme file and resolve both dark and light CSS token maps.
pub(crate) fn parse_polytoken_theme_yaml(
    id: &str,
    source: ThemeSource,
    raw_yaml: &str,
) -> Option<ThemeCatalogEntry> {
    let doc = parse_yaml(raw_yaml).ok()?;
    let title = doc
        .get("title")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(id)
        .to_string();

    let mut dark_tokens = default_dark_tokens();
    let mut light_tokens = default_light_tokens();

    if let Some(dark_sec) = doc.get("dark").and_then(Value::as_object) {
        apply_variant_section(&doc, dark_sec, &mut dark_tokens);
    }
    if let Some(light_sec) = doc.get("light").and_then(Value::as_object) {
        apply_variant_section(&doc, light_sec, &mut light_tokens);
    }

    Some(ThemeCatalogEntry {
        id: id.to_string(),
        title,
        source,
        tokens: dark_tokens.clone(),
        dark_tokens,
        light_tokens,
    })
}

fn apply_variant_section(
    doc: &Value,
    section: &Map<String, Value>,
    out: &mut BTreeMap<String, String>,
) {
    let fg = |name: &str| -> Option<String> {
        let style = section.get(name)?;
        resolve_color(doc, style.get("fg")?, 0)
    };
    let bg = |name: &str| -> Option<String> {
        let style = section.get(name)?;
        resolve_color(doc, style.get("bg")?, 0)
    };

    let mut set = |css_key: &str, val: Option<String>| {
        if let Some(v) = val {
            out.insert(css_key.to_string(), v);
        }
    };

    // Surfaces
    let app_bg = bg("app_background");
    let float_bg = bg("floating_window_background");
    let card_bg = bg("assistant_message_background").or_else(|| bg("user_message_background"));
    let status_bg = bg("status_bar_block");
    set("bg", app_bg.clone());
    set("rail", float_bg.or_else(|| app_bg.clone()));
    set("box", card_bg);
    set("status-bg", status_bg);

    // Base text & chrome
    set("fg", fg("body"));
    set("mut", fg("muted"));
    set("dim", fg("dim").or_else(|| fg("muted")));
    set("line", fg("border"));
    set("line-focus", fg("border_focused").or_else(|| fg("border")));
    let accent = fg("accent");
    set("accent", accent.clone());
    set("gold", accent);

    // Semantic statuses
    set("error", fg("error"));
    set("warning", fg("warning"));
    set("success", fg("success"));
    set("info", fg("info"));

    // Selection & focus
    set("sel", bg("selected"));
    set("focus-ring", bg("focus_ring"));
    set("prompt-sel", bg("prompt_selection").or_else(|| bg("selected")));

    // Inline Markdown
    set("link", fg("link").or_else(|| fg("info")));
    set("code-inline", fg("code_inline"));
    set("muted-emph", fg("muted_emphasis").or_else(|| fg("muted")));

    // Diffs
    set("diff-add", fg("diff_added").or_else(|| fg("success")));
    set("diff-del", fg("diff_removed").or_else(|| fg("error")));
    set("diff-ctx", fg("diff_context").or_else(|| fg("muted")));
    set("diff-hunk", fg("diff_hunk_header").or_else(|| fg("info")));

    // Syntax highlighting
    set("syn-keyword", fg("code_keyword"));
    set("syn-string", fg("code_string"));
    set("syn-comment", fg("code_comment"));
    set("syn-literal", fg("code_literal"));
    set("syn-type", fg("code_type"));
    set("syn-function", fg("code_function"));
    set("syn-operator", fg("code_operator"));
    set("syn-number", fg("code_number"));
    set("syn-punctuation", fg("code_punctuation"));

    // Prompt, composer modes & chrome roles
    set("ref-ok", fg("prompt_reference_resolved"));
    set("ref-err", fg("prompt_reference_unresolved"));
    set("goal-accent", fg("goal_accent"));
    set("facet-chrome", fg("facet_chrome"));
    set("ask-chrome", fg("ask_user_question_chrome"));
    set("subagent-chrome", fg("subagent_chrome"));
    set("monitor-ok", fg("status_bar_monitor"));
    set("monitor-bp", fg("status_bar_monitor_bypass_plus"));
    set("cmd-bg", bg("command_mode_background"));
    set("slash-bg", bg("slash_mode_background"));
    set("slash-fg", fg("slash_mode_foreground"));
}

fn resolve_color(doc: &Value, node: &Value, depth: u8) -> Option<String> {
    if depth > 12 {
        return None;
    }
    match node {
        Value::String(s) => {
            let trimmed = s.trim();
            if trimmed.starts_with('#') && (trimmed.len() == 7 || trimmed.len() == 4) {
                Some(trimmed.to_string())
            } else {
                None
            }
        }
        Value::Object(map) => {
            if let Some(ptr) = map.get("$ref").and_then(Value::as_str) {
                let target = resolve_json_pointer(doc, ptr)?;
                return resolve_color(doc, target, depth + 1);
            }
            if let Some(rgb) = map.get("rgb") {
                return resolve_rgb(rgb);
            }
            if let Some(hsv) = map.get("hsv").and_then(Value::as_array) {
                if hsv.len() == 3 {
                    let h = hsv[0].as_f64()?;
                    let s = hsv[1].as_f64()?;
                    let v = hsv[2].as_f64()?;
                    return Some(hsv_to_hex(h, s, v));
                }
            }
            None
        }
        _ => None,
    }
}

fn resolve_rgb(val: &Value) -> Option<String> {
    match val {
        Value::String(s) => {
            let t = s.trim();
            if t.starts_with('#') && (t.len() == 7 || t.len() == 4) {
                Some(t.to_string())
            } else {
                None
            }
        }
        Value::Array(arr) if arr.len() == 3 => {
            let r = arr[0].as_u64()?.min(255) as u8;
            let g = arr[1].as_u64()?.min(255) as u8;
            let b = arr[2].as_u64()?.min(255) as u8;
            Some(format!("#{r:02x}{g:02x}{b:02x}"))
        }
        _ => None,
    }
}

fn hsv_to_hex(h: f64, s: f64, v: f64) -> String {
    let h = ((h % 360.0) + 360.0) % 360.0;
    let s = s.clamp(0.0, 1.0);
    let v = v.clamp(0.0, 1.0);
    let c = v * s;
    let x = c * (1.0 - (((h / 60.0) % 2.0) - 1.0).abs());
    let m = v - c;
    let (r1, g1, b1) = if h < 60.0 {
        (c, x, 0.0)
    } else if h < 120.0 {
        (x, c, 0.0)
    } else if h < 180.0 {
        (0.0, c, x)
    } else if h < 240.0 {
        (0.0, x, c)
    } else if h < 300.0 {
        (x, 0.0, c)
    } else {
        (c, 0.0, x)
    };
    let r = ((r1 + m) * 255.0).round().clamp(0.0, 255.0) as u8;
    let g = ((g1 + m) * 255.0).round().clamp(0.0, 255.0) as u8;
    let b = ((b1 + m) * 255.0).round().clamp(0.0, 255.0) as u8;
    format!("#{r:02x}{g:02x}{b:02x}")
}

fn resolve_json_pointer<'a>(doc: &'a Value, ptr: &str) -> Option<&'a Value> {
    let stripped = ptr.strip_prefix("#/").or_else(|| ptr.strip_prefix('/'))?;
    let mut cur = doc;
    for seg in stripped.split('/') {
        let key = seg.replace("~1", "/").replace("~0", "~");
        cur = cur.get(&key)?;
    }
    Some(cur)
}

const POLYTOME_DEFAULT_DARK_OVERRIDES: &[(&str, &str)] = &[
    ("bg", "#181818"),
    ("rail", "#212121"),
    ("box", "#2d2d2d"),
    ("status-bg", "#303030"),
    ("mut", "#afafaf"),
    ("dim", "#9b9b9b"),
    ("line", "#414141"),
    ("line-focus", "#5d5d5d"),
    ("muted-emph", "#afafaf"),
    ("syn-comment", "#9b9b9b"),
];

const POLYTOME_DEFAULT_LIGHT_OVERRIDES: &[(&str, &str)] = &[
    ("mut", "#5c5c5c"),
    ("dim", "#646464"),
    ("muted-emph", "#5c5c5c"),
    ("syn-comment", "#646464"),
    ("sel", "#c7ddf7"),
    ("focus-ring", "#2678e4"),
    ("prompt-sel", "#c7ddf7"),
];

fn apply_polytome_default_overrides(entry: &mut ThemeCatalogEntry) {
    for &(key, value) in POLYTOME_DEFAULT_DARK_OVERRIDES {
        entry.dark_tokens.insert(key.to_string(), value.to_string());
    }
    for &(key, value) in POLYTOME_DEFAULT_LIGHT_OVERRIDES {
        entry
            .light_tokens
            .insert(key.to_string(), value.to_string());
    }
    entry.tokens = entry.dark_tokens.clone();
}

fn token_map(pairs: &[(&str, &str)]) -> BTreeMap<String, String> {
    pairs
        .iter()
        .map(|(k, v)| ((*k).to_string(), (*v).to_string()))
        .collect()
}

fn default_dark_tokens() -> BTreeMap<String, String> {
    token_map(&[
        ("bg", "#000000"),
        ("rail", "#121212"),
        ("box", "#1b1b1b"),
        ("status-bg", "#2d2d2d"),
        ("fg", "#dcdcdc"),
        ("mut", "#969696"),
        ("dim", "#969696"),
        ("line", "#505050"),
        ("line-focus", "#505050"),
        ("accent", "#78c8ff"),
        ("gold", "#78c8ff"),
        ("error", "#ff6464"),
        ("warning", "#ffb432"),
        ("success", "#50dc50"),
        ("info", "#64b4ff"),
        ("sel", "#465a82"),
        ("focus-ring", "#142d5a"),
        ("prompt-sel", "#465a82"),
        ("link", "#64b4ff"),
        ("code-inline", "#ff8cb4"),
        ("muted-emph", "#969696"),
        ("diff-add", "#50dc50"),
        ("diff-del", "#ff6464"),
        ("diff-ctx", "#b4b4b4"),
        ("diff-hunk", "#64b4ff"),
        ("syn-keyword", "#78a0ff"),
        ("syn-string", "#64dc64"),
        ("syn-comment", "#8c8c8c"),
        ("syn-literal", "#ffa550"),
        ("syn-type", "#50c8dc"),
        ("syn-function", "#dcc850"),
        ("syn-operator", "#c8c8c8"),
        ("syn-number", "#dc78dc"),
        ("syn-punctuation", "#bebebe"),
        ("ref-ok", "#9bebaa"),
        ("ref-err", "#ff9696"),
        ("goal-accent", "#c8a0ff"),
        ("facet-chrome", "#ebbe78"),
        ("ask-chrome", "#ff82e6"),
        ("subagent-chrome", "#a0e6f5"),
        ("monitor-ok", "#50c878"),
        ("monitor-bp", "#50c8dc"),
        ("cmd-bg", "#301818"),
        ("slash-bg", "#181830"),
        ("slash-fg", "#739bf5"),
    ])
}

fn default_light_tokens() -> BTreeMap<String, String> {
    token_map(&[
        ("bg", "#ffffff"),
        ("rail", "#ffffff"),
        ("box", "#eeeeee"),
        ("status-bg", "#e1e1e1"),
        ("fg", "#1e1e1e"),
        ("mut", "#5c5c5c"),
        ("dim", "#646464"),
        ("line", "#b4b4b4"),
        ("line-focus", "#000000"),
        ("accent", "#0064dc"),
        ("gold", "#0064dc"),
        ("error", "#b40000"),
        ("warning", "#b45a00"),
        ("success", "#008200"),
        ("info", "#005ac8"),
        ("sel", "#c7ddf7"),
        ("focus-ring", "#2678e4"),
        ("prompt-sel", "#c7ddf7"),
        ("link", "#0050c8"),
        ("code-inline", "#820050"),
        ("muted-emph", "#5c5c5c"),
        ("diff-add", "#007800"),
        ("diff-del", "#b40000"),
        ("diff-ctx", "#505050"),
        ("diff-hunk", "#0050b4"),
        ("syn-keyword", "#0000b4"),
        ("syn-string", "#008200"),
        ("syn-comment", "#646464"),
        ("syn-literal", "#c86400"),
        ("syn-type", "#0082b4"),
        ("syn-function", "#825a00"),
        ("syn-operator", "#323232"),
        ("syn-number", "#960096"),
        ("syn-punctuation", "#3c3c3c"),
        ("ref-ok", "#005f28"),
        ("ref-err", "#a00000"),
        ("goal-accent", "#8246c8"),
        ("facet-chrome", "#5f411e"),
        ("ask-chrome", "#961478"),
        ("subagent-chrome", "#145a6e"),
        ("monitor-ok", "#00783c"),
        ("monitor-bp", "#0096aa"),
        ("cmd-bg", "#ffebeb"),
        ("slash-bg", "#ebebff"),
        ("slash-fg", "#2850c8"),
    ])
}

fn fallback_default_theme() -> ThemeCatalogEntry {
    let dark = default_dark_tokens();
    let light = default_light_tokens();
    ThemeCatalogEntry {
        id: "default".to_string(),
        title: "Polytoken Default".to_string(),
        source: ThemeSource::PolytokenBuiltin,
        tokens: dark.clone(),
        dark_tokens: dark,
        light_tokens: light,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_polytoken_yaml_with_hsv_rgb_block_lists_and_refs() {
        let block_yaml = r##"
version: 1
title: Block
dark:
  body:
    fg:
      rgb:
        - 1
        - 2
        - 3
  app_background:
    bg: {rgb: [0, 0, 0]}
light:
  body:
    fg: {rgb: [1, 2, 3]}
  app_background:
    bg: {rgb: [255, 255, 255]}
"##;
        let block = parse_polytoken_theme_yaml("block", ThemeSource::PolytokenUser, block_yaml)
            .expect("parse block.yaml");
        assert_eq!(block.dark_tokens.get("fg").map(String::as_str), Some("#010203"));
        assert_eq!(block.light_tokens.get("fg").map(String::as_str), Some("#010203"));
        assert_eq!(block.dark_tokens.get("bg").map(String::as_str), Some("#000000"));
        assert_eq!(block.light_tokens.get("bg").map(String::as_str), Some("#ffffff"));

        let yaml = r##"
version: 1
title: Quiet Alloy
palette:
  dark:
    text:
      body: { rgb: "#efede9" }
      muted: { hsv: [0.0, 0.0, 0.70] }
    surface:
      app: { rgb: "#202022" }
      floating: { rgb: "#181819" }
      card: { rgb: "#242426" }
    chrome:
      accent: { rgb: "#e5c486" }
      border: { rgb: "#38383a" }
  light:
    text:
      body: { rgb: "#302f2a" }
    surface:
      app: { rgb: "#fcfaf5" }
dark:
  body:
    fg:
      $ref: "#/palette/dark/text/body"
  muted:
    fg:
      $ref: "#/palette/dark/text/muted"
  app_background:
    bg:
      $ref: "#/palette/dark/surface/app"
  floating_window_background:
    bg:
      $ref: "#/palette/dark/surface/floating"
  assistant_message_background:
    bg:
      $ref: "#/palette/dark/surface/card"
  accent:
    fg:
      $ref: "#/palette/dark/chrome/accent"
  border:
    fg:
      $ref: "#/palette/dark/chrome/border"
light:
  body:
    fg:
      $ref: "#/palette/light/text/body"
  app_background:
    bg:
      $ref: "#/palette/light/surface/app"
"##;
        let entry = parse_polytoken_theme_yaml("quiet-alloy", ThemeSource::PolytokenUser, yaml)
            .expect("parse quiet-alloy");
        assert_eq!(entry.dark_tokens.get("bg").map(String::as_str), Some("#202022"));
        assert_eq!(entry.dark_tokens.get("rail").map(String::as_str), Some("#181819"));
        assert_eq!(entry.dark_tokens.get("fg").map(String::as_str), Some("#efede9"));
        assert_eq!(entry.dark_tokens.get("accent").map(String::as_str), Some("#e5c486"));
        assert_eq!(entry.dark_tokens.get("mut").map(String::as_str), Some("#b3b3b3"));
        assert_eq!(entry.light_tokens.get("bg").map(String::as_str), Some("#fcfaf5"));
        assert_eq!(entry.light_tokens.get("fg").map(String::as_str), Some("#302f2a"));
    }

    #[test]
    fn default_polytoken_config_dir_preserves_config_dir_env_and_shared_fallback() {
        let ambient = pt_fleet::AmbientConfigEnv {
            polytoken_config_path: Some("/ambient/config-path".into()),
            polytoken_data_dir: None,
            polytoken_data_path: None,
            xdg_config_home: Some("/ambient/xdg".into()),
            home: Some(std::ffi::OsString::from("/ambient/home")),
        };

        // POLYTOKEN_CONFIG_DIR remains distinct and takes precedence in themes.rs when set.
        assert_eq!(
            default_polytoken_config_dir_with_env(None, Some("/theme/config-dir"), &ambient),
            Some(PathBuf::from("/theme/config-dir"))
        );

        // When POLYTOKEN_CONFIG_DIR is blank/unset, falls back to shared resolver precedence:
        // POLYTOKEN_CONFIG_PATH literally -> XDG_CONFIG_HOME/polytoken -> HOME/.config/polytoken.
        assert_eq!(
            default_polytoken_config_dir_with_env(None, Some("   "), &ambient),
            Some(PathBuf::from("/ambient/config-path"))
        );

        let xdg_only = pt_fleet::AmbientConfigEnv {
            polytoken_config_path: None,
            polytoken_data_dir: None,
            polytoken_data_path: None,
            xdg_config_home: Some("/ambient/xdg".into()),
            home: Some(std::ffi::OsString::from("/ambient/home")),
        };
        assert_eq!(
            default_polytoken_config_dir_with_env(None, None, &xdg_only),
            Some(PathBuf::from("/ambient/xdg/polytoken"))
        );

        let home_only = pt_fleet::AmbientConfigEnv {
            polytoken_config_path: None,
            polytoken_data_dir: None,
            polytoken_data_path: None,
            xdg_config_home: None,
            home: Some(std::ffi::OsString::from("/ambient/home")),
        };
        assert_eq!(
            default_polytoken_config_dir_with_env(None, None, &home_only),
            Some(PathBuf::from("/ambient/home/.config/polytoken"))
        );

        // Isolated data_dir_override ignores ambient env and only returns existing sibling config dir.
        let tmp = std::env::temp_dir().join(format!("pt-themes-cfg-{}", uuid::Uuid::new_v4().simple()));
        let data_dir = tmp.join("data");
        std::fs::create_dir_all(&data_dir).expect("mkdir data");
        assert_eq!(
            default_polytoken_config_dir_with_env(Some(&data_dir), Some("/theme/config-dir"), &ambient),
            None
        );
        let sibling_cfg = tmp.join("config");
        std::fs::create_dir_all(&sibling_cfg).expect("mkdir sibling config");
        assert_eq!(
            default_polytoken_config_dir_with_env(Some(&data_dir), Some("/theme/config-dir"), &ambient),
            Some(sibling_cfg)
        );
        let _ = std::fs::remove_dir_all(&tmp);
    }

    #[test]
    fn load_themes_fallback_applies_soft_dark_overrides_to_default() {
        let resolved = load_themes(None, None);
        let def = resolved
            .themes
            .iter()
            .find(|t| t.id == "default")
            .expect("fallback default theme");
        assert_eq!(def.source, ThemeSource::PolytokenBuiltin);
        for &(key, expected) in POLYTOME_DEFAULT_DARK_OVERRIDES {
            assert_eq!(
                def.dark_tokens.get(key).map(String::as_str),
                Some(expected),
                "dark_tokens[{key}]"
            );
            assert_eq!(
                def.tokens.get(key).map(String::as_str),
                Some(expected),
                "tokens[{key}]"
            );
        }
        // Foreground, accents, and light theme remain unchanged.
        assert_eq!(def.dark_tokens.get("fg").map(String::as_str), Some("#dcdcdc"));
        assert_eq!(def.dark_tokens.get("accent").map(String::as_str), Some("#78c8ff"));
        assert_eq!(def.dark_tokens.get("code-inline").map(String::as_str), Some("#ff8cb4"));
        assert_eq!(def.light_tokens.get("bg").map(String::as_str), Some("#ffffff"));
        assert_eq!(def.light_tokens.get("fg").map(String::as_str), Some("#1e1e1e"));
        assert_eq!(def.tokens, def.dark_tokens);
    }

    #[cfg(unix)]
    #[test]
    fn load_themes_binary_path_applies_soft_dark_overrides_only_to_default() {
        use std::os::unix::fs::PermissionsExt;

        let tmp = std::env::temp_dir().join(format!(
            "pt-themes-bin-{}",
            uuid::Uuid::new_v4().simple()
        ));
        std::fs::create_dir_all(&tmp).expect("mkdir tmp");
        let bin = tmp.join("polytoken-fake");
        let script = r##"#!/bin/sh
if [ "$1" = "theme" ] && [ "$2" = "list" ]; then
  printf '[{"identity":"default","source":"built-in"},{"identity":"other","source":"built-in"}]\n'
  exit 0
fi
if [ "$1" = "vfs" ] && [ "$2" = "cat" ] && [ "$3" = "polytoken://themes/default.yaml" ]; then
  cat <<'EOF'
version: 1
title: Polytoken Default
dark:
  app_background:
    bg: { rgb: "#000000" }
  floating_window_background:
    bg: { rgb: "#121212" }
  body:
    fg: { rgb: "#dcdcdc" }
  accent:
    fg: { rgb: "#78c8ff" }
light:
  app_background:
    bg: { rgb: "#ffffff" }
EOF
  exit 0
fi
if [ "$1" = "vfs" ] && [ "$2" = "cat" ] && [ "$3" = "polytoken://themes/other.yaml" ]; then
  cat <<'EOF'
version: 1
title: Other Builtin
dark:
  body:
    fg: { rgb: "#eeeeee" }
light:
  app_background:
    bg: { rgb: "#fafafa" }
EOF
  exit 0
fi
exit 1
"##;
        std::fs::write(&bin, script).expect("write fake binary");
        std::fs::set_permissions(&bin, std::fs::Permissions::from_mode(0o755))
            .expect("chmod fake binary");

        let resolved = load_themes(Some(&bin), None);
        let def = resolved
            .themes
            .iter()
            .find(|t| t.id == "default")
            .expect("binary default theme");
        assert_eq!(def.source, ThemeSource::PolytokenBuiltin);
        for &(key, expected) in POLYTOME_DEFAULT_DARK_OVERRIDES {
            assert_eq!(
                def.dark_tokens.get(key).map(String::as_str),
                Some(expected),
                "binary default dark_tokens[{key}]"
            );
            assert_eq!(
                def.tokens.get(key).map(String::as_str),
                Some(expected),
                "binary default tokens[{key}]"
            );
        }
        assert_eq!(def.dark_tokens.get("accent").map(String::as_str), Some("#78c8ff"));
        assert_eq!(def.light_tokens.get("bg").map(String::as_str), Some("#ffffff"));

        // Non-default built-in themes must not receive POLYTOME_DEFAULT_DARK_OVERRIDES.
        let other = resolved
            .themes
            .iter()
            .find(|t| t.id == "other")
            .expect("other builtin theme");
        assert_eq!(other.dark_tokens.get("bg").map(String::as_str), Some("#000000"));
        assert_eq!(other.dark_tokens.get("rail").map(String::as_str), Some("#121212"));
        assert_eq!(other.dark_tokens.get("fg").map(String::as_str), Some("#eeeeee"));

        let _ = std::fs::remove_dir_all(&tmp);
    }

    #[test]
    fn load_themes_user_default_yaml_takes_precedence_over_soft_dark_overrides() {
        let tmp = std::env::temp_dir().join(format!(
            "pt-themes-user-default-{}",
            uuid::Uuid::new_v4().simple()
        ));
        let themes_dir = tmp.join("themes");
        std::fs::create_dir_all(&themes_dir).expect("mkdir themes");
        let user_yaml = r##"
version: 1
title: Custom Default
dark:
  app_background:
    bg: { rgb: "#050505" }
  floating_window_background:
    bg: { rgb: "#0a0a0a" }
  body:
    fg: { rgb: "#f0f0f0" }
light:
  app_background:
    bg: { rgb: "#fcfcfc" }
"##;
        std::fs::write(themes_dir.join("default.yaml"), user_yaml).expect("write user default.yaml");

        let resolved = load_themes(None, Some(&tmp));
        let def = resolved
            .themes
            .iter()
            .find(|t| t.id == "default")
            .expect("user default theme");
        assert_eq!(def.source, ThemeSource::PolytokenUser);
        assert_eq!(def.title, "Custom Default");
        assert_eq!(def.dark_tokens.get("bg").map(String::as_str), Some("#050505"));
        assert_eq!(def.dark_tokens.get("rail").map(String::as_str), Some("#0a0a0a"));
        assert_eq!(def.tokens.get("bg").map(String::as_str), Some("#050505"));
        // Unspecified tokens in user YAML inherit Polytoken's default_dark_tokens(), not Polytome's overrides.
        assert_eq!(def.dark_tokens.get("box").map(String::as_str), Some("#1b1b1b"));
        assert_eq!(def.light_tokens.get("bg").map(String::as_str), Some("#fcfcfc"));

        let _ = std::fs::remove_dir_all(&tmp);
    }

    fn hex_relative_luminance(hex: &str) -> f64 {
        let hex = hex.strip_prefix('#').expect("hex prefix");
        assert_eq!(hex.len(), 6, "expected 6-digit hex color: #{hex}");
        let chan = |start: usize| {
            let v = u8::from_str_radix(&hex[start..start + 2], 16).expect("hex byte") as f64 / 255.0;
            if v <= 0.03928 {
                v / 12.92
            } else {
                ((v + 0.055) / 1.055).powf(2.4)
            }
        };
        0.2126 * chan(0) + 0.7152 * chan(2) + 0.0722 * chan(4)
    }

    fn contrast_ratio(a: &str, b: &str) -> f64 {
        let la = hex_relative_luminance(a);
        let lb = hex_relative_luminance(b);
        let (hi, lo) = if la >= lb { (la, lb) } else { (lb, la) };
        (hi + 0.05) / (lo + 0.05)
    }

    #[test]
    fn default_light_selection_and_focus_ring_have_clear_contrast_and_respect_user_overrides() {
        // 1. Fallback default light theme uses soft blue accent selection and high-contrast focus ring.
        let resolved = load_themes(None, None);
        let def = resolved
            .themes
            .iter()
            .find(|t| t.id == "default")
            .expect("fallback default theme");
        let sel = def.light_tokens.get("sel").expect("light sel");
        let prompt_sel = def.light_tokens.get("prompt-sel").expect("light prompt-sel");
        let focus_ring = def.light_tokens.get("focus-ring").expect("light focus-ring");
        let bg = def.light_tokens.get("bg").expect("light bg");
        let box_bg = def.light_tokens.get("box").expect("light box");

        assert_eq!(sel, "#c7ddf7");
        assert_eq!(prompt_sel, "#c7ddf7");
        assert_eq!(focus_ring, "#2678e4");
        assert!(
            contrast_ratio(focus_ring, bg) >= 3.0,
            "light focus-ring {focus_ring} on bg {bg} should meet 3:1 non-text contrast"
        );
        assert!(
            contrast_ratio(focus_ring, box_bg) >= 3.0,
            "light focus-ring {focus_ring} on box {box_bg} should meet 3:1 non-text contrast"
        );

        // 2. Explicit user YAML overrides for light selected / focus_ring / prompt_selection are preserved.
        let tmp = std::env::temp_dir().join(format!(
            "pt-themes-light-override-{}",
            uuid::Uuid::new_v4().simple()
        ));
        let themes_dir = tmp.join("themes");
        std::fs::create_dir_all(&themes_dir).expect("mkdir themes");
        let user_yaml = r##"
version: 1
title: Custom Light Focus
light:
  selected:
    bg: { rgb: "#d8f0dc" }
  focus_ring:
    bg: { rgb: "#1d6f42" }
  prompt_selection:
    bg: { rgb: "#c4e8ca" }
"##;
        std::fs::write(themes_dir.join("default.yaml"), user_yaml).expect("write user default.yaml");

        let custom = load_themes(None, Some(&tmp));
        let user_def = custom
            .themes
            .iter()
            .find(|t| t.id == "default")
            .expect("user default theme");
        assert_eq!(user_def.light_tokens.get("sel").map(String::as_str), Some("#d8f0dc"));
        assert_eq!(
            user_def.light_tokens.get("focus-ring").map(String::as_str),
            Some("#1d6f42")
        );
        assert_eq!(
            user_def.light_tokens.get("prompt-sel").map(String::as_str),
            Some("#c4e8ca")
        );

        let _ = std::fs::remove_dir_all(&tmp);
    }

    #[cfg(unix)]
    #[test]
    fn binary_default_light_overrides_legacy_polytoken_selection_and_focus_ring() {
        use std::os::unix::fs::PermissionsExt;

        let tmp = std::env::temp_dir().join(format!(
            "pt-themes-bin-light-{}",
            uuid::Uuid::new_v4().simple()
        ));
        std::fs::create_dir_all(&tmp).expect("mkdir tmp");
        let bin = tmp.join("polytoken-fake-light");
        let script = r##"#!/bin/sh
if [ "$1" = "theme" ] && [ "$2" = "list" ]; then
  printf '[{"identity":"default","source":"built-in"}]\n'
  exit 0
fi
if [ "$1" = "vfs" ] && [ "$2" = "cat" ] && [ "$3" = "polytoken://themes/default.yaml" ]; then
  cat <<'EOF'
version: 1
title: Polytoken Default
light:
  app_background:
    bg: { rgb: "#ffffff" }
  selected:
    bg: { rgb: "#ffe696" }
  focus_ring:
    bg: { rgb: "#e1eeff" }
  prompt_selection:
    bg: { rgb: "#ffe696" }
EOF
  exit 0
fi
exit 1
"##;
        std::fs::write(&bin, script).expect("write fake binary");
        std::fs::set_permissions(&bin, std::fs::Permissions::from_mode(0o755))
            .expect("chmod fake binary");

        let resolved = load_themes(Some(&bin), None);
        let def = resolved
            .themes
            .iter()
            .find(|t| t.id == "default")
            .expect("binary default theme");
        for &(key, expected) in POLYTOME_DEFAULT_LIGHT_OVERRIDES {
            assert_eq!(
                def.light_tokens.get(key).map(String::as_str),
                Some(expected),
                "binary default light_tokens[{key}]"
            );
        }

        let _ = std::fs::remove_dir_all(&tmp);
    }

    #[test]
    fn default_light_secondary_text_meets_wcag_aa_contrast_across_light_surfaces() {
        let resolved = load_themes(None, None);
        let def = resolved
            .themes
            .iter()
            .find(|t| t.id == "default")
            .expect("fallback default theme");
        let surfaces = [
            ("bg", def.light_tokens.get("bg").expect("light bg").as_str()),
            ("box", def.light_tokens.get("box").expect("light box").as_str()),
            (
                "status-bg",
                def.light_tokens
                    .get("status-bg")
                    .expect("light status-bg")
                    .as_str(),
            ),
        ];
        for token in ["mut", "dim", "muted-emph", "syn-comment"] {
            let fg = def
                .light_tokens
                .get(token)
                .unwrap_or_else(|| panic!("missing light token {token}"));
            for (surface_name, bg) in surfaces {
                let ratio = contrast_ratio(fg, bg);
                assert!(
                    ratio >= 4.5,
                    "light {token} ({fg}) on {surface_name} ({bg}) has contrast {ratio:.2}:1 (< 4.5:1)"
                );
            }
        }
        // Dark theme secondary ramp stays untouched.
        assert_eq!(def.dark_tokens.get("mut").map(String::as_str), Some("#afafaf"));
        assert_eq!(def.dark_tokens.get("dim").map(String::as_str), Some("#9b9b9b"));
    }
}
