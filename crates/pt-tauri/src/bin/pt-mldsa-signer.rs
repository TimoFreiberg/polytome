#[path = "../mldsa.rs"]
mod mldsa;

use base64::engine::general_purpose::STANDARD as BASE64;
use base64::Engine;
use ml_dsa::{Generate, Keypair, MlDsa65, SigningKey};
use std::fs;
use std::path::Path;
use std::process::ExitCode;

#[cfg(unix)]
fn write_secret_file(path: &Path, content: &str) -> Result<(), String> {
    use std::io::Write;
    use std::os::unix::fs::OpenOptionsExt;
    let mut file = fs::OpenOptions::new()
        .create(true)
        .truncate(true)
        .write(true)
        .mode(0o600)
        .open(path)
        .map_err(|e| format!("failed to open {}: {e}", path.display()))?;
    file.write_all(content.as_bytes())
        .map_err(|e| format!("failed to write {}: {e}", path.display()))
}

#[cfg(not(unix))]
fn write_secret_file(path: &Path, content: &str) -> Result<(), String> {
    fs::write(path, content).map_err(|e| format!("failed to write {}: {e}", path.display()))
}

fn read_text_or_inline(arg: &str) -> Result<String, String> {
    let p = Path::new(arg);
    if p.is_file() {
        fs::read_to_string(p).map_err(|e| format!("failed to read {}: {e}", p.display()))
    } else {
        Ok(arg.to_string())
    }
}

fn run() -> Result<(), String> {
    let args: Vec<String> = std::env::args().skip(1).collect();
    match args.first().map(String::as_str) {
        Some("keygen") => {
            if args.len() != 3 {
                return Err("usage: pt-mldsa-signer keygen <seed-out-path> <pub-out-path>".into());
            }
            let sk = SigningKey::<MlDsa65>::generate();
            let seed_b64 = BASE64.encode(sk.as_seed());
            let pub_b64 = BASE64.encode(sk.verifying_key().encode());
            write_secret_file(Path::new(&args[1]), &format!("{seed_b64}\n"))?;
            fs::write(&args[2], format!("{pub_b64}\n"))
                .map_err(|e| format!("failed to write {}: {e}", args[2]))?;
            Ok(())
        }
        Some("pubkey-from-seed") => {
            let seed_b64 = match args.get(1) {
                Some(arg) => read_text_or_inline(arg)?,
                None => std::env::var("POLYTOME_MLDSA65_SEED_BASE64")
                    .map_err(|_| "POLYTOME_MLDSA65_SEED_BASE64 is not set".to_string())?,
            };
            let sk = mldsa::decode_signing_key(&seed_b64)?;
            println!("{}", BASE64.encode(sk.verifying_key().encode()));
            Ok(())
        }
        Some("sign") => {
            if args.len() != 4 {
                return Err(
                    "usage: pt-mldsa-signer sign <version> <archive-path> <sig-out-path>".into(),
                );
            }
            let seed_b64 = std::env::var("POLYTOME_MLDSA65_SEED_BASE64")
                .map_err(|_| "POLYTOME_MLDSA65_SEED_BASE64 is not set".to_string())?;
            let sk = mldsa::decode_signing_key(&seed_b64)?;
            let archive_bytes = fs::read(&args[2])
                .map_err(|e| format!("failed to read {}: {e}", args[2]))?;
            let sig_b64 = mldsa::sign_archive(&sk, &args[1], &archive_bytes)?;
            fs::write(&args[3], format!("{sig_b64}\n"))
                .map_err(|e| format!("failed to write {}: {e}", args[3]))?;
            Ok(())
        }
        Some("verify") => {
            if args.len() != 5 {
                return Err(
                    "usage: pt-mldsa-signer verify <pubkey-file-or-b64> <version> <archive-path> <sig-file-or-b64>"
                        .into(),
                );
            }
            let pub_b64 = read_text_or_inline(&args[1])?;
            let archive_bytes = fs::read(&args[3])
                .map_err(|e| format!("failed to read {}: {e}", args[3]))?;
            let sig_b64 = read_text_or_inline(&args[4])?;
            mldsa::verify_archive_signature(&pub_b64, &args[2], &archive_bytes, &sig_b64)
        }
        _ => Err(
            "usage: pt-mldsa-signer <keygen|pubkey-from-seed|sign|verify> ...".into(),
        ),
    }
}

fn main() -> ExitCode {
    match run() {
        Ok(()) => ExitCode::SUCCESS,
        Err(err) => {
            eprintln!("pt-mldsa-signer: {err}");
            ExitCode::FAILURE
        }
    }
}
