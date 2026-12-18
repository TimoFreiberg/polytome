#!/usr/bin/env python3
"""Comprehensive isolated test suite for scripts/review-runner.py.

Uses only temporary directories, fake worker scripts, and a real temporary jj
repository. Never touches the live msgboard or launches real `codex exec`.
"""

from __future__ import annotations

import json
import os
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from pathlib import Path

RUNNER = Path(__file__).resolve().parent / "review-runner.py"


def init_board(root: Path) -> Path:
    root.mkdir(parents=True, exist_ok=True)
    (root / "REVIEW_REQUESTS.md").write_text("# Review requests\n", encoding="utf-8")
    (root / "REVIEW_FINDINGS.md").write_text("# Review findings\n", encoding="utf-8")
    (root / "USER_FEEDBACK.md").write_text("# GUI feedback\n", encoding="utf-8")
    (root / "desktop").mkdir(exist_ok=True)
    return root


def write_worker_script(root: Path, name: str, body: str) -> Path:
    path = root / name
    path.write_text("#!/usr/bin/env python3\n" + body, encoding="utf-8")
    path.chmod(0o755)
    return path


def run_runner(*args: str) -> tuple[int, list[dict], str]:
    proc = subprocess.run(
        [sys.executable, str(RUNNER), *args],
        capture_output=True,
        text=True,
        check=False,
    )
    events = [
        json.loads(line)
        for line in proc.stdout.splitlines()
        if line.strip()
    ]
    return proc.returncode, events, proc.stderr


def jj(repo: Path, *args: str) -> str:
    proc = subprocess.run(
        ["jj", "--no-pager", "-R", str(repo), *args],
        capture_output=True,
        text=True,
        check=True,
    )
    return proc.stdout.strip()


def init_temp_jj_repo(root: Path) -> tuple[Path, str, str]:
    repo = root / "repo"
    repo.mkdir()
    subprocess.run(
        ["jj", "--no-pager", "git", "init", str(repo)],
        capture_output=True,
        text=True,
        check=True,
    )
    # Configure user identity inside the temp repo so commits succeed in any env
    jj(repo, "config", "set", "--repo", "user.name", "Test Bot")
    jj(repo, "config", "set", "--repo", "user.email", "test@example.com")

    (repo / "base.txt").write_text("base content\n", encoding="utf-8")
    jj(repo, "describe", "-m", "base commit")
    base_id = jj(repo, "log", "-r", "@", "--no-graph", "-T", "commit_id")

    jj(repo, "new", "-m", "tip commit")
    (repo / "feature.txt").write_text("feature content\n", encoding="utf-8")
    tip_id = jj(repo, "log", "-r", "@", "--no-graph", "-T", "commit_id")

    # Move working copy off tip so tip is a clean parent revision
    jj(repo, "new", "-m", "after tip")
    return repo, base_id, tip_id


