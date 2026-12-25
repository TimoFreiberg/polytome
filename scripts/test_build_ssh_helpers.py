#!/usr/bin/env python3
"""Tests for scripts/build-ssh-helpers.sh output-directory safety guards."""

from __future__ import annotations

import json
import os
import re
import stat
import subprocess
import tempfile
import unittest
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parent.parent
BUILD_SCRIPT = REPO_ROOT / "scripts" / "build-ssh-helpers.sh"
PROTOCOL_RS = REPO_ROOT / "crates" / "pt-host" / "src" / "protocol.rs"
HOST_TARGET = "aarch64-apple-darwin"
OWNER_MARKER = ".polytome-ssh-helper-dir"


def _protocol_version() -> int:
    text = PROTOCOL_RS.read_text(encoding="utf-8")
    m = re.search(
        r"pub\s+const\s+HELPER_PROTOCOL_VERSION\s*:\s*u32\s*=\s*(\d+)\s*;",
        text,
    )
    if not m:
        raise AssertionError(f"Could not find HELPER_PROTOCOL_VERSION in {PROTOCOL_RS}")
    return int(m.group(1))


def _write_executable(path: Path, content: str) -> None:
    path.write_text(content, encoding="utf-8")
    path.chmod(path.stat().st_mode | stat.S_IXUSR | stat.S_IXGRP | stat.S_IXOTH)


def _create_fake_toolchain(
    bin_dir: Path,
    protocol_version: int,
    *,
    cargo_hook: str = "",
    fail_find: bool = False,
) -> None:
    bin_dir.mkdir(parents=True, exist_ok=True)
    _write_executable(
        bin_dir / "rustc",
        f"""#!/usr/bin/env bash
if [[ "${{1:-}}" == "-vV" ]]; then
  echo "rustc 1.85.0"
  echo "host: {HOST_TARGET}"
  exit 0
fi
if [[ "${{1:-}}" == "--print" && "${{2:-}}" == "sysroot" ]]; then
  echo "{bin_dir}"
  exit 0
fi
exit 0
""",
    )
    _write_executable(
        bin_dir / "rustup",
        f"""#!/usr/bin/env bash
if [[ "${{1:-}}" == "target" && "${{2:-}}" == "list" ]]; then
  echo "{HOST_TARGET}"
  exit 0
fi
exit 0
""",
    )
    _write_executable(
        bin_dir / "cargo",
        f"""#!/usr/bin/env bash
set -euo pipefail
profile="release-helper"
target="{HOST_TARGET}"
while [[ $# -gt 0 ]]; do
  case "$1" in
    --profile) profile="$2"; shift 2 ;;
    --target) target="$2"; shift 2 ;;
    *) shift ;;
  esac
done
out_bin="$CARGO_TARGET_DIR/$target/$profile/pt-ssh-helper"
mkdir -p "$(dirname "$out_bin")"
cat > "$out_bin" <<'EOF'
#!/usr/bin/env bash
if [[ "${{1:-}}" == "--protocol-version" ]]; then
  echo "{protocol_version}"
  exit 0
fi
exit 0
EOF
chmod 0755 "$out_bin"
{cargo_hook}
""",
    )
    if fail_find:
        _write_executable(
            bin_dir / "find",
            """#!/usr/bin/env bash
echo "find: simulated inspection error" >&2
exit 1
""",
        )


