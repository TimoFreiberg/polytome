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

FEEDBACK_FLAG="${PT_GUI_FEEDBACK:-1}"
if [[ "$FAST" -eq 1 ]]; then
  echo "==> Building SolidJS frontend bundle (fast; PT_GUI_FEEDBACK=$FEEDBACK_FLAG)..."
  PT_GUI_FEEDBACK="$FEEDBACK_FLAG" pnpm --dir "$ROOT/ui" run build:fast

  echo "==> Building fast-app Rust binary (pt-tauri; PT_GUI_FEEDBACK=$FEEDBACK_FLAG)..."
  PT_GUI_FEEDBACK="$FEEDBACK_FLAG" CARGO_TARGET_DIR="$TARGET_DIR" cargo build --profile fast-app -p pt-tauri
  TAURI_BIN="$TARGET_DIR/fast-app/pt-tauri"
else
  echo "==> Building SolidJS frontend bundle (PT_GUI_FEEDBACK=$FEEDBACK_FLAG)..."
  PT_GUI_FEEDBACK="$FEEDBACK_FLAG" pnpm --dir "$ROOT/ui" build

  echo "==> Building release Rust binaries (pt-tauri, pt-headless-host, pt-check-compat; PT_GUI_FEEDBACK=$FEEDBACK_FLAG)..."
  PT_GUI_FEEDBACK="$FEEDBACK_FLAG" CARGO_TARGET_DIR="$TARGET_DIR" cargo build --release -p pt-tauri -p pt-headless-host -p pt-wire
  TAURI_BIN="$TARGET_DIR/release/pt-tauri"
fi

APP_NAME="Polytoken GUI.app"
BUNDLE_DIR="$TARGET_DIR/release/bundle/macos/$APP_NAME"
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

cat > "$BUNDLE_DIR/Contents/Info.plist" << 'PLIST'
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleDevelopmentRegion</key>
  <string>English</string>
  <key>CFBundleDisplayName</key>
  <string>Polytoken</string>
  <key>CFBundleExecutable</key>
  <string>pt-tauri</string>
  <key>CFBundleIconFile</key>
  <string>AppIcon</string>
  <key>CFBundleIdentifier</key>
  <string>dev.timo.polytoken-gui</string>
  <key>CFBundleInfoDictionaryVersion</key>
  <string>6.0</string>
  <key>CFBundleName</key>
  <string>Polytoken GUI</string>
  <key>CFBundlePackageType</key>
  <string>APPL</string>
  <key>CFBundleShortVersionString</key>
  <string>0.1.0</string>
  <key>CFBundleVersion</key>
  <string>0.1.0</string>
  <key>LSMinimumSystemVersion</key>
  <string>13.0</string>
  <key>NSHighResolutionCapable</key>
  <true/>
</dict>
</plist>
PLIST

if command -v codesign >/dev/null 2>&1; then
  codesign --force --deep --sign - "$BUNDLE_DIR" >/dev/null 2>&1 || true
fi

echo "==> Built macOS app bundle: $BUNDLE_DIR"
