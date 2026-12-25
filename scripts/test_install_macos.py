#!/usr/bin/env python3
"""Tests for scripts/install-macos.sh signature verification and atomic install."""

from __future__ import annotations

import base64
import contextlib
import errno
import fcntl
import io
import json
import os
import re
import shutil
import subprocess
import sys
import tarfile
import tempfile
import textwrap
import time
import unittest
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parent.parent
INSTALL_SCRIPT = REPO_ROOT / "scripts" / "install-macos.sh"
RELEASE_WORKFLOW = REPO_ROOT / ".github" / "workflows" / "release.yml"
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
        r'python3 - "\$MANIFEST_PATH" "\$ARCHIVE_PATH" "\$PINNED_UPDATER_PUBKEY" "\$PINNED_MLDSA65_PUBKEY" "\$REQUESTED_VERSION" <<\'PY\'\n(.*?)\nPY\n',
        script_text,
        re.DOTALL,
    )
    if not m:
        raise AssertionError(f"Could not extract verify Python block from {INSTALL_SCRIPT}")
    return m.group(1)


def _load_verify_module() -> dict:
    ns: dict = {"__name__": "install_macos_verify"}
    exec(_extract_verify_python_block(), ns)
    return ns


def _extract_release_workflow_node_verifier() -> str:
    workflow_text = RELEASE_WORKFLOW.read_text(encoding="utf-8")
    m = re.search(
        r'node - "\$EFFECTIVE_UPDATER_PUBKEY" "\$DIST_DIR/Polytome\.app\.tar\.gz" "\$DIST_DIR/Polytome\.app\.tar\.gz\.sig" "\$VERSION" <<\'NODE\'\n(.*?)\n[ \t]*NODE\n',
        workflow_text,
        re.DOTALL,
    )
    if not m:
        raise AssertionError(f"Could not extract Node minisign verifier from {RELEASE_WORKFLOW}")
    return textwrap.dedent(m.group(1))


def _extract_install_python_block() -> str:
    script_text = INSTALL_SCRIPT.read_text(encoding="utf-8")
    m = re.search(
        r'python3 - "\$ARCHIVE_PATH" "\$INSTALL_DIR" <<\'PY\'\n(.*?)\nPY\n',
        script_text,
        re.DOTALL,
    )
    if not m:
        raise AssertionError(f"Could not extract install Python block from {INSTALL_SCRIPT}")
    return m.group(1)


def _load_install_module() -> dict:
    ns: dict = {"__name__": "install_macos_phase"}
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
  customTrustedComment || `timestamp:1700000000\tfile:Polytome.app.tar.gz\tversion:${version}`;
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


def _make_app_tarball(path: Path, version_marker: str) -> None:
    with tempfile.TemporaryDirectory() as tmp:
        tmp_path = Path(tmp)
        app = tmp_path / "Polytome.app" / "Contents"
        app.mkdir(parents=True)
        (app / "Info.plist").write_text(f"<plist>{version_marker}</plist>\n", encoding="utf-8")
        with tarfile.open(path, "w:gz") as tf:
            tf.add(tmp_path / "Polytome.app", arcname="Polytome.app")


def _write_mock_curl(bin_dir: Path, manifest_path: Path, archive_path: Path) -> None:
    curl_path = bin_dir / "curl"
    curl_path.write_text(
        f"""#!/usr/bin/env python3
import shutil, sys

args = sys.argv[1:]
if "--proto" not in args or "=https" not in args or "--proto-redir" not in args:
    sys.exit("mock curl: missing --proto '=https' --proto-redir '=https'")

out_path = None
url = None
i = 0
while i < len(args):
    if args[i] == "-o":
        out_path = args[i + 1]
        i += 2
    elif args[i].startswith("http://") or args[i].startswith("https://"):
        url = args[i]
        i += 1
    else:
        i += 1

if not url or not out_path:
    sys.exit(f"mock curl: missing url or -o in {{args}}")
if not url.startswith("https://"):
    sys.exit(f"mock curl: non-https url {{url}}")

if url.endswith("latest.json"):
    shutil.copyfile({str(manifest_path)!r}, out_path)
elif url.endswith("Polytome.app.tar.gz"):
    shutil.copyfile({str(archive_path)!r}, out_path)
else:
    sys.exit(f"mock curl: unexpected url {{url}}")
""",
        encoding="utf-8",
    )
    curl_path.chmod(0o755)


