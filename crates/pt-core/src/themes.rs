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
            &[],
        ),
        entry(
            "boringcyberpunk",
            "Boring Cyberpunk",
            ThemeSource::PolytokenBuiltin,
            &[],
        ),
        entry("rose-pine", "Rose Pine", ThemeSource::PolytokenBuiltin, &[]),
    ]
}
