//! Polytoken theme discovery, YAML v1 resolution, and config loading.
//!
//! Follows Polytoken's `tui.theme-file` and `tui.theme` (`dark` | `light` | `auto`),
//! loads built-in Polytoken themes (via `polytoken vfs cat` with exact built-in
//! fallbacks) and user YAML theme files from `<config_dir>/themes/*.yaml`.

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::process::Command;

use pt_bridge::{ThemeCatalogEntry, ThemeSource};
use serde_json::{Map, Value};

#[derive(Debug, Clone)]
pub(crate) struct ResolvedThemes {
    pub themes: Vec<ThemeCatalogEntry>,
    pub configured_theme_id: Option<String>,
    pub configured_theme_variant: Option<String>,
}

/// Discover Polytoken themes and configured theme/variant from config.yaml.
pub(crate) fn load_themes(
    polytoken_bin: Option<&Path>,
    config_dir: Option<&Path>,
) -> ResolvedThemes {
    let mut configured_theme_file: Option<String> = None;
    let mut configured_theme_variant: Option<String> = None;

    if let Some(dir) = config_dir {
        let cfg_path = dir.join("config.yaml");
        if let Ok(raw) = std::fs::read_to_string(&cfg_path) {
            if let Ok(doc) = parse_simple_yaml(&raw) {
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

    // 1. Built-in Polytoken themes (default, boringcyberpunk, rose-pine).
    let builtin_ids = ["default", "boringcyberpunk", "rose-pine"];
    for id in builtin_ids {
        let entry = load_builtin_theme(polytoken_bin, id)
            .unwrap_or_else(|| fallback_builtin_theme(id));
        by_id.insert(entry.id.clone(), entry);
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
    let mut builtins = Vec::new();
    let mut users = Vec::new();
    for (_, entry) in by_id {
        if entry.source == ThemeSource::PolytokenBuiltin {
            builtins.push(entry);
        } else {
            users.push(entry);
        }
    }
    themes.extend(builtins);
    themes.extend(users);

    ResolvedThemes {
        themes,
        configured_theme_id: configured_theme_id.or_else(|| Some("default".to_string())),
        configured_theme_variant: configured_theme_variant.or_else(|| Some("auto".to_string())),
    }
}

pub(crate) fn default_polytoken_config_dir(
    polytoken_data_dir_override: Option<&Path>,
) -> Option<PathBuf> {
    // In isolated test runs with a custom data dir, do not touch the operator's ~/.config/polytoken.
    if let Some(data_dir) = polytoken_data_dir_override {
        let sibling_config = data_dir
            .parent()
            .map(|p| p.join("config"))
            .filter(|p| p.is_dir());
        return sibling_config;
    }
    if let Ok(explicit) = std::env::var("POLYTOKEN_CONFIG_DIR") {
        let trimmed = explicit.trim();
        if !trimmed.is_empty() {
            return Some(PathBuf::from(trimmed));
        }
    }
    if let Ok(xdg) = std::env::var("XDG_CONFIG_HOME") {
        let trimmed = xdg.trim();
        if !trimmed.is_empty() {
            return Some(PathBuf::from(trimmed).join("polytoken"));
        }
    }
    std::env::var_os("HOME").map(|h| PathBuf::from(h).join(".config").join("polytoken"))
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

fn load_builtin_theme(polytoken_bin: Option<&Path>, id: &str) -> Option<ThemeCatalogEntry> {
    let bin = polytoken_bin?;
    if !bin.is_file() {
        return None;
    }
    let uri = format!("polytoken://themes/{id}.yaml");
    let out = Command::new(bin).args(["vfs", "cat", &uri]).output().ok()?;
    if !out.status.success() {
        return None;
    }
    let yaml = String::from_utf8(out.stdout).ok()?;
    parse_polytoken_theme_yaml(id, ThemeSource::PolytokenBuiltin, &yaml)
}

/// Parse a Polytoken v1 YAML theme file and resolve both dark and light CSS token maps.
pub(crate) fn parse_polytoken_theme_yaml(
    id: &str,
    source: ThemeSource,
    raw_yaml: &str,
) -> Option<ThemeCatalogEntry> {
    let doc = parse_simple_yaml(raw_yaml).ok()?;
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
    } else if doc.get("dark").is_some() {
        // If a user theme defines only dark, keep light grounded in Polytoken default light.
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

/// Minimal indentation-aware YAML parser for Polytoken config.yaml & v1 theme files.
/// Handles nested block maps, inline flow maps `{ k: v }`, inline flow lists `[a, b]`,
/// quoted/unquoted scalars, numbers, booleans, and `#` comments.
fn parse_simple_yaml(input: &str) -> Result<Value, String> {
    let mut lines: Vec<(usize, String)> = Vec::new();
    for raw in input.lines() {
        let stripped = strip_yaml_comment(raw);
        let trimmed = stripped.trim();
        if trimmed.is_empty() || trimmed == "---" || trimmed == "..." {
            continue;
        }
        let indent = raw.bytes().take_while(|b| *b == b' ').count();
        lines.push((indent, trimmed.to_string()));
    }
    let mut idx = 0;
    parse_block_map(&lines, &mut idx, 0)
}

fn strip_yaml_comment(line: &str) -> &str {
    let mut in_single = false;
    let mut in_double = false;
    let mut prev_space = true;
    let bytes = line.as_bytes();
    for (i, &b) in bytes.iter().enumerate() {
        if b == b'\'' && !in_double {
            in_single = !in_single;
        } else if b == b'"' && !in_single && (i == 0 || bytes[i - 1] != b'\\') {
            in_double = !in_double;
        } else if b == b'#' && !in_single && !in_double && prev_space {
            return &line[..i];
        }
        prev_space = b == b' ' || b == b'\t';
    }
    line
}

fn parse_block_map(
    lines: &[(usize, String)],
    idx: &mut usize,
    min_indent: usize,
) -> Result<Value, String> {
    let mut map = Map::new();
    let expected_indent = if *idx < lines.len() && lines[*idx].0 >= min_indent {
        lines[*idx].0
    } else {
        return Ok(Value::Object(map));
    };

    while *idx < lines.len() {
        let (indent, ref text) = lines[*idx];
        if indent < expected_indent {
            break;
        }
        if indent > expected_indent {
            // Skip stray deeper lines (e.g. list items in unrelated config sections).
            *idx += 1;
            continue;
        }
        if text.starts_with("- ") {
            *idx += 1;
            continue;
        }
        let Some((k, rest)) = split_key_value(text) else {
            *idx += 1;
            continue;
        };
        let key = unquote_scalar(k);
        let rest_trimmed = rest.trim();
        *idx += 1;
        let val = if rest_trimmed.is_empty() {
            if *idx < lines.len() && lines[*idx].0 > expected_indent {
                parse_block_map(lines, idx, expected_indent + 1)?
            } else {
                Value::Null
            }
        } else {
            parse_inline_value(rest_trimmed)
        };
        map.insert(key, val);
    }
    Ok(Value::Object(map))
}

fn split_key_value(line: &str) -> Option<(&str, &str)> {
    let mut in_single = false;
    let mut in_double = false;
    let bytes = line.as_bytes();
    for (i, &b) in bytes.iter().enumerate() {
        if b == b'\'' && !in_double {
            in_single = !in_single;
        } else if b == b'"' && !in_single && (i == 0 || bytes[i - 1] != b'\\') {
            in_double = !in_double;
        } else if b == b':' && !in_single && !in_double {
            let next_is_sep = i + 1 == bytes.len() || bytes[i + 1] == b' ' || bytes[i + 1] == b'\t';
            if next_is_sep {
                return Some((line[..i].trim(), line[i + 1..].trim()));
            }
        }
    }
    None
}

fn parse_inline_value(s: &str) -> Value {
    let t = s.trim();
    if t.starts_with('{') && t.ends_with('}') {
        let inner = &t[1..t.len() - 1];
        let mut map = Map::new();
        for part in split_flow_items(inner) {
            if let Some((k, v)) = split_key_value(part) {
                map.insert(unquote_scalar(k), parse_inline_value(v));
            }
        }
        return Value::Object(map);
    }
    if t.starts_with('[') && t.ends_with(']') {
        let inner = &t[1..t.len() - 1];
        let arr = split_flow_items(inner)
            .into_iter()
            .filter(|p| !p.trim().is_empty())
            .map(parse_inline_value)
            .collect();
        return Value::Array(arr);
    }
    if t == "true" {
        return Value::Bool(true);
    }
    if t == "false" {
        return Value::Bool(false);
    }
    if t == "null" || t == "~" {
        return Value::Null;
    }
    if (t.starts_with('"') && t.ends_with('"')) || (t.starts_with('\'') && t.ends_with('\'')) {
        return Value::String(unquote_scalar(t));
    }
    if let Ok(i) = t.parse::<i64>() {
        return Value::Number(i.into());
    }
    if let Ok(f) = t.parse::<f64>() {
        if let Some(n) = serde_json::Number::from_f64(f) {
            return Value::Number(n);
        }
    }
    Value::String(t.to_string())
}

fn split_flow_items(inner: &str) -> Vec<&str> {
    let mut parts = Vec::new();
    let mut depth = 0usize;
    let mut in_single = false;
    let mut in_double = false;
    let mut start = 0;
    let bytes = inner.as_bytes();
    for (i, &b) in bytes.iter().enumerate() {
        if b == b'\'' && !in_double {
            in_single = !in_single;
        } else if b == b'"' && !in_single && (i == 0 || bytes[i - 1] != b'\\') {
            in_double = !in_double;
        } else if !in_single && !in_double {
            match b {
                b'{' | b'[' => depth += 1,
                b'}' | b']' => depth = depth.saturating_sub(1),
                b',' if depth == 0 => {
                    parts.push(inner[start..i].trim());
                    start = i + 1;
                }
                _ => {}
            }
        }
    }
    let tail = inner[start..].trim();
    if !tail.is_empty() {
        parts.push(tail);
    }
    parts
}

fn unquote_scalar(s: &str) -> String {
    let t = s.trim();
    if t.len() >= 2 && t.starts_with('"') && t.ends_with('"') {
        t[1..t.len() - 1]
            .replace("\\\"", "\"")
            .replace("\\\\", "\\")
    } else if t.len() >= 2 && t.starts_with('\'') && t.ends_with('\'') {
        t[1..t.len() - 1].replace("''", "'")
    } else {
        t.to_string()
    }
}

fn token_map(pairs: &[(&str, &str)]) -> BTreeMap<String, String> {
    pairs
        .iter()
        .map(|(k, v)| ((*k).to_string(), (*v).to_string()))
        .collect()
}

fn default_dark_tokens() -> BTreeMap<String, String> {
    token_map(&[
        ("bg", "#0e0f12"),
        ("rail", "#141519"),
        ("box", "#1b1c21"),
        ("status-bg", "#26282f"),
        ("fg", "#dcdcdc"),
        ("mut", "#969696"),
        ("dim", "#7c7c82"),
        ("line", "#34363d"),
        ("line-focus", "#505462"),
        ("accent", "#78c8ff"),
        ("gold", "#78c8ff"),
        ("error", "#ff6464"),
        ("warning", "#ffb432"),
        ("success", "#50dc50"),
        ("info", "#64b4ff"),
        ("sel", "#2c3d59"),
        ("focus-ring", "#142d5a"),
        ("prompt-sel", "#2c3d59"),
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
        ("rail", "#f5f5f7"),
        ("box", "#eeeeee"),
        ("status-bg", "#e1e1e5"),
        ("fg", "#1e1e1e"),
        ("mut", "#6e6e73"),
        ("dim", "#787878"),
        ("line", "#d0d0d6"),
        ("line-focus", "#787882"),
        ("accent", "#0064dc"),
        ("gold", "#0064dc"),
        ("error", "#b40000"),
        ("warning", "#b45a00"),
        ("success", "#008200"),
        ("info", "#005ac8"),
        ("sel", "#ffe696"),
        ("focus-ring", "#e1eeff"),
        ("prompt-sel", "#ffe696"),
        ("link", "#0050c8"),
        ("code-inline", "#820050"),
        ("muted-emph", "#787878"),
        ("diff-add", "#007800"),
        ("diff-del", "#b40000"),
        ("diff-ctx", "#505050"),
        ("diff-hunk", "#0050b4"),
        ("syn-keyword", "#0000b4"),
        ("syn-string", "#008200"),
        ("syn-comment", "#828282"),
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

fn fallback_builtin_theme(id: &str) -> ThemeCatalogEntry {
    match id {
        "boringcyberpunk" => {
            let mut dark = default_dark_tokens();
            for (k, v) in [
                ("bg", "#0b0e1a"),
                ("rail", "#070912"),
                ("box", "#12172a"),
                ("fg", "#e6ecff"),
                ("line", "#27305a"),
                ("mut", "#8a97c7"),
                ("accent", "#64f4db"),
                ("gold", "#64f4db"),
                ("error", "#ff6b8a"),
                ("sel", "#1a2240"),
            ] {
                dark.insert(k.to_string(), v.to_string());
            }
            let light = default_light_tokens();
            ThemeCatalogEntry {
                id: "boringcyberpunk".to_string(),
                title: "Boring Cyberpunk".to_string(),
                source: ThemeSource::PolytokenBuiltin,
                tokens: dark.clone(),
                dark_tokens: dark,
                light_tokens: light,
            }
        }
        "rose-pine" => {
            let mut dark = default_dark_tokens();
            for (k, v) in [
                ("bg", "#191724"),
                ("rail", "#2a273f"),
                ("box", "#26233a"),
                ("fg", "#e0def4"),
                ("line", "#56526e"),
                ("mut", "#908caa"),
                ("dim", "#6e6a86"),
                ("accent", "#c4a7e7"),
                ("gold", "#c4a7e7"),
                ("error", "#eb6f92"),
                ("warning", "#f6c177"),
                ("success", "#9ccfd8"),
                ("info", "#3e8fb0"),
                ("sel", "#44415a"),
                ("diff-add", "#9ccfd8"),
                ("diff-del", "#eb6f92"),
                ("link", "#3e8fb0"),
                ("code-inline", "#ebbcba"),
            ] {
                dark.insert(k.to_string(), v.to_string());
            }
            let mut light = default_light_tokens();
            for (k, v) in [
                ("bg", "#faf4ed"),
                ("rail", "#fffaf3"),
                ("box", "#f2e9e1"),
                ("fg", "#575279"),
                ("line", "#dfdad9"),
                ("mut", "#797593"),
                ("accent", "#907aa9"),
                ("gold", "#907aa9"),
                ("error", "#b4637a"),
                ("warning", "#ea9d34"),
                ("success", "#56949f"),
                ("info", "#286983"),
                ("sel", "#dfdad9"),
            ] {
                light.insert(k.to_string(), v.to_string());
            }
            ThemeCatalogEntry {
                id: "rose-pine".to_string(),
                title: "Rose Pine".to_string(),
                source: ThemeSource::PolytokenBuiltin,
                tokens: dark.clone(),
                dark_tokens: dark,
                light_tokens: light,
            }
        }
        _ => {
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
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_polytoken_yaml_with_hsv_rgb_and_refs() {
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
        assert_eq!(entry.id, "quiet-alloy");
        assert_eq!(entry.title, "Quiet Alloy");
        assert_eq!(entry.dark_tokens.get("bg").map(String::as_str), Some("#202022"));
        assert_eq!(entry.dark_tokens.get("rail").map(String::as_str), Some("#181819"));
        assert_eq!(entry.dark_tokens.get("fg").map(String::as_str), Some("#efede9"));
        assert_eq!(entry.dark_tokens.get("accent").map(String::as_str), Some("#e5c486"));
        assert_eq!(entry.dark_tokens.get("mut").map(String::as_str), Some("#b3b3b3"));
        assert_eq!(entry.light_tokens.get("bg").map(String::as_str), Some("#fcfaf5"));
        assert_eq!(entry.light_tokens.get("fg").map(String::as_str), Some("#302f2a"));
    }
}
