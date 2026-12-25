#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

TARGETS=(
  "x86_64-unknown-linux-musl"
  "aarch64-unknown-linux-musl"
)

if [[ $# -gt 0 ]]; then
  TARGETS=("$@")
fi

# Crates that require a C/C++ toolchain or native system library build, which breaks
# pure-Rust static Linux musl cross-compilation of pt-ssh-helper from macOS.
FORBIDDEN_CRATES=(
  "libsqlite3-sys"
  "rusqlite"
  "cc"
  "cmake"
  "pkg-config"
  "vcpkg"
  "bindgen"
  "ring"
  "aws-lc-sys"
  "openssl-sys"
  "libz-sys"
  "bzip2-sys"
  "curl-sys"
  "libgit2-sys"
  "libssh2-sys"
  "zstd-sys"
  "lzma-sys"
  "pq-sys"
  "native-tls"
  "security-framework-sys"
)

FAILED=0

for target in "${TARGETS[@]}"; do
  echo "==> Checking pt-ssh-helper dependency tree for $target..."
  TREE_OUT="$(cargo tree --manifest-path "$ROOT/Cargo.toml" -p pt-ssh-helper --target "$target" --edges normal,build --prefix none)"
  CRATE_NAMES="$(printf '%s\n' "$TREE_OUT" | awk '{print $1}' | sort -u)"

  for forbidden in "${FORBIDDEN_CRATES[@]}"; do
    if printf '%s\n' "$CRATE_NAMES" | grep -Fxq "$forbidden"; then
      echo "ERROR: pt-ssh-helper ($target) depends on forbidden native/C build crate '$forbidden':" >&2
      cargo tree --manifest-path "$ROOT/Cargo.toml" -p pt-ssh-helper --target "$target" --edges normal,build -i "$forbidden" >&2 || true
      FAILED=1
    fi
  done
done

if [[ "$FAILED" -ne 0 ]]; then
  echo "FAILED: pt-ssh-helper must remain pure Rust with zero C/native build dependencies." >&2
  exit 1
fi

echo "==> OK: pt-ssh-helper has zero forbidden C/native build dependencies (${TARGETS[*]})."
