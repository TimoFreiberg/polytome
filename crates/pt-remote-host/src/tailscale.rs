use anyhow::{anyhow, bail, Context, Result};
use serde::Deserialize;
use std::{
    collections::{BTreeMap, BTreeSet, HashMap},
    process::Command,
};

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TailscaleIdentity {
    pub dns_name: String,
    pub login_name: Option<String>,
}

#[derive(Debug, Default, Clone)]
pub struct ServeInspection {
    /// All ports present in TCP config -> whether the entry is strictly `{"HTTPS": true}`.
    pub tcp_https_only: BTreeMap<u16, bool>,
    /// Map of (host, port) -> map of mount path -> proxy target (None for non-proxy handlers).
    pub web_handlers: BTreeMap<(String, u16), BTreeMap<String, Option<String>>>,
    /// Map of (host, port) -> AllowFunnel flag.
    pub allow_funnel: BTreeMap<(String, u16), bool>,
}

impl ServeInspection {
    fn all_ports(&self) -> BTreeSet<u16> {
        let mut ports: BTreeSet<u16> = self.tcp_https_only.keys().copied().collect();
        for &(_, port) in self.web_handlers.keys() {
            ports.insert(port);
        }
        for &(_, port) in self.allow_funnel.keys() {
            ports.insert(port);
        }
        ports
    }

    /// Returns true if `port` has no TCP, Web, or Funnel entries in Tailscale Serve.
    pub fn is_free(&self, port: u16) -> bool {
        !self.all_ports().contains(&port)
    }

    pub fn is_funnel_enabled(&self, port: u16) -> bool {
        self.allow_funnel
            .iter()
            .any(|(&(_, p), &enabled)| p == port && enabled)
    }

    /// Returns true iff `port` is non-Funnel, has an affirmative HTTPS-only TCP entry,
    /// has no handlers on other hostnames, and exclusively proxies `/` on `dns_name` to `expected_target`.
    pub fn is_exclusively_owned(&self, dns_name: &str, port: u16, expected_target: &str) -> bool {
        if self.is_funnel_enabled(port) {
            return false;
        }
        if self.tcp_https_only.get(&port) != Some(&true) {
            return false;
        }
        // Reject if any other hostname has handlers on this port.
        let matching_hosts: Vec<_> = self
            .web_handlers
            .iter()
            .filter(|(( _, p), _)| *p == port)
            .collect();
        if matching_hosts.len() != 1 {
            return false;
        }
        let ((host, _), handlers) = matching_hosts[0];
        if !host.eq_ignore_ascii_case(dns_name) {
            return false;
        }
        handlers.len() == 1
            && handlers
                .get("/")
                .and_then(|t| t.as_deref())
                .is_some_and(|t| {
                    t.trim_end_matches('/') == expected_target.trim_end_matches('/')
                })
    }

    /// Returns true if `dns_name:port` still has a `/` handler proxying to `expected_target`
    /// (even if other handlers or Funnel coexist on the same port).
    pub fn contains_root_proxy(&self, dns_name: &str, port: u16, expected_target: &str) -> bool {
        self.web_handlers.iter().any(|((host, p), handlers)| {
            *p == port
                && host.eq_ignore_ascii_case(dns_name)
                && handlers
                    .get("/")
                    .and_then(|t| t.as_deref())
                    .is_some_and(|t| {
                        t.trim_end_matches('/') == expected_target.trim_end_matches('/')
                    })
        })
    }

    /// Returns other HTTPS ports on the same MagicDNS hostname not in `ignored_ports`.
    pub fn other_ports_on_host(&self, dns_name: &str, ignored_ports: &[u16]) -> Vec<u16> {
        let mut ports = BTreeSet::new();
        for (host, port) in self.web_handlers.keys() {
            if host.eq_ignore_ascii_case(dns_name) && !ignored_ports.contains(port) {
                ports.insert(*port);
            }
        }
        ports.into_iter().collect()
    }
}

pub fn origin_for(dns_name: &str, https_port: u16) -> String {
    if https_port == 443 {
        format!("https://{dns_name}")
    } else {
        format!("https://{dns_name}:{https_port}")
    }
}

