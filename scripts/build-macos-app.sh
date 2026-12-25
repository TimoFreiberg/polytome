#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
TARGET_DIR="${CARGO_TARGET_DIR:-$ROOT/target}"

FAST=0
if [[ "${1:-}" == "--fast" ]]; then
  FAST=1
elif [[ -n "${1:-}" ]]; then
  echo "Usage: $0 [--fast]" >&2
  exit 1
fi

APP_VERSION="${APP_VERSION:-${POLYTOME_VERSION:-0.1.0}}"
APP_DISPLAY_NAME="${APP_DISPLAY_NAME:-Polytome}"
APP_NAME="${APP_NAME:-${APP_DISPLAY_NAME}.app}"
APP_BUNDLE_ID="${APP_BUNDLE_ID:-dev.timo.polytoken-gui}"
GIT_SHA="${POLYTOME_GIT_SHA:-$(git -C "$ROOT" rev-parse --short HEAD 2>/dev/null || echo "")}"
SIGNING_IDENTITY="${APPLE_SIGNING_IDENTITY:-${CODESIGN_IDENTITY:--}}"

# Merge injected version (and optional bundle identifier / updater overrides) into TAURI_CONFIG
# so `tauri-plugin-updater` compares against the exact built version.
MERGED_TAURI_CONFIG="$(python3 - "$APP_VERSION" "$APP_BUNDLE_ID" "${TAURI_CONFIG:-}" <<'PY'
import json, sys

version, bundle_id, existing = sys.argv[1], sys.argv[2], sys.argv[3]
cfg = json.loads(existing) if existing.strip() else {}
cfg["version"] = version
if bundle_id and bundle_id != "dev.timo.polytoken-gui":
    cfg["identifier"] = bundle_id
print(json.dumps(cfg))
PY
)"

export POLYTOME_GIT_SHA="$GIT_SHA"
export TAURI_CONFIG="$MERGED_TAURI_CONFIG"

if [[ "$FAST" -eq 1 ]]; then
  export POLYTOME_DISABLE_UPDATER="${POLYTOME_DISABLE_UPDATER:-1}"
  echo "==> Building SolidJS frontend bundle (fast)..."
  pnpm --dir "$ROOT/ui" run build:fast

  echo "==> Building fast-app Rust binary (pt-tauri, version $APP_VERSION, sha ${GIT_SHA:-none})..."
  CARGO_TARGET_DIR="$TARGET_DIR" cargo build --profile fast-app -p pt-tauri
  TAURI_BIN="$TARGET_DIR/fast-app/pt-tauri"
else
  echo "==> Building SolidJS frontend bundle..."
  pnpm --dir "$ROOT/ui" build

  echo "==> Building release Rust binary (pt-tauri, version $APP_VERSION, sha ${GIT_SHA:-none})..."
  CARGO_TARGET_DIR="$TARGET_DIR" cargo build --release -p pt-tauri
  TAURI_BIN="$TARGET_DIR/release/pt-tauri"
fi

BUNDLE_DIR="${BUNDLE_OUTPUT_DIR:-$TARGET_DIR/release/bundle/macos}/$APP_NAME"
rm -rf "$BUNDLE_DIR"
mkdir -p "$BUNDLE_DIR/Contents/MacOS" "$BUNDLE_DIR/Contents/Resources"

cp "$TAURI_BIN" "$BUNDLE_DIR/Contents/MacOS/pt-tauri"
chmod +x "$BUNDLE_DIR/Contents/MacOS/pt-tauri"

ICON_SRC="$ROOT/crates/pt-tauri/icons/icon.png"
CACHED_ICNS="$TARGET_DIR/release/bundle/AppIcon.icns"
if [[ -f "$ICON_SRC" ]] && command -v sips >/dev/null 2>&1 && command -v iconutil >/dev/null 2>&1; then
  if [[ ! -f "$CACHED_ICNS" || "$ICON_SRC" -nt "$CACHED_ICNS" ]]; then
    mkdir -p "$(dirname "$CACHED_ICNS")"
    TMP_ICONSET="$(mktemp -d)/AppIcon.iconset"
    mkdir -p "$TMP_ICONSET"
    for sz in 16 32 128 256 512; do
      sips -z "$sz" "$sz" "$ICON_SRC" --out "$TMP_ICONSET/icon_${sz}x${sz}.png" >/dev/null 2>&1 || true
      sz2=$((sz * 2))
      sips -z "$sz2" "$sz2" "$ICON_SRC" --out "$TMP_ICONSET/icon_${sz}x${sz}@2x.png" >/dev/null 2>&1 || true
    done
    iconutil -c icns "$TMP_ICONSET" -o "$CACHED_ICNS" >/dev/null 2>&1 || true
    rm -rf "$(dirname "$TMP_ICONSET")"
  fi
  if [[ -f "$CACHED_ICNS" ]]; then
    cp "$CACHED_ICNS" "$BUNDLE_DIR/Contents/Resources/AppIcon.icns"
  fi
