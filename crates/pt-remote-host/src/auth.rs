use axum::http::{header, HeaderMap};
use sha2::{Digest, Sha256};
use std::{
    path::PathBuf,
    sync::Mutex,
    time::{Duration, Instant},
};
use uuid::Uuid;

const COOKIE: &str = "__Host-pt-device";
const PAIR_TTL: Duration = Duration::from_secs(600);

fn secret() -> String {
    format!("{}{}", Uuid::new_v4().simple(), Uuid::new_v4().simple())
}

fn digest(value: &str) -> String {
    Sha256::digest(value.as_bytes())
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect()
}

#[derive(Debug)]
pub enum PairError {
    Forbidden,
    Persist,
}

struct PairingState {
    generation: u64,
    active: Option<(String, Instant)>,
}

struct PairingClaim<'a> {
    devices: &'a Devices,
    generation: u64,
    entry: Option<(String, Instant)>,
}

impl PairingClaim<'_> {
    fn commit(mut self) {
        self.entry = None;
    }
}

impl Drop for PairingClaim<'_> {
    fn drop(&mut self) {
        if let Some((hash, deadline)) = self.entry.take() {
            if Instant::now() < deadline {
                let mut state = self.devices.pairing.lock().unwrap();
                // Restore only if no newer pairing token has been minted since this claim.
                if state.generation == self.generation && state.active.is_none() {
                    state.active = Some((hash, deadline));
                }
            }
        }
    }
}

pub struct Devices {
    directory: PathBuf,
    pairing: Mutex<PairingState>,
}

impl Devices {
    pub fn new(directory: PathBuf, mint_initial: bool) -> std::io::Result<(Self, Option<String>)> {
        let mut builder = std::fs::DirBuilder::new();
        #[cfg(unix)]
        std::os::unix::fs::DirBuilderExt::mode(&mut builder, 0o700);
        builder.recursive(true).create(&directory)?;
        let devices = Self {
            directory,
            pairing: Mutex::new(PairingState {
                generation: 0,
                active: None,
            }),
        };
        let token = mint_initial.then(|| devices.mint_pairing());
        Ok((devices, token))
    }

    /// Mints a fresh 10-minute one-time pairing token, invalidating any previous unconsumed token.
    pub fn mint_pairing(&self) -> String {
        let token = secret();
        let mut state = self.pairing.lock().unwrap();
        state.generation = state.generation.wrapping_add(1);
        state.active = Some((digest(&token), Instant::now() + PAIR_TTL));
        token
    }

    pub fn paired_count(&self) -> usize {
        std::fs::read_dir(&self.directory)
            .ok()
            .map(|rd| {
                rd.filter_map(|e| e.ok())
                    .filter(|e| e.file_type().is_ok_and(|t| t.is_file()))
                    .count()
            })
            .unwrap_or(0)
    }

    pub fn valid(&self, token: &str) -> bool {
        let state = self.pairing.lock().unwrap();
        state
            .active
            .as_ref()
            .is_some_and(|(hash, deadline)| Instant::now() < *deadline && *hash == digest(token))
    }

    fn claim(&self, token: &str) -> Option<PairingClaim<'_>> {
        let mut state = self.pairing.lock().unwrap();
        if !state
            .active
            .as_ref()
            .is_some_and(|(hash, deadline)| Instant::now() < *deadline && *hash == digest(token))
        {
            return None;
        }
        let entry = state.active.take();
        let generation = state.generation;
        Some(PairingClaim {
            devices: self,
            generation,
            entry,
        })
    }

    // Bind credentials to this deployment even if its allowlisted user changes.
    fn path(&self, scope: &str, token: &str) -> PathBuf {
        self.directory.join(digest(&format!("{scope}\0{token}")))
    }

    async fn issue(&self, scope: &str) -> std::io::Result<String> {
        let token = secret();
        tokio::fs::File::create_new(self.path(scope, &token)).await?;
        Ok(format!(
            "{COOKIE}={token}; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age=31536000"
        ))
    }

    pub async fn pair(&self, token: &str, scope: &str) -> Result<String, PairError> {
        let claim = self.claim(token).ok_or(PairError::Forbidden)?;
        let cookie = self.issue(scope).await.map_err(|_| PairError::Persist)?;
        claim.commit();
        Ok(cookie)
    }

    pub async fn accepts(&self, scope: &str, headers: &HeaderMap) -> bool {
        let mut tokens = headers
            .get_all(header::COOKIE)
            .iter()
            .filter_map(|v| v.to_str().ok())
            .flat_map(|v| v.split(';'))
            .filter_map(|v| v.trim().split_once('='))
            .filter_map(|(name, token)| (name == COOKIE).then_some(token));
        let Some(token) = tokens.next() else {
            return false;
        };
        tokens.next().is_none()
            && token.len() == 64
            && tokio::fs::metadata(self.path(scope, token))
                .await
                .is_ok_and(|m| m.is_file())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn expired_pairing_is_rejected() {
        let dir = tempfile::tempdir().unwrap();
        let (devices, token) = Devices::new(dir.path().into(), true).unwrap();
        let token = token.unwrap();
        devices.pairing.lock().unwrap().active.as_mut().unwrap().1 = Instant::now();
        assert!(!devices.valid(&token));
        assert!(devices.claim(&token).is_none());
    }

    #[test]
    fn claim_blocks_concurrent_use_and_restores_only_if_unexpired_and_latest_generation() {
        let dir = tempfile::tempdir().unwrap();
        let (devices, token) = Devices::new(dir.path().into(), true).unwrap();
        let token = token.unwrap();

        let claim = devices.claim(&token).unwrap();
        assert!(!devices.valid(&token));
        assert!(devices.claim(&token).is_none());
        drop(claim);
        assert!(devices.valid(&token));

        // If a newer token B is minted and consumed while claim A is in flight,
        // dropping claim A must NOT resurrect token A.
        let claim_a = devices.claim(&token).unwrap();
        let token_b = devices.mint_pairing();
        let claim_b = devices.claim(&token_b).unwrap();
        claim_b.commit();
        drop(claim_a);
        assert!(!devices.valid(&token));
        assert!(!devices.valid(&token_b));

        // Expired claim must not be restored.
        let token_c = devices.mint_pairing();
        let mut claim_c = devices.claim(&token_c).unwrap();
        claim_c.entry.as_mut().unwrap().1 = Instant::now();
        drop(claim_c);
        assert!(!devices.valid(&token_c));
    }
}
