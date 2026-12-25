#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
TARGET_DIR="${CARGO_TARGET_DIR:-$ROOT/target}"

ALL_TARGETS=(
  "x86_64-unknown-linux-musl"
  "aarch64-unknown-linux-musl"
  "aarch64-apple-darwin"
  "x86_64-apple-darwin"
)

OUT_DIR=""
FAST=0
TARGETS_CSV=""
REFRESH_MANIFEST=0

usage() {
  cat >&2 <<EOF
Usage: $0 [--out <dir>] [--fast | --targets <comma-separated-targets> | --refresh-manifest]

Builds pt-ssh-helper binaries into <out>/<target>/pt-ssh-helper and writes
<out>/manifest.json with protocol_version, target, path, size, and sha256.

Options:
  --out <dir>         Output directory (default: \$CARGO_TARGET_DIR/ssh-helper)
  --fast              Build only the current host target with the fast-app profile
  --targets <list>    Build a comma-separated subset of supported targets
  --refresh-manifest  Recompute <out>/manifest.json hashes/sizes in-place (e.g. after codesign)
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --out)
      [[ $# -ge 2 ]] || { echo "Error: --out requires a directory argument" >&2; usage; exit 1; }
      OUT_DIR="$2"
      shift 2
      ;;
    --fast)
      FAST=1
      shift
      ;;
    --targets)
      [[ $# -ge 2 ]] || { echo "Error: --targets requires a comma-separated list" >&2; usage; exit 1; }
      TARGETS_CSV="$2"
      shift 2
      ;;
    --refresh-manifest)
      REFRESH_MANIFEST=1
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      echo "Error: unknown argument: $1" >&2
      usage
      exit 1
      ;;
  esac
done

if [[ "$FAST" -eq 1 && -n "$TARGETS_CSV" ]]; then
  echo "Error: --fast and --targets are mutually exclusive" >&2
  exit 1
fi

if [[ "$REFRESH_MANIFEST" -eq 1 && ( "$FAST" -eq 1 || -n "$TARGETS_CSV" ) ]]; then
  echo "Error: --refresh-manifest cannot be combined with --fast or --targets" >&2
  exit 1
fi

if [[ -z "$OUT_DIR" ]]; then
  OUT_DIR="$TARGET_DIR/ssh-helper"
fi

if [[ "$OUT_DIR" == "/" ]]; then
  echo "Error: refusing to write to /" >&2
  exit 1
fi

# Parse HELPER_PROTOCOL_VERSION from crates/pt-host/src/protocol.rs as the canonical source.
SOURCE_PROTOCOL_VERSION="$(python3 - "$ROOT/crates/pt-host/src/protocol.rs" <<'PY'
import re, sys

with open(sys.argv[1], "r", encoding="utf-8") as f:
    text = f.read()

m = re.search(r"pub\s+const\s+HELPER_PROTOCOL_VERSION\s*:\s*u32\s*=\s*(\d+)\s*;", text)
if not m:
    sys.exit("Could not find HELPER_PROTOCOL_VERSION in crates/pt-host/src/protocol.rs")
print(m.group(1))
PY
)"

write_manifest() {
  local out_dir="$1"
  local protocol_version="$2"
  shift 2
  python3 - "$out_dir" "$protocol_version" "$@" <<'PY'
import hashlib, json, os, sys

out_dir = sys.argv[1]
protocol_version = int(sys.argv[2])
targets = sys.argv[3:]

helpers = []
for target in targets:
    rel_path = f"{target}/pt-ssh-helper"
    full_path = os.path.join(out_dir, rel_path)
    if not os.path.isfile(full_path):
        sys.exit(f"Missing helper binary: {full_path}")
    h = hashlib.sha256()
    size = 0
    with open(full_path, "rb") as f:
        while True:
            chunk = f.read(65536)
            if not chunk:
                break
            h.update(chunk)
            size += len(chunk)
    helpers.append({
        "target": target,
        "path": rel_path,
        "size": size,
        "sha256": h.hexdigest(),
    })

manifest = {
    "protocol_version": protocol_version,
    "helpers": helpers,
}
manifest_path = os.path.join(out_dir, "manifest.json")
with open(manifest_path, "w", encoding="utf-8") as f:
    json.dump(manifest, f, indent=2)
    f.write("\n")

print(f"==> Wrote {manifest_path} (protocol_version={protocol_version}, {len(helpers)} target(s)):")
for entry in helpers:
    print(f"    - {entry['target']}: {entry['size']} bytes (sha256: {entry['sha256'][:12]}...)")
PY
}

