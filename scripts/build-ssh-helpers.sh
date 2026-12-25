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

OWNER_MARKER=".polytome-ssh-helper-dir"

OUT_DIR=""
FAST=0
TARGETS_CSV=""
REFRESH_MANIFEST=0
VERIFY_MANIFEST=0

usage() {
  cat >&2 <<EOF
Usage: $0 [--out <dir>] [--fast | --targets <comma-separated-targets> | --refresh-manifest | --verify-manifest]

Builds pt-ssh-helper binaries into <out>/<target>/pt-ssh-helper and writes
<out>/manifest.json with protocol_version, target, path, size, and sha256.

Options:
  --out <dir>         Output directory (default: \$CARGO_TARGET_DIR/ssh-helper)
  --fast              Build only the current host target with the fast-app profile
  --targets <list>    Build a comma-separated subset of supported targets
  --refresh-manifest  Recompute <out>/manifest.json hashes/sizes in-place for existing targets
  --verify-manifest   Verify <out>/manifest.json contains all 4 targets with matching sizes/hashes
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
    --verify-manifest)
      VERIFY_MANIFEST=1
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

MODE_COUNT=$((FAST + REFRESH_MANIFEST + VERIFY_MANIFEST + ( ${#TARGETS_CSV} > 0 ? 1 : 0 )))
if [[ "$MODE_COUNT" -gt 1 ]]; then
  echo "Error: --fast, --targets, --refresh-manifest, and --verify-manifest are mutually exclusive" >&2
  exit 1
fi

if [[ -z "$OUT_DIR" ]]; then
  OUT_DIR="$TARGET_DIR/ssh-helper"
fi

while [[ "$OUT_DIR" != "/" && "$OUT_DIR" == */ ]]; do
  OUT_DIR="${OUT_DIR%/}"
done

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
  MANIFEST_PATH="$OUT_DIR/manifest.json"
  if [[ ! -f "$MANIFEST_PATH" ]]; then
    echo "Error: existing manifest.json is required for --refresh-manifest: $MANIFEST_PATH" >&2
    exit 1
  fi
  python3 - "$OUT_DIR" "$SOURCE_PROTOCOL_VERSION" <<'PY'
import hashlib, json, os, sys

out_dir = sys.argv[1]
expected_protocol_version = int(sys.argv[2])
manifest_path = os.path.join(out_dir, "manifest.json")

try:
    with open(manifest_path, "r", encoding="utf-8") as f:
        manifest = json.load(f)
except Exception as exc:
    sys.exit(f"Error: failed to read {manifest_path}: {exc}")

if not isinstance(manifest, dict):
    sys.exit(f"Error: invalid manifest format in {manifest_path}: expected JSON object")

protocol_version = manifest.get("protocol_version")
if isinstance(protocol_version, bool) or not isinstance(protocol_version, int):
    sys.exit(f"Error: invalid protocol_version in {manifest_path}: {protocol_version!r}")

if protocol_version != expected_protocol_version:
    sys.exit(
        f"Error: manifest protocol_version ({protocol_version}) does not match current source "
        f"HELPER_PROTOCOL_VERSION ({expected_protocol_version}); rebuild helpers instead of refreshing"
    )

helpers = manifest.get("helpers")
if not isinstance(helpers, list) or len(helpers) == 0:
    sys.exit(f"Error: manifest {manifest_path} contains no helper entries")

seen_targets = set()
for entry in helpers:
    if not isinstance(entry, dict):
        sys.exit(f"Error: invalid helper entry in {manifest_path}: {entry!r}")
    target = entry.get("target")
    rel_path = entry.get("path")
    if not isinstance(target, str) or not target:
        sys.exit(f"Error: invalid target in {manifest_path}: {target!r}")
    if target in seen_targets:
        sys.exit(f"Error: duplicate target in {manifest_path}: {target}")
    seen_targets.add(target)

    if (
        not isinstance(rel_path, str)
        or not rel_path
        or os.path.isabs(rel_path)
        or "\\" in rel_path
        or "\x00" in rel_path
        or ".." in rel_path.split("/")
    ):
        sys.exit(f"Error: invalid relative path for target {target} in {manifest_path}: {rel_path!r}")

    full_path = os.path.join(out_dir, rel_path)
    if not os.path.isfile(full_path):
        sys.exit(f"Error: helper binary listed in {manifest_path} is missing for target {target}: {full_path}")

    h = hashlib.sha256()
    size = 0
    with open(full_path, "rb") as f:
        while True:
            chunk = f.read(65536)
            if not chunk:
                break
            h.update(chunk)
            size += len(chunk)

    entry["size"] = size
    entry["sha256"] = h.hexdigest()

tmp_path = os.path.join(out_dir, f".manifest.json.tmp.{os.getpid()}")
with open(tmp_path, "w", encoding="utf-8") as f:
    json.dump(manifest, f, indent=2)
    f.write("\n")
os.replace(tmp_path, manifest_path)

print(f"==> Refreshed {manifest_path} (protocol_version={protocol_version}, {len(helpers)} target(s)):")
for entry in helpers:
    print(f"    - {entry['target']}: {entry['size']} bytes (sha256: {entry['sha256'][:12]}...)")
PY
  exit 0
fi

if [[ "$VERIFY_MANIFEST" -eq 1 ]]; then
  if [[ ! -d "$OUT_DIR" ]]; then
    echo "Error: helper directory does not exist: $OUT_DIR" >&2
    exit 1
  fi
  python3 - "$OUT_DIR" "$SOURCE_PROTOCOL_VERSION" "${ALL_TARGETS[@]}" <<'PY'
import hashlib, json, os, sys

out_dir = sys.argv[1]
expected_protocol_version = int(sys.argv[2])
expected_targets = sys.argv[3:]
manifest_path = os.path.join(out_dir, "manifest.json")

if not os.path.isfile(manifest_path):
    sys.exit(f"Error: helper manifest missing: {manifest_path}")

try:
    with open(manifest_path, "r", encoding="utf-8") as f:
        manifest = json.load(f)
except Exception as exc:
    sys.exit(f"Error: failed to parse {manifest_path}: {exc}")

if not isinstance(manifest, dict):
    sys.exit(f"Error: invalid manifest format in {manifest_path}: expected JSON object")

protocol_version = manifest.get("protocol_version")
if isinstance(protocol_version, bool) or not isinstance(protocol_version, int):
    sys.exit(f"Error: invalid protocol_version in {manifest_path}: {protocol_version!r}")
if protocol_version != expected_protocol_version:
    sys.exit(
        f"Error: manifest protocol_version ({protocol_version}) does not match expected "
        f"HELPER_PROTOCOL_VERSION ({expected_protocol_version})"
    )

helpers = manifest.get("helpers")
if not isinstance(helpers, list):
    sys.exit(f"Error: invalid helpers list in {manifest_path}")

seen_targets = []
for entry in helpers:
    if not isinstance(entry, dict):
        sys.exit(f"Error: invalid helper entry in {manifest_path}: {entry!r}")
    target = entry.get("target")
    rel_path = entry.get("path")
    expected_size = entry.get("size")
    expected_sha = entry.get("sha256")
    if not isinstance(target, str) or not target:
        sys.exit(f"Error: invalid target in {manifest_path}: {target!r}")
    if target in seen_targets:
        sys.exit(f"Error: duplicate target in {manifest_path}: {target}")
    seen_targets.append(target)

    if (
        not isinstance(rel_path, str)
        or not rel_path
        or os.path.isabs(rel_path)
        or "\\" in rel_path
        or "\x00" in rel_path
        or ".." in rel_path.split("/")
    ):
        sys.exit(f"Error: invalid relative path for target {target}: {rel_path!r}")
    if isinstance(expected_size, bool) or not isinstance(expected_size, int) or expected_size < 0:
        sys.exit(f"Error: invalid size for target {target}: {expected_size!r}")
    if not isinstance(expected_sha, str) or len(expected_sha) != 64:
        sys.exit(f"Error: invalid sha256 for target {target}: {expected_sha!r}")

    full_path = os.path.join(out_dir, rel_path)
    if not os.path.isfile(full_path):
        sys.exit(f"Error: missing helper binary for target {target}: {full_path}")

    h = hashlib.sha256()
    actual_size = 0
    with open(full_path, "rb") as f:
        while True:
            chunk = f.read(65536)
            if not chunk:
                break
            h.update(chunk)
            actual_size += len(chunk)

    actual_sha = h.hexdigest()
    if actual_size != expected_size:
        sys.exit(
            f"Error: size mismatch for target {target}: manifest={expected_size}, disk={actual_size}"
        )
    if actual_sha != expected_sha:
        sys.exit(
            f"Error: sha256 mismatch for target {target}: manifest={expected_sha}, disk={actual_sha}"
        )

missing = [t for t in expected_targets if t not in seen_targets]
unexpected = [t for t in seen_targets if t not in expected_targets]
if missing or unexpected:
    sys.exit(
        f"Error: release manifest targets mismatch (missing={missing}, unexpected={unexpected})"
    )

print(
    f"==> Verified {manifest_path} (protocol_version={protocol_version}, "
    f"all {len(expected_targets)} targets present with matching size and sha256)"
)
PY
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

# Guard --out against destroying an unrelated nonempty directory or following symlinks.
validate_out_dir() {
  local out_dir="$1"
  while [[ "$out_dir" != "/" && "$out_dir" == */ ]]; do
    out_dir="${out_dir%/}"
  done
  if [[ "$out_dir" == "/" ]]; then
    echo "Error: refusing to write to /" >&2
    exit 1
  fi
  if [[ -L "$out_dir" ]]; then
    echo "Error: refusing to write through symlinked output directory: $out_dir" >&2
    exit 1
  fi
  if [[ -e "$out_dir" ]]; then
    if [[ ! -d "$out_dir" ]]; then
      echo "Error: output path exists and is not a directory: $out_dir" >&2
      exit 1
    fi
    local resolved_out_dir
    if ! resolved_out_dir="$(cd "$out_dir" && pwd -P)"; then
      echo "Error: failed to resolve output directory: $out_dir" >&2
      exit 1
    fi
    if [[ "$resolved_out_dir" == "/" ]]; then
      echo "Error: refusing to write to /" >&2
      exit 1
    fi
    if [[ -L "$out_dir/$OWNER_MARKER" ]]; then
      echo "Error: refusing to trust symlinked ownership marker: $out_dir/$OWNER_MARKER" >&2
      exit 1
    fi
    if [[ -L "$out_dir/manifest.json" ]]; then
      echo "Error: refusing to modify symlinked manifest: $out_dir/manifest.json" >&2
      exit 1
    fi
    local first_entry
    if ! first_entry="$(find "$out_dir" -mindepth 1 -maxdepth 1 -print -quit)"; then
      echo "Error: failed to inspect output directory: $out_dir" >&2
      exit 1
    fi
    if [[ -n "$first_entry" && ! -f "$out_dir/$OWNER_MARKER" ]]; then
      echo "Error: refusing to write into nonempty directory without ownership marker ($OWNER_MARKER): $out_dir" >&2
      exit 1
    fi
    local t target_dir helper_path
    for t in "${ALL_TARGETS[@]}"; do
      target_dir="$out_dir/$t"
      if [[ -L "$target_dir" ]]; then
        echo "Error: refusing to write through symlinked target directory: $target_dir" >&2
        exit 1
      fi
      if [[ -e "$target_dir" ]]; then
        if [[ ! -d "$target_dir" ]]; then
          echo "Error: target output path exists and is not a directory: $target_dir" >&2
          exit 1
        fi
        helper_path="$target_dir/pt-ssh-helper"
        if [[ -L "$helper_path" ]]; then
          echo "Error: refusing to modify symlinked helper binary: $helper_path" >&2
          exit 1
        fi
      fi
    done
  fi
}

validate_out_dir "$OUT_DIR"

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

# Build and stage all outputs in a temporary directory first so a failed build never
# mutates --out and unrelated files in --out are never touched.
STAGING_DIR="$(mktemp -d "${TMPDIR:-/tmp}/pt-ssh-helpers.XXXXXX")"
cleanup_staging() {
  if [[ -n "${STAGING_DIR:-}" && -d "$STAGING_DIR" ]]; then
    rm -rf "$STAGING_DIR"
  fi
}
trap cleanup_staging EXIT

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

  mkdir -p "$STAGING_DIR/$target"
  cp "$BUILT_BIN" "$STAGING_DIR/$target/pt-ssh-helper"
  chmod 0755 "$STAGING_DIR/$target/pt-ssh-helper"

  if [[ "$target" == "$HOST_TRIPLE" ]]; then
    HOST_BUILT_BIN="$STAGING_DIR/$target/pt-ssh-helper"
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
    if [[ ! -f "$STAGING_DIR/$t/pt-ssh-helper" ]]; then
      echo "Error: release ssh-helper bundle is missing target $t" >&2
      exit 1
    fi
  done
fi

write_manifest "$STAGING_DIR" "$PROTOCOL_VERSION" "${SELECTED_TARGETS[@]}"
printf '%s\n' "# Managed by scripts/build-ssh-helpers.sh" > "$STAGING_DIR/$OWNER_MARKER"

# All builds and manifest generation succeeded; revalidate ownership and non-symlink
# invariants immediately before mutating --out.
validate_out_dir "$OUT_DIR"
mkdir -p "$OUT_DIR"
for t in "${ALL_TARGETS[@]}"; do
  rm -f "$OUT_DIR/$t/pt-ssh-helper"
  rmdir "$OUT_DIR/$t" 2>/dev/null || true
done
rm -f "$OUT_DIR/manifest.json"

cp "$STAGING_DIR/$OWNER_MARKER" "$OUT_DIR/$OWNER_MARKER"
for target in "${SELECTED_TARGETS[@]}"; do
  mkdir -p "$OUT_DIR/$target"
  cp "$STAGING_DIR/$target/pt-ssh-helper" "$OUT_DIR/$target/pt-ssh-helper"
  chmod 0755 "$OUT_DIR/$target/pt-ssh-helper"
done
cp "$STAGING_DIR/manifest.json" "$OUT_DIR/manifest.json"
echo "==> Installed staged ssh-helper bundle into $OUT_DIR"
