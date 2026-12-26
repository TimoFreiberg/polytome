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
#     curl -q --globoff -fsSL --proto '=https' --proto-redir '=https' \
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

MAX_MANIFEST_BYTES=$((1024 * 1024))
MAX_ARCHIVE_BYTES=$((128 * 1024 * 1024))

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

fetch_approved_https() {
  local url="$1"
  local out_path="$2"
  local max_bytes="$3"
  python3 -I - "$url" "$out_path" "$max_bytes" "$WORK_DIR" <<'PY'
import os
import subprocess
import sys
from urllib.parse import urljoin, urlparse

APPROVED_HOSTS = {
    "github.com",
    "objects.githubusercontent.com",
    "release-assets.githubusercontent.com",
    "github-releases.githubusercontent.com",
    "codeload.github.com",
}
MAX_REDIRECTS = 10


def validate_url(raw_url):
    if any(ch in raw_url for ch in ("\n", "\r", "\x00")):
        raise ValueError(f"Download URL contains control characters: {raw_url!r}")
    parsed = urlparse(raw_url)
    if parsed.scheme != "https" or not parsed.netloc:
        raise ValueError(f"Download URL must use https:// (got {raw_url!r})")
    if parsed.username is not None or parsed.password is not None:
        raise ValueError(f"Download URL must not contain credentials (got {raw_url!r})")
    host = (parsed.hostname or "").lower()
    if host not in APPROVED_HOSTS:
        raise ValueError(f"Unapproved download host {host!r} (got {raw_url!r})")
    return raw_url


def parse_headers(headers_path):
    status = None
    location = None
    with open(headers_path, "r", encoding="latin-1") as f:
        for line in f:
            stripped = line.strip()
            if not stripped:
                continue
            if stripped.upper().startswith("HTTP/"):
                parts = stripped.split()
                if len(parts) >= 2:
                    try:
                        status = int(parts[1])
                        location = None
                    except ValueError:
                        pass
            elif ":" in stripped:
                name, val = stripped.split(":", 1)
                if name.strip().lower() == "location":
                    location = val.strip()
    return status, location


def main():
    url, out_path, max_bytes_str, work_dir = sys.argv[1:5]
    max_bytes = int(max_bytes_str)
    headers_path = os.path.join(work_dir, "curl-headers.txt")
    current_url = validate_url(url)

    for hop in range(MAX_REDIRECTS + 1):
        for path in (headers_path, out_path):
            if os.path.lexists(path):
                os.unlink(path)

        proc = subprocess.Popen(
            [
                "curl",
                "-q",
                "--globoff",
                "-sS",
                "--proto",
                "=https",
                "--max-filesize",
                str(max_bytes),
                "-D",
                headers_path,
                current_url,
            ],
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
        )
        total = 0
        exceeded = False
        try:
            with open(out_path, "wb") as out_f:
                assert proc.stdout is not None
                while True:
                    chunk = proc.stdout.read(65536)
                    if not chunk:
                        break
                    total += len(chunk)
                    if total > max_bytes:
                        exceeded = True
                        proc.terminate()
                        break
                    out_f.write(chunk)
        finally:
            if proc.stdout is not None:
                proc.stdout.close()
        stderr_bytes = proc.stderr.read() if proc.stderr is not None else b""
        if proc.stderr is not None:
            proc.stderr.close()
        try:
            rc = proc.wait(timeout=5)
        except subprocess.TimeoutExpired:
            proc.kill()
            rc = proc.wait()

        if exceeded:
            if os.path.lexists(out_path):
                os.unlink(out_path)
            raise RuntimeError(
                f"Downloaded file exceeds maximum allowed size (>{max_bytes} bytes)"
            )

        if rc != 0:
            if os.path.lexists(out_path):
                os.unlink(out_path)
            detail = stderr_bytes.decode("utf-8", errors="replace").strip()
            raise RuntimeError(f"curl failed (exit {rc}) for {current_url}: {detail}")

        status, loc = parse_headers(headers_path)
        if status is None:
            if os.path.lexists(out_path):
                os.unlink(out_path)
            raise RuntimeError(f"Missing HTTP status header from curl for {current_url}")

        if status in (301, 302, 303, 307, 308):
            if hop >= MAX_REDIRECTS:
                raise RuntimeError(f"Too many redirects (>{MAX_REDIRECTS}) while fetching {url}")
            if not loc:
                raise RuntimeError(f"HTTP {status} redirect missing Location header for {current_url}")
            next_url = urljoin(current_url, loc)
            current_url = validate_url(next_url)
            continue

        if status != 200:
            if os.path.lexists(out_path):
                os.unlink(out_path)
            raise RuntimeError(f"HTTP {status} while fetching {current_url}")

        if not os.path.isfile(out_path):
            raise RuntimeError(f"Download produced no output file for {current_url}")
        size = os.path.getsize(out_path)
        if size <= 0:
            os.unlink(out_path)
            raise RuntimeError(f"Downloaded file is empty for {current_url}")
        if size > max_bytes:
            os.unlink(out_path)
            raise RuntimeError(
                f"Downloaded file exceeds maximum allowed size ({size} > {max_bytes} bytes)"
            )
        return

    raise RuntimeError(f"Too many redirects while fetching {url}")


if __name__ == "__main__":
    try:
        main()
    except Exception as exc:
        sys.exit(f"Error: Download failed: {exc}")
PY
}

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
fetch_approved_https "$MANIFEST_URL" "$MANIFEST_PATH" "$MAX_MANIFEST_BYTES"