pub fn parse_status_json(raw: &str) -> Result<TailscaleIdentity> {
    #[derive(Deserialize)]
    struct Status {
        #[serde(rename = "Self")]
        self_node: Option<SelfNode>,
        #[serde(rename = "User", default)]
        users: HashMap<String, UserProfile>,
    }
    #[derive(Deserialize)]
    struct SelfNode {
        #[serde(rename = "DNSName", default)]
        dns_name: String,
        #[serde(rename = "UserID", default)]
        user_id: u64,
    }
    #[derive(Deserialize)]
    struct UserProfile {
        #[serde(rename = "LoginName", default)]
        login_name: String,
    }

    let status: Status =
        serde_json::from_str(raw).context("Failed to parse `tailscale status --json`")?;
    let self_node = status
        .self_node
        .ok_or_else(|| anyhow!("`tailscale status --json` is missing Self node"))?;
    let dns_name = self_node.dns_name.trim_end_matches('.').to_string();
    if dns_name.is_empty() {
        bail!("Tailscale MagicDNS hostname is empty; enable MagicDNS in your tailnet");
    }
    let login_name = status
        .users
        .get(&self_node.user_id.to_string())
        .map(|u| u.login_name.trim().to_string())
        .filter(|s| !s.is_empty());
    Ok(TailscaleIdentity {
        dns_name,
        login_name,
    })
}

fn split_host_port(host_port: &str) -> Option<(String, u16)> {
    let (host, port_str) = host_port.rsplit_once(':')?;
    let port = port_str.parse::<u16>().ok()?;
    Some((host.trim_end_matches('.').to_string(), port))
}

pub fn parse_serve_status_json(raw: &str) -> Result<ServeInspection> {
    #[derive(Deserialize, Default)]
    struct ServeConfig {
        #[serde(rename = "TCP", default)]
        tcp: HashMap<String, serde_json::Value>,
        #[serde(rename = "Web", default)]
        web: HashMap<String, WebConfig>,
        #[serde(rename = "AllowFunnel", default)]
        allow_funnel: HashMap<String, bool>,
    }
    #[derive(Deserialize, Default)]
    struct WebConfig {
        #[serde(rename = "Handlers", default)]
        handlers: HashMap<String, HandlerConfig>,
    }
    #[derive(Deserialize, Default)]
    struct HandlerConfig {
        #[serde(rename = "Proxy")]
        proxy: Option<String>,
    }

    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed == "{}" {
        return Ok(ServeInspection::default());
    }
    let cfg: ServeConfig =
        serde_json::from_str(trimmed).context("Failed to parse `tailscale serve status --json`")?;
    let mut inspection = ServeInspection::default();

    for (port_str, val) in cfg.tcp {
        if let Ok(port) = port_str.parse::<u16>() {
            let is_https_only = val.as_object().is_some_and(|obj| {
                obj.len() == 1 && obj.get("HTTPS").and_then(|v| v.as_bool()) == Some(true)
            });
            inspection.tcp_https_only.insert(port, is_https_only);
        }
    }
    for (host_port, web) in cfg.web {
        let Some((host, port)) = split_host_port(&host_port) else {
            continue;
        };
        let entry = inspection.web_handlers.entry((host, port)).or_default();
        for (mount, handler) in web.handlers {
            entry.insert(mount, handler.proxy);
        }
    }
    for (host_port, enabled) in cfg.allow_funnel {
        if let Some((host, port)) = split_host_port(&host_port) {
            inspection.allow_funnel.insert((host, port), enabled);
        }
    }
    Ok(inspection)
}

