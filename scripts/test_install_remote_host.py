#!/usr/bin/env python3
"""Tests for scripts/install-remote-host.sh signature verification and atomic install."""

from __future__ import annotations

import base64
import contextlib
import errno
import fcntl
import io
import json
import os
import re
import stat
import subprocess
import sys
import tarfile
import tempfile
import time
import unittest
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parent.parent
INSTALL_SCRIPT = REPO_ROOT / "scripts" / "install-remote-host.sh"
TAURI_CONF = REPO_ROOT / "crates" / "pt-tauri" / "tauri.conf.json"
MLDSA_PUB = REPO_ROOT / "crates" / "pt-tauri" / "ml-dsa-65.pub"


def _extract_shell_var(script_text: str, name: str) -> str:
    m = re.search(rf'^{re.escape(name)}="([^"]+)"$', script_text, re.MULTILINE)
    if not m:
        raise AssertionError(f"Could not find {name} in {INSTALL_SCRIPT}")
    return m.group(1)


def _extract_verify_python_block() -> str:
    script_text = INSTALL_SCRIPT.read_text(encoding="utf-8")
    m = re.search(
        r'python3 -I - "\$MANIFEST_PATH" "\$ARCHIVE_PATH" "\$PLATFORM" "\$PINNED_UPDATER_PUBKEY" "\$PINNED_MLDSA65_PUBKEY" "\$REQUESTED_VERSION" <<\'PY\'\n(.*?)\nPY\n',
        script_text,
        re.DOTALL,
    )
    if not m:
        raise AssertionError(f"Could not extract verify Python block from {INSTALL_SCRIPT}")
    return m.group(1)


def _load_verify_module() -> dict:
    ns: dict = {"__name__": "install_remote_host_verify"}
    exec(_extract_verify_python_block(), ns)
    return ns


def _extract_install_python_block() -> str:
    script_text = INSTALL_SCRIPT.read_text(encoding="utf-8")
    m = re.search(
        r'python3 -I - "\$ARCHIVE_PATH" "\$INSTALL_DIR" "\$VERSION" "\$RUN_SETUP_FLAG" <<\'PY\'\n(.*?)\nPY\n',
        script_text,
        re.DOTALL,
    )
    if not m:
        raise AssertionError(f"Could not extract install Python block from {INSTALL_SCRIPT}")
    return m.group(1)


def _load_install_module() -> dict:
    ns: dict = {"__name__": "install_remote_host_phase"}
    exec(_extract_install_python_block(), ns)
    return ns


def _find_or_build_mldsa_signer() -> Path:
    debug_bin = REPO_ROOT / "target" / "debug" / "pt-mldsa-signer"
    if not debug_bin.exists():
        subprocess.run(
            ["cargo", "build", "-p", "pt-tauri", "--bin", "pt-mldsa-signer"],
            cwd=REPO_ROOT,
            check=True,
        )
    return debug_bin


def _generate_minisign_keypair_and_sign(
    archive_path: Path,
    version: str,
    alg: str = "ED",
    trusted_comment: str | None = None,
) -> tuple[str, str]:
    """Use Node's OpenSSL Ed25519 to produce an authentic Tauri/minisign pubkey + sig."""
    node_code = r"""
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");

const [archivePath, version, alg, customTrustedComment] = process.argv.slice(1);
const { publicKey, privateKey } = crypto.generateKeyPairSync("ed25519");
const spki = publicKey.export({ type: "spki", format: "der" });
const pubRaw32 = spki.subarray(spki.length - 32);
const keyId = crypto.randomBytes(8);

const pubPayload = Buffer.concat([Buffer.from("Ed", "ascii"), keyId, pubRaw32]);
const pubText =
  `untrusted comment: minisign public key: ${keyId.toString("hex").toUpperCase()}\n` +
  `${pubPayload.toString("base64")}\n`;
const pubB64 = Buffer.from(pubText, "utf8").toString("base64");

const archiveBytes = fs.readFileSync(archivePath);
const toSign = alg === "ED"
  ? crypto.createHash("blake2b512").update(archiveBytes).digest()
  : archiveBytes;
const sigBytes = crypto.sign(null, toSign, privateKey);
const sigPayload = Buffer.concat([Buffer.from(alg, "ascii"), keyId, sigBytes]);
const trustedComment =
  customTrustedComment || `timestamp:1700000000\tfile:${path.basename(archivePath)}\tversion:${version}`;
const globalSig = crypto.sign(
  null,
  Buffer.concat([sigBytes, Buffer.from(trustedComment, "utf8")]),
  privateKey
);
const sigText =
  `untrusted comment: signature from test key\n` +
  `${sigPayload.toString("base64")}\n` +
  `trusted comment: ${trustedComment}\n` +
  `${globalSig.toString("base64")}\n`;
const sigB64 = Buffer.from(sigText, "utf8").toString("base64");

process.stdout.write(JSON.stringify({ pubB64, sigB64 }));
"""
    proc = subprocess.run(
        ["node", "-e", node_code, str(archive_path), version, alg, trusted_comment or ""],
        capture_output=True,
        text=True,
        check=True,
    )
    out = json.loads(proc.stdout)
    return out["pubB64"], out["sigB64"]


def _make_remote_host_tarball(path: Path, body: str) -> None:
    with tempfile.TemporaryDirectory() as tmp:
        bin_path = Path(tmp) / "pt-remote-host"
        bin_path.write_text(body, encoding="utf-8")
        bin_path.chmod(0o755)
        with tarfile.open(path, "w:gz") as tf:
            tf.add(bin_path, arcname="pt-remote-host")


def _write_mock_uname(bin_dir: Path, sysname: str, machine: str) -> None:
    uname_path = bin_dir / "uname"
    uname_path.write_text(
        f"""#!/usr/bin/env bash
case "${{1:-}}" in
  -s) echo "{sysname}" ;;
  -m) echo "{machine}" ;;
  *) echo "{sysname}" ;;
esac
""",
        encoding="utf-8",
    )
    uname_path.chmod(0o755)


