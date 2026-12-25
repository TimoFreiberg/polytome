use base64::engine::general_purpose::STANDARD as BASE64;
use base64::Engine;
use ml_dsa::{
    EncodedSignature, EncodedVerifyingKey, MlDsa65, Signature, SigningKey, VerifyingKey, B32,
};
use sha2::{Digest, Sha256};

pub const MLDSA_CONTEXT: &[u8] = b"polytome-updater-v1";

#[allow(dead_code)]
pub fn embedded_mldsa_pubkey_b64() -> &'static str {
    if let Some(override_key) = option_env!("POLYTOME_MLDSA65_PUBKEY") {
        let trimmed = override_key.trim();
        if !trimmed.is_empty() {
            return trimmed;
        }
    }
    include_str!("../ml-dsa-65.pub").trim()
}

pub fn signing_payload(version: &str, archive_bytes: &[u8]) -> Vec<u8> {
    let digest = Sha256::digest(archive_bytes);
    let mut hex = String::with_capacity(digest.len() * 2);
    for byte in digest {
        use std::fmt::Write;
        let _ = write!(&mut hex, "{byte:02x}");
    }
    format!("polytome-updater-v1\nversion:{version}\nsha256:{hex}\n").into_bytes()
}

pub fn decode_verifying_key(pubkey_b64: &str) -> Result<VerifyingKey<MlDsa65>, String> {
    let trimmed = pubkey_b64.trim();
    if trimmed.is_empty() {
        return Err("embedded ML-DSA-65 public key is empty".to_string());
    }
    let raw = BASE64
        .decode(trimmed)
        .map_err(|e| format!("invalid base64 ML-DSA-65 public key: {e}"))?;
    let encoded: EncodedVerifyingKey<MlDsa65> = raw
        .as_slice()
        .try_into()
        .map_err(|_| format!("invalid ML-DSA-65 public key length: {} bytes", raw.len()))?;
    if raw.iter().all(|&b| b == 0) {
        return Err("embedded ML-DSA-65 public key is all zeros".to_string());
    }
    Ok(VerifyingKey::<MlDsa65>::decode(&encoded))
}

#[allow(dead_code)]
pub fn decode_signing_key(seed_b64: &str) -> Result<SigningKey<MlDsa65>, String> {
    let raw = BASE64
        .decode(seed_b64.trim())
        .map_err(|e| format!("invalid base64 ML-DSA-65 seed: {e}"))?;
    let seed: B32 = raw
        .as_slice()
        .try_into()
        .map_err(|_| format!("invalid ML-DSA-65 seed length: {} bytes (expected 32)", raw.len()))?;
    if raw.iter().all(|&b| b == 0) {
        return Err("ML-DSA-65 seed is all zeros".to_string());
    }
    Ok(SigningKey::<MlDsa65>::from_seed(&seed))
}

#[allow(dead_code)]
pub fn sign_archive(
    sk: &SigningKey<MlDsa65>,
    version: &str,
    archive_bytes: &[u8],
) -> Result<String, String> {
    let payload = signing_payload(version, archive_bytes);
    let sig = sk
        .expanded_key()
        .sign_deterministic(&payload, MLDSA_CONTEXT)
        .map_err(|e| format!("ML-DSA-65 signing failed: {e}"))?;
    Ok(BASE64.encode(sig.encode()))
}

pub fn verify_archive_signature(
    pubkey_b64: &str,
    version: &str,
    archive_bytes: &[u8],
    sig_b64: &str,
) -> Result<(), String> {
    let vk = decode_verifying_key(pubkey_b64)?;
    let raw_sig = BASE64
        .decode(sig_b64.trim())
        .map_err(|e| format!("invalid base64 ML-DSA-65 signature: {e}"))?;
    let encoded_sig: EncodedSignature<MlDsa65> = raw_sig
        .as_slice()
        .try_into()
        .map_err(|_| format!("invalid ML-DSA-65 signature length: {} bytes", raw_sig.len()))?;
    let sig = Signature::<MlDsa65>::decode(&encoded_sig)
        .ok_or_else(|| "malformed ML-DSA-65 signature".to_string())?;
    let payload = signing_payload(version, archive_bytes);
    if !vk.verify_with_context(&payload, MLDSA_CONTEXT, &sig) {
        return Err("ML-DSA-65 signature mismatch".to_string());
    }
    Ok(())
}

