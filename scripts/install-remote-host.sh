#!/usr/bin/env bash
set -euo pipefail

# Install or update pt-remote-host from a verified GitHub Release
# (macOS arm64, Linux x86_64, Linux aarch64).
#
# Usage:
#   (
#     set -euo pipefail
#     tmp="$(mktemp -t polytome-remote-host-install.XXXXXX)"
#     trap 'rm -f "$tmp"' EXIT
#     curl -fsSL --proto '=https' --proto-redir '=https' \
#       https://raw.githubusercontent.com/TimoFreiberg/polytome/main/scripts/install-remote-host.sh -o "$tmp"
#     bash "$tmp"
#   )
#
# Optional flags:
#   --setup           Run `pt-remote-host setup` immediately after installation
#   -h, --help        Show this help message
#
# Optional environment variables (pass to bash, not curl):
#   INSTALL_DIR       Target directory for pt-remote-host (default: $HOME/.local/bin)
#   POLYTOME_VERSION  Specific release tag to install (e.g. v0.1.1); defaults to latest
#   RUN_SETUP         Set to 1 to run `pt-remote-host setup` after installation

REPO="TimoFreiberg/polytome"

# Pinned release signing public keys (must match crates/pt-tauri/tauri.conf.json and crates/pt-tauri/ml-dsa-65.pub).
PINNED_UPDATER_PUBKEY="dW50cnVzdGVkIGNvbW1lbnQ6IG1pbmlzaWduIHB1YmxpYyBrZXk6IEY3NTE3QzlFMkRFMEJBNDUKUldSRnV1QXRubnhSOXp2YkFVaFJJLzVuU0pvTmgrVExhMzUraW52eUNvTHhPa0RiQjBzOCtZQ0YK"
PINNED_MLDSA65_PUBKEY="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"

RUN_SETUP_FLAG="${RUN_SETUP:-0}"

usage() {
  cat <<'EOF'
Install or update pt-remote-host from a verified GitHub Release.

Usage:
  install-remote-host.sh [--setup] [-h|--help]

Options:
  --setup           Run `pt-remote-host setup` immediately after installation
  -h, --help        Show this help message

Environment variables:
  INSTALL_DIR       Target directory for pt-remote-host (default: $HOME/.local/bin)
  POLYTOME_VERSION  Specific release tag to install (e.g. v0.1.1); defaults to latest
  RUN_SETUP         Set to 1 to run `pt-remote-host setup` after installation
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --setup)
      RUN_SETUP_FLAG="1"
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      echo "Error: Unknown option: $1" >&2
      usage >&2
      exit 1
      ;;
  esac
done

OS_NAME="$(uname -s)"
ARCH_NAME="$(uname -m)"

case "${OS_NAME}:${ARCH_NAME}" in
  Darwin:arm64)
    PLATFORM="darwin-aarch64"
    ;;
  Linux:x86_64)
    PLATFORM="linux-x86_64"
    ;;
  Linux:aarch64|Linux:arm64)
    PLATFORM="linux-aarch64"
    ;;
  *)
    echo "Error: Unsupported platform ${OS_NAME}/${ARCH_NAME}. Supported targets: macOS arm64, Linux x86_64, Linux aarch64." >&2
    exit 1
    ;;
esac

if ! command -v python3 >/dev/null 2>&1; then
  echo "Error: python3 is required to verify and install pt-remote-host." >&2
  exit 1
fi

if [[ -z "${INSTALL_DIR:-}" ]]; then
  INSTALL_DIR="$HOME/.local/bin"
fi

WORK_DIR="$(mktemp -d "${TMPDIR:-/tmp}/polytome-remote-host-install.XXXXXX")"
chmod 700 "$WORK_DIR"
cleanup() {
  rm -rf "$WORK_DIR"
}
trap cleanup EXIT