MANIFEST_INFO="$(python3 -I - "$MANIFEST_PATH" "$PLATFORM" "$REQUESTED_VERSION" <<'PY'
import json
import os
import sys
from urllib.parse import urlparse

APPROVED_HOSTS = {
    "github.com",
    "objects.githubusercontent.com",
    "release-assets.githubusercontent.com",
    "github-releases.githubusercontent.com",
    "codeload.github.com",
}
MAX_MANIFEST_BYTES = 1024 * 1024

manifest_path, platform, requested_version = sys.argv[1:4]
if os.path.getsize(manifest_path) > MAX_MANIFEST_BYTES:
    sys.exit("Invalid remote-host-latest.json: manifest exceeds 1 MiB limit")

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
fetch_approved_https "$DOWNLOAD_URL" "$ARCHIVE_PATH" "$MAX_ARCHIVE_BYTES"

echo "==> Verifying Ed25519 (minisign) and FIPS 204 ML-DSA-65 release signatures..."
python3 -I - "$MANIFEST_PATH" "$ARCHIVE_PATH" "$PLATFORM" "$PINNED_UPDATER_PUBKEY" "$PINNED_MLDSA65_PUBKEY" "$REQUESTED_VERSION" <<'PY'
import base64
import hashlib
import hmac
import json
import os
import sys
from urllib.parse import urlparse

APPROVED_HOSTS = {
    "github.com",
    "objects.githubusercontent.com",
    "release-assets.githubusercontent.com",
    "github-releases.githubusercontent.com",
    "codeload.github.com",
}
MAX_ARCHIVE_BYTES = 128 * 1024 * 1024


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


