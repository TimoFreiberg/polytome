//! Bootstrap theme catalog: GUI presets plus built-in Polytoken themes.

use std::collections::BTreeMap;

use pt_bridge::{ThemeCatalogEntry, ThemeSource};

fn entry(id: &str, title: &str, source: ThemeSource, tokens: &[(&str, &str)]) -> ThemeCatalogEntry {
    let tokens = tokens
        .iter()
        .map(|(key, value)| ((*key).to_string(), (*value).to_string()))
        .collect::<BTreeMap<_, _>>();
    ThemeCatalogEntry {
        id: id.to_string(),
        title: title.to_string(),
        source,
        tokens,
    }
}

/// GUI preset themes and the built-in themes shipped with Polytoken.
pub(crate) fn catalog_themes() -> Vec<ThemeCatalogEntry> {
    vec![
        entry(
            "alloy",
            "Alloy",
            ThemeSource::GuiPreset,
            &[
                ("bg", "#202022"),
                ("rail", "#181819"),
                ("box", "#242426"),
                ("fg", "#efede9"),
                ("line", "#38383a"),
                ("mut", "#b5b4b8"),
                ("gold", "#e5c486"),
                ("error", "#ef9a83"),
                ("sel", "#323130"),
            ],
        ),
        entry(
            "copper",
            "Copper",
            ThemeSource::GuiPreset,
            &[
                ("bg", "#201d1b"),
                ("rail", "#171514"),
                ("box", "#272321"),
                ("gold", "#e7a37e"),
                ("sel", "#392c27"),
            ],
        ),
        entry(
            "paper",
            "Paper",
            ThemeSource::GuiPreset,
            &[
                ("bg", "#fcfaf5"),
                ("rail", "#f2efe7"),
                ("box", "#fffdf9"),
                ("fg", "#302f2a"),
                ("line", "#e1ded4"),
                ("mut", "#766e61"),
                ("gold", "#a0442a"),
                ("error", "#b64332"),
                ("sel", "#e7dfd1"),
            ],
        ),
        entry(
            "default",
            "Polytoken Default",
            ThemeSource::PolytokenBuiltin,
            &[
                ("bg", "#17181c"),
                ("rail", "#111215"),
                ("box", "#1e2026"),
                ("fg", "#e8e6e3"),
                ("line", "#2e3038"),
                ("mut", "#9a9ca6"),
                ("gold", "#d9a441"),
                ("error", "#e2725b"),
                ("sel", "#282b33"),
            ],
        ),
        entry(
            "boringcyberpunk",
            "Boring Cyberpunk",
            ThemeSource::PolytokenBuiltin,
            &[
                ("bg", "#0b0e1a"),
                ("rail", "#070912"),
                ("box", "#12172a"),
                ("fg", "#e6ecff"),
                ("line", "#27305a"),
                ("mut", "#8a97c7"),
                ("gold", "#64f4db"),
                ("error", "#ff6b8a"),
                ("sel", "#1a2240"),
            ],
        ),
        entry(
            "rose-pine",
            "Rose Pine",
            ThemeSource::PolytokenBuiltin,
            &[
                ("bg", "#191724"),
                ("rail", "#1f1d2e"),
                ("box", "#26233a"),
                ("fg", "#e0def4"),
                ("line", "#403d52"),
                ("mut", "#908caa"),
                ("gold", "#f6c177"),
                ("error", "#eb6f92"),
                ("sel", "#2a273f"),
            ],
        ),
    ]
}