#[allow(clippy::too_many_arguments)]
pub fn pick_https_ports(
    inspection: &ServeInspection,
    dns_name: &str,
    app_local_port: u16,
    artifact_local_port: u16,
    preferred_app: Option<u16>,
    preferred_artifact: Option<u16>,
    prev_app_https: Option<u16>,
    prev_art_https: Option<u16>,
    managed_routes: &[crate::config::ManagedRoute],
) -> Result<(u16, u16)> {
    let app_target = format!("http://127.0.0.1:{app_local_port}");
    let art_target = format!("http://127.0.0.1:{artifact_local_port}");

    let matches_managed = |port: u16, local_port: u16| -> bool {
        managed_routes.iter().any(|r| {
            r.https_port == port
                && r.local_port == local_port
                && r.dns_name.eq_ignore_ascii_case(dns_name)
        })
    };

    let can_use = |port: u16, local_port: u16, target: &str| -> bool {
        if inspection.is_funnel_enabled(port) {
            return false;
        }
        inspection.is_free(port)
            || (matches_managed(port, local_port)
                && inspection.is_exclusively_owned(dns_name, port, target))
    };

    let role_prev_port = |prev_role_port: Option<u16>,
                          other_role_port: Option<u16>,
                          local_port: u16,
                          target: &str,
                          exclude: Option<u16>|
     -> Option<u16> {
        prev_role_port
            .filter(|&p| Some(p) != exclude && Some(p) != other_role_port)
            .filter(|&p| can_use(p, local_port, target))
    };

    let app_port = match preferred_app {
        Some(p) => {
            if !can_use(p, app_local_port, &app_target) {
                bail!(
                    "Tailscale Serve HTTPS port {p} is already in use or Funnel-enabled; pick a different --https-port"
                );
            }
            p
        }
        None => role_prev_port(
            prev_app_https,
            prev_art_https,
            app_local_port,
            &app_target,
            preferred_artifact,
        )
        .or_else(|| {
            (8443..=8543).find(|&p| {
                Some(p) != preferred_artifact
                    && Some(p) != prev_art_https
                    && inspection.is_free(p)
            })
        })
        .ok_or_else(|| anyhow!("No free Tailscale Serve HTTPS port found in 8443..=8543"))?,
    };

    let artifact_port = match preferred_artifact {
        Some(p) => {
            if p == app_port {
                bail!("--artifact-https-port ({p}) must differ from --https-port ({app_port})");
            }
            if !can_use(p, artifact_local_port, &art_target) {
                bail!(
                    "Tailscale Serve HTTPS port {p} is already in use or Funnel-enabled; pick a different --artifact-https-port"
                );
            }
            p
        }
        None => role_prev_port(
            prev_art_https,
            prev_app_https,
            artifact_local_port,
            &art_target,
            Some(app_port),
        )
        .or_else(|| {
            (8444..=8544)
                .find(|&p| p != app_port && Some(p) != prev_app_https && inspection.is_free(p))
        })
        .ok_or_else(|| {
            anyhow!("No free Tailscale Serve artifact HTTPS port found in 8444..=8544")
        })?,
    };

    Ok((app_port, artifact_port))
}

pub fn detect_identity() -> Result<TailscaleIdentity> {
    let out = Command::new("tailscale")
        .args(["status", "--json"])
        .output()
        .context("Failed to execute `tailscale status --json`; is Tailscale installed?")?;
    if !out.status.success() {
        let stderr = String::from_utf8_lossy(&out.stderr);
        bail!("`tailscale status --json` failed: {}", stderr.trim());
    }
    parse_status_json(&String::from_utf8_lossy(&out.stdout))
}

pub fn inspect_serve() -> Result<ServeInspection> {
    let out = Command::new("tailscale")
        .args(["serve", "status", "--json"])
        .output()
        .context("Failed to execute `tailscale serve status --json`")?;
    if !out.status.success() {
        let stderr = String::from_utf8_lossy(&out.stderr);
        bail!("`tailscale serve status --json` failed: {}", stderr.trim());
    }
    parse_serve_status_json(&String::from_utf8_lossy(&out.stdout))
}

pub fn configure_serve(https_port: u16, local_port: u16) -> Result<()> {
    let https_arg = format!("--https={https_port}");
    let target = format!("http://127.0.0.1:{local_port}");
    let out = Command::new("tailscale")
        .args(["serve", "--bg", &https_arg, &target])
        .output()
        .with_context(|| format!("Failed to run `tailscale serve --bg {https_arg} {target}`"))?;
    if !out.status.success() {
        let stderr = String::from_utf8_lossy(&out.stderr);
        bail!(
            "`tailscale serve --bg {https_arg} {target}` failed: {}",
            stderr.trim()
        );
    }
    Ok(())
}