def _write_mock_curl(
    bin_dir: Path,
    manifest_path: Path,
    archive_path: Path,
    expected_archive_suffix: str,
    redirect_map: dict[str, str] | None = None,
    oversized_manifest: bool = False,
) -> None:
    curl_path = bin_dir / "curl"
    curl_path.write_text(
        f"""#!/usr/bin/env python3
import sys

args = sys.argv[1:]
if "-q" not in args or "--globoff" not in args:
    sys.exit("mock curl: missing -q or --globoff")
if "-L" in args or "--location" in args:
    sys.exit("mock curl: must not use -L/--location; redirects must be validated per-hop")
if "--proto" not in args or "=https" not in args:
    sys.exit("mock curl: missing --proto '=https'")
if "--max-filesize" not in args:
    sys.exit("mock curl: missing --max-filesize")

headers_path = None
url = None
i = 0
while i < len(args):
    if args[i] == "-D":
        headers_path = args[i + 1]
        i += 2
    elif args[i] in ("--proto", "--max-filesize"):
        i += 2
    elif args[i].startswith("http://") or args[i].startswith("https://"):
        url = args[i]
        i += 1
    else:
        i += 1

if not url or not headers_path:
    sys.exit(f"mock curl: missing url or -D in {{args}}")
if not url.startswith("https://"):
    sys.exit(f"mock curl: non-https url {{url}}")

redirect_map = {redirect_map or {}!r}
if url in redirect_map:
    with open(headers_path, "w", encoding="utf-8") as hf:
        hf.write("HTTP/2 302\\r\\n")
        hf.write(f"Location: {{redirect_map[url]}}\\r\\n\\r\\n")
    sys.exit(0)

with open(headers_path, "w", encoding="utf-8") as hf:
    hf.write("HTTP/2 200\\r\\n\\r\\n")

if url.endswith("remote-host-latest.json"):
    if {oversized_manifest!r}:
        sys.stdout.buffer.write(b"x" * (1024 * 1024 + 4096))
        sys.stdout.buffer.flush()
    else:
        with open({str(manifest_path)!r}, "rb") as mf:
            sys.stdout.buffer.write(mf.read())
elif url.endswith({expected_archive_suffix!r}):
    with open({str(archive_path)!r}, "rb") as af:
        sys.stdout.buffer.write(af.read())
else:
    sys.exit(f"mock curl: unexpected url {{url}}")
""",
        encoding="utf-8",
    )
    curl_path.chmod(0o755)