if [[ "$REFRESH_MANIFEST" -eq 1 ]]; then
  if [[ ! -d "$OUT_DIR" ]]; then
    echo "Error: helper directory does not exist: $OUT_DIR" >&2
    exit 1
  fi
  PRESENT_TARGETS=()
  for t in "${ALL_TARGETS[@]}"; do
    if [[ -f "$OUT_DIR/$t/pt-ssh-helper" ]]; then
      PRESENT_TARGETS+=("$t")
    fi
  done
  if [[ ${#PRESENT_TARGETS[@]} -eq 0 ]]; then
    echo "Error: no pt-ssh-helper binaries found under $OUT_DIR" >&2
    exit 1
  fi
  write_manifest "$OUT_DIR" "$SOURCE_PROTOCOL_VERSION" "${PRESENT_TARGETS[@]}"
  exit 0
fi

HOST_TRIPLE="$(rustc -vV | awk '/^host:/ { print $2 }')"
if [[ -z "$HOST_TRIPLE" ]]; then
  echo "Error: failed to detect host target triple from rustc -vV" >&2
  exit 1
fi

is_supported_target() {
  local candidate="$1"
  local t
  for t in "${ALL_TARGETS[@]}"; do
    if [[ "$t" == "$candidate" ]]; then
      return 0
    fi
  done
  return 1
}

SELECTED_TARGETS=()
PROFILE="release-helper"

if [[ "$FAST" -eq 1 ]]; then
  PROFILE="fast-app"
  if ! is_supported_target "$HOST_TRIPLE"; then
    echo "Error: host target '$HOST_TRIPLE' is not in supported ssh-helper targets (${ALL_TARGETS[*]})" >&2
    exit 1
  fi
  SELECTED_TARGETS=("$HOST_TRIPLE")
elif [[ -n "$TARGETS_CSV" ]]; then
  IFS=',' read -r -a raw_targets <<< "$TARGETS_CSV"
  for t in "${raw_targets[@]}"; do
    [[ -n "$t" ]] || continue
    if ! is_supported_target "$t"; then
      echo "Error: unsupported ssh-helper target '$t' (supported: ${ALL_TARGETS[*]})" >&2
      exit 1
    fi
    SELECTED_TARGETS+=("$t")
  done
  if [[ ${#SELECTED_TARGETS[@]} -eq 0 ]]; then
    echo "Error: --targets produced an empty target list" >&2
    exit 1
  fi
else
  SELECTED_TARGETS=("${ALL_TARGETS[@]}")
fi

# Verify all required rustup targets are installed up front (release mode requires all 4).
INSTALLED_TARGETS="$(rustup target list --installed)"
MISSING_TARGETS=()
for t in "${SELECTED_TARGETS[@]}"; do
  if ! printf '%s\n' "$INSTALLED_TARGETS" | grep -Fxq "$t"; then
    MISSING_TARGETS+=("$t")
  fi
done
if [[ ${#MISSING_TARGETS[@]} -gt 0 ]]; then
  echo "Error: missing required Rust target(s): ${MISSING_TARGETS[*]}" >&2
  echo "Install them with: rustup target add ${MISSING_TARGETS[*]}" >&2
  exit 1
fi

# Locate rust-lld bundled with the active rustc sysroot for static Linux musl cross-linking.
RUSTC_SYSROOT="$(rustc --print sysroot)"
RUST_LLD_BIN="$RUSTC_SYSROOT/lib/rustlib/$HOST_TRIPLE/bin/rust-lld"
if [[ -x "$RUST_LLD_BIN" ]]; then
  MUSL_LINKER="$RUST_LLD_BIN"
else
  MUSL_LINKER="rust-lld"
fi

rm -rf "$OUT_DIR"
mkdir -p "$OUT_DIR"

HOST_BUILT_BIN=""

for target in "${SELECTED_TARGETS[@]}"; do
  echo "==> Building pt-ssh-helper for $target (profile: $PROFILE)..."
  case "$target" in
    x86_64-unknown-linux-musl)
      CARGO_TARGET_DIR="$TARGET_DIR" \
      CARGO_TARGET_X86_64_UNKNOWN_LINUX_MUSL_LINKER="$MUSL_LINKER" \
      CARGO_TARGET_X86_64_UNKNOWN_LINUX_MUSL_RUSTFLAGS="-C target-feature=+crt-static -C link-self-contained=yes" \
        cargo build --manifest-path "$ROOT/Cargo.toml" -p pt-ssh-helper --profile "$PROFILE" --target "$target"
      ;;
    aarch64-unknown-linux-musl)
      CARGO_TARGET_DIR="$TARGET_DIR" \
      CARGO_TARGET_AARCH64_UNKNOWN_LINUX_MUSL_LINKER="$MUSL_LINKER" \
      CARGO_TARGET_AARCH64_UNKNOWN_LINUX_MUSL_RUSTFLAGS="-C target-feature=+crt-static -C link-self-contained=yes" \
        cargo build --manifest-path "$ROOT/Cargo.toml" -p pt-ssh-helper --profile "$PROFILE" --target "$target"
      ;;
    aarch64-apple-darwin|x86_64-apple-darwin)
      CARGO_TARGET_DIR="$TARGET_DIR" \
        cargo build --manifest-path "$ROOT/Cargo.toml" -p pt-ssh-helper --profile "$PROFILE" --target "$target"
      ;;
  esac

  BUILT_BIN="$TARGET_DIR/$target/$PROFILE/pt-ssh-helper"
  if [[ ! -f "$BUILT_BIN" ]]; then
    echo "Error: expected built helper binary missing at $BUILT_BIN" >&2
    exit 1
  fi

  mkdir -p "$OUT_DIR/$target"
  cp "$BUILT_BIN" "$OUT_DIR/$target/pt-ssh-helper"
  chmod 0755 "$OUT_DIR/$target/pt-ssh-helper"

  if [[ "$target" == "$HOST_TRIPLE" ]]; then
    HOST_BUILT_BIN="$OUT_DIR/$target/pt-ssh-helper"
  fi
done

# Cross-check protocol version from the native host binary when it was built.
PROTOCOL_VERSION="$SOURCE_PROTOCOL_VERSION"
if [[ -n "$HOST_BUILT_BIN" ]]; then
  BIN_PROTOCOL_VERSION="$("$HOST_BUILT_BIN" --protocol-version | tr -d '[:space:]')"
  if [[ "$BIN_PROTOCOL_VERSION" != "$SOURCE_PROTOCOL_VERSION" ]]; then
    echo "Error: host binary --protocol-version ($BIN_PROTOCOL_VERSION) does not match crates/pt-host/src/protocol.rs ($SOURCE_PROTOCOL_VERSION)" >&2
    exit 1
  fi
  PROTOCOL_VERSION="$BIN_PROTOCOL_VERSION"
fi

# In default/release mode, assert all 4 target binaries exist before writing manifest.json.
if [[ "$FAST" -eq 0 && -z "$TARGETS_CSV" ]]; then
  for t in "${ALL_TARGETS[@]}"; do
    if [[ ! -f "$OUT_DIR/$t/pt-ssh-helper" ]]; then
      echo "Error: release ssh-helper bundle is missing target $t" >&2
      exit 1
    fi
  done
fi

write_manifest "$OUT_DIR" "$PROTOCOL_VERSION" "${SELECTED_TARGETS[@]}"