def verify_minisign(pubkey_b64, archive_bytes, sig_b64, expected_version, expected_file):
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
    file_fields = [field for field in trusted_fields if field.startswith("file:")]
    if len(file_fields) != 1 or file_fields[0] != f"file:{expected_file}":
        raise ValueError(
            f"Minisign trusted comment must contain exact file:{expected_file} "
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
    if os.path.getsize(archive_path) > MAX_ARCHIVE_BYTES:
        raise ValueError(f"Archive exceeds maximum allowed size ({MAX_ARCHIVE_BYTES} bytes)")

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
    if parsed.username is not None or parsed.password is not None:
        raise ValueError(f"Download URL must not contain credentials (got {url!r})")
    host = (parsed.hostname or "").lower()
    if host not in APPROVED_HOSTS:
        raise ValueError(f"Unapproved download host {host!r} (got {url!r})")

    minisign_sig = entry["signature"].strip()
    mldsa_sig = (entry.get("ml_dsa_65_signature") or data.get("ml_dsa_65_signature") or "").strip()
    if not mldsa_sig:
        raise ValueError("Missing required ml_dsa_65_signature in manifest")

    with open(archive_path, "rb") as f:
        archive_bytes = f.read(MAX_ARCHIVE_BYTES + 1)
    if len(archive_bytes) > MAX_ARCHIVE_BYTES:
        raise ValueError(f"Archive exceeds maximum allowed size ({MAX_ARCHIVE_BYTES} bytes)")

    expected_archive_name = f"pt-remote-host-{platform}.tar.gz"
    verify_minisign(updater_pub, archive_bytes, minisign_sig, version, expected_archive_name)
    verify_mldsa65(mldsa_pub, version, archive_bytes, mldsa_sig)


if __name__ == "__main__":
    try:
        main()
    except Exception as exc:
        sys.exit(f"Error: Release signature verification failed: {exc}")
PY

echo "==> Signatures verified for pt-remote-host v${VERSION} (${PLATFORM}). Installing to ${INSTALL_DIR}..."

python3 -I - "$ARCHIVE_PATH" "$INSTALL_DIR" "$VERSION" "$RUN_SETUP_FLAG" <<'PY'
import errno
import fcntl
import gzip
import os
import posixpath
import secrets
import signal
import stat
import subprocess
import sys
import tarfile

MAX_EXTRACTED_BINARY_BYTES = 256 * 1024 * 1024  # 256 MiB
MAX_DECOMPRESSED_BYTES = MAX_EXTRACTED_BINARY_BYTES + (1024 * 1024)
MAX_TAR_ENTRIES = 16
CHUNK_SIZE = 64 * 1024
LOCK_FILENAME = "pt-remote-host.update.lock"
TARGET_FILENAME = "pt-remote-host"


def _handle_signal(signum, _frame):
    raise SystemExit(128 + signum)


signal.signal(signal.SIGINT, _handle_signal)
signal.signal(signal.SIGTERM, _handle_signal)


class _BoundedReader:
    def __init__(self, raw, limit):
        self._raw = raw
        self._limit = limit
        self._read = 0

    def read(self, size=-1):
        remaining = self._limit - self._read
        if remaining < 0:
            raise RuntimeError("Decompressed archive exceeds maximum allowed size")
        if size is None or size < 0:
            to_read = remaining + 1
        else:
            to_read = min(size, remaining + 1)
        data = self._raw.read(to_read)
        self._read += len(data)
        if self._read > self._limit:
            raise RuntimeError("Decompressed archive exceeds maximum allowed size")
        return data


def _extract_verified_binary(archive_path):
    binary_bytes = None
    entry_count = 0
    with gzip.GzipFile(filename=archive_path, mode="rb") as gz:
        bounded = _BoundedReader(gz, MAX_DECOMPRESSED_BYTES)
        with tarfile.open(fileobj=bounded, mode="r|") as tf:
            while True:
                member = tf.next()
                if member is None:
                    break
                entry_count += 1
                if entry_count > MAX_TAR_ENTRIES:
                    raise RuntimeError(f"Refusing archive with more than {MAX_TAR_ENTRIES} entries")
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
                if norm != TARGET_FILENAME:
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
                buf = bytearray()
                while True:
                    remaining = (MAX_EXTRACTED_BINARY_BYTES + 1) - len(buf)
                    if remaining <= 0:
                        break
                    chunk = fobj.read(min(CHUNK_SIZE, remaining))
                    if not chunk:
                        break
                    buf.extend(chunk)
                if len(buf) > MAX_EXTRACTED_BINARY_BYTES:
                    raise RuntimeError("Extracted pt-remote-host binary exceeds maximum allowed size")
                if not buf:
                    raise RuntimeError("Extracted pt-remote-host binary is empty")
                binary_bytes = bytes(buf)
    if binary_bytes is None:
        raise RuntimeError("Archive did not contain pt-remote-host")
    return binary_bytes


def _check_dir_stat(st, path_label, euid, *, allow_root_sticky):
    if not stat.S_ISDIR(st.st_mode):
        raise RuntimeError(f"Install directory component is not a directory: {path_label!r}")
    if st.st_uid not in (0, euid):
        raise RuntimeError(
            f"Refusing install directory component {path_label!r} owned by uid {st.st_uid} (expected root or {euid})"
        )
    if (st.st_mode & 0o022) != 0:
        if allow_root_sticky and st.st_uid == 0 and bool(st.st_mode & stat.S_ISVTX):
            return
        raise RuntimeError(
            f"Refusing group/world-writable install directory component {path_label!r} (mode {oct(stat.S_IMODE(st.st_mode))})"
        )


def _open_validated_install_dir(raw_install_dir):
    if os.path.islink(raw_install_dir):
        raise RuntimeError(f"Refusing symlinked install directory: {raw_install_dir!r}")

    abs_dir = os.path.abspath(raw_install_dir)
    canon_dir = os.path.realpath(abs_dir)
    segments = [seg for seg in canon_dir.split("/") if seg]
    euid = os.geteuid()
    open_flags = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC

    cur_fd = os.open("/", open_flags)
    cur_path = "/"
    try:
        _check_dir_stat(os.fstat(cur_fd), cur_path, euid, allow_root_sticky=True)
        for idx, seg in enumerate(segments):
            is_leaf = idx == len(segments) - 1
            next_path = "/" + seg if cur_path == "/" else cur_path + "/" + seg
            try:
                child_fd = os.open(seg, open_flags, dir_fd=cur_fd)
            except FileNotFoundError:
                try:
                    os.mkdir(seg, 0o755, dir_fd=cur_fd)
                except FileExistsError:
                    pass
                try:
                    child_fd = os.open(seg, open_flags, dir_fd=cur_fd)
                except OSError as exc:
                    if exc.errno == errno.ELOOP:
                        raise RuntimeError(f"Refusing symlink in install directory path: {next_path!r}")
                    raise
            except OSError as exc:
                if exc.errno == errno.ELOOP:
                    raise RuntimeError(f"Refusing symlink in install directory path: {next_path!r}")
                raise
            try:
                _check_dir_stat(
                    os.fstat(child_fd),
                    next_path,
                    euid,
                    allow_root_sticky=not is_leaf,
                )
            except BaseException:
                os.close(child_fd)
                raise
            os.close(cur_fd)
            cur_fd = child_fd
            cur_path = next_path
    except BaseException:
        os.close(cur_fd)
        raise
    return canon_dir, cur_fd


def _replace_file(src_name, dst_name, dir_fd):
    os.replace(src_name, dst_name, src_dir_fd=dir_fd, dst_dir_fd=dir_fd)


def _backup_existing(dir_fd):
    try:
        st = os.lstat(TARGET_FILENAME, dir_fd=dir_fd)
    except FileNotFoundError:
        return None
    if stat.S_ISDIR(st.st_mode):
        raise RuntimeError(f"Target path {TARGET_FILENAME!r} is a directory")

    backup_name = f".pt-remote-host.backup.{secrets.token_hex(8)}"
    try:
        os.link(TARGET_FILENAME, backup_name, src_dir_fd=dir_fd, dst_dir_fd=dir_fd)
        return backup_name
    except OSError:
        pass

    if stat.S_ISLNK(st.st_mode):
        link_target = os.readlink(TARGET_FILENAME, dir_fd=dir_fd)
        os.symlink(link_target, backup_name, dir_fd=dir_fd)
        return backup_name

    src_fd = os.open(TARGET_FILENAME, os.O_RDONLY | os.O_NOFOLLOW | os.O_CLOEXEC, dir_fd=dir_fd)
    try:
        dst_fd = os.open(
            backup_name,
            os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW | os.O_CLOEXEC,
            stat.S_IMODE(st.st_mode),
            dir_fd=dir_fd,
        )
        try:
            while True:
                chunk = os.read(src_fd, CHUNK_SIZE)
                if not chunk:
                    break
                os.write(dst_fd, chunk)
            os.fsync(dst_fd)
        finally:
            os.close(dst_fd)
    finally:
        os.close(src_fd)
    return backup_name


def _unlink_quiet(name, dir_fd):
    try:
        os.unlink(name, dir_fd=dir_fd)
    except FileNotFoundError:
        pass
    except OSError:
        pass


def _is_truthy(val):
    return str(val).strip().lower() in ("1", "true", "yes", "on")


def _run_verified_setup(dest_path, dir_fd, expected_identity):
    st = os.lstat(TARGET_FILENAME, dir_fd=dir_fd)
    if stat.S_ISLNK(st.st_mode) or not stat.S_ISREG(st.st_mode):
        raise RuntimeError(f"Installed binary {dest_path!r} changed before running setup")
    if (st.st_dev, st.st_ino) != expected_identity:
        raise RuntimeError(f"Installed binary {dest_path!r} inode changed before running setup")

    print(f"==> Running {dest_path} setup...", flush=True)
    if sys.platform.startswith("linux") and os.path.isdir("/proc/self/fd"):
        bin_fd = os.open(TARGET_FILENAME, os.O_RDONLY | os.O_NOFOLLOW | os.O_CLOEXEC, dir_fd=dir_fd)
        try:
            fst = os.fstat(bin_fd)
            if not stat.S_ISREG(fst.st_mode) or (fst.st_dev, fst.st_ino) != expected_identity:
                raise RuntimeError(f"Installed binary {dest_path!r} changed before exec")
            os.set_inheritable(bin_fd, True)
            subprocess.run(
                [dest_path, "setup"],
                executable=f"/proc/self/fd/{bin_fd}",
                pass_fds=(bin_fd,),
                check=True,
            )
        finally:
            os.close(bin_fd)
    else:
        subprocess.run([dest_path, "setup"], check=True)


def main():
    archive_path = sys.argv[1]
    raw_install_dir = sys.argv[2]
    version = sys.argv[3] if len(sys.argv) > 3 else ""
    run_setup_flag = sys.argv[4] if len(sys.argv) > 4 else "0"

    binary_bytes = _extract_verified_binary(archive_path)
    canon_install_dir, dir_fd = _open_validated_install_dir(raw_install_dir)

    lock_fd = None
    stage_name = None
    backup_name = None
    replaced = False
    validated = False
    staged_identity = None

    try:
        lock_fd = os.open(
            LOCK_FILENAME,
            os.O_RDWR | os.O_CREAT | os.O_NOFOLLOW | os.O_CLOEXEC,
            0o600,
            dir_fd=dir_fd,
        )
        lock_st = os.fstat(lock_fd)
        if not stat.S_ISREG(lock_st.st_mode):
            raise RuntimeError(f"Lock file {LOCK_FILENAME!r} must be a regular file")
        fcntl.flock(lock_fd, fcntl.LOCK_EX)

        backup_name = _backup_existing(dir_fd)

        stage_name = f".pt-remote-host.stage.{secrets.token_hex(8)}"
        stage_fd = os.open(
            stage_name,
            os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW | os.O_CLOEXEC,
            0o755,
            dir_fd=dir_fd,
        )
        try:
            with os.fdopen(stage_fd, "wb") as f:
                f.write(binary_bytes)
                f.flush()
                os.fsync(f.fileno())
                os.fchmod(f.fileno(), 0o755)
                st_stage = os.fstat(f.fileno())
                staged_identity = (st_stage.st_dev, st_stage.st_ino)
        except BaseException:
            _unlink_quiet(stage_name, dir_fd)
            stage_name = None
            raise

        # Only clear quarantine on macOS after both cryptographic signatures have been verified.
        if sys.platform == "darwin":
            subprocess.run(
                ["xattr", "-d", "com.apple.quarantine", os.path.join(canon_install_dir, stage_name)],
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
                check=False,
            )

        blocked_sigs = {signal.SIGINT, signal.SIGTERM}
        signal.pthread_sigmask(signal.SIG_BLOCK, blocked_sigs)
        try:
            _replace_file(stage_name, TARGET_FILENAME, dir_fd)
            replaced = True
            stage_name = None
        finally:
            signal.pthread_sigmask(signal.SIG_UNBLOCK, blocked_sigs)

        ok = False
        try:
            st = os.lstat(TARGET_FILENAME, dir_fd=dir_fd)
            ok = (
                stat.S_ISREG(st.st_mode)
                and (st.st_dev, st.st_ino) == staged_identity
                and st.st_size == len(binary_bytes)
                and bool(st.st_mode & 0o100)
            )
        except OSError:
            ok = False

        if not ok:
            raise RuntimeError("Installed pt-remote-host failed post-install sanity check")

        validated = True

        target_bin = os.path.join(canon_install_dir, TARGET_FILENAME)
        if version:
            print(f"==> Installed pt-remote-host v{version} to {target_bin}", flush=True)
        else:
            print(f"==> Installed pt-remote-host to {target_bin}", flush=True)

        path_entries = [p for p in os.environ.get("PATH", "").split(os.pathsep) if p]
        on_path = raw_install_dir in path_entries or canon_install_dir in path_entries
        if not on_path:
            print(f"Note: {raw_install_dir} is not on your PATH. Add it with:", flush=True)
            print(f'  export PATH="{raw_install_dir}:$PATH"', flush=True)

        if _is_truthy(run_setup_flag):
            # Hold pt-remote-host.update.lock through verified setup execution.
            _run_verified_setup(target_bin, dir_fd, staged_identity)
        else:
            if on_path:
                print("Next step: pt-remote-host setup", flush=True)
            else:
                print(f'Next step: "{target_bin}" setup', flush=True)
    finally:
        if stage_name is not None:
            _unlink_quiet(stage_name, dir_fd)

        if replaced and not validated:
            if backup_name is not None:
                try:
                    _replace_file(backup_name, TARGET_FILENAME, dir_fd)
                    backup_name = None
                except OSError as restore_exc:
                    recovery_path = os.path.join(canon_install_dir, backup_name)
                    print(
                        f"Error: Rollback failed ({restore_exc}); previous pt-remote-host preserved at {recovery_path}",
                        file=sys.stderr,
                    )
            elif staged_identity is not None:
                try:
                    cur_st = os.lstat(TARGET_FILENAME, dir_fd=dir_fd)
                    if (cur_st.st_dev, cur_st.st_ino) == staged_identity:
                        os.unlink(TARGET_FILENAME, dir_fd=dir_fd)
                except FileNotFoundError:
                    pass
                except OSError as cleanup_exc:
                    target_path = os.path.join(canon_install_dir, TARGET_FILENAME)
                    print(
                        f"Warning: Rollback failed ({cleanup_exc}); unvalidated pt-remote-host may remain at {target_path}",
                        file=sys.stderr,
                    )
        elif backup_name is not None:
            _unlink_quiet(backup_name, dir_fd)

        if lock_fd is not None:
            try:
                fcntl.flock(lock_fd, fcntl.LOCK_UN)
            finally:
                os.close(lock_fd)
        os.close(dir_fd)


if __name__ == "__main__":
    try:
        main()
    except Exception as exc:
        sys.exit(f"Error: Failed to install pt-remote-host: {exc}")
PY
