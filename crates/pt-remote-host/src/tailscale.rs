use anyhow::{anyhow, bail, Context, Result};
use serde::Deserialize;
use std::{
    collections::{BTreeMap, HashMap},
    process::Command,
};

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TailscaleIdentity {
    pub dns_name: String,
    pub login_name: String,
}

#[derive(Debug, Default, Clone)]
pub struct ServeInspection {
    /// Map of HTTPS port -> map of mount path -> proxy target (if HTTP proxy).
    pub https_ports: BTreeMap<u16, BTreeMap<String, Option<String>>>,
}

impl ServeInspection {
    /// Returns true if `port` has no handlers configured in Tailscale Serve.
    pub fn is_free(&self, port: u16) -> bool {
        !self.https_ports.contains_key(&port)
    }

    /// Returns true if `port` is either free OR already exclusively proxies `/` to `expected_target`.
    pub fn is_available_for(&self, port: u16, expected_target: &str) -> bool {
        match self.https_ports.get(&port) {
            None => true,
            Some(handlers) => {
                handlers.len() == 1
                    && handlers
                        .get("/")
                        .and_then(|t| t.as_deref())
                        .is_some_and(|t| t.trim_end_matches('/') == expected_target.trim_end_matches('/'))
            }
        }
    }

    /// Finds an already-configured port exclusively proxying `/` to `expected_target`.
    pub fn existing_port_for(&self, expected_target: &str) -> Option<u16> {
        self.https_ports.iter().find_map(|(&port, handlers)| {
            (handlers.len() == 1
                && handlers
                    .get("/")
                    .and_then(|t| t.as_deref())
                    .is_some_and(|t| {
                        t.trim_end_matches('/') == expected_target.trim_end_matches('/')
                    }))
            .then_some(port)
        })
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
        .filter(|s| !s.is_empty())
        .ok_or_else(|| {
            anyhow!(
                "Could not determine Tailscale login name for UserID {}; pass --allow-tailscale-user",
                self_node.user_id
            )
        })?;
    Ok(TailscaleIdentity {
        dns_name,
        login_name,
    })
}

pub fn parse_serve_status_json(raw: &str) -> Result<ServeInspection> {
    #[derive(Deserialize, Default)]
    struct ServeConfig {
        #[serde(rename = "TCP", default)]
        tcp: HashMap<String, serde_json::Value>,
        #[serde(rename = "Web", default)]
        web: HashMap<String, WebConfig>,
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

    for port_str in cfg.tcp.keys() {
        if let Ok(port) = port_str.parse::<u16>() {
            inspection.https_ports.entry(port).or_default();
        }
    }
    for (host_port, web) in cfg.web {
        let Some((_, port_str)) = host_port.rsplit_once(':') else {
            continue;
        };
        let Ok(port) = port_str.parse::<u16>() else {
            continue;
        };
        let entry = inspection.https_ports.entry(port).or_default();
        for (mount, handler) in web.handlers {
            entry.insert(mount, handler.proxy);
        }
    }
    Ok(inspection)
}

pub fn pick_https_ports(
    inspection: &ServeInspection,
    app_local_port: u16,
    artifact_local_port: u16,
    preferred_app: Option<u16>,
    preferred_artifact: Option<u16>,
) -> Result<(u16, u16)> {
    let app_target = format!("http://127.0.0.1:{app_local_port}");
    let art_target = format!("http://127.0.0.1:{artifact_local_port}");

    let app_port = match preferred_app {
        Some(p) => {
            if !inspection.is_available_for(p, &app_target) {
                bail!(
                    "Tailscale Serve HTTPS port {p} is already in use by another service; pick a different --https-port"
                );
            }
            p
        }
        None => inspection
            .existing_port_for(&app_target)
            .or_else(|| (8443..=8543).find(|&p| inspection.is_free(p)))
            .ok_or_else(|| anyhow!("No free Tailscale Serve HTTPS port found in 8443..=8543"))?,
    };

    let artifact_port = match preferred_artifact {
        Some(p) => {
            if p == app_port {
                bail!("--artifact-https-port ({p}) must differ from --https-port ({app_port})");
            }
            if !inspection.is_available_for(p, &art_target) {
                bail!(
                    "Tailscale Serve HTTPS port {p} is already in use by another service; pick a different --artifact-https-port"
                );
            }
            p
        }
        None => inspection
            .existing_port_for(&art_target)
            .filter(|&p| p != app_port)
            .or_else(|| {
                (8444..=8544).find(|&p| p != app_port && inspection.is_free(p))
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
    fn parses_tailscale_status_and_strips_trailing_dot() {
        let raw = r#"{
            "Self": {"DNSName": "mac.tail123.ts.net.", "UserID": 42},
            "User": {"42": {"LoginName": "alice@example.com"}}
        }"#;
        let id = parse_status_json(raw).unwrap();
        assert_eq!(id.dns_name, "mac.tail123.ts.net");
        assert_eq!(id.login_name, "alice@example.com");
    }

    #[test]
    fn avoids_clobbering_foreign_serve_ports_and_reuses_own_ports() {
        let raw = r#"{
            "TCP": {"443": {"HTTPS": true}, "8443": {"HTTPS": true}},
            "Web": {
                "mac.tail123.ts.net:443": {
                    "Handlers": {"/kellercomm": {"Proxy": "http://127.0.0.1:18080"}}
                },
                "mac.tail123.ts.net:8443": {
                    "Handlers": {"/": {"Proxy": "http://127.0.0.1:9999"}}
                }
            }
        }"#;
        let insp = parse_serve_status_json(raw).unwrap();
        assert!(!insp.is_free(443));
        assert!(!insp.is_free(8443));
        assert!(insp.is_available_for(8443, "http://127.0.0.1:9999"));
        assert!(!insp.is_available_for(8443, "http://127.0.0.1:8787"));

        // Auto-pick skips occupied 8443 and picks 8444 + 8445
        let (app, art) = pick_https_ports(&insp, 8787, 8788, None, None).unwrap();
        assert_eq!((app, art), (8444, 8445));

        // Explicit occupied port fails
        assert!(pick_https_ports(&insp, 8787, 8788, Some(443), None).is_err());

        // Idempotent reuse when port already points to our local port
        let (app2, art2) = pick_https_ports(&insp, 9999, 8788, None, None).unwrap();
        assert_eq!((app2, art2), (8443, 8444));
    }
}