class TestInstallRemoteHost(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        cls.mldsa_signer = _find_or_build_mldsa_signer()

    def test_pinned_keys_match_repo_sources_and_python_isolated_mode(self) -> None:
        script_text = INSTALL_SCRIPT.read_text(encoding="utf-8")
        tauri_conf = json.loads(TAURI_CONF.read_text(encoding="utf-8"))
        expected_updater_pub = tauri_conf["plugins"]["updater"]["pubkey"].strip()
        expected_mldsa_pub = MLDSA_PUB.read_text(encoding="utf-8").strip()

        self.assertEqual(_extract_shell_var(script_text, "PINNED_UPDATER_PUBKEY"), expected_updater_pub)
        self.assertEqual(_extract_shell_var(script_text, "PINNED_MLDSA65_PUBKEY"), expected_mldsa_pub)
        # Every python3 script invocation must use -I (isolated mode)
        self.assertNotRegex(script_text, r"\bpython3\s+-\s")
        self.assertGreaterEqual(len(re.findall(r"\bpython3\s+-I\s+-", script_text)), 4)

    def _prepare_fixture(
        self,
        tmp: Path,
        *,
        version: str = "0.2.0",
        binary_body: str = "#!/usr/bin/env bash\necho \"remote-host-v0.2.0 $*\"\n",
        minisign_alg: str = "ED",
        sysname: str = "Darwin",
        machine: str = "arm64",
        platform: str = "darwin-aarch64",
        url_override: str | None = None,
        redirect_map: dict[str, str] | None = None,
        oversized_manifest: bool = False,
    ) -> dict[str, Path | str]:
        tmp.mkdir(parents=True, exist_ok=True)
        archive_name = f"pt-remote-host-{platform}.tar.gz"
        archive_path = tmp / archive_name
        _make_remote_host_tarball(archive_path, binary_body)

        minisign_pub, minisign_sig = _generate_minisign_keypair_and_sign(
            archive_path, version, alg=minisign_alg
        )

        seed_path = tmp / "mldsa.seed"
        mldsa_pub_path = tmp / "mldsa.pub"
        mldsa_sig_path = tmp / "mldsa.sig"
        subprocess.run(
            [str(self.mldsa_signer), "keygen", str(seed_path), str(mldsa_pub_path)],
            check=True,
        )
        mldsa_env = os.environ.copy()
        mldsa_env["POLYTOME_MLDSA65_SEED_BASE64"] = seed_path.read_text(encoding="utf-8").strip()
        subprocess.run(
            [str(self.mldsa_signer), "sign", version, str(archive_path), str(mldsa_sig_path)],
            env=mldsa_env,
            check=True,
        )
        mldsa_pub = mldsa_pub_path.read_text(encoding="utf-8").strip()
        mldsa_sig = mldsa_sig_path.read_text(encoding="utf-8").strip()

        manifest_path = tmp / "remote-host-latest.json"
        manifest = {
            "version": version,
            "platforms": {
                platform: {
                    "signature": minisign_sig,
                    "ml_dsa_65_signature": mldsa_sig,
                    "url": url_override
                    or f"https://github.com/TimoFreiberg/polytome/releases/download/v{version}/{archive_name}",
                }
            },
        }
        manifest_path.write_text(json.dumps(manifest, indent=2), encoding="utf-8")

        patched_script = tmp / "install-remote-host-test.sh"
        script_text = INSTALL_SCRIPT.read_text(encoding="utf-8")
        script_text = re.sub(
            r'^PINNED_UPDATER_PUBKEY="[^"]+"$',
            f'PINNED_UPDATER_PUBKEY="{minisign_pub}"',
            script_text,
            flags=re.MULTILINE,
        )
        script_text = re.sub(
            r'^PINNED_MLDSA65_PUBKEY="[^"]+"$',
            f'PINNED_MLDSA65_PUBKEY="{mldsa_pub}"',
            script_text,
            flags=re.MULTILINE,
        )
        patched_script.write_text(script_text, encoding="utf-8")
        patched_script.chmod(0o755)

        bin_dir = tmp / "bin"
        bin_dir.mkdir()
        _write_mock_uname(bin_dir, sysname, machine)
        _write_mock_curl(
            bin_dir,
            manifest_path,
            archive_path,
            archive_name,
            redirect_map=redirect_map,
            oversized_manifest=oversized_manifest,
        )

        install_dir = tmp / "local-bin"
        return {
            "script": patched_script,
            "bin_dir": bin_dir,
            "install_dir": install_dir,
            "manifest": manifest_path,
            "archive": archive_path,
            "platform": platform,
            "minisign_sig": minisign_sig,
            "mldsa_sig": mldsa_sig,
        }

    def _run_installer(
        self,
        fixture: dict,
        extra_env: dict[str, str] | None = None,
        args: list[str] | None = None,
        cwd: Path | None = None,
    ) -> subprocess.CompletedProcess:
        env = os.environ.copy()
        env["PATH"] = f"{fixture['bin_dir']}:{env['PATH']}"
        env["INSTALL_DIR"] = str(fixture["install_dir"])
        if extra_env:
            env.update(extra_env)
        return subprocess.run(
            ["bash", str(fixture["script"]), *(args or [])],
            env=env,
            cwd=cwd,
            capture_output=True,
            text=True,
        )

    def test_python_isolated_mode_ignores_poisoned_cwd_and_pythonpath(self) -> None:
        with tempfile.TemporaryDirectory() as tmp_str:
            tmp = Path(tmp_str)
            poison = tmp / "poison"
            poison.mkdir()
            (poison / "json.py").write_text("raise RuntimeError('hijacked json')\n", encoding="utf-8")
            (poison / "hashlib.py").write_text("raise RuntimeError('hijacked hashlib')\n", encoding="utf-8")

            f = self._prepare_fixture(tmp / "case", version="0.2.0")
            res = self._run_installer(f, extra_env={"PYTHONPATH": str(poison)}, cwd=poison)
            self.assertEqual(res.returncode, 0, msg=res.stderr + res.stdout)

    def test_redirect_host_pinning(self) -> None:
        with tempfile.TemporaryDirectory() as tmp_str:
            tmp = Path(tmp_str)
            archive_url = "https://github.com/TimoFreiberg/polytome/releases/download/v0.2.0/pt-remote-host-darwin-aarch64.tar.gz"
            approved_cdn = "https://objects.githubusercontent.com/github-production-release-asset/pt-remote-host-darwin-aarch64.tar.gz"
            evil_host = "https://evil.example.com/pt-remote-host-darwin-aarch64.tar.gz"

            # Approved redirect succeeds
            f_ok = self._prepare_fixture(
                tmp / "ok",
                version="0.2.0",
                redirect_map={archive_url: approved_cdn},
            )
            res_ok = self._run_installer(f_ok)
            self.assertEqual(res_ok.returncode, 0, msg=res_ok.stderr + res_ok.stdout)

            # Unapproved redirect host is rejected before following
            f_bad = self._prepare_fixture(
                tmp / "bad",
                version="0.2.0",
                redirect_map={archive_url: evil_host},
            )
            res_bad = self._run_installer(f_bad)
            self.assertNotEqual(res_bad.returncode, 0)
            self.assertIn("unapproved download host", res_bad.stderr.lower())
            self.assertFalse((Path(f_bad["install_dir"]) / "pt-remote-host").exists())

            # Downgrade redirect to http:// is rejected
            f_http = self._prepare_fixture(
                tmp / "http",
                version="0.2.0",
                redirect_map={archive_url: "http://objects.githubusercontent.com/pt-remote-host-darwin-aarch64.tar.gz"},
            )
            res_http = self._run_installer(f_http)
            self.assertNotEqual(res_http.returncode, 0)
            self.assertIn("https://", res_http.stderr.lower())

    def test_platform_mapping_supported_and_unsupported(self) -> None:
        supported = [
            ("Darwin", "arm64", "darwin-aarch64"),
            ("Linux", "x86_64", "linux-x86_64"),
            ("Linux", "aarch64", "linux-aarch64"),
            ("Linux", "arm64", "linux-aarch64"),
        ]
        with tempfile.TemporaryDirectory() as tmp_str:
            tmp = Path(tmp_str)
            for idx, (sysname, machine, expected_platform) in enumerate(supported):
                with self.subTest(sysname=sysname, machine=machine):
                    f = self._prepare_fixture(
                        tmp / f"ok-{idx}",
                        version="0.3.0",
                        sysname=sysname,
                        machine=machine,
                        platform=expected_platform,
                    )
                    res = self._run_installer(f)
                    self.assertEqual(res.returncode, 0, msg=res.stderr + res.stdout)
                    self.assertIn(f"({expected_platform})", res.stdout)
                    installed = Path(f["install_dir"]) / "pt-remote-host"
                    self.assertTrue(installed.is_file())
                    self.assertEqual(stat.S_IMODE(installed.stat().st_mode), 0o755)

            for idx, (sysname, machine) in enumerate([("Darwin", "x86_64"), ("FreeBSD", "amd64")]):
                with self.subTest(unsupported=(sysname, machine)):
                    bin_dir = tmp / f"bad-bin-{idx}"
                    bin_dir.mkdir()
                    _write_mock_uname(bin_dir, sysname, machine)
                    env = os.environ.copy()
                    env["PATH"] = f"{bin_dir}:{env['PATH']}"
                    res = subprocess.run(
                        ["bash", str(INSTALL_SCRIPT)],
                        env=env,
                        capture_output=True,
                        text=True,
                    )
                    self.assertNotEqual(res.returncode, 0)
                    self.assertIn("Unsupported platform", res.stderr)

    def test_fresh_install_atomic_replacement_and_setup_flag(self) -> None:
        with tempfile.TemporaryDirectory() as tmp_str:
            tmp = Path(tmp_str)
            f1 = self._prepare_fixture(
                tmp / "v1",
                version="0.2.0",
                binary_body="#!/usr/bin/env bash\necho \"v0.2.0:$*\"\n",
                minisign_alg="ED",
            )
            res1 = self._run_installer(f1, {"POLYTOME_VERSION": "v0.2.0"})
            self.assertEqual(res1.returncode, 0, msg=res1.stderr + res1.stdout)
            self.assertIn("not on your PATH", res1.stdout)
            self.assertIn("setup", res1.stdout)

            installed = Path(f1["install_dir"]) / "pt-remote-host"
            self.assertTrue(installed.is_file())
            self.assertIn("v0.2.0", installed.read_text(encoding="utf-8"))
            self.assertEqual(list(Path(f1["install_dir"]).glob(".pt-remote-host.*")), [])

            # Atomic replacement with --setup (also exercises pure Ed25519 'Ed' minisign)
            f2 = self._prepare_fixture(
                tmp / "v2",
                version="0.2.1",
                binary_body="#!/usr/bin/env bash\necho \"v0.2.1-ran:$*\"\n",
                minisign_alg="Ed",
            )
            f2["install_dir"] = f1["install_dir"]
            res2 = self._run_installer(f2, {"POLYTOME_VERSION": "0.2.1"}, args=["--setup"])
            self.assertEqual(res2.returncode, 0, msg=res2.stderr + res2.stdout)
            self.assertIn("v0.2.1-ran:setup", res2.stdout)
            self.assertEqual(list(Path(f1["install_dir"]).glob(".pt-remote-host.*")), [])

    def test_umask_0002_fresh_install_dir_creation_and_streaming_download_cap(self) -> None:
        with tempfile.TemporaryDirectory() as tmp_str:
            tmp = Path(tmp_str)
            f = self._prepare_fixture(tmp / "umask", version="0.2.0")
            nested_install = tmp / "umask" / "nested" / "local" / "bin"
            f["install_dir"] = nested_install

            env = os.environ.copy()
            env["PATH"] = f"{f['bin_dir']}:{env['PATH']}"
            env["INSTALL_DIR"] = str(nested_install)
            res = subprocess.run(
                ["bash", "-c", 'umask 0002 && exec bash "$1"', "_", str(f["script"])],
                env=env,
                capture_output=True,
                text=True,
            )
            self.assertEqual(res.returncode, 0, msg=res.stderr + res.stdout)
            self.assertTrue((nested_install / "pt-remote-host").is_file())
            self.assertEqual(stat.S_IMODE(nested_install.stat().st_mode) & 0o022, 0)

            # Streaming download cap rejects oversized manifest even if curl ignores --max-filesize
            f_big = self._prepare_fixture(tmp / "big", version="0.2.0", oversized_manifest=True)
            res_big = self._run_installer(f_big)
            self.assertNotEqual(res_big.returncode, 0)
            self.assertIn("maximum allowed size", res_big.stderr.lower())

    def test_rejects_symlinked_or_writable_install_dir(self) -> None:
        with tempfile.TemporaryDirectory() as tmp_str:
            tmp = Path(tmp_str)
            f = self._prepare_fixture(tmp / "case", version="0.2.0")

            # Symlinked INSTALL_DIR
            real_dir = tmp / "real-bin"
            real_dir.mkdir(mode=0o755)
            sym_dir = tmp / "sym-bin"
            sym_dir.symlink_to(real_dir)
            f["install_dir"] = sym_dir
            res_sym = self._run_installer(f)
            self.assertNotEqual(res_sym.returncode, 0)
            self.assertIn("symlink", res_sym.stderr.lower())

            # Group-writable INSTALL_DIR
            writable_dir = tmp / "writable-bin"
            writable_dir.mkdir()
            os.chmod(writable_dir, 0o775)
            f["install_dir"] = writable_dir
            res_writable = self._run_installer(f)
            self.assertNotEqual(res_writable.returncode, 0)
            self.assertIn("group/world-writable", res_writable.stderr.lower())

    def test_rejects_tampered_tarball_without_touching_existing_binary(self) -> None:
        with tempfile.TemporaryDirectory() as tmp_str:
            tmp = Path(tmp_str)
            f = self._prepare_fixture(tmp / "case", version="0.2.0")
            install_dir = Path(f["install_dir"])
            install_dir.mkdir(parents=True)
            existing = install_dir / "pt-remote-host"
            existing.write_text("trusted-existing\n", encoding="utf-8")
            existing.chmod(0o755)

            archive = Path(f["archive"])
            raw = bytearray(archive.read_bytes())
            raw[-1] ^= 0xFF
            archive.write_bytes(bytes(raw))

            res = self._run_installer(f)
            self.assertNotEqual(res.returncode, 0)
            self.assertIn("verification failed", res.stderr.lower())
            self.assertEqual(existing.read_text(encoding="utf-8"), "trusted-existing\n")

    def test_rejects_bad_minisign_signature(self) -> None:
        with tempfile.TemporaryDirectory() as tmp_str:
            tmp = Path(tmp_str)
            f = self._prepare_fixture(tmp / "case", version="0.2.0")
            manifest = json.loads(Path(f["manifest"]).read_text(encoding="utf-8"))
            platform = str(f["platform"])
            sig_text = base64.b64decode(manifest["platforms"][platform]["signature"]).decode("utf-8")
            lines = sig_text.splitlines()
            sig_raw = bytearray(base64.b64decode(lines[1]))
            sig_raw[-1] ^= 0x01
            lines[1] = base64.b64encode(bytes(sig_raw)).decode("ascii")
            manifest["platforms"][platform]["signature"] = base64.b64encode(
                ("\n".join(lines) + "\n").encode("utf-8")
            ).decode("ascii")
            Path(f["manifest"]).write_text(json.dumps(manifest), encoding="utf-8")

            res = self._run_installer(f)
            self.assertNotEqual(res.returncode, 0)
            self.assertIn("minisign", res.stderr.lower())
            self.assertFalse((Path(f["install_dir"]) / "pt-remote-host").exists())

    def test_rejects_bad_mldsa65_signature(self) -> None:
        with tempfile.TemporaryDirectory() as tmp_str:
            tmp = Path(tmp_str)
            f = self._prepare_fixture(tmp / "case", version="0.2.0")
            manifest = json.loads(Path(f["manifest"]).read_text(encoding="utf-8"))
            platform = str(f["platform"])
            mldsa_raw = bytearray(base64.b64decode(manifest["platforms"][platform]["ml_dsa_65_signature"]))
            mldsa_raw[0] ^= 0x01
            manifest["platforms"][platform]["ml_dsa_65_signature"] = base64.b64encode(
                bytes(mldsa_raw)
            ).decode("ascii")
            Path(f["manifest"]).write_text(json.dumps(manifest), encoding="utf-8")

            res = self._run_installer(f)
            self.assertNotEqual(res.returncode, 0)
            self.assertIn("ml-dsa-65", res.stderr.lower())
            self.assertFalse((Path(f["install_dir"]) / "pt-remote-host").exists())

    def test_rejects_version_mismatch_and_wrong_trusted_comment(self) -> None:
        with tempfile.TemporaryDirectory() as tmp_str:
            tmp = Path(tmp_str)
            f = self._prepare_fixture(tmp / "case", version="0.2.0")
            res = self._run_installer(f, {"POLYTOME_VERSION": "v0.2.1"})
            self.assertNotEqual(res.returncode, 0)
            self.assertIn("mismatch", res.stderr.lower())

            # Re-sign minisign with a mismatched version in trusted comment
            archive_path = Path(f["archive"])
            minisign_pub, minisign_sig = _generate_minisign_keypair_and_sign(
                archive_path, "0.1.9", alg="ED"
            )
            script_text = Path(f["script"]).read_text(encoding="utf-8")
            script_text = re.sub(
                r'^PINNED_UPDATER_PUBKEY="[^"]+"$',
                f'PINNED_UPDATER_PUBKEY="{minisign_pub}"',
                script_text,
                flags=re.MULTILINE,
            )
            Path(f["script"]).write_text(script_text, encoding="utf-8")
            manifest = json.loads(Path(f["manifest"]).read_text(encoding="utf-8"))
            manifest["platforms"][str(f["platform"])]["signature"] = minisign_sig
            Path(f["manifest"]).write_text(json.dumps(manifest), encoding="utf-8")

            res2 = self._run_installer(f)
            self.assertNotEqual(res2.returncode, 0)
            self.assertIn("version:0.2.0", res2.stderr)

    def test_rejects_non_https_and_unapproved_hosts(self) -> None:
        bad_urls = [
            (
                "http",
                "http://github.com/TimoFreiberg/polytome/releases/download/v0.2.0/pt-remote-host-darwin-aarch64.tar.gz",
                "https://",
            ),
            (
                "unapproved_host",
                "https://evil.example.com/releases/pt-remote-host-darwin-aarch64.tar.gz",
                "unapproved download host",
            ),
            (
                "credentials_in_url",
                "https://user:pass@github.com/TimoFreiberg/polytome/releases/download/v0.2.0/pt-remote-host-darwin-aarch64.tar.gz",
                "credentials",
            ),
        ]
        with tempfile.TemporaryDirectory() as tmp_str:
            tmp = Path(tmp_str)
            for label, bad_url, expected_err in bad_urls:
                with self.subTest(case=label):
                    f = self._prepare_fixture(tmp / label, version="0.2.0", url_override=bad_url)
                    res = self._run_installer(f)
                    self.assertNotEqual(res.returncode, 0)
                    self.assertIn(expected_err, res.stderr.lower())
                    self.assertFalse((Path(f["install_dir"]) / "pt-remote-host").exists())

    def test_archive_extraction_rejects_traversal_symlinks_unexpected_and_excess_entries(self) -> None:
        mod = _load_install_module()
        extract_fn = mod["_extract_verified_binary"]

        with tempfile.TemporaryDirectory() as tmp_str:
            tmp = Path(tmp_str)

            # Path traversal
            traversal_tar = tmp / "traversal.tar.gz"
            with tarfile.open(traversal_tar, "w:gz") as tf:
                info = tarfile.TarInfo("../pt-remote-host")
                payload = b"evil"
                info.size = len(payload)
                tf.addfile(info, io.BytesIO(payload))
            with self.assertRaisesRegex(RuntimeError, "path traversal"):
                extract_fn(str(traversal_tar))

            # Absolute path
            abs_tar = tmp / "abs.tar.gz"
            with tarfile.open(abs_tar, "w:gz") as tf:
                info = tarfile.TarInfo("/usr/local/bin/pt-remote-host")
                payload = b"evil"
                info.size = len(payload)
                tf.addfile(info, io.BytesIO(payload))
            with self.assertRaisesRegex(RuntimeError, "absolute path"):
                extract_fn(str(abs_tar))

            # Symlink
            sym_tar = tmp / "sym.tar.gz"
            with tarfile.open(sym_tar, "w:gz") as tf:
                info = tarfile.TarInfo("pt-remote-host")
                info.type = tarfile.SYMTYPE
                info.linkname = "/bin/sh"
                tf.addfile(info)
            with self.assertRaisesRegex(RuntimeError, "forbidden link"):
                extract_fn(str(sym_tar))

            # Unexpected extra entry
            extra_tar = tmp / "extra.tar.gz"
            with tarfile.open(extra_tar, "w:gz") as tf:
                for name in ("pt-remote-host", "evil.sh"):
                    info = tarfile.TarInfo(name)
                    payload = b"data"
                    info.size = len(payload)
                    tf.addfile(info, io.BytesIO(payload))
            with self.assertRaisesRegex(RuntimeError, "unexpected entry"):
                extract_fn(str(extra_tar))

            # Too many entries (> 16)
            many_tar = tmp / "many.tar.gz"
            with tarfile.open(many_tar, "w:gz") as tf:
                for _ in range(17):
                    info = tarfile.TarInfo(".")
                    info.type = tarfile.DIRTYPE
                    tf.addfile(info)
            with self.assertRaisesRegex(RuntimeError, "more than 16 entries"):
                extract_fn(str(many_tar))

    def test_rollback_restores_previous_binary_and_reports_failed_rollback(self) -> None:
        with tempfile.TemporaryDirectory() as tmp_str:
            tmp = Path(tmp_str)
            install_dir = tmp / "bin"
            install_dir.mkdir(mode=0o755)
            target = install_dir / "pt-remote-host"
            target.write_text("previous-v0.1.0\n", encoding="utf-8")
            target.chmod(0o755)

            archive_path = tmp / "pt-remote-host.tar.gz"
            _make_remote_host_tarball(archive_path, "new-v0.2.0\n")

            # Case 1: Rollback succeeds when target disappears before sanity check.
            mod = _load_install_module()
            real_replace = mod["_replace_file"]
            calls: list[tuple[str, str]] = []

            def hooked_replace_ok(src, dst, dir_fd):
                calls.append((src, dst))
                real_replace(src, dst, dir_fd)
                if len(calls) == 1:
                    os.unlink(dst, dir_fd=dir_fd)

            mod["_replace_file"] = hooked_replace_ok
            orig_argv = sys.argv
            try:
                sys.argv = ["install", str(archive_path), str(install_dir)]
                with self.assertRaisesRegex(RuntimeError, "post-install sanity check"):
                    mod["main"]()
            finally:
                sys.argv = orig_argv

            self.assertEqual(len(calls), 2)
            self.assertEqual(target.read_text(encoding="utf-8"), "previous-v0.1.0\n")
            self.assertEqual(list(install_dir.glob(".pt-remote-host.*")), [])

            # Case 2: Failed rollback retains backup and reports recovery path.
            mod2 = _load_install_module()
            real_replace2 = mod2["_replace_file"]
            count = 0

            def hooked_replace_fail(src, dst, dir_fd):
                nonlocal count
                count += 1
                if count == 1:
                    real_replace2(src, dst, dir_fd)
                    os.unlink(dst, dir_fd=dir_fd)
                    return
                raise OSError(errno.EACCES, "Permission denied", src, None, dst)

            mod2["_replace_file"] = hooked_replace_fail
            stderr_buf = io.StringIO()
            try:
                sys.argv = ["install", str(archive_path), str(install_dir)]
                with contextlib.redirect_stderr(stderr_buf):
                    with self.assertRaisesRegex(RuntimeError, "post-install sanity check"):
                        mod2["main"]()
            finally:
                sys.argv = orig_argv

            backups = list(install_dir.glob(".pt-remote-host.backup.*"))
            self.assertEqual(len(backups), 1)
            self.assertEqual(backups[0].read_text(encoding="utf-8"), "previous-v0.1.0\n")
            self.assertIn(str(backups[0]), stderr_buf.getvalue())

    def test_sidecar_lock_serializes_installs(self) -> None:
        with tempfile.TemporaryDirectory() as tmp_str:
            tmp = Path(tmp_str)
            install_dir = tmp / "bin"
            install_dir.mkdir(mode=0o755)
            target = install_dir / "pt-remote-host"
            target.write_text("v0.2.0\n", encoding="utf-8")
            target.chmod(0o755)

            archive_v2 = tmp / "pt-remote-host-v2.tar.gz"
            _make_remote_host_tarball(archive_v2, "v0.2.1\n")
            install_code = _extract_install_python_block()

            lock_path = install_dir / "pt-remote-host.update.lock"
            lock_fd = os.open(lock_path, os.O_RDWR | os.O_CREAT | os.O_NOFOLLOW | os.O_CLOEXEC, 0o600)
            try:
                fcntl.flock(lock_fd, fcntl.LOCK_EX)
                proc = subprocess.Popen(
                    [sys.executable, "-I", "-c", install_code, str(archive_v2), str(install_dir)],
                    stdout=subprocess.PIPE,
                    stderr=subprocess.PIPE,
                    text=True,
                )
                time.sleep(0.3)
                self.assertIsNone(proc.poll(), "installer should block while pt-remote-host.update.lock is held")
                self.assertEqual(target.read_text(encoding="utf-8"), "v0.2.0\n")

                fcntl.flock(lock_fd, fcntl.LOCK_UN)
                stdout, stderr = proc.communicate(timeout=10)
                self.assertEqual(proc.returncode, 0, msg=stderr + stdout)
            finally:
                os.close(lock_fd)

            self.assertEqual(target.read_text(encoding="utf-8"), "v0.2.1\n")
            self.assertEqual(list(install_dir.glob(".pt-remote-host.*")), [])

    def test_rejects_swapped_platform_manifest_entry(self) -> None:
        with tempfile.TemporaryDirectory() as tmp_str:
            tmp = Path(tmp_str)
            # Build a validly signed linux-x86_64 archive and transpose it into darwin-aarch64's manifest entry.
            linux_fixture = self._prepare_fixture(
                tmp / "linux",
                version="0.2.0",
                binary_body="#!/usr/bin/env bash\necho linux-binary\n",
                sysname="Linux",
                machine="x86_64",
                platform="linux-x86_64",
            )
            linux_manifest = json.loads(Path(linux_fixture["manifest"]).read_text(encoding="utf-8"))
            linux_entry = linux_manifest["platforms"]["linux-x86_64"]

            # Create a darwin-aarch64 manifest pointing to the linux-x86_64 archive + signatures.
            darwin_dir = tmp / "darwin"
            darwin_dir.mkdir()
            manifest_path = darwin_dir / "remote-host-latest.json"
            manifest_path.write_text(
                json.dumps(
                    {
                        "version": "0.2.0",
                        "platforms": {
                            "darwin-aarch64": linux_entry,
                        },
                    },
                    indent=2,
                ),
                encoding="utf-8",
            )

            bin_dir = darwin_dir / "bin"
            bin_dir.mkdir()
            _write_mock_uname(bin_dir, "Darwin", "arm64")
            _write_mock_curl(
                bin_dir,
                manifest_path,
                Path(linux_fixture["archive"]),
                "pt-remote-host-linux-x86_64.tar.gz",
            )

            install_dir = darwin_dir / "local-bin"
            install_dir.mkdir(mode=0o755)
            existing = install_dir / "pt-remote-host"
            existing.write_text("trusted-existing-darwin\n", encoding="utf-8")
            existing.chmod(0o755)

            swapped_fixture = {
                "script": linux_fixture["script"],
                "bin_dir": bin_dir,
                "install_dir": install_dir,
            }
            res = self._run_installer(swapped_fixture)
            self.assertNotEqual(res.returncode, 0)
            self.assertIn("file:pt-remote-host-darwin-aarch64.tar.gz", res.stderr)
            self.assertEqual(existing.read_text(encoding="utf-8"), "trusted-existing-darwin\n")

    def test_umask_0077_preserves_restrictive_dir_permissions(self) -> None:
        with tempfile.TemporaryDirectory() as tmp_str:
            tmp = Path(tmp_str)
            f = self._prepare_fixture(tmp / "u0077", version="0.2.0")
            base = tmp / "u0077" / "nested"
            nested_install = base / "local" / "bin"
            f["install_dir"] = nested_install

            env = os.environ.copy()
            env["PATH"] = f"{f['bin_dir']}:{env['PATH']}"
            env["INSTALL_DIR"] = str(nested_install)
            res = subprocess.run(
                ["bash", "-c", 'umask 0077 && exec bash "$1"', "_", str(f["script"])],
                env=env,
                capture_output=True,
                text=True,
            )
            self.assertEqual(res.returncode, 0, msg=res.stderr + res.stdout)
            self.assertTrue((nested_install / "pt-remote-host").is_file())
            for created_dir in (base, base / "local", nested_install):
                self.assertEqual(
                    stat.S_IMODE(created_dir.stat().st_mode),
                    0o700,
                    msg=f"expected {created_dir} to stay 0o700 under umask 0077",
                )

    def test_concurrent_dir_creator_not_chmodded_and_validated(self) -> None:
        with tempfile.TemporaryDirectory() as tmp_str:
            tmp = Path(tmp_str)

            # Subcase A: concurrent creator creates a group-writable (0o775) directory.
            # _open_validated_install_dir must reject it and leave its mode untouched.
            mod_a = _load_install_module()
            target_writable = tmp / "concurrent-writable"
            real_mkdir = os.mkdir

            def racing_mkdir_writable(path, mode=0o777, *, dir_fd=None):
                real_mkdir(path, 0o755, dir_fd=dir_fd)
                fd = os.open(path, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=dir_fd)
                try:
                    os.fchmod(fd, 0o775)
                finally:
                    os.close(fd)
                raise FileExistsError(errno.EEXIST, "File exists", path)

            orig_os_mkdir = mod_a["os"].mkdir
            mod_a["os"].mkdir = racing_mkdir_writable
            try:
                with self.assertRaisesRegex(RuntimeError, "group/world-writable"):
                    mod_a["_open_validated_install_dir"](str(target_writable))
            finally:
                mod_a["os"].mkdir = orig_os_mkdir
            self.assertEqual(stat.S_IMODE(target_writable.stat().st_mode), 0o775)

            # Subcase B: concurrent creator creates a restrictive (0o700) directory.
            # _open_validated_install_dir must accept it and not widen its mode to 0o755.
            mod_b = _load_install_module()
            target_private = tmp / "concurrent-private"

            def racing_mkdir_private(path, mode=0o777, *, dir_fd=None):
                real_mkdir(path, 0o700, dir_fd=dir_fd)
                fd = os.open(path, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=dir_fd)
                try:
                    os.fchmod(fd, 0o700)
                finally:
                    os.close(fd)
                raise FileExistsError(errno.EEXIST, "File exists", path)

            orig_os_mkdir_b = mod_b["os"].mkdir
            mod_b["os"].mkdir = racing_mkdir_private
            try:
                _canon, dir_fd = mod_b["_open_validated_install_dir"](str(target_private))
                os.close(dir_fd)
            finally:
                mod_b["os"].mkdir = orig_os_mkdir_b
            self.assertEqual(stat.S_IMODE(target_private.stat().st_mode), 0o700)

    def test_no_previous_target_rollback_unlinks_only_matching_inode(self) -> None:
        with tempfile.TemporaryDirectory() as tmp_str:
            tmp = Path(tmp_str)
            archive_path = tmp / "pt-remote-host.tar.gz"
            _make_remote_host_tarball(archive_path, "new-v0.2.0\n")

            # Case 1: Fresh install fails sanity check while target still has staged_identity -> unlinked.
            install_dir_1 = tmp / "fresh-matching"
            install_dir_1.mkdir(mode=0o755)
            target_1 = install_dir_1 / "pt-remote-host"

            mod1 = _load_install_module()
            real_replace1 = mod1["_replace_file"]

            def hooked_replace_chmod_nonexec(src, dst, dir_fd):
                real_replace1(src, dst, dir_fd)
                # Strip execute bit so sanity check fails while (st_dev, st_ino) still matches.
                os.chmod(dst, 0o644, dir_fd=dir_fd)

            mod1["_replace_file"] = hooked_replace_chmod_nonexec
            orig_argv = sys.argv
            try:
                sys.argv = ["install", str(archive_path), str(install_dir_1)]
                with self.assertRaisesRegex(RuntimeError, "post-install sanity check"):
                    mod1["main"]()
            finally:
                sys.argv = orig_argv

            self.assertFalse(target_1.exists(), "unvalidated first-install binary should be unlinked")
            self.assertEqual(list(install_dir_1.glob(".pt-remote-host.*")), [])

            # Case 2: Fresh install fails sanity check after target was replaced by a different inode -> NOT unlinked.
            install_dir_2 = tmp / "fresh-different-inode"
            install_dir_2.mkdir(mode=0o755)
            target_2 = install_dir_2 / "pt-remote-host"

            mod2 = _load_install_module()
            real_replace2 = mod2["_replace_file"]

            def hooked_replace_swap_inode(src, dst, dir_fd):
                real_replace2(src, dst, dir_fd)
                other_path = install_dir_2 / ".other-binary"
                other_path.write_text("concurrent-other-binary\n", encoding="utf-8")
                other_path.chmod(0o755)
                os.replace(other_path, target_2)

            mod2["_replace_file"] = hooked_replace_swap_inode
            try:
                sys.argv = ["install", str(archive_path), str(install_dir_2)]
                with self.assertRaisesRegex(RuntimeError, "post-install sanity check"):
                    mod2["main"]()
            finally:
                sys.argv = orig_argv

            self.assertTrue(target_2.is_file(), "different-inode target must not be unlinked")
            self.assertEqual(target_2.read_text(encoding="utf-8"), "concurrent-other-binary\n")
            self.assertEqual(list(install_dir_2.glob(".pt-remote-host.*")), [])

    def test_first_install_rollback_warns_on_unlink_failure_and_preserves_exit(self) -> None:
        with tempfile.TemporaryDirectory() as tmp_str:
            tmp = Path(tmp_str)
            archive_path = tmp / "pt-remote-host.tar.gz"
            _make_remote_host_tarball(archive_path, "new-v0.2.0\n")

            # Case 1: Post-install sanity check fails and rollback unlink fails with EACCES.
            install_dir_1 = tmp / "fresh-unlink-fail"
            install_dir_1.mkdir(mode=0o755)
            target_1 = install_dir_1 / "pt-remote-host"
            canon_target_1 = os.path.realpath(target_1)

            mod1 = _load_install_module()
            real_replace1 = mod1["_replace_file"]
            orig_unlink = mod1["os"].unlink

            def hooked_replace_nonexec(src, dst, dir_fd):
                real_replace1(src, dst, dir_fd)
                os.chmod(dst, 0o644, dir_fd=dir_fd)

            def failing_unlink(path, *, dir_fd=None):
                if path == "pt-remote-host":
                    raise PermissionError(errno.EACCES, "Permission denied", path)
                return orig_unlink(path, dir_fd=dir_fd)

            mod1["_replace_file"] = hooked_replace_nonexec
            mod1["os"].unlink = failing_unlink
            stderr_buf_1 = io.StringIO()
            orig_argv = sys.argv
            try:
                sys.argv = ["install", str(archive_path), str(install_dir_1)]
                with contextlib.redirect_stderr(stderr_buf_1):
                    with self.assertRaisesRegex(RuntimeError, "post-install sanity check"):
                        mod1["main"]()
            finally:
                mod1["os"].unlink = orig_unlink
                sys.argv = orig_argv

            stderr_1 = stderr_buf_1.getvalue()
            self.assertIn("Warning: Rollback failed", stderr_1)
            self.assertIn("Permission denied", stderr_1)
            self.assertIn("unvalidated", stderr_1)
            self.assertIn(canon_target_1, stderr_1)
            self.assertTrue(target_1.is_file(), "unvalidated binary remains when rollback unlink fails")

            # Case 2: Signal/SystemExit failure during post-install check preserves exit status
            # even when rollback unlink fails with EACCES.
            install_dir_2 = tmp / "fresh-signal-unlink-fail"
            install_dir_2.mkdir(mode=0o755)
            target_2 = install_dir_2 / "pt-remote-host"
            canon_target_2 = os.path.realpath(target_2)

            mod2 = _load_install_module()
            real_replace2 = mod2["_replace_file"]
            orig_lstat = mod2["os"].lstat
            orig_unlink_2 = mod2["os"].unlink
            replaced_called = False
            post_replace_lstat_calls = 0

            def tracking_replace(src, dst, dir_fd):
                nonlocal replaced_called
                real_replace2(src, dst, dir_fd)
                replaced_called = True

            def interrupting_lstat(path, *, dir_fd=None):
                nonlocal post_replace_lstat_calls
                if replaced_called and path == "pt-remote-host":
                    post_replace_lstat_calls += 1
                    if post_replace_lstat_calls == 1:
                        raise SystemExit(143)
                return orig_lstat(path, dir_fd=dir_fd)

            def failing_unlink_2(path, *, dir_fd=None):
                if path == "pt-remote-host":
                    raise PermissionError(errno.EACCES, "Permission denied", path)
                return orig_unlink_2(path, dir_fd=dir_fd)

            mod2["_replace_file"] = tracking_replace
            mod2["os"].lstat = interrupting_lstat
            mod2["os"].unlink = failing_unlink_2
            stderr_buf_2 = io.StringIO()
            try:
                sys.argv = ["install", str(archive_path), str(install_dir_2)]
                with contextlib.redirect_stderr(stderr_buf_2):
                    with self.assertRaises(SystemExit) as cm:
                        mod2["main"]()
            finally:
                mod2["os"].lstat = orig_lstat
                mod2["os"].unlink = orig_unlink_2
                sys.argv = orig_argv

            self.assertEqual(cm.exception.code, 143)
            stderr_2 = stderr_buf_2.getvalue()
            self.assertIn("Warning: Rollback failed", stderr_2)
            self.assertIn("Permission denied", stderr_2)
            self.assertIn("unvalidated", stderr_2)
            self.assertIn(canon_target_2, stderr_2)
            self.assertTrue(target_2.is_file())


if __name__ == "__main__":
    unittest.main()