#[allow(dead_code)]
pub fn extract_mldsa_signature_from_manifest<'a>(
    raw_json: &'a serde_json::Value,
    target: &str,
) -> Result<&'a str, String> {
    let platform_sig = raw_json
        .get("platforms")
        .and_then(|p| p.get(target))
        .and_then(|entry| entry.get("ml_dsa_65_signature"))
        .and_then(serde_json::Value::as_str);
    if let Some(sig) = platform_sig.filter(|s| !s.trim().is_empty()) {
        return Ok(sig.trim());
    }
    if let Some(sig) = raw_json
        .get("ml_dsa_65_signature")
        .and_then(serde_json::Value::as_str)
        .filter(|s| !s.trim().is_empty())
    {
        return Ok(sig.trim());
    }
    Err(format!(
        "update manifest is missing required ml_dsa_65_signature for target {target}"
    ))
}

#[allow(dead_code)]
pub fn verify_update_manifest_and_bytes(
    pubkey_b64: &str,
    raw_json: &serde_json::Value,
    target: &str,
    version: &str,
    archive_bytes: &[u8],
) -> Result<(), String> {
    let sig_b64 = extract_mldsa_signature_from_manifest(raw_json, target)?;
    verify_archive_signature(pubkey_b64, version, archive_bytes, sig_b64)
}

#[cfg(test)]
mod tests {
    use super::*;
    use ml_dsa::{Generate, Keypair};
    use serde_json::json;

    #[test]
    fn sign_and_verify_roundtrip_and_tamper_rejection() {
        let sk = SigningKey::<MlDsa65>::generate();
        let pub_b64 = BASE64.encode(sk.verifying_key().encode());
        let archive = b"polytome-archive-bytes";
        let sig_b64 = sign_archive(&sk, "0.1.1", archive).expect("sign");

        let manifest = json!({
            "version": "0.1.1",
            "platforms": {
                "darwin-aarch64": {
                    "signature": "ed25519-placeholder",
                    "ml_dsa_65_signature": sig_b64,
                    "url": "https://example.invalid/Polytome.app.tar.gz"
                }
            }
        });

        verify_update_manifest_and_bytes(&pub_b64, &manifest, "darwin-aarch64", "0.1.1", archive)
            .expect("valid signature verifies");

        // Wrong version must fail (downgrade/replay protection)
        assert!(verify_update_manifest_and_bytes(
            &pub_b64,
            &manifest,
            "darwin-aarch64",
            "0.1.2",
            archive
        )
        .is_err());

        // Tampered archive bytes must fail
        assert!(verify_update_manifest_and_bytes(
            &pub_b64,
            &manifest,
            "darwin-aarch64",
            "0.1.1",
            b"tampered-bytes"
        )
        .is_err());

        // Missing signature must fail
        let missing = json!({ "version": "0.1.1", "platforms": { "darwin-aarch64": {} } });
        assert!(verify_update_manifest_and_bytes(
            &pub_b64,
            &missing,
            "darwin-aarch64",
            "0.1.1",
            archive
        )
        .is_err());
    }

    #[test]
    fn rejects_empty_or_all_zero_pubkey() {
        assert!(decode_verifying_key("").is_err());
        let zeros = BASE64.encode(vec![0u8; 1952]);
        assert!(decode_verifying_key(&zeros).is_err());
    }

    #[test]
    fn macos_installer_pins_match_embedded_release_pubkeys() {
        let installer = include_str!("../../../scripts/install-macos.sh");
        let tauri_conf: serde_json::Value =
            serde_json::from_str(include_str!("../tauri.conf.json")).expect("parse tauri.conf.json");
        let expected_updater_pub = tauri_conf["plugins"]["updater"]["pubkey"]
            .as_str()
            .expect("updater pubkey")
            .trim();
        let expected_mldsa_pub = include_str!("../ml-dsa-65.pub").trim();

        let expected_updater_line = format!("PINNED_UPDATER_PUBKEY=\"{expected_updater_pub}\"");
        let expected_mldsa_line = format!("PINNED_MLDSA65_PUBKEY=\"{expected_mldsa_pub}\"");
        assert!(
            installer.lines().any(|line| line == expected_updater_line),
            "scripts/install-macos.sh PINNED_UPDATER_PUBKEY is out of sync with crates/pt-tauri/tauri.conf.json"
        );
        assert!(
            installer.lines().any(|line| line == expected_mldsa_line),
            "scripts/install-macos.sh PINNED_MLDSA65_PUBKEY is out of sync with crates/pt-tauri/ml-dsa-65.pub"
        );
    }
}
