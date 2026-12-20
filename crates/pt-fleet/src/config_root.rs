//! Shared Polytoken configuration root resolution for `pt-fleet` and `pt-core`.
//!
//! Precedence:
//! 1. Explicit isolated config directory (`explicit_config_dir`), when `Some` and non-empty.
//! 2. If a data override (`data_dir_override`, `POLYTOKEN_DATA_DIR`, or `POLYTOKEN_DATA_PATH`)
//!    is active WITHOUT a matching config override, ambient lookup and watching are disabled
//!    (`None`), so isolated runs never read operator config.
//! 3. Nonblank `POLYTOKEN_CONFIG_PATH` used literally as a directory (no `/polytoken` suffix).
//! 4. Nonblank `XDG_CONFIG_HOME` + `/polytoken`.
//! 5. Nonempty `HOME` + `/.config/polytoken`.
//!
//! `config_file` is always `config_dir.join("config.yaml")`.
//!
//! Note: `pt-core::themes` retains its separate `POLYTOKEN_CONFIG_DIR` check before falling back
//! to this shared resolver; `pt-core::prompt_history` and local Polytoken spawn env resolution
//! use this exact upstream Polytoken precedence without consulting `POLYTOKEN_CONFIG_DIR`.

use std::ffi::{OsStr, OsString};
use std::path::{Path, PathBuf};

/// Resolved Polytoken configuration directory and `config.yaml` path.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ResolvedPolytokenConfig {
    /// Resolved configuration root directory.
    pub config_dir: PathBuf,
    /// `<config_dir>/config.yaml`.
    pub config_file: PathBuf,
    /// Whether the config root came from an explicit isolated override.
    pub isolated: bool,
}

impl ResolvedPolytokenConfig {
    fn from_dir(config_dir: PathBuf, isolated: bool) -> Self {
        let config_file = config_dir.join("config.yaml");
        Self {
            config_dir,
            config_file,
            isolated,
        }
    }
}

/// Snapshot of ambient environment variables consulted during config-root resolution.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct AmbientConfigEnv {
    pub polytoken_config_path: Option<String>,
    pub polytoken_data_dir: Option<String>,
    pub polytoken_data_path: Option<String>,
    pub xdg_config_home: Option<String>,
    pub home: Option<OsString>,
}

impl AmbientConfigEnv {
    /// Capture the current process environment variables relevant to Polytoken config resolution.
    pub fn from_process() -> Self {
        Self {
            polytoken_config_path: std::env::var("POLYTOKEN_CONFIG_PATH").ok(),
            polytoken_data_dir: std::env::var("POLYTOKEN_DATA_DIR").ok(),
            polytoken_data_path: std::env::var("POLYTOKEN_DATA_PATH").ok(),
            xdg_config_home: std::env::var("XDG_CONFIG_HOME").ok(),
            home: std::env::var_os("HOME"),
        }
    }
}

fn nonblank_str(value: Option<&str>) -> Option<&str> {
    value.map(str::trim).filter(|s| !s.is_empty())
}

fn nonblank_os(value: Option<&OsStr>) -> Option<&OsStr> {
    value.filter(|s| {
        !s.is_empty()
            && s.to_str()
                .map(|text| !text.trim().is_empty())
                .unwrap_or(true)
    })
}

/// Resolve the Polytoken config root from the current process environment.
pub fn resolve_polytoken_config_root(
    explicit_config_dir: Option<&Path>,
    data_dir_override: Option<&Path>,
) -> Option<ResolvedPolytokenConfig> {
    resolve_polytoken_config_root_with_env(
        explicit_config_dir,
        data_dir_override,
        &AmbientConfigEnv::from_process(),
    )
}

