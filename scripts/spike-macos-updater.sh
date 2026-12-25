#!/usr/bin/env bash
set -euo pipefail

# Reproducible local macOS updater verification spike.
#
# Builds two throwaway versions (0.1.0 and 0.1.1) with a dedicated bundle ID
# (`dev.polytome.updater-spike`), signs them with a local signing identity +
# throwaway minisign keypair, installs 0.1.0 into ~/Applications/PolytomeUpdaterSpike.app
# (or SPIKE_INSTALL_DIR), and serves latest.json + PolytomeUpdaterSpike.app.tar.gz
# over localhost HTTP.

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
TARGET_DIR="${CARGO_TARGET_DIR:-$ROOT/target}"
INSTALL_DIR="${SPIKE_INSTALL_DIR:-$HOME/Applications}"
PORT="${SPIKE_PORT:-18765}"
BUNDLE_ID="dev.polytome.updater-spike"
APP_DISPLAY_NAME="PolytomeUpdaterSpike"
APP_NAME="${APP_DISPLAY_NAME}.app"
SIGNING_IDENTITY="${SPIKE_SIGNING_IDENTITY:-${APPLE_SIGNING_IDENTITY:--}}"

WORK_DIR="$(mktemp -d "${TMPDIR:-/tmp}/polytome-updater-spike.XXXXXX")"
SERVER_PID=""

cleanup() {
  if [[ -n "$SERVER_PID" ]]; then
    kill "$SERVER_PID" >/dev/null 2>&1 || true
  fi
  rm -rf "$WORK_DIR"
}
trap cleanup EXIT

echo "==> Spike workspace: $WORK_DIR"
echo "==> Install target : $INSTALL_DIR/$APP_NAME"
echo "==> Local feed URL : http://127.0.0.1:${PORT}/latest.json"
if [[ "$SIGNING_IDENTITY" == "-" ]]; then
  echo "NOTE: Using ad-hoc codesign (-). Set SPIKE_SIGNING_IDENTITY=\"Polytome Local Signing\" to test TCC survival across a trusted self-signed certificate."
fi

echo "==> Generating throwaway Ed25519 minisign + ML-DSA-65 keypairs..."
KEY_PATH="$WORK_DIR/spike.key"
npx --yes @tauri-apps/cli@2 signer generate --ci --force -w "$KEY_PATH" >/dev/null
PUBKEY="$(cat "${KEY_PATH}.pub")"
PRIVKEY="$(cat "$KEY_PATH")"

CARGO_TARGET_DIR="$TARGET_DIR" cargo build --release -p pt-tauri --bin pt-mldsa-signer >/dev/null
MLDSA_SIGNER="$TARGET_DIR/release/pt-mldsa-signer"
MLDSA_SEED_PATH="$WORK_DIR/spike-mldsa65.seed"
MLDSA_PUB_PATH="$WORK_DIR/spike-mldsa65.pub"
"$MLDSA_SIGNER" keygen "$MLDSA_SEED_PATH" "$MLDSA_PUB_PATH"
MLDSA_SEED="$(cat "$MLDSA_SEED_PATH")"
MLDSA_PUBKEY="$(cat "$MLDSA_PUB_PATH")"

SPIKE_TAURI_CONFIG="$(python3 - "$BUNDLE_ID" "$PORT" "$PUBKEY" <<'PY'
import json, sys

bundle_id, port, pubkey = sys.argv[1:4]
print(json.dumps({
    "identifier": bundle_id,
    "plugins": {
        "updater": {
            "endpoints": [f"http://127.0.0.1:{port}/latest.json"],
            "pubkey": pubkey,
            "requireSignedVersion": True,
        }
    },
}))
PY
)"

echo "==> Building throwaway v0.1.1 (update target)..."
V1_OUT="$WORK_DIR/v0.1.1"
mkdir -p "$V1_OUT"
APP_VERSION="0.1.1" \
APP_DISPLAY_NAME="$APP_DISPLAY_NAME" \
APP_NAME="$APP_NAME" \
APP_BUNDLE_ID="$BUNDLE_ID" \
APPLE_SIGNING_IDENTITY="$SIGNING_IDENTITY" \
BUNDLE_OUTPUT_DIR="$V1_OUT" \
TAURI_CONFIG="$SPIKE_TAURI_CONFIG" \
POLYTOME_MLDSA65_PUBKEY="$MLDSA_PUBKEY" \
CARGO_TARGET_DIR="$TARGET_DIR" \
  "$ROOT/scripts/build-macos-app.sh"