class TestInstallMacos(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        cls.mldsa_signer = _find_or_build_mldsa_signer()

    def test_pinned_keys_match_repo_sources(self) -> None:
        script_text = INSTALL_SCRIPT.read_text(encoding="utf-8")
        tauri_conf = json.loads(TAURI_CONF.read_text(encoding="utf-8"))
        expected_updater_pub = tauri_conf["plugins"]["updater"]["pubkey"].strip()
        expected_mldsa_pub = MLDSA_PUB.read_text(encoding="utf-8").strip()

        self.assertEqual(_extract_shell_var(script_text, "PINNED_UPDATER_PUBKEY"), expected_updater_pub)
        self.assertEqual(_extract_shell_var(script_text, "PINNED_MLDSA65_PUBKEY"), expected_mldsa_pub)

    def _prepare_fixture(
        self,
        tmp: Path,
        version: str = "0.2.0",
        version_marker: str = "v0.2.0",
        minisign_alg: str = "ED",
        url_override: str | None = None,
    ) -> dict[str, Path | str]:
        tmp.mkdir(parents=True, exist_ok=True)
        archive_path = tmp / "Polytome.app.tar.gz"
        _make_app_tarball(archive_path, version_marker)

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

        manifest_path = tmp / "latest.json"
        manifest = {
            "version": version,
            "platforms": {
                "darwin-aarch64": {
                    "signature": minisign_sig,
                    "ml_dsa_65_signature": mldsa_sig,
                    "url": url_override
                    or f"https://github.com/TimoFreiberg/polytome/releases/download/v{version}/Polytome.app.tar.gz",
                }
            },
        }
        manifest_path.write_text(json.dumps(manifest, indent=2), encoding="utf-8")

        patched_script = tmp / "install-macos-test.sh"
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
        _write_mock_curl(bin_dir, manifest_path, archive_path)

        install_dir = tmp / "Applications"
        return {
            "script": patched_script,
            "bin_dir": bin_dir,
            "install_dir": install_dir,
            "manifest": manifest_path,
            "archive": archive_path,
            "minisign_sig": minisign_sig,
            "mldsa_sig": mldsa_sig,
        }

    def _run_installer(
        self, fixture: dict, extra_env: dict[str, str] | None = None
    ) -> subprocess.CompletedProcess:
        env = os.environ.copy()
        env["PATH"] = f"{fixture['bin_dir']}:{env['PATH']}"
        env["INSTALL_DIR"] = str(fixture["install_dir"])
        if extra_env:
            env.update(extra_env)
        return subprocess.run(
            ["bash", str(fixture["script"])],
            env=env,
            capture_output=True,
            text=True,
        )

    def test_fresh_install_and_atomic_replacement(self) -> None:
        with tempfile.TemporaryDirectory() as tmp_str:
            tmp = Path(tmp_str)
            f1 = self._prepare_fixture(tmp / "v1", version="0.2.0", version_marker="v0.2.0", minisign_alg="ED")
            res1 = self._run_installer(f1, {"POLYTOME_VERSION": "v0.2.0"})
            self.assertEqual(res1.returncode, 0, msg=res1.stderr + res1.stdout)

            app = Path(f1["install_dir"]) / "Polytome.app"
            self.assertTrue(app.is_dir())
            self.assertFalse((app / "Polytome.app").exists())
            self.assertIn("v0.2.0", (app / "Contents" / "Info.plist").read_text(encoding="utf-8"))
            self.assertEqual(list(Path(f1["install_dir"]).glob(".polytome-stage.*")), [])

            # Atomic replacement with a second version (also exercises pure Ed25519 'Ed' minisign)
            f2 = self._prepare_fixture(tmp / "v2", version="0.2.1", version_marker="v0.2.1", minisign_alg="Ed")
            f2["install_dir"] = f1["install_dir"]
            res2 = self._run_installer(f2, {"POLYTOME_VERSION": "0.2.1"})
            self.assertEqual(res2.returncode, 0, msg=res2.stderr + res2.stdout)

            self.assertTrue(app.is_dir())
            self.assertFalse((app / "Polytome.app").exists())
            self.assertIn("v0.2.1", (app / "Contents" / "Info.plist").read_text(encoding="utf-8"))
            self.assertEqual(list(Path(f1["install_dir"]).glob(".polytome-stage.*")), [])

    def test_rejects_tampered_tarball_without_touching_existing_app(self) -> None:
        with tempfile.TemporaryDirectory() as tmp_str:
            tmp = Path(tmp_str)
            f = self._prepare_fixture(tmp / "case", version="0.2.0", version_marker="v0.2.0")
            install_dir = Path(f["install_dir"])
            existing = install_dir / "Polytome.app" / "Contents"
            existing.mkdir(parents=True)
            (existing / "Info.plist").write_text("trusted-existing\n", encoding="utf-8")

            # Tamper with archive bytes
            archive = Path(f["archive"])
            raw = bytearray(archive.read_bytes())
            raw[-1] ^= 0xFF
            archive.write_bytes(bytes(raw))

            res = self._run_installer(f)
            self.assertNotEqual(res.returncode, 0)
            self.assertIn("verification failed", res.stderr.lower())
            self.assertEqual((existing / "Info.plist").read_text(encoding="utf-8"), "trusted-existing\n")

    def test_rejects_bad_minisign_signature(self) -> None:
        with tempfile.TemporaryDirectory() as tmp_str:
            tmp = Path(tmp_str)
            f = self._prepare_fixture(tmp / "case", version="0.2.0")
            manifest = json.loads(Path(f["manifest"]).read_text(encoding="utf-8"))
            sig_text = base64.b64decode(manifest["platforms"]["darwin-aarch64"]["signature"]).decode("utf-8")
            lines = sig_text.splitlines()
            sig_raw = bytearray(base64.b64decode(lines[1]))
            sig_raw[-1] ^= 0x01
            lines[1] = base64.b64encode(bytes(sig_raw)).decode("ascii")
            manifest["platforms"]["darwin-aarch64"]["signature"] = base64.b64encode(
                ("\n".join(lines) + "\n").encode("utf-8")
            ).decode("ascii")
            Path(f["manifest"]).write_text(json.dumps(manifest), encoding="utf-8")

            res = self._run_installer(f)
            self.assertNotEqual(res.returncode, 0)
            self.assertIn("minisign", res.stderr.lower())
            self.assertFalse((Path(f["install_dir"]) / "Polytome.app").exists())

    def test_rejects_bad_mldsa65_signature(self) -> None:
        with tempfile.TemporaryDirectory() as tmp_str:
            tmp = Path(tmp_str)
            f = self._prepare_fixture(tmp / "case", version="0.2.0")
            manifest = json.loads(Path(f["manifest"]).read_text(encoding="utf-8"))
            mldsa_raw = bytearray(base64.b64decode(manifest["platforms"]["darwin-aarch64"]["ml_dsa_65_signature"]))
            mldsa_raw[0] ^= 0x01
            manifest["platforms"]["darwin-aarch64"]["ml_dsa_65_signature"] = base64.b64encode(
                bytes(mldsa_raw)
            ).decode("ascii")
            Path(f["manifest"]).write_text(json.dumps(manifest), encoding="utf-8")

            res = self._run_installer(f)
            self.assertNotEqual(res.returncode, 0)
            self.assertIn("ml-dsa-65", res.stderr.lower())
            self.assertFalse((Path(f["install_dir"]) / "Polytome.app").exists())

    def test_rejects_version_mismatch_against_requested_tag(self) -> None:
        with tempfile.TemporaryDirectory() as tmp_str:
            tmp = Path(tmp_str)
            f = self._prepare_fixture(tmp / "case", version="0.2.0")
            res = self._run_installer(f, {"POLYTOME_VERSION": "v0.2.1"})
            self.assertNotEqual(res.returncode, 0)
            self.assertIn("mismatch", res.stderr.lower())
            self.assertFalse((Path(f["install_dir"]) / "Polytome.app").exists())

    def test_rejects_non_https_download_url(self) -> None:
        with tempfile.TemporaryDirectory() as tmp_str:
            tmp = Path(tmp_str)
            f = self._prepare_fixture(
                tmp / "case",
                version="0.2.0",
                url_override="http://github.com/TimoFreiberg/polytome/releases/download/v0.2.0/Polytome.app.tar.gz",
            )
            res = self._run_installer(f)
            self.assertNotEqual(res.returncode, 0)
            self.assertIn("https://", res.stderr.lower())
            self.assertFalse((Path(f["install_dir"]) / "Polytome.app").exists())

    def test_rejects_wrong_signed_version_in_trusted_comment(self) -> None:
        with tempfile.TemporaryDirectory() as tmp_str:
            tmp = Path(tmp_str)
            f = self._prepare_fixture(tmp / "case", version="0.2.0")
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
            manifest["platforms"]["darwin-aarch64"]["signature"] = minisign_sig
            Path(f["manifest"]).write_text(json.dumps(manifest), encoding="utf-8")

            res = self._run_installer(f)
            self.assertNotEqual(res.returncode, 0)
            self.assertIn("version:0.2.0", res.stderr)
            self.assertFalse((Path(f["install_dir"]) / "Polytome.app").exists())

    def test_minisign_trusted_comment_parity_with_release_workflow(self) -> None:
        verify_mod = _load_verify_module()
        verify_minisign = verify_mod["verify_minisign"]
        node_verifier = _extract_release_workflow_node_verifier()

        def run_release_verifier(
            pub_b64: str, archive_path: Path, sig_path: Path, expected_version: str
        ) -> subprocess.CompletedProcess:
            return subprocess.run(
                ["node", "-", pub_b64, str(archive_path), str(sig_path), expected_version],
                input=node_verifier,
                capture_output=True,
                text=True,
            )

        with tempfile.TemporaryDirectory() as tmp_str:
            tmp = Path(tmp_str)
            archive_path = tmp / "Polytome.app.tar.gz"
            _make_app_tarball(archive_path, "v0.2.0")
            archive_bytes = archive_path.read_bytes()
            sig_path = tmp / "Polytome.app.tar.gz.sig"

            # Valid signature with exact version:<ver> passes both installer and CI verifier.
            pub_ok, sig_ok = _generate_minisign_keypair_and_sign(archive_path, "0.2.0", alg="ED")
            sig_path.write_text(sig_ok + "\n", encoding="utf-8")
            verify_minisign(pub_ok, archive_bytes, sig_ok, "0.2.0")
            ci_ok = run_release_verifier(pub_ok, archive_path, sig_path, "0.2.0")
            self.assertEqual(ci_ok.returncode, 0, msg=ci_ok.stderr + ci_ok.stdout)

            # Wrong version, missing version, legacy app_version, and duplicate version fields
            # must all be rejected by both installer and CI verifier.
            invalid_cases = [
                ("wrong_version", "timestamp:1700000000\tfile:Polytome.app.tar.gz\tversion:0.1.9"),
                ("missing_version", "timestamp:1700000000\tfile:Polytome.app.tar.gz"),
                ("legacy_app_version", "timestamp:1700000000\tfile:Polytome.app.tar.gz\tapp_version:0.2.0"),
                (
                    "duplicate_same_version",
                    "timestamp:1700000000\tfile:Polytome.app.tar.gz\tversion:0.2.0\tversion:0.2.0",
                ),
                (
                    "duplicate_mixed_version",
                    "timestamp:1700000000\tfile:Polytome.app.tar.gz\tversion:0.2.0\tversion:0.1.9",
                ),
            ]
            for label, comment in invalid_cases:
                with self.subTest(case=label):
                    pub_bad, sig_bad = _generate_minisign_keypair_and_sign(
                        archive_path, "0.2.0", alg="ED", trusted_comment=comment
                    )
                    sig_path.write_text(sig_bad + "\n", encoding="utf-8")
                    with self.assertRaisesRegex(ValueError, r"exact version:0\.2\.0"):
                        verify_minisign(pub_bad, archive_bytes, sig_bad, "0.2.0")
                    ci_bad = run_release_verifier(pub_bad, archive_path, sig_path, "0.2.0")
                    self.assertNotEqual(ci_bad.returncode, 0, msg=f"CI accepted {label}: {ci_bad.stdout}")
                    self.assertIn("exact version:0.2.0", ci_bad.stderr)

    def test_rollback_uses_rename_excl_when_target_disappears(self) -> None:
        with tempfile.TemporaryDirectory() as tmp_str:
            tmp = Path(tmp_str)
            install_dir = tmp / "Applications"
            existing = install_dir / "Polytome.app" / "Contents"
            existing.mkdir(parents=True)
            (existing / "Info.plist").write_text("previous-v0.1.0\n", encoding="utf-8")

            archive_path = tmp / "Polytome.app.tar.gz"
            _make_app_tarball(archive_path, "new-v0.2.0")

            mod = _load_install_module()
            real_rename = mod["_renameatx_np"]
            calls: list[tuple[str, str, int]] = []

            def hooked_rename(libc, src, dst, flags):
                calls.append((src, dst, flags))
                real_rename(libc, src, dst, flags)
                if len(calls) == 1:
                    # Simulate another process removing target_app before sanity check.
                    shutil.rmtree(dst)

            mod["_renameatx_np"] = hooked_rename
            orig_argv = sys.argv
            try:
                sys.argv = ["install", str(archive_path), str(install_dir)]
                with self.assertRaises(RuntimeError) as ctx:
                    mod["main"]()
            finally:
                sys.argv = orig_argv

            self.assertIn("post-install sanity check", str(ctx.exception))
            self.assertEqual(len(calls), 2)
            self.assertEqual(calls[0][2], mod["RENAME_SWAP"])
            self.assertEqual(calls[1][2], mod["RENAME_EXCL"])
            self.assertEqual(
                (install_dir / "Polytome.app" / "Contents" / "Info.plist").read_text(encoding="utf-8"),
                "previous-v0.1.0\n",
            )
            self.assertEqual(list(install_dir.glob(".polytome-stage.*")), [])

    def test_failed_rollback_retains_stage_dir_and_reports_recovery_path(self) -> None:
        with tempfile.TemporaryDirectory() as tmp_str:
            tmp = Path(tmp_str)
            install_dir = tmp / "Applications"
            existing = install_dir / "Polytome.app" / "Contents"
            existing.mkdir(parents=True)
            (existing / "Info.plist").write_text("previous-v0.1.0\n", encoding="utf-8")

            archive_path = tmp / "Polytome.app.tar.gz"
            _make_app_tarball(archive_path, "new-v0.2.0")

            mod = _load_install_module()
            real_rename = mod["_renameatx_np"]
            call_count = 0

            def hooked_rename(libc, src, dst, flags):
                nonlocal call_count
                call_count += 1
                if call_count == 1:
                    real_rename(libc, src, dst, flags)
                    # Trigger post-install sanity check failure.
                    shutil.rmtree(dst)
                    return
                raise OSError(errno.EACCES, "Permission denied", src, None, dst)

            mod["_renameatx_np"] = hooked_rename
            stderr_buf = io.StringIO()
            orig_argv = sys.argv
            try:
                sys.argv = ["install", str(archive_path), str(install_dir)]
                with contextlib.redirect_stderr(stderr_buf):
                    with self.assertRaises(RuntimeError) as ctx:
                        mod["main"]()
            finally:
                sys.argv = orig_argv

            self.assertIn("post-install sanity check", str(ctx.exception))
            stage_dirs = list(install_dir.glob(".polytome-stage.*"))
            self.assertEqual(len(stage_dirs), 1)
            preserved_app = stage_dirs[0] / "Polytome.app"
            self.assertTrue(preserved_app.is_dir())
            self.assertEqual(
                (preserved_app / "Contents" / "Info.plist").read_text(encoding="utf-8"),
                "previous-v0.1.0\n",
            )
            stderr_text = stderr_buf.getvalue()
            self.assertIn("Permission denied", stderr_text)
            self.assertIn(str(preserved_app), stderr_text)

    def test_directory_locking_serializes_installs_without_lock_file(self) -> None:
        with tempfile.TemporaryDirectory() as tmp_str:
            tmp = Path(tmp_str)
            f = self._prepare_fixture(tmp / "case", version="0.2.0", version_marker="v0.2.0")
            install_dir = Path(f["install_dir"])
            install_dir.mkdir(parents=True, exist_ok=True)

            # A stale unreadable .polytome-install.lock must not block installation.
            stale_lock = install_dir / ".polytome-install.lock"
            stale_lock.write_text("stale\n", encoding="utf-8")
            stale_lock.chmod(0o000)

            try:
                res = self._run_installer(f, {"POLYTOME_VERSION": "v0.2.0"})
                self.assertEqual(res.returncode, 0, msg=res.stderr + res.stdout)
                self.assertIn(
                    "v0.2.0",
                    (install_dir / "Polytome.app" / "Contents" / "Info.plist").read_text(encoding="utf-8"),
                )
            finally:
                stale_lock.chmod(0o600)
                stale_lock.unlink()

            # Verify no .polytome-install.lock is created and directory flock serializes installs.
            archive_v2 = tmp / "Polytome-v2.app.tar.gz"
            _make_app_tarball(archive_v2, "v0.2.1")
            install_code = _extract_install_python_block()

            dir_fd = os.open(install_dir, os.O_RDONLY | os.O_DIRECTORY)
            try:
                fcntl.flock(dir_fd, fcntl.LOCK_EX)
                proc = subprocess.Popen(
                    [sys.executable, "-c", install_code, str(archive_v2), str(install_dir)],
                    stdout=subprocess.PIPE,
                    stderr=subprocess.PIPE,
                    text=True,
                )
                time.sleep(0.4)
                self.assertIsNone(proc.poll(), "installer should block while install_dir is locked")
                self.assertIn(
                    "v0.2.0",
                    (install_dir / "Polytome.app" / "Contents" / "Info.plist").read_text(encoding="utf-8"),
                )
                self.assertEqual(list(install_dir.glob(".polytome-stage.*")), [])
                self.assertFalse((install_dir / ".polytome-install.lock").exists())

                fcntl.flock(dir_fd, fcntl.LOCK_UN)
                stdout, stderr = proc.communicate(timeout=10)
                self.assertEqual(proc.returncode, 0, msg=stderr + stdout)
            finally:
                os.close(dir_fd)

            self.assertIn(
                "v0.2.1",
                (install_dir / "Polytome.app" / "Contents" / "Info.plist").read_text(encoding="utf-8"),
            )
            self.assertFalse((install_dir / ".polytome-install.lock").exists())
            self.assertEqual(list(install_dir.glob(".polytome-stage.*")), [])


if __name__ == "__main__":
    unittest.main()
