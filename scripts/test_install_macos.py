#!/usr/bin/env python3
"""Tests for scripts/install-macos.sh signature verification and atomic install."""

from __future__ import annotations

import base64
import json
import os
import re
import shutil
import subprocess
import tarfile
import tempfile
import unittest
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parent.parent
INSTALL_SCRIPT = REPO_ROOT / "scripts" / "install-macos.sh"
TAURI_CONF = REPO_ROOT / "crates" / "pt-tauri" / "tauri.conf.json"
MLDSA_PUB = REPO_ROOT / "crates" / "pt-tauri" / "ml-dsa-65.pub"


def _extract_shell_var(script_text: str, name: str) -> str:
    m = re.search(rf'^{re.escape(name)}="([^"]+)"$', script_text, re.MULTILINE)
    if not m:
        raise AssertionError(f"Could not find {name} in {INSTALL_SCRIPT}")
    return m.group(1)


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
    archive_path: Path, version: str, alg: str = "ED"
) -> tuple[str, str]:
    """Use Node's OpenSSL Ed25519 to produce an authentic Tauri/minisign pubkey + sig."""
    node_code = r"""
const crypto = require("node:crypto");
const fs = require("node:fs");

const [archivePath, version, alg] = process.argv.slice(1);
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
const trustedComment = `timestamp:1700000000\tfile:Polytome.app.tar.gz\tapp_version:${version}`;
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
        ["node", "-e", node_code, str(archive_path), version, alg],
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

    def test_rejects_wrong_signed_app_version_in_trusted_comment(self) -> None:
        with tempfile.TemporaryDirectory() as tmp_str:
            tmp = Path(tmp_str)
            f = self._prepare_fixture(tmp / "case", version="0.2.0")
            # Re-sign minisign with a mismatched app_version in trusted comment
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
            self.assertIn("app_version:0.2.0", res.stderr)
            self.assertFalse((Path(f["install_dir"]) / "Polytome.app").exists())


if __name__ == "__main__":
    unittest.main()