SERVE_DIR="$WORK_DIR/serve"
mkdir -p "$SERVE_DIR"

echo "==> Archiving and signing v0.1.1..."
COPYFILE_DISABLE=1 tar -czf "$SERVE_DIR/${APP_NAME}.tar.gz" -C "$V1_OUT" "$APP_NAME"
TAURI_SIGNING_PRIVATE_KEY="$PRIVKEY" \
TAURI_SIGNING_PRIVATE_KEY_PASSWORD="" \
  npx --yes @tauri-apps/cli@2 signer sign \
    --app-version "0.1.1" \
    "$SERVE_DIR/${APP_NAME}.tar.gz" >/dev/null

POLYTOME_MLDSA65_SEED_BASE64="$MLDSA_SEED" \
  "$MLDSA_SIGNER" sign \
    "0.1.1" \
    "$SERVE_DIR/${APP_NAME}.tar.gz" \
    "$SERVE_DIR/${APP_NAME}.tar.gz.mldsa65.sig"

SIG="$(cat "$SERVE_DIR/${APP_NAME}.tar.gz.sig")"
MLDSA_SIG="$(cat "$SERVE_DIR/${APP_NAME}.tar.gz.mldsa65.sig")"
PUB_DATE="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
python3 - "$SERVE_DIR/latest.json" "$PUB_DATE" "$SIG" "$MLDSA_SIG" "$PORT" "$APP_NAME" <<'PY'
import json, sys

out_path, pub_date, sig, mldsa_sig, port, app_name = sys.argv[1:7]
payload = {
    "version": "0.1.1",
    "notes": "Polytome updater local spike v0.1.1",
    "pub_date": pub_date,
    "platforms": {
        "darwin-aarch64": {
            "signature": sig.strip(),
            "ml_dsa_65_signature": mldsa_sig.strip(),
            "url": f"http://127.0.0.1:{port}/{app_name}.tar.gz",
        }
    },
}
with open(out_path, "w", encoding="utf-8") as f:
    json.dump(payload, f, indent=2)
    f.write("\n")
PY

echo "==> Building throwaway v0.1.0 (installed baseline)..."
V0_OUT="$WORK_DIR/v0.1.0"
mkdir -p "$V0_OUT"
APP_VERSION="0.1.0" \
APP_DISPLAY_NAME="$APP_DISPLAY_NAME" \
APP_NAME="$APP_NAME" \
APP_BUNDLE_ID="$BUNDLE_ID" \
APPLE_SIGNING_IDENTITY="$SIGNING_IDENTITY" \
BUNDLE_OUTPUT_DIR="$V0_OUT" \
TAURI_CONFIG="$SPIKE_TAURI_CONFIG" \
POLYTOME_MLDSA65_PUBKEY="$MLDSA_PUBKEY" \
CARGO_TARGET_DIR="$TARGET_DIR" \
  "$ROOT/scripts/build-macos-app.sh"

mkdir -p "$INSTALL_DIR"
rm -rf "$INSTALL_DIR/$APP_NAME"
cp -R "$V0_OUT/$APP_NAME" "$INSTALL_DIR/$APP_NAME"

echo "==> Starting local update server on http://127.0.0.1:${PORT} ..."
python3 -m http.server "$PORT" --bind 127.0.0.1 --directory "$SERVE_DIR" >/dev/null 2>&1 &
SERVER_PID="$!"

cat <<EOF

====================================================================
Polytome macOS Updater Spike Ready
====================================================================
1. Launch baseline v0.1.0:
     open -n "$INSTALL_DIR/$APP_NAME"

2. Verify:
   - Grant notification / folder permissions if testing TCC survival.
   - Wait ~10s (or use Polytome -> Check for Updates…) for the
     "Update available" button to appear above Settings.
   - Click "Update available" and observe:
       * Immediate "Downloading…" spinner & progress %
       * "Updating Polytome…" overlay during atomic swap
       * Foreground relaunch as v0.1.1 (verify in Settings -> Updates)
       * Permissions & window geometry preserved across restart.

Press Ctrl+C to stop the local update server and clean up temp files.
====================================================================
EOF

wait "$SERVER_PID"