fi

cat > "$BUNDLE_DIR/Contents/Info.plist" << PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleDevelopmentRegion</key>
  <string>English</string>
  <key>CFBundleDisplayName</key>
  <string>${APP_DISPLAY_NAME}</string>
  <key>CFBundleExecutable</key>
  <string>pt-tauri</string>
  <key>CFBundleIconFile</key>
  <string>AppIcon</string>
  <key>CFBundleIdentifier</key>
  <string>${APP_BUNDLE_ID}</string>
  <key>CFBundleInfoDictionaryVersion</key>
  <string>6.0</string>
  <key>CFBundleName</key>
  <string>${APP_DISPLAY_NAME}</string>
  <key>CFBundlePackageType</key>
  <string>APPL</string>
  <key>CFBundleShortVersionString</key>
  <string>${APP_VERSION}</string>
  <key>CFBundleVersion</key>
  <string>${APP_VERSION}</string>
  <key>LSMinimumSystemVersion</key>
  <string>13.0</string>
  <key>NSHighResolutionCapable</key>
  <true/>
</dict>
</plist>
PLIST

HELPER_STAGE_DIR="$BUNDLE_DIR/Contents/Resources/ssh-helper"
if [[ "$FAST" -eq 1 ]]; then
  echo "==> Building bundled pt-ssh-helper (fast, host target only)..."
  CARGO_TARGET_DIR="$TARGET_DIR" "$ROOT/scripts/build-ssh-helpers.sh" --fast --out "$HELPER_STAGE_DIR"
else
  echo "==> Building bundled pt-ssh-helper (all 4 targets)..."
  CARGO_TARGET_DIR="$TARGET_DIR" "$ROOT/scripts/build-ssh-helpers.sh" --out "$HELPER_STAGE_DIR"
fi

sign_macos_helper() {
  local helper_bin="$1"
  local strict="$2"
  local -a sign_args=(--force --options runtime --sign "$SIGNING_IDENTITY")
  if [[ "$SIGNING_IDENTITY" != "-" ]]; then
    sign_args+=(--timestamp)
  fi
  if [[ "$strict" -eq 1 ]]; then
    codesign "${sign_args[@]}" "$helper_bin"
    codesign --verify --strict "$helper_bin"
  else
    codesign "${sign_args[@]}" "$helper_bin" >/dev/null 2>&1 || true
  fi
}

MACOS_HELPER_TARGETS=(
  "aarch64-apple-darwin"
  "x86_64-apple-darwin"
)

if [[ "$FAST" -eq 1 ]]; then
  if command -v codesign >/dev/null 2>&1; then
    for target in "${MACOS_HELPER_TARGETS[@]}"; do
      if [[ -f "$HELPER_STAGE_DIR/$target/pt-ssh-helper" ]]; then
        sign_macos_helper "$HELPER_STAGE_DIR/$target/pt-ssh-helper" 0
      fi
    done
    "$ROOT/scripts/build-ssh-helpers.sh" --refresh-manifest --out "$HELPER_STAGE_DIR"
    codesign --force --deep --sign "$SIGNING_IDENTITY" "$BUNDLE_DIR" >/dev/null 2>&1 || true
  fi
else
  echo "==> Signing bundled macOS pt-ssh-helper executables with identity: $SIGNING_IDENTITY"
  for target in "${MACOS_HELPER_TARGETS[@]}"; do
    HELPER_BIN="$HELPER_STAGE_DIR/$target/pt-ssh-helper"
    if [[ ! -f "$HELPER_BIN" ]]; then
      echo "ERROR: expected bundled macOS helper missing at $HELPER_BIN" >&2
      exit 1
    fi
    sign_macos_helper "$HELPER_BIN" 1
  done
  "$ROOT/scripts/build-ssh-helpers.sh" --refresh-manifest --out "$HELPER_STAGE_DIR"

  echo "==> Signing macOS app bundle with identity: $SIGNING_IDENTITY"
  codesign --force --deep --sign "$SIGNING_IDENTITY" "$BUNDLE_DIR"
  codesign --verify --deep --strict "$BUNDLE_DIR"
  for target in "${MACOS_HELPER_TARGETS[@]}"; do
    codesign --verify --strict "$HELPER_STAGE_DIR/$target/pt-ssh-helper"
  done
  "$ROOT/scripts/build-ssh-helpers.sh" --verify-manifest --out "$HELPER_STAGE_DIR"
fi

echo "==> Built macOS app bundle: $BUNDLE_DIR (v${APP_VERSION}, sha ${GIT_SHA:-none})"