pub fn disable_serve(https_port: u16) -> Result<()> {
    let https_arg = format!("--https={https_port}");
    let out = Command::new("tailscale")
        .args(["serve", &https_arg, "off"])
        .output()
        .with_context(|| format!("Failed to run `tailscale serve {https_arg} off`"))?;
    if !out.status.success() {
        let stderr = String::from_utf8_lossy(&out.stderr);
        bail!(
            "`tailscale serve {https_arg} off` failed: {}",
            stderr.trim()
        );
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_tailscale_status_with_optional_login() {
        let raw = r#"{
            "Self": {"DNSName": "mac.tail123.ts.net.", "UserID": 42},
            "User": {"42": {"LoginName": "alice@example.com"}}
        }"#;
        let id = parse_status_json(raw).unwrap();
        assert_eq!(id.dns_name, "mac.tail123.ts.net");
        assert_eq!(id.login_name.as_deref(), Some("alice@example.com"));

        let no_user = r#"{"Self": {"DNSName": "mac.tail123.ts.net.", "UserID": 99}}"#;
        let id2 = parse_status_json(no_user).unwrap();
        assert_eq!(id2.dns_name, "mac.tail123.ts.net");
        assert_eq!(id2.login_name, None);
    }

    #[test]
    fn enforces_exclusive_ownership_and_rejects_funnel_or_foreign_routes() {
        let raw = r#"{
            "TCP": {
                "443": {"HTTPS": true},
                "8443": {"HTTPS": true},
                "8444": {"HTTPS": true}
            },
            "Web": {
                "mac.tail123.ts.net:443": {
                    "Handlers": {"/kellercomm": {"Proxy": "http://127.0.0.1:18080"}}
                },
                "mac.tail123.ts.net:8443": {
                    "Handlers": {"/": {"Proxy": "http://127.0.0.1:8787"}}
                },
                "mac.tail123.ts.net:8444": {
                    "Handlers": {"/": {"Proxy": "http://127.0.0.1:8788"}}
                }
            },
            "AllowFunnel": {
                "mac.tail123.ts.net:8444": true
            }
        }"#;
        let insp = parse_serve_status_json(raw).unwrap();
        assert!(insp.is_exclusively_owned("mac.tail123.ts.net", 8443, "http://127.0.0.1:8787"));
        assert!(!insp.is_exclusively_owned("other.tail123.ts.net", 8443, "http://127.0.0.1:8787"));
        // Funnel-enabled port is NEVER owned or reusable
        assert!(!insp.is_exclusively_owned("mac.tail123.ts.net", 8444, "http://127.0.0.1:8788"));
        assert!(insp.is_funnel_enabled(8444));
        assert_eq!(
            insp.other_ports_on_host("mac.tail123.ts.net", &[8443, 8444]),
            vec![443]
        );

        // Without prior ownership tracking, 8443 is NOT adopted even though target matches
        let (app, art) = pick_https_ports(
            &insp,
            "mac.tail123.ts.net",
            8787,
            8788,
            None,
            None,
            None,
            None,
            &[],
        )
        .unwrap();
        assert_eq!((app, art), (8445, 8446));

        // With prior exact route ownership tracking, 8443 IS reused idempotently, while Funnel 8444 is skipped
        let tracked = vec![
            crate::config::ManagedRoute {
                dns_name: "mac.tail123.ts.net".into(),
                https_port: 8443,
                local_port: 8787,
            },
            crate::config::ManagedRoute {
                dns_name: "mac.tail123.ts.net".into(),
                https_port: 8444,
                local_port: 8788,
            },
        ];
        let (app2, art2) = pick_https_ports(
            &insp,
            "mac.tail123.ts.net",
            8787,
            8788,
            None,
            None,
            Some(8443),
            Some(8444),
            &tracked,
        )
        .unwrap();
        assert_eq!((app2, art2), (8443, 8445));

        // If local_port changed, 8443 is NOT reused as-is (requires exact route match)
        let (app3, art3) = pick_https_ports(
            &insp,
            "mac.tail123.ts.net",
            9787,
            8788,
            None,
            None,
            Some(8443),
            Some(8444),
            &tracked,
        )
        .unwrap();
        assert_eq!((app3, art3), (8445, 8446));

        // Explicit Funnel port is rejected
        assert!(pick_https_ports(
            &insp,
            "mac.tail123.ts.net",
            8787,
            8788,
            None,
            Some(8444),
            Some(8443),
            Some(8444),
            &tracked,
        )
        .is_err());
    }

    #[test]
    fn explicit_artifact_https_port_excludes_app_auto_pick_and_reuse() {
        // Fresh node with all ports free: passing only --artifact-https-port 8443
        // must let app pick another free port while artifact gets 8443.
        let fresh = ServeInspection::default();
        let (app, art) = pick_https_ports(
            &fresh,
            "mac.tail123.ts.net",
            8787,
            8788,
            None,
            Some(8443),
            None,
            None,
            &[],
        )
        .unwrap();
        assert_eq!(art, 8443);
        assert_ne!(app, 8443);
        assert_eq!(app, 8444);

        // Even if app previously used 8443, an explicit --artifact-https-port 8443
        // must exclude 8443 from app reuse.
        let (app2, art2) = pick_https_ports(
            &fresh,
            "mac.tail123.ts.net",
            8787,
            8788,
            None,
            Some(8443),
            Some(8443),
            Some(8444),
            &[],
        )
        .unwrap();
        assert_eq!(art2, 8443);
        assert_ne!(app2, 8443);
        assert_eq!(app2, 8445);
    }
}
