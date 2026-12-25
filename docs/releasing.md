# Releasing Polytome for macOS

Polytome ships deliberate macOS arm64 releases via GitHub Actions (`.github/workflows/release.yml`) with an in-app Rust-only updater (`tauri-plugin-updater`) plus a mandatory post-quantum FIPS 204 **ML-DSA-65** co-signature verified by `pt-tauri` before any update bundle is staged or installed.

## One-time setup

### 1. Generate the updater signing keypairs (ML-DSA-65 + Tauri minisign)

Generate the FIPS 204 ML-DSA-65 keypair (required co-signature verified before install):

```bash
cargo run --release -p pt-tauri --bin pt-mldsa-signer -- keygen ~/.polytome-mldsa65.seed crates/pt-tauri/ml-dsa-65.pub
```

Generate the Tauri minisign keypair (required by `tauri-plugin-updater` for manifest/archive transport):

```bash
npx --yes @tauri-apps/cli@2 signer generate -w ~/.polytome-updater.key
```

1. Enter a strong passphrase when prompted.
2. Back up `~/.polytome-mldsa65.seed`, `~/.polytome-updater.key`, and its passphrase in 1Password, then remove the local private key files once stored in GitHub Actions secrets.
3. Commit `crates/pt-tauri/ml-dsa-65.pub` and copy `~/.polytome-updater.key.pub` into `plugins.updater.pubkey` in `crates/pt-tauri/tauri.conf.json`.

### 2. Create and trust a self-signed macOS code-signing certificate

Using a stable self-signed certificate keeps macOS TCC permissions (Notifications, folder access) intact across in-app updates without requiring an Apple Developer membership:

1. Open **Keychain Access** → **Certificate Assistant** → **Create a Certificate…**.
2. Set:
   - **Name**: `Polytome Local Signing` (or your chosen identity string)
   - **Identity Type**: `Self Signed Root`
   - **Certificate Type**: `Code Signing`
3. In Keychain Access (**login** keychain → **My Certificates**), double-click the certificate, expand **Trust**, and set **Code Signing** to **Always Trust**.
4. Right-click the certificate + private key pair → **Export 2 items…** as `polytome-signing.p12` with a strong export password.
5. Base64-encode the `.p12` for GitHub Actions:
   ```bash
   base64 -i polytome-signing.p12 | pbcopy
   ```
6. Back up `polytome-signing.p12` and its password in 1Password, then delete the unencrypted `.p12` from disk.

### 3. Configure GitHub Actions `release` environment secrets

In GitHub → **Settings** → **Environments**, create an environment named `release` (optionally with required reviewers) and add:

| Secret | Value |
| --- | --- |
| `MACOS_SIGNING_CERT_P12_BASE64` | Base64-encoded `.p12` signing certificate |
| `MACOS_SIGNING_CERT_PASSWORD` | Export password for the `.p12` |
| `APPLE_SIGNING_IDENTITY` | Common name of the certificate (e.g. `Polytome Local Signing`) |
| `TAURI_SIGNING_PRIVATE_KEY` | Contents of `~/.polytome-updater.key` |
| `TAURI_SIGNING_PRIVATE_KEY_PASSWORD` | Passphrase for the updater private key |
| `POLYTOME_MLDSA65_SEED_BASE64` | Contents of `~/.polytome-mldsa65.seed` (base64 32-byte FIPS 204 seed) |
| `TAURI_UPDATER_PUBKEY` *(optional)* | Contents of `~/.polytome-updater.key.pub` to inject at build time instead of relying solely on `crates/pt-tauri/tauri.conf.json` |
| `POLYTOME_MLDSA65_PUBKEY` *(optional)* | Contents of `crates/pt-tauri/ml-dsa-65.pub` to inject at build time |

### Release key verification gate

Before building or publishing a release, `.github/workflows/release.yml` enforces three checks:

1. **Rejects placeholder or all-zero keys**: fails before compilation if the effective updater public key (`TAURI_UPDATER_PUBKEY` secret if set, otherwise `plugins.updater.pubkey` in `crates/pt-tauri/tauri.conf.json`) is empty, malformed, contains `"placeholder"`, or has an all-zero Ed25519 key.
2. **Verifies binary embedding**: checks that the built `Polytome.app/Contents/MacOS/pt-tauri` binary embeds the exact validated public key.
3. **Verifies the signed archive**: cryptographically verifies `Polytome.app.tar.gz.sig` (both the archive signature and the signed `app_version:<version>` trusted comment) against that exact embedded public key before creating or publishing the GitHub Release.

## Publishing a release

Trigger a deliberate release from the CLI (or the Actions UI):

```bash
gh workflow run release.yml -f bump=patch
```

Supported `bump` values: `patch`, `minor`, `major`.

The workflow computes the next monotonic SemVer tag (`v0.1.1`, `v0.1.2`, …), runs Rust and UI tests, builds and signs `Polytome.app`, archives it as `Polytome.app.tar.gz`, signs it with `--app-version`, generates `latest.json`, uploads all assets to a draft GitHub Release, and publishes the release atomically.

## Local updater verification spike

To test self-replacement, foreground relaunch, and TCC permission survival locally before cutting a release:

```bash
SPIKE_SIGNING_IDENTITY="Polytome Local Signing" ./scripts/spike-macos-updater.sh
```

(Omit `SPIKE_SIGNING_IDENTITY` to run with ad-hoc signing `-`.)