REQUESTED_VERSION="${POLYTOME_VERSION:-}"
if [[ -n "$REQUESTED_VERSION" ]]; then
  NORMALIZED_REQ="${REQUESTED_VERSION#v}"
  if [[ -z "$NORMALIZED_REQ" || ! "$NORMALIZED_REQ" =~ ^[0-9A-Za-z._+-]+$ ]]; then
    echo "Error: Invalid POLYTOME_VERSION: ${REQUESTED_VERSION}" >&2
    exit 1
  fi
  TAG="v${NORMALIZED_REQ}"
  MANIFEST_URL="https://github.com/${REPO}/releases/download/${TAG}/remote-host-latest.json"
else
  MANIFEST_URL="https://github.com/${REPO}/releases/latest/download/remote-host-latest.json"
fi

echo "==> Fetching release manifest from ${MANIFEST_URL}..."
MANIFEST_PATH="$WORK_DIR/remote-host-latest.json"
curl -fsSL --proto '=https' --proto-redir '=https' "$MANIFEST_URL" -o "$MANIFEST_PATH"

MANIFEST_INFO="$(python3 - "$MANIFEST_PATH" "$PLATFORM" "$REQUESTED_VERSION" <<'PY'
import json
import sys
from urllib.parse import urlparse

APPROVED_HOSTS = {
    "github.com",
    "objects.githubusercontent.com",
    "release-assets.githubusercontent.com",
    "github-releases.githubusercontent.com",
    "codeload.github.com",
}

manifest_path, platform, requested_version = sys.argv[1:4]
with open(manifest_path, "r", encoding="utf-8") as f:
    data = json.load(f)

if not isinstance(data, dict):
    sys.exit("Invalid remote-host-latest.json: root must be a JSON object")

version = data.get("version")
if not isinstance(version, str) or not version.strip():
    sys.exit("Invalid remote-host-latest.json: missing version")
version = version.strip()
if any(ch in version for ch in ("\n", "\r", "\t", " ")):
    sys.exit("Invalid remote-host-latest.json: malformed version")

if requested_version:
    req_norm = requested_version[1:] if requested_version.startswith("v") else requested_version
    ver_norm = version[1:] if version.startswith("v") else version
    if ver_norm != req_norm:
        sys.exit(
            f"Manifest version mismatch: requested {requested_version!r}, got {version!r}"
        )

platforms = data.get("platforms")
if not isinstance(platforms, dict):
    sys.exit("Invalid remote-host-latest.json: missing platforms object")
entry = platforms.get(platform)
if not isinstance(entry, dict):
    sys.exit(f"Invalid remote-host-latest.json: missing {platform} platform entry")

url = entry.get("url")
if not isinstance(url, str) or not url.strip():
    sys.exit(f"Invalid remote-host-latest.json: missing {platform} url")
url = url.strip()
parsed = urlparse(url)
if parsed.scheme != "https" or not parsed.netloc or any(ch in url for ch in ("\n", "\r")):
    sys.exit(f"Invalid remote-host-latest.json: download URL must use https:// (got {url!r})")
if parsed.username is not None or parsed.password is not None:
    sys.exit(f"Invalid remote-host-latest.json: download URL must not contain credentials (got {url!r})")
host = (parsed.hostname or "").lower()
if host not in APPROVED_HOSTS:
    sys.exit(f"Invalid remote-host-latest.json: unapproved download host {host!r} (got {url!r})")

sig = entry.get("signature")
if not isinstance(sig, str) or not sig.strip():
    sys.exit(f"Invalid remote-host-latest.json: missing {platform} signature")

mldsa_sig = entry.get("ml_dsa_65_signature") or data.get("ml_dsa_65_signature")
if not isinstance(mldsa_sig, str) or not mldsa_sig.strip():
    sys.exit("Invalid remote-host-latest.json: missing required ml_dsa_65_signature")

print(version)
print(url)
PY
)"

VERSION="$(printf '%s\n' "$MANIFEST_INFO" | sed -n '1p')"
DOWNLOAD_URL="$(printf '%s\n' "$MANIFEST_INFO" | sed -n '2p')"

ARCHIVE_PATH="$WORK_DIR/pt-remote-host-${PLATFORM}.tar.gz"
echo "==> Downloading pt-remote-host v${VERSION} (${PLATFORM})..."
curl -fL --progress-bar --proto '=https' --proto-redir '=https' "$DOWNLOAD_URL" -o "$ARCHIVE_PATH"

