#!/usr/bin/env bash
set -euo pipefail

# Install or update Polytome.app from the latest GitHub Release (macOS arm64).
#
# Usage:
#   curl -fsSL https://raw.githubusercontent.com/TimoFreiberg/polytome/main/scripts/install-macos.sh | bash
#
# Optional environment variables:
#   INSTALL_DIR       Target Applications directory (default: /Applications, or ~/Applications if not writable)
#   POLYTOME_VERSION  Specific release tag to install (e.g. v0.1.1); defaults to latest

REPO="TimoFreiberg/polytome"

if [[ "$(uname -s)" != "Darwin" ]]; then
  echo "Error: Polytome desktop builds are currently supported on macOS only." >&2
  exit 1
fi

if [[ "$(uname -m)" != "arm64" ]]; then
  echo "Error: Polytome desktop builds currently target Apple Silicon (arm64) only." >&2
  exit 1
fi

if [[ -z "${INSTALL_DIR:-}" ]]; then
  if [[ -w "/Applications" ]]; then
    INSTALL_DIR="/Applications"
  else
    INSTALL_DIR="$HOME/Applications"
  fi
fi

WORK_DIR="$(mktemp -d "${TMPDIR:-/tmp}/polytome-install.XXXXXX")"
cleanup() {
  rm -rf "$WORK_DIR"
}
trap cleanup EXIT

if [[ -n "${POLYTOME_VERSION:-}" ]]; then
  TAG="${POLYTOME_VERSION#v}"
  TAG="v${TAG}"
  MANIFEST_URL="https://github.com/${REPO}/releases/download/${TAG}/latest.json"
else
  MANIFEST_URL="https://github.com/${REPO}/releases/latest/download/latest.json"
fi

echo "==> Fetching release manifest from ${MANIFEST_URL}..."
MANIFEST_PATH="$WORK_DIR/latest.json"
curl -fsSL "$MANIFEST_URL" -o "$MANIFEST_PATH"

read -r VERSION DOWNLOAD_URL < <(python3 - "$MANIFEST_PATH" <<'PY'
import json, sys

with open(sys.argv[1], "r", encoding="utf-8") as f:
    data = json.load(f)

version = data.get("version", "").strip()
url = data.get("platforms", {}).get("darwin-aarch64", {}).get("url", "").strip()
if not version or not url:
    sys.exit("Invalid latest.json: missing version or darwin-aarch64 url")
print(version, url)
PY
)

ARCHIVE_PATH="$WORK_DIR/Polytome.app.tar.gz"
echo "==> Downloading Polytome v${VERSION}..."
curl -fL --progress-bar "$DOWNLOAD_URL" -o "$ARCHIVE_PATH"

EXTRACT_DIR="$WORK_DIR/extract"
mkdir -p "$EXTRACT_DIR"
tar -xzf "$ARCHIVE_PATH" -C "$EXTRACT_DIR"

if [[ ! -d "$EXTRACT_DIR/Polytome.app" ]]; then
  echo "Error: Archive did not contain Polytome.app." >&2
  exit 1
fi

# Clear quarantine flag so macOS doesn't block a self-signed community build.
xattr -dr com.apple.quarantine "$EXTRACT_DIR/Polytome.app" 2>/dev/null || true

mkdir -p "$INSTALL_DIR"
TARGET_APP="$INSTALL_DIR/Polytome.app"
STAGED_APP="$INSTALL_DIR/.Polytome.app.new.$$"
BACKUP_APP="$INSTALL_DIR/.Polytome.app.old.$$"

rm -rf "$STAGED_APP" "$BACKUP_APP"
cp -R "$EXTRACT_DIR/Polytome.app" "$STAGED_APP"

if [[ -d "$TARGET_APP" ]]; then
  mv "$TARGET_APP" "$BACKUP_APP"
fi

if mv "$STAGED_APP" "$TARGET_APP"; then
  rm -rf "$BACKUP_APP"
else
  if [[ -d "$BACKUP_APP" ]]; then
    mv "$BACKUP_APP" "$TARGET_APP"
  fi
  echo "Error: Failed to install Polytome.app into $INSTALL_DIR." >&2
  exit 1
fi

echo "==> Installed Polytome v${VERSION} to ${TARGET_APP}"
echo "Launch with: open -a \"${TARGET_APP}\""