/// Pure resolver for the Polytoken config root using an explicit [`AmbientConfigEnv`] snapshot.
pub fn resolve_polytoken_config_root_with_env(
    explicit_config_dir: Option<&Path>,
    data_dir_override: Option<&Path>,
    env: &AmbientConfigEnv,
) -> Option<ResolvedPolytokenConfig> {
    // 1. Honor explicit isolated config first.
    if let Some(cfg) = explicit_config_dir.filter(|p| !p.as_os_str().is_empty()) {
        return Some(ResolvedPolytokenConfig::from_dir(cfg.to_path_buf(), true));
    }

    // 2. Explicit programmatic data override without a matching explicit config override
    //    disables ambient lookup and watching completely.
    if data_dir_override.is_some() {
        return None;
    }

    let explicit_env_config = nonblank_str(env.polytoken_config_path.as_deref());
    let has_env_data_override = nonblank_str(env.polytoken_data_dir.as_deref()).is_some()
        || nonblank_str(env.polytoken_data_path.as_deref()).is_some();

    // 3. Ambient data override (`POLYTOKEN_DATA_DIR` / `POLYTOKEN_DATA_PATH`) without a
    //    matching `POLYTOKEN_CONFIG_PATH` override disables ambient XDG/HOME lookup.
    if has_env_data_override {
        return explicit_env_config
            .map(|dir| ResolvedPolytokenConfig::from_dir(PathBuf::from(dir), true));
    }

    // 4. Nonblank `POLYTOKEN_CONFIG_PATH` literally as a directory (no `/polytoken` suffix).
    if let Some(dir) = explicit_env_config {
        return Some(ResolvedPolytokenConfig::from_dir(PathBuf::from(dir), false));
    }

    // 5. Nonblank `XDG_CONFIG_HOME/polytoken`.
    if let Some(xdg) = nonblank_str(env.xdg_config_home.as_deref()) {
        return Some(ResolvedPolytokenConfig::from_dir(
            PathBuf::from(xdg).join("polytoken"),
            false,
        ));
    }

    // 6. Nonempty `HOME/.config/polytoken`.
    if let Some(home) = nonblank_os(env.home.as_deref()) {
        return Some(ResolvedPolytokenConfig::from_dir(
            PathBuf::from(home).join(".config").join("polytoken"),
            false,
        ));
    }

    None
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn explicit_isolated_config_wins_over_data_override_and_ambient_env() {
        let env = AmbientConfigEnv {
            polytoken_config_path: Some("/ambient/cfg".into()),
            polytoken_data_dir: Some("/ambient/data".into()),
            polytoken_data_path: None,
            xdg_config_home: Some("/ambient/xdg".into()),
            home: Some(OsString::from("/ambient/home")),
        };
        let resolved = resolve_polytoken_config_root_with_env(
            Some(Path::new("/isolated/cfg")),
            Some(Path::new("/isolated/data")),
            &env,
        )
        .expect("explicit isolated config should resolve");
        assert_eq!(resolved.config_dir, PathBuf::from("/isolated/cfg"));
        assert_eq!(
            resolved.config_file,
            PathBuf::from("/isolated/cfg/config.yaml")
        );
        assert!(resolved.isolated);
    }

    #[test]
    fn programmatic_data_override_without_config_override_disables_ambient_lookup() {
        let env = AmbientConfigEnv {
            polytoken_config_path: Some("/ambient/cfg".into()),
            polytoken_data_dir: None,
            polytoken_data_path: None,
            xdg_config_home: Some("/ambient/xdg".into()),
            home: Some(OsString::from("/ambient/home")),
        };
        let resolved = resolve_polytoken_config_root_with_env(
            None,
            Some(Path::new("/isolated/data")),
            &env,
        );
        assert_eq!(resolved, None);
    }

    #[test]
    fn env_data_override_without_matching_config_override_disables_ambient_lookup() {
        let env_data_dir = AmbientConfigEnv {
            polytoken_config_path: Some("   ".into()),
            polytoken_data_dir: Some("/tmp/pt-data".into()),
            polytoken_data_path: None,
            xdg_config_home: Some("/ambient/xdg".into()),
            home: Some(OsString::from("/ambient/home")),
        };
        assert_eq!(
            resolve_polytoken_config_root_with_env(None, None, &env_data_dir),
            None
        );

        let env_data_path = AmbientConfigEnv {
            polytoken_config_path: None,
            polytoken_data_dir: None,
            polytoken_data_path: Some("/tmp/pt-data-path".into()),
            xdg_config_home: Some("/ambient/xdg".into()),
            home: Some(OsString::from("/ambient/home")),
        };
        assert_eq!(
            resolve_polytoken_config_root_with_env(None, None, &env_data_path),
            None
        );

        // Matching POLYTOKEN_CONFIG_PATH alongside POLYTOKEN_DATA_DIR is honored.
        let matched = AmbientConfigEnv {
            polytoken_config_path: Some("/tmp/pt-cfg".into()),
            polytoken_data_dir: Some("/tmp/pt-data".into()),
            polytoken_data_path: None,
            xdg_config_home: Some("/ambient/xdg".into()),
            home: Some(OsString::from("/ambient/home")),
        };
        let resolved =
            resolve_polytoken_config_root_with_env(None, None, &matched).expect("matched config");
        assert_eq!(resolved.config_dir, PathBuf::from("/tmp/pt-cfg"));
        assert_eq!(resolved.config_file, PathBuf::from("/tmp/pt-cfg/config.yaml"));
        assert!(resolved.isolated);
    }

    #[test]
    fn ambient_precedence_uses_literal_config_path_then_xdg_then_home() {
        let with_config_path = AmbientConfigEnv {
            polytoken_config_path: Some("/custom/root".into()),
            polytoken_data_dir: None,
            polytoken_data_path: None,
            xdg_config_home: Some("/xdg".into()),
            home: Some(OsString::from("/home/u")),
        };
        let r1 = resolve_polytoken_config_root_with_env(None, None, &with_config_path)
            .expect("config path");
        assert_eq!(r1.config_dir, PathBuf::from("/custom/root"));
        assert_eq!(r1.config_file, PathBuf::from("/custom/root/config.yaml"));
        assert!(!r1.isolated);

        let with_xdg = AmbientConfigEnv {
            polytoken_config_path: Some("  ".into()),
            polytoken_data_dir: None,
            polytoken_data_path: None,
            xdg_config_home: Some("/xdg".into()),
            home: Some(OsString::from("/home/u")),
        };
        let r2 = resolve_polytoken_config_root_with_env(None, None, &with_xdg).expect("xdg");
        assert_eq!(r2.config_dir, PathBuf::from("/xdg/polytoken"));
        assert_eq!(r2.config_file, PathBuf::from("/xdg/polytoken/config.yaml"));

        let with_home = AmbientConfigEnv {
            polytoken_config_path: None,
            polytoken_data_dir: None,
            polytoken_data_path: None,
            xdg_config_home: Some("".into()),
            home: Some(OsString::from("/home/u")),
        };
        let r3 = resolve_polytoken_config_root_with_env(None, None, &with_home).expect("home");
        assert_eq!(r3.config_dir, PathBuf::from("/home/u/.config/polytoken"));
        assert_eq!(
            r3.config_file,
            PathBuf::from("/home/u/.config/polytoken/config.yaml")
        );

        let empty = AmbientConfigEnv::default();
        assert_eq!(resolve_polytoken_config_root_with_env(None, None, &empty), None);
    }
}