echo "==> Verifying Ed25519 (minisign) and FIPS 204 ML-DSA-65 release signatures..."
python3 - "$MANIFEST_PATH" "$ARCHIVE_PATH" "$PLATFORM" "$PINNED_UPDATER_PUBKEY" "$PINNED_MLDSA65_PUBKEY" "$REQUESTED_VERSION" <<'PY'
import base64
import hashlib
import hmac
import json
import sys
from urllib.parse import urlparse

APPROVED_HOSTS = {
    "github.com",
    "objects.githubusercontent.com",
    "release-assets.githubusercontent.com",
    "github-releases.githubusercontent.com",
    "codeload.github.com",
}


# ---- Pure-Python RFC 8032 Ed25519 verifier ----

_ED_P = (1 << 255) - 19
_ED_L = (1 << 252) + 27742317777372353535851937790883648493
_ED_D = (-121665 * pow(121666, -1, _ED_P)) % _ED_P
_ED_I = pow(2, (_ED_P - 1) // 4, _ED_P)


def _ed_xrecover(y):
    xx = (y * y - 1) * pow(_ED_D * y * y + 1, -1, _ED_P) % _ED_P
    x = pow(xx, (_ED_P + 3) // 8, _ED_P)
    if (x * x - xx) % _ED_P != 0:
        x = (x * _ED_I) % _ED_P
    if (x * x - xx) % _ED_P != 0:
        return None
    if x % 2 != 0:
        x = _ED_P - x
    return x


_ED_BY = (4 * pow(5, -1, _ED_P)) % _ED_P
_ED_BX = _ed_xrecover(_ED_BY)
_ED_B = (_ED_BX, _ED_BY, 1, (_ED_BX * _ED_BY) % _ED_P)
_ED_ZERO = (0, 1, 1, 0)


def _ed_point_add(p1, p2):
    x1, y1, z1, t1 = p1
    x2, y2, z2, t2 = p2
    a = ((y1 - x1) * (y2 - x2)) % _ED_P
    b = ((y1 + x1) * (y2 + x2)) % _ED_P
    c = (2 * t1 * t2 * _ED_D) % _ED_P
    d = (2 * z1 * z2) % _ED_P
    e = (b - a) % _ED_P
    f = (d - c) % _ED_P
    g = (d + c) % _ED_P
    h = (b + a) % _ED_P
    return ((e * f) % _ED_P, (g * h) % _ED_P, (f * g) % _ED_P, (e * h) % _ED_P)


def _ed_point_mul(s, point):
    acc = _ED_ZERO
    cur = point
    while s > 0:
        if s & 1:
            acc = _ed_point_add(acc, cur)
        cur = _ed_point_add(cur, cur)
        s >>= 1
    return acc


def _ed_point_equal(p1, p2):
    x1, y1, z1, _ = p1
    x2, y2, z2, _ = p2
    return (x1 * z2 - x2 * z1) % _ED_P == 0 and (y1 * z2 - y2 * z1) % _ED_P == 0


def _ed_point_decode(data):
    if len(data) != 32:
        return None
    val = int.from_bytes(data, "little")
    sign = (val >> 255) & 1
    y = val & ((1 << 255) - 1)
    if y >= _ED_P:
        return None
    x = _ed_xrecover(y)
    if x is None:
        return None
    if x == 0 and sign == 1:
        return None
    if (x & 1) != sign:
        x = _ED_P - x
    return (x, y, 1, (x * y) % _ED_P)


def ed25519_verify(pub_bytes, message, sig_bytes):
    if len(pub_bytes) != 32 or len(sig_bytes) != 64:
        return False
    a_pt = _ed_point_decode(pub_bytes)
    r_pt = _ed_point_decode(sig_bytes[:32])
    if a_pt is None or r_pt is None:
        return False
    s_int = int.from_bytes(sig_bytes[32:], "little")
    if s_int >= _ED_L:
        return False
    h = int.from_bytes(
        hashlib.sha512(sig_bytes[:32] + pub_bytes + message).digest(), "little"
    ) % _ED_L
    lhs = _ed_point_mul(s_int, _ED_B)
    rhs = _ed_point_add(r_pt, _ed_point_mul(h, a_pt))
    return _ed_point_equal(lhs, rhs)


def verify_minisign(pubkey_b64, archive_bytes, sig_b64, expected_version):
    try:
        pub_text = base64.b64decode(pubkey_b64.strip(), validate=True).decode("utf-8").strip()
    except Exception as exc:
        raise ValueError(f"Invalid pinned minisign public key: {exc}")
    pub_lines = pub_text.splitlines()
    if len(pub_lines) != 2:
        raise ValueError("Invalid minisign public key format")
    pub_raw = base64.b64decode(pub_lines[1].strip(), validate=True)
    if len(pub_raw) != 42 or pub_raw[:2] != b"Ed":
        raise ValueError("Invalid minisign public key payload")
    pub_key_id = pub_raw[2:10]
    ed25519_pub = pub_raw[10:42]
    if all(b == 0 for b in ed25519_pub):
        raise ValueError("Pinned minisign public key is all zeros")

    try:
        sig_text = base64.b64decode(sig_b64.strip(), validate=True).decode("utf-8").strip()
    except Exception as exc:
        raise ValueError(f"Invalid base64 minisign signature: {exc}")
    sig_lines = sig_text.splitlines()
    if len(sig_lines) != 4 or not sig_lines[2].startswith("trusted comment: "):
        raise ValueError("Invalid minisign signature format")
    sig_raw = base64.b64decode(sig_lines[1].strip(), validate=True)
    if len(sig_raw) != 74:
        raise ValueError(f"Unexpected minisign signature length: {len(sig_raw)}")

    alg = sig_raw[:2]
    sig_key_id = sig_raw[2:10]
    sig_bytes = sig_raw[10:74]
    if not hmac.compare_digest(sig_key_id, pub_key_id):
        raise ValueError(
            f"Minisign key ID mismatch: signature has {sig_key_id.hex()}, expected {pub_key_id.hex()}"
        )

    if alg == b"ED":
        payload = hashlib.blake2b(archive_bytes, digest_size=64).digest()
    elif alg == b"Ed":
        payload = archive_bytes
    else:
        raise ValueError(f"Unsupported minisign algorithm: {alg!r}")

    if not ed25519_verify(ed25519_pub, payload, sig_bytes):
        raise ValueError("Minisign Ed25519 archive signature verification failed")

    trusted_comment = sig_lines[2][len("trusted comment: "):]
    global_sig_bytes = base64.b64decode(sig_lines[3].strip(), validate=True)
    global_payload = sig_bytes + trusted_comment.encode("utf-8")
    if not ed25519_verify(ed25519_pub, global_payload, global_sig_bytes):
        raise ValueError("Minisign trusted comment global signature verification failed")

    trusted_fields = trusted_comment.strip().split()
    version_fields = [field for field in trusted_fields if field.startswith("version:")]
    if len(version_fields) != 1 or version_fields[0] != f"version:{expected_version}":
        raise ValueError(
            f"Minisign trusted comment must contain exact version:{expected_version} "
            f"(got: {trusted_comment!r})"
        )


# ---- Pure-Python FIPS 204 ML-DSA-65 verifier ----

_Q = 8380417
_D = 13
_TAU = 49
_LAMBDA_BYTES = 48
_GAMMA1 = 1 << 19
_GAMMA2 = (_Q - 1) // 32
_K = 6
_L = 5
_ETA = 4
_BETA = _TAU * _ETA
_OMEGA = 55
_PK_LEN = 1952
_SIG_LEN = 3309
_INV_N = 8347681  # 256^-1 mod Q
_MLDSA_CONTEXT = b"polytome-updater-v1"


def _bitrev8(x):
    r = 0
    for _ in range(8):
        r = (r << 1) | (x & 1)
        x >>= 1
    return r


_ZETAS = [pow(1753, _bitrev8(i), _Q) for i in range(256)]


def _ntt(poly):
    w = [c % _Q for c in poly]
    m = 0
    length = 128
    while length >= 1:
        start = 0
        while start < 256:
            m += 1
            zeta = _ZETAS[m]
            for j in range(start, start + length):
                t = (zeta * w[j + length]) % _Q
                w[j + length] = (w[j] - t) % _Q
                w[j] = (w[j] + t) % _Q
            start += 2 * length
        length >>= 1
    return w


def _inv_ntt(poly):
    w = list(poly)
    m = 256
    length = 1
    while length < 256:
        start = 0
        while start < 256:
            m -= 1
            zeta = -_ZETAS[m]
            for j in range(start, start + length):
                t = w[j]
                w[j] = (t + w[j + length]) % _Q
                w[j + length] = (zeta * (t - w[j + length])) % _Q
            start += 2 * length
        length <<= 1
    return [(c * _INV_N) % _Q for c in w]


def _rej_ntt_poly(seed):
    size = 960
    while True:
        buf = hashlib.shake_128(seed).digest(size)
        coeffs = []
        idx = 0
        limit = len(buf) - 2
        while len(coeffs) < 256 and idx < limit:
            val = buf[idx] | (buf[idx + 1] << 8) | ((buf[idx + 2] & 0x7F) << 16)
            idx += 3
            if val < _Q:
                coeffs.append(val)
        if len(coeffs) == 256:
            return coeffs
        size *= 2


def _expand_a(rho):
    return [
        [_rej_ntt_poly(rho + bytes((s, r))) for s in range(_L)]
        for r in range(_K)
    ]


def _sample_in_ball(c_tilde):
    size = 256
    while True:
        buf = hashlib.shake_256(c_tilde).digest(size)
        sign_bits = int.from_bytes(buf[:8], "little")
        pos = 8
        c = [0] * 256
        ok = True
        for i in range(256 - _TAU, 256):
            while pos < len(buf) and buf[pos] > i:
                pos += 1
            if pos >= len(buf):
                ok = False
                break
            j = buf[pos]
            pos += 1
            c[i] = c[j]
            c[j] = (_Q - 1) if (sign_bits & 1) else 1
            sign_bits >>= 1
        if ok:
            return c
        size *= 2


def _pk_decode(pk):
    rho = pk[:32]
    t1 = []
    offset = 32
    for _ in range(_K):
        poly = [0] * 256
        for g in range(64):
            b0, b1, b2, b3, b4 = pk[offset : offset + 5]
            offset += 5
            base = g * 4
            poly[base] = (b0 | (b1 << 8)) & 0x3FF
            poly[base + 1] = ((b1 >> 2) | (b2 << 6)) & 0x3FF
            poly[base + 2] = ((b2 >> 4) | (b3 << 4)) & 0x3FF
            poly[base + 3] = ((b3 >> 6) | (b4 << 2)) & 0x3FF
        t1.append(poly)
    return rho, t1


def _sig_decode(sig):
    c_tilde = sig[:_LAMBDA_BYTES]
    offset = _LAMBDA_BYTES
    z = []
    for _ in range(_L):
        poly = [0] * 256
        for g in range(128):
            b0, b1, b2, b3, b4 = sig[offset : offset + 5]
            offset += 5
            v0 = b0 | (b1 << 8) | ((b2 & 0x0F) << 16)
            v1 = (b2 >> 4) | (b3 << 4) | (b4 << 12)
            poly[2 * g] = _GAMMA1 - v0
            poly[2 * g + 1] = _GAMMA1 - v1
        z.append(poly)

    y = sig[offset : offset + _OMEGA + _K]
    h = [[0] * 256 for _ in range(_K)]
    idx = 0
    for i in range(_K):
        limit = y[_OMEGA + i]
        if limit < idx or limit > _OMEGA:
            return None
        first = idx
        while idx < limit:
            if idx > first and y[idx - 1] >= y[idx]:
                return None
            h[i][y[idx]] = 1
            idx += 1
    for j in range(idx, _OMEGA):
        if y[j] != 0:
            return None
    return c_tilde, z, h


def _use_hint(hint, r):
    r_plus = r % _Q
    two_gamma2 = 2 * _GAMMA2
    r0 = r_plus % two_gamma2
    if r0 > _GAMMA2:
        r0 -= two_gamma2
    if r_plus - r0 == _Q - 1:
        r1 = 0
        r0 -= 1
    else:
        r1 = (r_plus - r0) // two_gamma2
    if hint == 1:
        m = (_Q - 1) // two_gamma2
        if r0 > 0:
            return (r1 + 1) % m
        return (r1 - 1) % m
    return r1


def _w1_encode(w1):
    out = bytearray(_K * 128)
    pos = 0
    for poly in w1:
        for j in range(128):
            out[pos] = poly[2 * j] | (poly[2 * j + 1] << 4)
            pos += 1
    return bytes(out)


def verify_mldsa65(pubkey_b64, version, archive_bytes, sig_b64):
    try:
        pk = base64.b64decode(pubkey_b64.strip(), validate=True)
    except Exception as exc:
        raise ValueError(f"Invalid base64 ML-DSA-65 public key: {exc}")
    if len(pk) != _PK_LEN:
        raise ValueError(f"Invalid ML-DSA-65 public key length: {len(pk)} bytes")
    if all(b == 0 for b in pk):
        raise ValueError("Pinned ML-DSA-65 public key is all zeros")

    try:
        sig = base64.b64decode(sig_b64.strip(), validate=True)
    except Exception as exc:
        raise ValueError(f"Invalid base64 ML-DSA-65 signature: {exc}")
    if len(sig) != _SIG_LEN:
        raise ValueError(f"Invalid ML-DSA-65 signature length: {len(sig)} bytes")

    decoded = _sig_decode(sig)
    if decoded is None:
        raise ValueError("Malformed ML-DSA-65 signature hint encoding")
    c_tilde, z, h = decoded

    bound = _GAMMA1 - _BETA
    for poly in z:
        for coeff in poly:
            if abs(coeff) >= bound:
                raise ValueError("ML-DSA-65 signature z norm exceeds bound")

    rho, t1 = _pk_decode(pk)
    a_hat = _expand_a(rho)
    tr = hashlib.shake_256(pk).digest(64)

    sha256_hex = hashlib.sha256(archive_bytes).hexdigest()
    payload = f"polytome-updater-v1\nversion:{version}\nsha256:{sha256_hex}\n".encode("utf-8")
    m_prime = bytes((0, len(_MLDSA_CONTEXT))) + _MLDSA_CONTEXT + payload
    mu = hashlib.shake_256(tr + m_prime).digest(64)

    c_hat = _ntt(_sample_in_ball(c_tilde))
    z_hat = [_ntt(poly) for poly in z]
    t1_hat = [_ntt([(coeff << _D) % _Q for coeff in poly]) for poly in t1]

    w1_prime = []
    for i in range(_K):
        acc = [0] * 256
        row = a_hat[i]
        for j in range(_L):
            a_ij = row[j]
            z_j = z_hat[j]
            for n in range(256):
                acc[n] = (acc[n] + a_ij[n] * z_j[n]) % _Q
        t1_i = t1_hat[i]
        for n in range(256):
            acc[n] = (acc[n] - c_hat[n] * t1_i[n]) % _Q
        w_approx_i = _inv_ntt(acc)
        h_i = h[i]
        w1_prime.append([_use_hint(h_i[n], w_approx_i[n]) for n in range(256)])

    c_tilde_prime = hashlib.shake_256(mu + _w1_encode(w1_prime)).digest(_LAMBDA_BYTES)
    if not hmac.compare_digest(c_tilde, c_tilde_prime):
        raise ValueError("ML-DSA-65 signature verification failed")


def main():
    manifest_path, archive_path, platform, updater_pub, mldsa_pub, requested_version = sys.argv[1:7]
    with open(manifest_path, "r", encoding="utf-8") as f:
        data = json.load(f)

    version = data["version"].strip()
    if requested_version:
        req_norm = requested_version[1:] if requested_version.startswith("v") else requested_version
        ver_norm = version[1:] if version.startswith("v") else version
        if ver_norm != req_norm:
            raise ValueError(
                f"Manifest version mismatch: requested {requested_version!r}, got {version!r}"
            )

    entry = data["platforms"][platform]
    url = entry["url"].strip()
    parsed = urlparse(url)
    if parsed.scheme != "https" or not parsed.netloc:
        raise ValueError(f"Download URL must use https:// (got {url!r})")
    host = (parsed.hostname or "").lower()
    if host not in APPROVED_HOSTS:
        raise ValueError(f"Unapproved download host {host!r} (got {url!r})")

    minisign_sig = entry["signature"].strip()
    mldsa_sig = (entry.get("ml_dsa_65_signature") or data.get("ml_dsa_65_signature") or "").strip()
    if not mldsa_sig:
        raise ValueError("Missing required ml_dsa_65_signature in manifest")

    with open(archive_path, "rb") as f:
        archive_bytes = f.read()

    verify_minisign(updater_pub, archive_bytes, minisign_sig, version)
    verify_mldsa65(mldsa_pub, version, archive_bytes, mldsa_sig)


if __name__ == "__main__":
    try:
        main()
    except Exception as exc:
        sys.exit(f"Error: Release signature verification failed: {exc}")
PY

echo "==> Signatures verified for pt-remote-host v${VERSION} (${PLATFORM}). Installing to ${INSTALL_DIR}..."
mkdir -p "$INSTALL_DIR"

python3 - "$ARCHIVE_PATH" "$INSTALL_DIR" <<'PY'
import fcntl
import os
import posixpath
import shutil
import signal
import stat
import subprocess
import sys
import tarfile
import tempfile

MAX_EXTRACTED_BINARY_BYTES = 256 * 1024 * 1024  # 256 MiB


def _handle_signal(signum, _frame):
    raise SystemExit(128 + signum)


signal.signal(signal.SIGINT, _handle_signal)
signal.signal(signal.SIGTERM, _handle_signal)


def _extract_verified_binary(archive_path):
    binary_bytes = None
    with tarfile.open(archive_path, "r:gz") as tf:
        for member in tf.getmembers():
            name = member.name
            if not name or name.startswith("/"):
                raise RuntimeError(f"Refusing archive with absolute path: {name!r}")
            raw_parts = name.split("/")
            if ".." in raw_parts:
                raise RuntimeError(f"Refusing archive with path traversal: {name!r}")
            norm = posixpath.normpath(name)
            if norm == ".." or norm.startswith("../"):
                raise RuntimeError(f"Refusing archive with path traversal: {name!r}")
            if member.isdir() and norm == ".":
                continue
            if member.issym() or member.islnk():
                raise RuntimeError(
                    f"Refusing archive with forbidden link entry: {name!r} -> {member.linkname!r}"
                )
            if not member.isreg():
                raise RuntimeError(f"Refusing archive with non-file entry: {name!r}")
            if norm != "pt-remote-host":
                raise RuntimeError(f"Refusing archive with unexpected entry: {name!r}")
            if binary_bytes is not None:
                raise RuntimeError("Archive contains multiple pt-remote-host entries")
            if member.size <= 0:
                raise RuntimeError("Extracted pt-remote-host binary is empty")
            if member.size > MAX_EXTRACTED_BINARY_BYTES:
                raise RuntimeError("Extracted pt-remote-host binary exceeds maximum allowed size")
            fobj = tf.extractfile(member)
            if fobj is None:
                raise RuntimeError("Failed to read pt-remote-host from archive")
            data = fobj.read(MAX_EXTRACTED_BINARY_BYTES + 1)
            if len(data) > MAX_EXTRACTED_BINARY_BYTES:
                raise RuntimeError("Extracted pt-remote-host binary exceeds maximum allowed size")
            if not data:
                raise RuntimeError("Extracted pt-remote-host binary is empty")
            binary_bytes = data
    if binary_bytes is None:
        raise RuntimeError("Archive did not contain pt-remote-host")
    return binary_bytes


def _replace_file(src, dst):
    os.replace(src, dst)


def _backup_existing(target_bin, install_dir):
    if not os.path.lexists(target_bin):
        return None
    st = os.lstat(target_bin)
    if stat.S_ISDIR(st.st_mode):
        raise RuntimeError(f"Target path {target_bin!r} is a directory")
    fd, backup_path = tempfile.mkstemp(prefix=".pt-remote-host.backup.", dir=install_dir)
    os.close(fd)
    os.unlink(backup_path)
    try:
        os.link(target_bin, backup_path)
    except OSError:
        shutil.copy2(target_bin, backup_path, follow_symlinks=False)
    return backup_path


def main():
    archive_path, install_dir = sys.argv[1:3]
    install_dir = os.path.realpath(install_dir)
    binary_bytes = _extract_verified_binary(archive_path)

    dir_fd = os.open(install_dir, os.O_RDONLY | os.O_DIRECTORY)
    staged_path = None
    backup_path = None
    keep_backup = False
    try:
        fcntl.flock(dir_fd, fcntl.LOCK_EX)

        target_bin = os.path.join(install_dir, "pt-remote-host")
        backup_path = _backup_existing(target_bin, install_dir)

        fd, staged_path = tempfile.mkstemp(prefix=".pt-remote-host.stage.", dir=install_dir)
        try:
            with os.fdopen(fd, "wb") as f:
                f.write(binary_bytes)
                f.flush()
                os.fsync(f.fileno())
        except Exception:
            if os.path.lexists(staged_path):
                os.unlink(staged_path)
            raise

        os.chmod(staged_path, 0o755)

        # Only clear quarantine on macOS after both cryptographic signatures have been verified.
        if sys.platform == "darwin":
            subprocess.run(
                ["xattr", "-d", "com.apple.quarantine", staged_path],
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
                check=False,
            )

        _replace_file(staged_path, target_bin)
        staged_path = None

        ok = False
        try:
            st = os.lstat(target_bin)
            ok = (
                stat.S_ISREG(st.st_mode)
                and st.st_size == len(binary_bytes)
                and bool(st.st_mode & 0o100)
            )
        except OSError:
            ok = False

        if not ok:
            if backup_path and os.path.lexists(backup_path):
                try:
                    _replace_file(backup_path, target_bin)
                    backup_path = None
                except OSError as restore_exc:
                    keep_backup = True
                    print(
                        f"Error: Rollback failed ({restore_exc}); previous pt-remote-host preserved at {backup_path}",
                        file=sys.stderr,
                    )
            raise RuntimeError("Installed pt-remote-host failed post-install sanity check")
    finally:
        if staged_path and os.path.lexists(staged_path):
            try:
                os.unlink(staged_path)
            except OSError:
                pass
        if backup_path and not keep_backup and os.path.lexists(backup_path):
            try:
                os.unlink(backup_path)
            except OSError:
                pass
        try:
            fcntl.flock(dir_fd, fcntl.LOCK_UN)
        finally:
            os.close(dir_fd)


if __name__ == "__main__":
    try:
        main()
    except Exception as exc:
        sys.exit(f"Error: Failed to install pt-remote-host: {exc}")
PY

TARGET_BIN="$INSTALL_DIR/pt-remote-host"
echo "==> Installed pt-remote-host v${VERSION} to ${TARGET_BIN}"

case ":${PATH:-}:" in
  *":${INSTALL_DIR}:"*)
    ON_PATH=1
    ;;
  *)
    ON_PATH=0
    echo "Note: ${INSTALL_DIR} is not on your PATH. Add it with:"
    echo "  export PATH=\"${INSTALL_DIR}:\$PATH\""
    ;;
esac

case "$(printf '%s' "$RUN_SETUP_FLAG" | tr '[:upper:]' '[:lower:]')" in
  1|true|yes|on)
    echo "==> Running ${TARGET_BIN} setup..."
    "$TARGET_BIN" setup
    ;;
  *)
    if [[ "$ON_PATH" -eq 1 ]]; then
      echo "Next step: pt-remote-host setup"
    else
      echo "Next step: \"${TARGET_BIN}\" setup"
    fi
    ;;
esac