class TestBuildSshHelpersSafety(unittest.TestCase):
    def setUp(self) -> None:
        self.protocol_version = _protocol_version()

    def _run_build(
        self,
        out_arg: str,
        *,
        bin_dir: Path,
        target_dir: Path,
    ) -> subprocess.CompletedProcess[str]:
        env = os.environ.copy()
        env["PATH"] = f"{bin_dir}:{env.get('PATH', '')}"
        env["CARGO_TARGET_DIR"] = str(target_dir)
        return subprocess.run(
            ["bash", str(BUILD_SCRIPT), "--fast", "--out", out_arg],
            env=env,
            capture_output=True,
            text=True,
            check=False,
        )

    def test_rejects_symlinked_output_directory_without_touching_target(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            bin_dir = root / "bin"
            target_dir = root / "cargo-target"
            _create_fake_toolchain(bin_dir, self.protocol_version)

            unrelated = root / "unrelated"
            (unrelated / HOST_TARGET).mkdir(parents=True)
            sentinel_manifest = unrelated / "manifest.json"
            sentinel_helper = unrelated / HOST_TARGET / "pt-ssh-helper"
            sentinel_manifest.write_text('{"unrelated": true}\n', encoding="utf-8")
            sentinel_helper.write_text("do-not-delete", encoding="utf-8")

            symlink_out = root / "out-link"
            symlink_out.symlink_to(unrelated)

            for out_arg in (str(symlink_out), f"{symlink_out}/"):
                res = self._run_build(out_arg, bin_dir=bin_dir, target_dir=target_dir)
                self.assertNotEqual(res.returncode, 0, f"expected failure for {out_arg}")
                self.assertIn("symlinked output directory", res.stderr)
                self.assertEqual(
                    sentinel_manifest.read_text(encoding="utf-8"),
                    '{"unrelated": true}\n',
                )
                self.assertEqual(
                    sentinel_helper.read_text(encoding="utf-8"),
                    "do-not-delete",
                )
                self.assertFalse((unrelated / OWNER_MARKER).exists())

    def test_rejects_symlinked_target_subdirectory_inside_marked_output(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            bin_dir = root / "bin"
            target_dir = root / "cargo-target"
            _create_fake_toolchain(bin_dir, self.protocol_version)

            outside = root / "outside-target"
            outside.mkdir()
            sentinel_helper = outside / "pt-ssh-helper"
            sentinel_helper.write_text("outside-binary", encoding="utf-8")

            out_dir = root / "out"
            out_dir.mkdir()
            (out_dir / OWNER_MARKER).write_text("# managed\n", encoding="utf-8")
            (out_dir / HOST_TARGET).symlink_to(outside)

            res = self._run_build(str(out_dir), bin_dir=bin_dir, target_dir=target_dir)
            self.assertNotEqual(res.returncode, 0)
            self.assertIn("symlinked target directory", res.stderr)
            self.assertEqual(
                sentinel_helper.read_text(encoding="utf-8"),
                "outside-binary",
            )
            self.assertFalse((out_dir / "manifest.json").exists())

    def test_revalidates_symlink_invariants_at_install_time(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            bin_dir = root / "bin"
            target_dir = root / "cargo-target"

            outside = root / "outside-toctou"
            outside.mkdir()
            sentinel_helper = outside / "pt-ssh-helper"
            sentinel_helper.write_text("toctou-protected", encoding="utf-8")

            out_dir = root / "out"
            out_dir.mkdir()
            (out_dir / OWNER_MARKER).write_text("# managed\n", encoding="utf-8")

            # Simulate a concurrent mutation turning the target subdir into a symlink
            # after the initial pre-build validation passed.
            cargo_hook = f'ln -s "{outside}" "{out_dir / HOST_TARGET}"'
            _create_fake_toolchain(bin_dir, self.protocol_version, cargo_hook=cargo_hook)

            res = self._run_build(str(out_dir), bin_dir=bin_dir, target_dir=target_dir)
            self.assertNotEqual(res.returncode, 0)
            self.assertIn("symlinked target directory", res.stderr)
            self.assertEqual(
                sentinel_helper.read_text(encoding="utf-8"),
                "toctou-protected",
            )
            self.assertFalse((out_dir / "manifest.json").exists())

    def test_fails_closed_when_find_inspection_fails(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            bin_dir = root / "bin"
            target_dir = root / "cargo-target"
            _create_fake_toolchain(bin_dir, self.protocol_version, fail_find=True)

            out_dir = root / "out"
            out_dir.mkdir()
            sentinel = out_dir / "keep.txt"
            sentinel.write_text("keep", encoding="utf-8")

            res = self._run_build(str(out_dir), bin_dir=bin_dir, target_dir=target_dir)
            self.assertNotEqual(res.returncode, 0)
            self.assertIn("failed to inspect output directory", res.stderr)
            self.assertEqual(sentinel.read_text(encoding="utf-8"), "keep")
            self.assertFalse((out_dir / OWNER_MARKER).exists())

    def test_installs_cleanly_into_fresh_and_marked_directory(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            bin_dir = root / "bin"
            target_dir = root / "cargo-target"
            _create_fake_toolchain(bin_dir, self.protocol_version)

            out_dir = root / "out"
            res1 = self._run_build(str(out_dir), bin_dir=bin_dir, target_dir=target_dir)
            self.assertEqual(res1.returncode, 0, res1.stderr)
            self.assertTrue((out_dir / OWNER_MARKER).is_file())
            self.assertTrue((out_dir / HOST_TARGET / "pt-ssh-helper").is_file())
            manifest = json.loads((out_dir / "manifest.json").read_text(encoding="utf-8"))
            self.assertEqual(manifest["protocol_version"], self.protocol_version)
            self.assertEqual([h["target"] for h in manifest["helpers"]], [HOST_TARGET])

            # Second run into the already-marked directory also succeeds.
            res2 = self._run_build(str(out_dir), bin_dir=bin_dir, target_dir=target_dir)
            self.assertEqual(res2.returncode, 0, res2.stderr)


if __name__ == "__main__":
    unittest.main()