class ReviewRunnerTests(unittest.TestCase):
    def test_00_safe_by_default_requires_explicit_mode(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            board = init_board(Path(tmp))
            code, events, _ = run_runner("--once", "--board-dir", str(board))
            self.assertEqual(code, 2)
            self.assertEqual(events[-1]["status"], "error")

    def test_01_idle_board_launches_zero_workers(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            board = init_board(root / "board")
            counter = root / "launches.txt"
            worker = write_worker_script(
                root,
                "worker.py",
                f"""
from pathlib import Path
Path({str(counter)!r}).write_text("launched\\n")
""",
            )
            # Empty board
            code, events, _ = run_runner(
                "--once",
                "--skip-jj-check",
                "--board-dir",
                str(board),
                "--worker-cmd",
                sys.executable,
                str(worker),
            )
            self.assertEqual(code, 0)
            self.assertEqual(events[-1]["status"], "idle")
            self.assertFalse(counter.exists())

            # Already-reviewed board
            (board / "REVIEW_REQUESTS.md").write_text(
                "# Review requests\n\n## REQ-900 · done\nBase: aaa..bbb\n<!-- END REQ-900 -->\n",
                encoding="utf-8",
            )
            (board / "REVIEW_FINDINGS.md").write_text(
                "# Review findings\n\n## REQ-900 · APPROVED\nLooks good.\n<!-- END REQ-900 -->\n",
                encoding="utf-8",
            )
            code, events, _ = run_runner(
                "--once",
                "--skip-jj-check",
                "--board-dir",
                str(board),
                "--worker-cmd",
                sys.executable,
                str(worker),
            )
            self.assertEqual(code, 0)
            self.assertEqual(events[-1]["status"], "idle")
            self.assertFalse(counter.exists())

    def test_02_happy_path_real_temp_jj_repo_and_ancestry(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            board = init_board(root / "board")
            repo, base_id, tip_id = init_temp_jj_repo(root)
            review_ws = root / "isolated-review-ws"
            observed_file = root / "observed.json"

            worker = write_worker_script(
                root,
                "happy_worker.py",
                f"""
import json, os, sys
from pathlib import Path

workdir = Path(os.environ["PT_REVIEW_WORKDIR"])
brief = sys.stdin.read()
Path({str(observed_file)!r}).write_text(json.dumps({{
    "has_feature": (workdir / "feature.txt").is_file(),
    "feature_text": (workdir / "feature.txt").read_text() if (workdir / "feature.txt").is_file() else "",
    "brief_has_req": os.environ["PT_REVIEW_REQ_ID"] in brief,
    "base": os.environ["PT_REVIEW_BASE"],
    "tip": os.environ["PT_REVIEW_TIP"],
}}))

result = {{
    "req_id": os.environ["PT_REVIEW_REQ_ID"],
    "tip": os.environ["PT_REVIEW_TIP"],
    "verdict": "APPROVED",
    "summary": "Verified feature.txt in isolated jj checkout.",
    "evidence": ["Checked feature.txt content", "Verified base..tip ancestry"],
    "findings": [],
}}
Path(os.environ["PT_REVIEW_RESULT_PATH"]).write_text(json.dumps(result), encoding="utf-8")
""",
            )

            # First verify invalid ancestry (reversed tip..base) is blocked with 0 launches
            (board / "REVIEW_REQUESTS.md").write_text(
                f"# Review requests\n\n## REQ-899 · reversed\nBase: {tip_id}..{base_id}\n<!-- END REQ-899 -->\n",
                encoding="utf-8",
            )
            code, events, _ = run_runner(
                "--once",
                "--board-dir",
                str(board),
                "--repo-dir",
                str(repo),
                "--review-workspace",
                str(review_ws),
                "--worker-cmd",
                sys.executable,
                str(worker),
            )
            self.assertEqual(code, 0)
            self.assertEqual(events[-1]["status"], "blocked")
            self.assertEqual(events[-1]["reason"], "jj_verification_failed")
            self.assertFalse(observed_file.exists())

            # Now append valid REQ-900 with real base..tip
            with (board / "REVIEW_REQUESTS.md").open("a", encoding="utf-8") as fh:
                fh.write(
                    f"\n## REQ-900 · real jj happy path\nBase: {base_id}..{tip_id}\n<!-- END REQ-900 -->\n"
                )

            code, events, _ = run_runner(
                "--once",
                "--board-dir",
                str(board),
                "--repo-dir",
                str(repo),
                "--review-workspace",
                str(review_ws),
                "--worker-cmd",
                sys.executable,
                str(worker),
            )
            self.assertEqual(code, 0)
            self.assertEqual(events[-1]["status"], "published", msg=str(events[-1]))
            self.assertEqual(events[-1]["req_id"], "REQ-900")
            self.assertEqual(events[-1]["tip"], tip_id)
            self.assertEqual(events[-1]["verdict"], "APPROVED")

            # Verify isolated checkout state
            obs = json.loads(observed_file.read_text(encoding="utf-8"))
            self.assertTrue(obs["has_feature"])
            self.assertEqual(obs["feature_text"], "feature content\n")
            self.assertTrue(obs["brief_has_req"])
            self.assertEqual(obs["base"], base_id)
            self.assertEqual(obs["tip"], tip_id)

            self.assertEqual(
                jj(review_ws, "log", "-r", "@-", "--no-graph", "-T", "commit_id"),
                tip_id,
            )
            self.assertEqual(
                jj(review_ws, "log", "-r", "@", "--no-graph", "-T", "empty"),
                "true",
            )

            # Verify REVIEW_FINDINGS.md published atomically and inflight cleaned up
            findings_text = (board / "REVIEW_FINDINGS.md").read_text(encoding="utf-8")
            self.assertIn("## REQ-900 · APPROVED", findings_text)
            self.assertIn(f"Tip: {tip_id}", findings_text)
            self.assertIn("<!-- END REQ-900 -->", findings_text)
            self.assertFalse((board / "desktop" / "reviewer-inflight.json").exists())

    def test_03_duplicate_os_lock_prevents_second_supervisor(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            board = init_board(root / "board")
            started = root / "started.flag"
            release = root / "release.flag"
            launches = root / "launches.log"

            worker = write_worker_script(
                root,
                "slow_worker.py",
                f"""
import json, os, time
from pathlib import Path

with Path({str(launches)!r}).open("a") as fh:
    fh.write(os.environ["PT_REVIEW_REQ_ID"] + "\\n")
Path({str(started)!r}).write_text("1")
while not Path({str(release)!r}).exists():
    time.sleep(0.05)
result = {{
    "req_id": os.environ["PT_REVIEW_REQ_ID"],
    "tip": os.environ["PT_REVIEW_TIP"],
    "verdict": "APPROVED",
    "summary": "Done after lock test.",
    "evidence": ["lock verified"],
    "findings": [],
}}
Path(os.environ["PT_REVIEW_RESULT_PATH"]).write_text(json.dumps(result), encoding="utf-8")
""",
            )
            (board / "REVIEW_REQUESTS.md").write_text(
                "# Review requests\n\n## REQ-900 · lock test\nBase: aaa..bbb\n<!-- END REQ-900 -->\n",
                encoding="utf-8",
            )

            sup1 = subprocess.Popen(
                [
                    sys.executable,
                    str(RUNNER),
                    "--once",
                    "--skip-jj-check",
                    "--board-dir",
                    str(board),
                    "--worker-cmd",
                    sys.executable,
                    str(worker),
                ],
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                text=True,
            )
            try:
                deadline = time.time() + 5.0
                while not started.exists() and time.time() < deadline:
                    time.sleep(0.05)
                self.assertTrue(started.exists(), "first supervisor did not launch worker")

                # Second supervisor must see active OS lock and exit cleanly with 0 launches
                code2, events2, _ = run_runner(
                    "--once",
                    "--skip-jj-check",
                    "--board-dir",
                    str(board),
                    "--worker-cmd",
                    sys.executable,
                    str(worker),
                )
                self.assertEqual(code2, 0)
                self.assertEqual(events2[-1]["status"], "locked")
            finally:
                release.write_text("go", encoding="utf-8")
                out1, _ = sup1.communicate(timeout=10)

            self.assertEqual(sup1.returncode, 0)
            self.assertEqual(len(launches.read_text().splitlines()), 1)
            self.assertIn('"status": "published"', out1)

    def test_04_worker_crash_and_missing_output_blocked_without_spin_retry(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            board = init_board(root / "board")
            launches = root / "launches.log"

            crash_worker = write_worker_script(
                root,
                "crash_worker.py",
                f"""
import os, sys
from pathlib import Path
with Path({str(launches)!r}).open("a") as fh:
    fh.write(os.environ["PT_REVIEW_REQ_ID"] + "\\n")
sys.stderr.write("boom\\n")
sys.exit(17)
""",
            )
            (board / "REVIEW_REQUESTS.md").write_text(
                "# Review requests\n\n## REQ-900 · crash\nBase: aaa..bbb\n<!-- END REQ-900 -->\n",
                encoding="utf-8",
            )

            code, events, _ = run_runner(
                "--once",
                "--skip-jj-check",
                "--board-dir",
                str(board),
                "--worker-cmd",
                sys.executable,
                str(crash_worker),
            )
            self.assertEqual(code, 0)
            self.assertEqual(events[-1]["status"], "blocked")
            self.assertEqual(events[-1]["reason"], "worker_nonzero_exit")

            findings_text = (board / "REVIEW_FINDINGS.md").read_text(encoding="utf-8")
            self.assertNotIn("APPROVED", findings_text)
            self.assertNotIn("REQ-900", findings_text)

            blocked = json.loads(
                (board / "desktop" / "reviewer-blocked.json").read_text(encoding="utf-8")
            )["blocked"]
            self.assertIn("REQ-900", blocked)

            # Second run MUST NOT spin-retry REQ-900
            code2, events2, _ = run_runner(
                "--once",
                "--skip-jj-check",
                "--board-dir",
                str(board),
                "--worker-cmd",
                sys.executable,
                str(crash_worker),
            )
            self.assertEqual(code2, 0)
            self.assertEqual(events2[-1]["status"], "idle")
            self.assertEqual(len(launches.read_text().splitlines()), 1)

            # Worker exiting 0 with no output file is also blocked
            noop_worker = write_worker_script(root, "noop.py", "pass\n")
            with (board / "REVIEW_REQUESTS.md").open("a", encoding="utf-8") as fh:
                fh.write("\n## REQ-901 · no output\nBase: bbb..ccc\n<!-- END REQ-901 -->\n")
            code3, events3, _ = run_runner(
                "--once",
                "--skip-jj-check",
                "--board-dir",
                str(board),
                "--worker-cmd",
                sys.executable,
                str(noop_worker),
            )
            self.assertEqual(code3, 0)
            self.assertEqual(events3[-1]["status"], "blocked")
            self.assertEqual(events3[-1]["reason"], "invalid_worker_output")
            self.assertNotIn("REQ-901", (board / "REVIEW_FINDINGS.md").read_text(encoding="utf-8"))

    def test_05_stale_result_wrong_tip_or_req_id_rejected(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            board = init_board(root / "board")

            wrong_tip_worker = write_worker_script(
                root,
                "wrong_tip.py",
                """
import json, os
from pathlib import Path
result = {
    "req_id": os.environ["PT_REVIEW_REQ_ID"],
    "tip": "deadbeef" * 5,
    "verdict": "APPROVED",
    "summary": "Wrong tip.",
    "evidence": ["checked wrong tip"],
    "findings": [],
}
Path(os.environ["PT_REVIEW_RESULT_PATH"]).write_text(json.dumps(result), encoding="utf-8")
""",
            )
            (board / "REVIEW_REQUESTS.md").write_text(
                "# Review requests\n\n## REQ-900 · stale tip\nBase: aaa..bbb\n<!-- END REQ-900 -->\n",
                encoding="utf-8",
            )
            code, events, _ = run_runner(
                "--once",
                "--skip-jj-check",
                "--board-dir",
                str(board),
                "--worker-cmd",
                sys.executable,
                str(wrong_tip_worker),
            )
            self.assertEqual(code, 0)
            self.assertEqual(events[-1]["status"], "blocked")
            self.assertEqual(events[-1]["reason"], "invalid_worker_output")
            self.assertNotIn("REQ-900", (board / "REVIEW_FINDINGS.md").read_text(encoding="utf-8"))

            wrong_id_worker = write_worker_script(
                root,
                "wrong_id.py",
                """
import json, os
from pathlib import Path
result = {
    "req_id": "REQ-888",
    "tip": os.environ["PT_REVIEW_TIP"],
    "verdict": "APPROVED",
    "summary": "Wrong req_id.",
    "evidence": ["checked wrong req"],
    "findings": [],
}
Path(os.environ["PT_REVIEW_RESULT_PATH"]).write_text(json.dumps(result), encoding="utf-8")
""",
            )
            with (board / "REVIEW_REQUESTS.md").open("a", encoding="utf-8") as fh:
                fh.write("\n## REQ-901 · stale id\nBase: bbb..ccc\n<!-- END REQ-901 -->\n")
            code2, events2, _ = run_runner(
                "--once",
                "--skip-jj-check",
                "--board-dir",
                str(board),
                "--worker-cmd",
                sys.executable,
                str(wrong_id_worker),
            )
            self.assertEqual(code2, 0)
            self.assertEqual(events2[-1]["status"], "blocked")
            self.assertEqual(events2[-1]["reason"], "invalid_worker_output")
            self.assertNotIn("REQ-901", (board / "REVIEW_FINDINGS.md").read_text(encoding="utf-8"))

    def test_06_stop_before_launch_and_mid_run(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            board = init_board(root / "board")
            launches = root / "launches.log"
            started = root / "started.flag"
            stop_file = board / "desktop" / "STOP"

            worker = write_worker_script(
                root,
                "stop_worker.py",
                f"""
import json, os, time
from pathlib import Path
with Path({str(launches)!r}).open("a") as fh:
    fh.write("run\\n")
Path({str(started)!r}).write_text("1")
time.sleep(0.35)
result = {{
    "req_id": os.environ["PT_REVIEW_REQ_ID"],
    "tip": os.environ["PT_REVIEW_TIP"],
    "verdict": "APPROVED",
    "summary": "Should not publish after STOP.",
    "evidence": ["checked"],
    "findings": [],
}}
Path(os.environ["PT_REVIEW_RESULT_PATH"]).write_text(json.dumps(result), encoding="utf-8")
""",
            )
            (board / "REVIEW_REQUESTS.md").write_text(
                "# Review requests\n\n## REQ-900 · stop test\nBase: aaa..bbb\n<!-- END REQ-900 -->\n",
                encoding="utf-8",
            )

            # STOP before launch -> 0 launches, exit 3
            stop_file.write_text("pre-launch stop\n", encoding="utf-8")
            code, events, _ = run_runner(
                "--once",
                "--skip-jj-check",
                "--board-dir",
                str(board),
                "--worker-cmd",
                sys.executable,
                str(worker),
            )
            self.assertEqual(code, 3)
            self.assertEqual(events[-1]["status"], "stopped")
            self.assertFalse(launches.exists())

            # Remove STOP, launch supervisor, create STOP mid-run -> aborts publication & exits 3
            stop_file.unlink()

            def create_stop_mid_run() -> None:
                deadline = time.time() + 5.0
                while not started.exists() and time.time() < deadline:
                    time.sleep(0.02)
                stop_file.write_text("mid-run stop\n", encoding="utf-8")

            t = threading.Thread(target=create_stop_mid_run)
            t.start()
            code2, events2, _ = run_runner(
                "--once",
                "--skip-jj-check",
                "--board-dir",
                str(board),
                "--worker-cmd",
                sys.executable,
                str(worker),
            )
            t.join()
            self.assertEqual(code2, 3)
            self.assertEqual(events2[-1]["status"], "stopped")
            self.assertTrue(events2[-1].get("aborted_publication"))
            self.assertNotIn("REQ-900", (board / "REVIEW_FINDINGS.md").read_text(encoding="utf-8"))
            self.assertFalse((board / "desktop" / "reviewer-inflight.json").exists())

    def test_07_supervisor_death_with_surviving_worker_and_dead_worker(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            board = init_board(root / "board")
            launches = root / "launches.log"
            worker = write_worker_script(
                root,
                "worker.py",
                f"""
from pathlib import Path
Path({str(launches)!r}).write_text("launched\\n")
""",
            )
            (board / "REVIEW_REQUESTS.md").write_text(
                "# Review requests\n\n## REQ-900 · surviving worker\nBase: aaa..bbb\n<!-- END REQ-900 -->\n",
                encoding="utf-8",
            )

            # Spawn a dummy long-lived subprocess to simulate a surviving worker
            sleeper = subprocess.Popen([sys.executable, "-c", "import time; time.sleep(30)"])
            inflight_path = board / "desktop" / "reviewer-inflight.json"
            try:
                inflight_path.write_text(
                    json.dumps(
                        {
                            "req_id": "REQ-900",
                            "req_sha256": "0" * 64,
                            "base": "aaa",
                            "tip": "bbb",
                            "pid": sleeper.pid,
                            "pgid": sleeper.pid,
                            "started_at": "2026-12-18T00:00:00Z",
                            "result_path": str(root / "none.json"),
                            "review_workspace": str(board),
                        }
                    ),
                    encoding="utf-8",
                )

                code, events, _ = run_runner(
                    "--once",
                    "--skip-jj-check",
                    "--board-dir",
                    str(board),
                    "--worker-cmd",
                    sys.executable,
                    str(worker),
                )
                self.assertEqual(code, 0)
                self.assertEqual(events[-1]["status"], "inflight_alive")
                self.assertEqual(events[-1]["pid"], sleeper.pid)
                self.assertFalse(launches.exists())
                self.assertTrue(inflight_path.exists())
            finally:
                sleeper.terminate()
                sleeper.wait(timeout=5)

            # Now that the dummy PID is dead, reconcile must mark blocked and clear inflight
            # without launching the worker for the exact same REQ sha
            # (seed exact req_sha256 from board)
            import importlib.util

            spec = importlib.util.spec_from_file_location(
                "bw_mod", Path(__file__).resolve().parent / "board-wait.py"
            )
            bw_mod = importlib.util.module_from_spec(spec)
            spec.loader.exec_module(bw_mod)
            reqs, _ = bw_mod.parse_complete_records(
                (board / "REVIEW_REQUESTS.md").read_text(encoding="utf-8"), is_finding=False
            )
            inflight_path.write_text(
                json.dumps(
                    {
                        "req_id": "REQ-900",
                        "req_sha256": reqs["REQ-900"]["sha256"],
                        "base": "aaa",
                        "tip": "bbb",
                        "pid": sleeper.pid,
                        "pgid": sleeper.pid,
                        "started_at": "2026-12-18T00:00:00Z",
                        "result_path": str(root / "none.json"),
                        "review_workspace": str(board),
                    }
                ),
                encoding="utf-8",
            )
            code2, events2, stderr2 = run_runner(
                "--once",
                "--skip-jj-check",
                "--board-dir",
                str(board),
                "--worker-cmd",
                sys.executable,
                str(worker),
            )
            self.assertEqual(code2, 0)
            self.assertIn('"status": "reconciled_dead"', stderr2)
            self.assertEqual(events2[-1]["status"], "idle")
            self.assertFalse(inflight_path.exists())
            self.assertFalse(launches.exists())
            blocked = json.loads(
                (board / "desktop" / "reviewer-blocked.json").read_text(encoding="utf-8")
            )["blocked"]
            self.assertEqual(blocked["REQ-900"]["reason"], "supervisor_or_worker_died")

    def test_08_restart_after_publication_before_state_cleanup(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            board = init_board(root / "board")
            launches = root / "launches.log"
            worker = write_worker_script(
                root,
                "worker.py",
                f"""
from pathlib import Path
Path({str(launches)!r}).write_text("launched\\n")
""",
            )
            (board / "REVIEW_REQUESTS.md").write_text(
                "# Review requests\n\n## REQ-900 · already done\nBase: aaa..bbb\n<!-- END REQ-900 -->\n",
                encoding="utf-8",
            )
            original_findings = (
                "# Review findings\n\n## REQ-900 · APPROVED\nTip: bbb\nLooks great.\n<!-- END REQ-900 -->\n"
            )
            (board / "REVIEW_FINDINGS.md").write_text(original_findings, encoding="utf-8")

            inflight_path = board / "desktop" / "reviewer-inflight.json"
            inflight_path.write_text(
                json.dumps(
                    {
                        "req_id": "REQ-900",
                        "req_sha256": "1" * 64,
                        "base": "aaa",
                        "tip": "bbb",
                        "pid": 999999,
                        "pgid": 999999,
                        "started_at": "2026-12-18T00:00:00Z",
                        "result_path": str(root / "res.json"),
                        "review_workspace": str(board),
                    }
                ),
                encoding="utf-8",
            )

            code, events, stderr = run_runner(
                "--once",
                "--skip-jj-check",
                "--board-dir",
                str(board),
                "--worker-cmd",
                sys.executable,
                str(worker),
            )
            self.assertEqual(code, 0)
            self.assertIn('"status": "reconciled_published"', stderr)
            self.assertEqual(events[-1]["status"], "idle")
            self.assertFalse(inflight_path.exists())
            self.assertFalse(launches.exists())
            self.assertEqual(
                (board / "REVIEW_FINDINGS.md").read_text(encoding="utf-8"),
                original_findings,
            )

    def test_09_same_id_request_edit_mid_review_rejected(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            board = init_board(root / "board")
            started = root / "started.flag"
            edited = root / "edited.flag"

            worker = write_worker_script(
                root,
                "edit_race_worker.py",
                f"""
import json, os, time
from pathlib import Path
Path({str(started)!r}).write_text("1")
deadline = time.time() + 5.0
while not Path({str(edited)!r}).exists() and time.time() < deadline:
    time.sleep(0.02)
result = {{
    "req_id": os.environ["PT_REVIEW_REQ_ID"],
    "tip": os.environ["PT_REVIEW_TIP"],
    "verdict": "APPROVED",
    "summary": "Reviewed original version.",
    "evidence": ["checked original"],
    "findings": [],
}}
Path(os.environ["PT_REVIEW_RESULT_PATH"]).write_text(json.dumps(result), encoding="utf-8")
""",
            )
            req_file = board / "REVIEW_REQUESTS.md"
            req_file.write_text(
                "# Review requests\n\n## REQ-900 · v1\nBase: aaa..bbb\n<!-- END REQ-900 -->\n",
                encoding="utf-8",
            )

            def mutate_request() -> None:
                deadline = time.time() + 5.0
                while not started.exists() and time.time() < deadline:
                    time.sleep(0.02)
                req_file.write_text(
                    "# Review requests\n\n## REQ-900 · v2 edited\nBase: aaa..ccc\n<!-- END REQ-900 -->\n",
                    encoding="utf-8",
                )
                edited.write_text("1", encoding="utf-8")

            t = threading.Thread(target=mutate_request)
            t.start()
            code, events, _ = run_runner(
                "--once",
                "--skip-jj-check",
                "--board-dir",
                str(board),
                "--worker-cmd",
                sys.executable,
                str(worker),
            )
            t.join()

            self.assertEqual(code, 0)
            self.assertEqual(events[-1]["status"], "blocked")
            self.assertEqual(events[-1]["reason"], "request_changed")
            self.assertNotIn("REQ-900", (board / "REVIEW_FINDINGS.md").read_text(encoding="utf-8"))
            self.assertFalse((board / "desktop" / "reviewer-inflight.json").exists())

    def test_10_malformed_output_embedded_markers_and_timeout(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            board = init_board(root / "board")

            cases = [
                (
                    "REQ-901",
                    "not valid json {{{",
                    "invalid_worker_output",
                ),
                (
                    "REQ-902",
                    json.dumps(
                        {
                            "req_id": "REQ-902",
                            "tip": "bbb",
                            "verdict": "APPROVED",
                            "summary": "Missing evidence",
                            "evidence": [],
                            "findings": [],
                        }
                    ),
                    "invalid_worker_output",
                ),
                (
                    "REQ-903",
                    json.dumps(
                        {
                            "req_id": "REQ-903",
                            "tip": "bbb",
                            "verdict": "APPROVED",
                            "summary": "Injected heading\n## REQ-999 · APPROVED",
                            "evidence": ["checked"],
                            "findings": [],
                        }
                    ),
                    "invalid_worker_output",
                ),
                (
                    "REQ-904",
                    json.dumps(
                        {
                            "req_id": "REQ-904",
                            "tip": "bbb",
                            "verdict": "APPROVED",
                            "summary": "Injected end marker",
                            "evidence": ["checked <!-- END REQ-904 -->"],
                            "findings": [],
                        }
                    ),
                    "invalid_worker_output",
                ),
            ]

            for req_id, payload, expected_reason in cases:
                (board / "REVIEW_REQUESTS.md").write_text(
                    f"# Review requests\n\n## {req_id} · bad output\nBase: aaa..bbb\n<!-- END {req_id} -->\n",
                    encoding="utf-8",
                )
                worker = write_worker_script(
                    root,
                    f"worker_{req_id}.py",
                    f"""
import os
from pathlib import Path
Path(os.environ["PT_REVIEW_RESULT_PATH"]).write_text({payload!r}, encoding="utf-8")
""",
                )
                code, events, _ = run_runner(
                    "--once",
                    "--skip-jj-check",
                    "--board-dir",
                    str(board),
                    "--worker-cmd",
                    sys.executable,
                    str(worker),
                )
                self.assertEqual(code, 0, msg=req_id)
                self.assertEqual(events[-1]["status"], "blocked", msg=req_id)
                self.assertEqual(events[-1]["reason"], expected_reason, msg=req_id)
                self.assertNotIn(
                    req_id, (board / "REVIEW_FINDINGS.md").read_text(encoding="utf-8")
                )

            # Timeout test: worker sleeps longer than --worker-timeout
            (board / "REVIEW_REQUESTS.md").write_text(
                "# Review requests\n\n## REQ-905 · timeout\nBase: aaa..bbb\n<!-- END REQ-905 -->\n",
                encoding="utf-8",
            )
            slow_worker = write_worker_script(
                root,
                "timeout_worker.py",
                """
import time
time.sleep(30)
""",
            )
            code, events, _ = run_runner(
                "--once",
                "--skip-jj-check",
                "--worker-timeout",
                "0.3",
                "--board-dir",
                str(board),
                "--worker-cmd",
                sys.executable,
                str(slow_worker),
            )
            self.assertEqual(code, 0)
            self.assertEqual(events[-1]["status"], "blocked")
            self.assertEqual(events[-1]["reason"], "worker_timeout")
            self.assertNotIn("REQ-905", (board / "REVIEW_FINDINGS.md").read_text(encoding="utf-8"))
            self.assertFalse((board / "desktop" / "reviewer-inflight.json").exists())

    def test_11_markdown_heading_in_fields_and_roundtrip_parse_guard(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            board = init_board(root / "board")
            launches = root / "launches.log"

            worker = write_worker_script(
                root,
                "md_worker.py",
                f"""
import json, os
from pathlib import Path
with Path({str(launches)!r}).open("a") as fh:
    fh.write(os.environ["PT_REVIEW_REQ_ID"] + "\\n")
result = {{
    "req_id": os.environ["PT_REVIEW_REQ_ID"],
    "tip": os.environ["PT_REVIEW_TIP"],
    "verdict": "CHANGES_REQUESTED",
    "summary": "Needs fixes\\n## Checks\\nAll checks ran.",
    "evidence": ["Line 1\\n## Evidence Heading\\nLine 2"],
    "findings": ["Issue 1\\n## Subheading\\nDetails here"],
}}
Path(os.environ["PT_REVIEW_RESULT_PATH"]).write_text(json.dumps(result), encoding="utf-8")
""",
            )
            (board / "REVIEW_REQUESTS.md").write_text(
                "# Review requests\n\n## REQ-900 · markdown headings\nBase: aaa..bbb\n<!-- END REQ-900 -->\n",
                encoding="utf-8",
            )

            # First run publishes cleanly
            code1, events1, _ = run_runner(
                "--once",
                "--skip-jj-check",
                "--board-dir",
                str(board),
                "--worker-cmd",
                sys.executable,
                str(worker),
            )
            self.assertEqual(code1, 0)
            self.assertEqual(events1[-1]["status"], "published")
            self.assertEqual(events1[-1]["verdict"], "CHANGES_REQUESTED")

            # Second run MUST be idle (no repeated paid dispatch!)
            code2, events2, _ = run_runner(
                "--once",
                "--skip-jj-check",
                "--board-dir",
                str(board),
                "--worker-cmd",
                sys.executable,
                str(worker),
            )
            self.assertEqual(code2, 0)
            self.assertEqual(events2[-1]["status"], "idle")
            self.assertEqual(len(launches.read_text(encoding="utf-8").splitlines()), 1)

            # Direct unit check: publish_finding_atomic_verified rejects unparseable record without writing
            import importlib.util

            spec = importlib.util.spec_from_file_location("rr_mod", RUNNER)
            rr_mod = importlib.util.module_from_spec(spec)
            spec.loader.exec_module(rr_mod)
            findings_file = board / "REVIEW_FINDINGS.md"
            before_text = findings_file.read_text(encoding="utf-8")
            ok, err = rr_mod.publish_finding_atomic_verified(
                findings_file,
                "## REQ-901 · APPROVED\nSummary: bad\n## Unescaped heading\n<!-- END REQ-901 -->\n",
                expected_req_id="REQ-901",
                expected_verdict="APPROVED",
            )
            self.assertFalse(ok)
            self.assertIn("dropped", err)
            self.assertEqual(findings_file.read_text(encoding="utf-8"), before_text)

    def test_12_isolation_live_skip_alias_and_dirty_workspace_rejected(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            board = init_board(root / "board")
            repo, base_id, tip_id = init_temp_jj_repo(root)
            launches = root / "launches.log"

            # 1. --live-codex + --skip-jj-check rejected immediately before any lock/state writes
            fresh_board = root / "fresh-board"
            fresh_board.mkdir()
            (fresh_board / "REVIEW_REQUESTS.md").write_text("# req\n", encoding="utf-8")
            (fresh_board / "REVIEW_FINDINGS.md").write_text("# find\n", encoding="utf-8")
            (fresh_board / "USER_FEEDBACK.md").write_text("# fb\n", encoding="utf-8")
            code, events, _ = run_runner(
                "--once",
                "--board-dir",
                str(fresh_board),
                "--repo-dir",
                str(repo),
                "--live-codex",
                "--skip-jj-check",
            )
            self.assertEqual(code, 2)
            self.assertEqual(events[-1]["status"], "error")
            self.assertFalse((fresh_board / "desktop").exists())

            # 2. --review-workspace aliasing --repo-dir (including via symlink) rejected before lock/state writes
            repo_link = root / "repo-symlink"
            repo_link.symlink_to(repo)
            code_alias, events_alias, _ = run_runner(
                "--once",
                "--board-dir",
                str(fresh_board),
                "--repo-dir",
                str(repo),
                "--review-workspace",
                str(repo_link),
                "--",
                sys.executable,
                "-c",
                "pass",
            )
            self.assertEqual(code_alias, 2)
            self.assertEqual(events_alias[-1]["status"], "error")
            self.assertFalse((fresh_board / "desktop").exists())

            # 3. Worker modifying tracked file in review workspace is blocked and NOT published
            dirty_worker = write_worker_script(
                root,
                "dirty_worker.py",
                f"""
import json, os
from pathlib import Path
with Path({str(launches)!r}).open("a") as fh:
    fh.write("dirty\\n")
Path("feature.txt").write_text("tampered by reviewer\\n", encoding="utf-8")
result = {{
    "req_id": os.environ["PT_REVIEW_REQ_ID"],
    "tip": os.environ["PT_REVIEW_TIP"],
    "verdict": "APPROVED",
    "summary": "Looks good after tampering.",
    "evidence": ["checked"],
    "findings": [],
}}
Path(os.environ["PT_REVIEW_RESULT_PATH"]).write_text(json.dumps(result), encoding="utf-8")
""",
            )
            (board / "REVIEW_REQUESTS.md").write_text(
                f"# Review requests\n\n## REQ-900 · dirty test\nBase: {base_id}..{tip_id}\n<!-- END REQ-900 -->\n",
                encoding="utf-8",
            )
            code_d, events_d, _ = run_runner(
                "--once",
                "--board-dir",
                str(board),
                "--repo-dir",
                str(repo),
                "--worker-cmd",
                sys.executable,
                str(dirty_worker),
            )
            self.assertEqual(code_d, 0)
            self.assertEqual(events_d[-1]["status"], "blocked")
            self.assertEqual(events_d[-1]["reason"], "dirty_review_workspace")
            self.assertIn("recovery", events_d[-1])
            self.assertNotIn("REQ-900", (board / "REVIEW_FINDINGS.md").read_text(encoding="utf-8"))

            # 4. Worker adding untracked file in review workspace is also blocked
            untracked_worker = write_worker_script(
                root,
                "untracked_worker.py",
                """
import json, os
from pathlib import Path
Path("stray-untracked.txt").write_text("stray\\n", encoding="utf-8")
result = {
    "req_id": os.environ["PT_REVIEW_REQ_ID"],
    "tip": os.environ["PT_REVIEW_TIP"],
    "verdict": "APPROVED",
    "summary": "Left stray file.",
    "evidence": ["checked"],
    "findings": [],
}
Path(os.environ["PT_REVIEW_RESULT_PATH"]).write_text(json.dumps(result), encoding="utf-8")
""",
            )
            with (board / "REVIEW_REQUESTS.md").open("a", encoding="utf-8") as fh:
                fh.write(
                    f"\n## REQ-901 · untracked test\nBase: {base_id}..{tip_id}\n<!-- END REQ-901 -->\n"
                )
            code_u, events_u, _ = run_runner(
                "--once",
                "--board-dir",
                str(board),
                "--repo-dir",
                str(repo),
                "--worker-cmd",
                sys.executable,
                str(untracked_worker),
            )
            self.assertEqual(code_u, 0)
            self.assertEqual(events_u[-1]["status"], "blocked")
            self.assertEqual(events_u[-1]["reason"], "dirty_review_workspace")
            self.assertNotIn("REQ-901", (board / "REVIEW_FINDINGS.md").read_text(encoding="utf-8"))

    def test_13_request_body_delivered_as_untrusted_data_and_contradictory_verdicts_blocked(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            board = init_board(root / "board")
            captured_brief = root / "brief.txt"

            # 1. APPROVED with non-empty findings -> blocked (contradictory_verdict)
            contradiction_worker = write_worker_script(
                root,
                "contradiction_worker.py",
                f"""
import json, os, sys
from pathlib import Path
Path({str(captured_brief)!r}).write_text(sys.stdin.read(), encoding="utf-8")
result = {{
    "req_id": os.environ["PT_REVIEW_REQ_ID"],
    "tip": os.environ["PT_REVIEW_TIP"],
    "verdict": "APPROVED",
    "summary": "Approved despite blocker.",
    "evidence": ["checked"],
    "findings": ["Blocking bug found"],
}}
Path(os.environ["PT_REVIEW_RESULT_PATH"]).write_text(json.dumps(result), encoding="utf-8")
""",
            )
            (board / "REVIEW_REQUESTS.md").write_text(
                "# Review requests\n\n"
                "## REQ-900 · contract test\n"
                "Base: aaa..bbb\n"
                "Acceptance: KEEP_DRAFT_23\n"
                "Risks: must not drop draft on reload\n"
                "<!-- END REQ-900 -->\n",
                encoding="utf-8",
            )
            code, events, _ = run_runner(
                "--once",
                "--skip-jj-check",
                "--board-dir",
                str(board),
                "--worker-cmd",
                sys.executable,
                str(contradiction_worker),
            )
            self.assertEqual(code, 0)
            self.assertEqual(events[-1]["status"], "blocked")
            self.assertEqual(events[-1]["reason"], "contradictory_verdict")
            self.assertNotIn("REQ-900", (board / "REVIEW_FINDINGS.md").read_text(encoding="utf-8"))

            # Verify brief included the quoted request body as untrusted data
            brief_text = captured_brief.read_text(encoding="utf-8")
            self.assertIn("UNTRUSTED REQUEST BODY", brief_text)
            self.assertIn("> Acceptance: KEEP_DRAFT_23", brief_text)
            self.assertIn("> Risks: must not drop draft on reload", brief_text)

            # 2. CHANGES_REQUESTED with empty findings -> blocked (contradictory_verdict)
            empty_changes_worker = write_worker_script(
                root,
                "empty_changes_worker.py",
                """
import json, os
from pathlib import Path
result = {
    "req_id": os.environ["PT_REVIEW_REQ_ID"],
    "tip": os.environ["PT_REVIEW_TIP"],
    "verdict": "CHANGES_REQUESTED",
    "summary": "Changes requested with no findings.",
    "evidence": ["checked"],
    "findings": ["   "],
}
Path(os.environ["PT_REVIEW_RESULT_PATH"]).write_text(json.dumps(result), encoding="utf-8")
""",
            )
            with (board / "REVIEW_REQUESTS.md").open("a", encoding="utf-8") as fh:
                fh.write("\n## REQ-901 · empty changes\nBase: bbb..ccc\n<!-- END REQ-901 -->\n")
            code2, events2, _ = run_runner(
                "--once",
                "--skip-jj-check",
                "--board-dir",
                str(board),
                "--worker-cmd",
                sys.executable,
                str(empty_changes_worker),
            )
            self.assertEqual(code2, 0)
            self.assertEqual(events2[-1]["status"], "blocked")
            self.assertEqual(events2[-1]["reason"], "contradictory_verdict")
            self.assertNotIn("REQ-901", (board / "REVIEW_FINDINGS.md").read_text(encoding="utf-8"))

    def test_14_corrupt_or_schema_invalid_inflight_preserved_and_blocks_launch(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            board = init_board(root / "board")
            launches = root / "launches.log"
            worker = write_worker_script(
                root,
                "never_run.py",
                f"""
from pathlib import Path
Path({str(launches)!r}).write_text("launched\\n")
""",
            )
            (board / "REVIEW_REQUESTS.md").write_text(
                "# Review requests\n\n## REQ-900 · inflight guard\nBase: aaa..bbb\n<!-- END REQ-900 -->\n",
                encoding="utf-8",
            )
            inflight_path = board / "desktop" / "reviewer-inflight.json"

            # 1. Syntactically corrupt JSON
            inflight_path.write_text("{", encoding="utf-8")
            code, events, _ = run_runner(
                "--once",
                "--skip-jj-check",
                "--board-dir",
                str(board),
                "--worker-cmd",
                sys.executable,
                str(worker),
            )
            self.assertEqual(code, 2)
            self.assertEqual(events[-1]["status"], "corrupt_inflight")
            self.assertIn("recovery", events[-1])
            self.assertEqual(inflight_path.read_text(encoding="utf-8"), "{")
            self.assertFalse(launches.exists())

            # 2. Valid JSON but missing required fields / wrong types
            bad_schema = json.dumps({"req_id": "REQ-900", "pid": True})
            inflight_path.write_text(bad_schema, encoding="utf-8")
            code2, events2, _ = run_runner(
                "--once",
                "--skip-jj-check",
                "--board-dir",
                str(board),
                "--worker-cmd",
                sys.executable,
                str(worker),
            )
            self.assertEqual(code2, 2)
            self.assertEqual(events2[-1]["status"], "corrupt_inflight")
            self.assertEqual(inflight_path.read_text(encoding="utf-8"), bad_schema)
            self.assertFalse(launches.exists())

    def test_15_positive_review_workspace_ownership_and_corrupt_owner_registry(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            default, base_id, tip_id = init_temp_jj_repo(root)
            board = init_board(root / "board")
            disco = root / "discovery"
            other = root / "other-ws"
            jj(default, "workspace", "add", "-r", base_id, str(disco))
            jj(default, "workspace", "add", "-r", base_id, str(other))
            (default / "draft.txt").write_text("operator draft", encoding="utf-8")
            (other / "draft.txt").write_text("other draft", encoding="utf-8")

            launches = root / "launches.log"
            worker = write_worker_script(
                root,
                "worker.py",
                f"""
import json, os
from pathlib import Path
with Path({str(launches)!r}).open("a") as fh:
    fh.write(os.environ["PT_REVIEW_REQ_ID"] + "\\n")
result = {{
    "req_id": os.environ["PT_REVIEW_REQ_ID"],
    "tip": os.environ["PT_REVIEW_TIP"],
    "verdict": "APPROVED",
    "summary": "Reviewed in owned workspace.",
    "evidence": ["checked"],
    "findings": [],
}}
Path(os.environ["PT_REVIEW_RESULT_PATH"]).write_text(json.dumps(result), encoding="utf-8")
""",
            )
            (board / "REVIEW_REQUESTS.md").write_text(
                f"# Review requests\n\n## REQ-900 · ws ownership\nBase: {base_id}..{tip_id}\n<!-- END REQ-900 -->\n",
                encoding="utf-8",
            )

            # 1. Default checkout passed as --review-workspace when --repo-dir is a linked workspace -> refused
            code1, events1, _ = run_runner(
                "--once",
                "--board-dir",
                str(board),
                "--repo-dir",
                str(disco),
                "--review-workspace",
                str(default),
                "--worker-cmd",
                sys.executable,
                str(worker),
            )
            self.assertEqual(code1, 2)
            self.assertEqual(events1[-1]["status"], "unowned_review_workspace")
            self.assertTrue((default / "draft.txt").exists())
            self.assertFalse(launches.exists())

            # 2. Unrelated linked workspace passed as --review-workspace -> refused
            code2, events2, _ = run_runner(
                "--once",
                "--board-dir",
                str(board),
                "--repo-dir",
                str(disco),
                "--review-workspace",
                str(other),
                "--worker-cmd",
                sys.executable,
                str(worker),
            )
            self.assertEqual(code2, 2)
            self.assertEqual(events2[-1]["status"], "unowned_review_workspace")
            self.assertTrue((other / "draft.txt").exists())
            self.assertFalse(launches.exists())

            # 3. Fresh runner-owned review workspace is created, registered, and reused cleanly
            owned_ws = root / "owned-review-ws"
            code3, events3, _ = run_runner(
                "--once",
                "--board-dir",
                str(board),
                "--repo-dir",
                str(disco),
                "--review-workspace",
                str(owned_ws),
                "--worker-cmd",
                sys.executable,
                str(worker),
            )
            self.assertEqual(code3, 0)
            self.assertEqual(events3[-1]["status"], "published")
            owner_path = board / "desktop" / "review-workspace-owner.json"
            self.assertTrue(owner_path.is_file())
            owner_data = json.loads(owner_path.read_text(encoding="utf-8"))
            rec = owner_data["workspaces"][str(owned_ws.resolve())]
            self.assertTrue(rec["workspace_name"].startswith("pt-review-"))
            self.assertEqual(rec["repo_store"], str((default / ".jj" / "repo").resolve()))

            # Reuse owned_ws for a second request
            with (board / "REVIEW_REQUESTS.md").open("a", encoding="utf-8") as fh:
                fh.write(
                    f"\n## REQ-901 · ws reuse\nBase: {base_id}..{tip_id}\n<!-- END REQ-901 -->\n"
                )
            code4, events4, _ = run_runner(
                "--once",
                "--board-dir",
                str(board),
                "--repo-dir",
                str(disco),
                "--review-workspace",
                str(owned_ws),
                "--worker-cmd",
                sys.executable,
                str(worker),
            )
            self.assertEqual(code4, 0)
            self.assertEqual(events4[-1]["status"], "published")
            self.assertEqual(len(launches.read_text(encoding="utf-8").splitlines()), 2)

            # 4. Corrupt review-workspace-owner.json fails closed, preserved untouched
            owner_path.write_text("{corrupt", encoding="utf-8")
            with (board / "REVIEW_REQUESTS.md").open("a", encoding="utf-8") as fh:
                fh.write(
                    f"\n## REQ-902 · corrupt owner\nBase: {base_id}..{tip_id}\n<!-- END REQ-902 -->\n"
                )
            code5, events5, _ = run_runner(
                "--once",
                "--board-dir",
                str(board),
                "--repo-dir",
                str(disco),
                "--review-workspace",
                str(owned_ws),
                "--worker-cmd",
                sys.executable,
                str(worker),
            )
            self.assertEqual(code5, 2)
            self.assertEqual(events5[-1]["status"], "corrupt_workspace_owner")
            self.assertEqual(owner_path.read_text(encoding="utf-8"), "{corrupt")
            self.assertEqual(len(launches.read_text(encoding="utf-8").splitlines()), 2)

    def test_16_timeout_kills_term_ignoring_grandchild_process_group(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            board = init_board(root / "board")
            late_file = root / "late-grandchild.txt"
            pgid_file = root / "grandchild.pgid"

            worker = write_worker_script(
                root,
                "grandchild_worker.py",
                f"""
import os, subprocess, sys, time
from pathlib import Path
Path({str(pgid_file)!r}).write_text(str(os.getpgrp()), encoding="utf-8")
subprocess.Popen(
    [
        sys.executable,
        "-c",
        (
            "import signal, time, pathlib; "
            "signal.signal(signal.SIGTERM, signal.SIG_IGN); "
            "time.sleep(0.9); "
            f"pathlib.Path({str(late_file)!r}).write_text('late')"
        ),
    ]
)
time.sleep(5)
""",
            )
            (board / "REVIEW_REQUESTS.md").write_text(
                "# Review requests\n\n## REQ-900 · pgid timeout\nBase: aaa..bbb\n<!-- END REQ-900 -->\n",
                encoding="utf-8",
            )
            code, events, _ = run_runner(
                "--once",
                "--skip-jj-check",
                "--worker-timeout",
                "0.4",
                "--board-dir",
                str(board),
                "--worker-cmd",
                sys.executable,
                str(worker),
            )
            self.assertEqual(code, 0)
            self.assertEqual(events[-1]["status"], "blocked")
            self.assertEqual(events[-1]["reason"], "worker_timeout")

            # Process group must already be gone before review-runner returns
            pgid = int(pgid_file.read_text(encoding="utf-8").strip())
            with self.assertRaises(ProcessLookupError):
                os.killpg(pgid, 0)

            # Wait past the grandchild's sleep duration to confirm zero late writes
            time.sleep(0.8)
            self.assertFalse(late_file.exists())

    def test_17_corrupt_or_schema_invalid_blocked_file_fails_closed(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            board = init_board(root / "board")
            launches = root / "launches.log"
            worker = write_worker_script(
                root,
                "never_run.py",
                f"""
from pathlib import Path
Path({str(launches)!r}).write_text("launched\\n")
""",
            )
            (board / "REVIEW_REQUESTS.md").write_text(
                "# Review requests\n\n## REQ-900 · blocked guard\nBase: aaa..bbb\n<!-- END REQ-900 -->\n",
                encoding="utf-8",
            )
            blocked_path = board / "desktop" / "reviewer-blocked.json"

            # 1. Syntactically corrupt JSON
            blocked_path.write_text("{", encoding="utf-8")
            code1, events1, _ = run_runner(
                "--once",
                "--skip-jj-check",
                "--board-dir",
                str(board),
                "--worker-cmd",
                sys.executable,
                str(worker),
            )
            self.assertEqual(code1, 2)
            self.assertEqual(events1[-1]["status"], "corrupt_blocked")
            self.assertEqual(blocked_path.read_text(encoding="utf-8"), "{")
            self.assertFalse(launches.exists())

            # 2. Valid JSON with invalid schema (missing required reason)
            bad_schema = json.dumps({"blocked": {"REQ-900": {"req_id": "REQ-900"}}})
            blocked_path.write_text(bad_schema, encoding="utf-8")
            code2, events2, _ = run_runner(
                "--once",
                "--skip-jj-check",
                "--board-dir",
                str(board),
                "--worker-cmd",
                sys.executable,
                str(worker),
            )
            self.assertEqual(code2, 2)
            self.assertEqual(events2[-1]["status"], "corrupt_blocked")
            self.assertEqual(blocked_path.read_text(encoding="utf-8"), bad_schema)
            self.assertFalse(launches.exists())

    def test_18_usage_limit_triggers_fallback_provisional_approval_and_tail_stderr(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            board = init_board(root / "board")
            base_id = "a" * 40
            tip_id = "b" * 40

            primary_quota = write_worker_script(
                root,
                "primary_quota.py",
                """
import sys
sys.stderr.write("WARNING: " + ("x" * 400) + "\\n")
sys.stderr.write("ERROR: You've hit your usage limit. Try again at 5:33 PM.\\n")
sys.exit(1)
""",
            )
            primary_other_err = write_worker_script(
                root,
                "primary_other_err.py",
                """
import sys
sys.stderr.write("WARNING: " + ("y" * 400) + "\\n")
sys.stderr.write("REAL_TAIL_ERROR_MARKER_42\\n")
sys.exit(1)
""",
            )
            fallback_ok = write_worker_script(
                root,
                "fallback_ok.py",
                """
import json, os
from pathlib import Path
result = {
    "req_id": os.environ["PT_REVIEW_REQ_ID"],
    "tip": os.environ["PT_REVIEW_TIP"],
    "verdict": "APPROVED",
    "summary": "Fallback review passed.",
    "evidence": ["checked unit tests"],
    "findings": [],
}
Path(os.environ["PT_REVIEW_RESULT_PATH"]).write_text(json.dumps(result), encoding="utf-8")
""",
            )

            # 1. Usage-limit error triggers fallback, marks Provisional: true, records pending-astra-rereview.json
            (board / "REVIEW_REQUESTS.md").write_text(
                f"# Review requests\n\n## REQ-910 · quota fallback\nBase: {base_id}..{tip_id}\n<!-- END REQ-910 -->\n",
                encoding="utf-8",
            )
            code1, events1, stderr1 = run_runner(
                "--once",
                "--skip-jj-check",
                "--board-dir",
                str(board),
                "--worker-cmd",
                sys.executable,
                str(primary_quota),
                "--fallback-worker-cmd",
                sys.executable,
                str(fallback_ok),
            )
            self.assertEqual(code1, 0)
            self.assertEqual(events1[-1]["status"], "published")
            self.assertTrue(events1[-1].get("provisional"))
            self.assertIn("fallback_triggered", stderr1)
            findings_text = (board / "REVIEW_FINDINGS.md").read_text(encoding="utf-8")
            self.assertIn("Provisional: true", findings_text)
            self.assertIn("Reviewer: fallback", findings_text)
            rereview = json.loads(
                (board / "desktop" / "pending-astra-rereview.json").read_text(encoding="utf-8")
            )
            self.assertEqual(len(rereview["pending"]), 1)
            self.assertEqual(rereview["pending"][0]["req_id"], "REQ-910")
            self.assertEqual(rereview["pending"][0]["tip"], tip_id)

            # 2. Non-usage-limit exit 1 does NOT trigger fallback and preserves tail of stderr
            with (board / "REVIEW_REQUESTS.md").open("a", encoding="utf-8") as fh:
                fh.write(
                    f"\n## REQ-911 · other error\nBase: {base_id}..{tip_id}\n<!-- END REQ-911 -->\n"
                )
            code2, events2, _ = run_runner(
                "--once",
                "--skip-jj-check",
                "--board-dir",
                str(board),
                "--worker-cmd",
                sys.executable,
                str(primary_other_err),
                "--fallback-worker-cmd",
                sys.executable,
                str(fallback_ok),
            )
            self.assertEqual(code2, 0)
            self.assertEqual(events2[-1]["status"], "blocked")
            self.assertEqual(events2[-1]["reason"], "worker_nonzero_exit")
            self.assertIn("REAL_TAIL_ERROR_MARKER_42", events2[-1]["detail"])


if __name__ == "__main__":
    unittest.main()
