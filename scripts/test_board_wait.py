#!/usr/bin/env python3
"""Unit and isolated round-trip tests for scripts/board-wait.py."""

from __future__ import annotations

import json
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from datetime import datetime, timedelta, timezone
from pathlib import Path

SCRIPT = Path(__file__).resolve().parent / "board-wait.py"


def run_cli(*args: str) -> tuple[int, dict, str]:
    proc = subprocess.run(
        [sys.executable, str(SCRIPT), *args],
        capture_output=True,
        text=True,
        check=False,
    )
    payload = json.loads(proc.stdout.strip()) if proc.stdout.strip() else {}
    return proc.returncode, payload, proc.stderr


def init_board(root: Path) -> Path:
    (root / "REVIEW_REQUESTS.md").write_text("# Review requests\n", encoding="utf-8")
    (root / "REVIEW_FINDINGS.md").write_text("# Review findings\n", encoding="utf-8")
    (root / "USER_FEEDBACK.md").write_text("# GUI feedback\n", encoding="utf-8")
    (root / "desktop").mkdir(exist_ok=True)
    return root


class BoardWaitTests(unittest.TestCase):
    def test_missing_board_files(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            code, out, _ = run_cli(
                "wait", "--role", "reviewer", "--board-dir", tmp, "--timeout", "0"
            )
            self.assertEqual(code, 2)
            self.assertEqual(out["status"], "missing_board")
            self.assertEqual(
                sorted(out["missing"]),
                ["REVIEW_FINDINGS.md", "REVIEW_REQUESTS.md", "USER_FEEDBACK.md"],
            )

    def test_incomplete_records_ignored_until_end_marker(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            board = init_board(Path(tmp))

            # Request without END marker is ignored
            (board / "REVIEW_REQUESTS.md").write_text(
                "# Review requests\n\n## REQ-900 · draft\nBody without end marker\n",
                encoding="utf-8",
            )
            code, _, _ = run_cli(
                "wait", "--role", "reviewer", "--board-dir", str(board), "--timeout", "0"
            )
            self.assertEqual(code, 1)

            # Complete request appears for reviewer
            (board / "REVIEW_REQUESTS.md").write_text(
                "# Review requests\n\n## REQ-900 · draft\nBase: aaa..bbb\n<!-- END REQ-900 -->\n",
                encoding="utf-8",
            )
            code, out, _ = run_cli(
                "wait", "--role", "reviewer", "--board-dir", str(board), "--timeout", "0"
            )
            self.assertEqual(code, 0)
            self.assertEqual([r["id"] for r in out["pending_requests"]], ["REQ-900"])

            # Header-only finding "## REQ-900 · APPROVED" (no body / no END marker)
            # MUST NOT count as approval or hide REQ-900 from reviewer!
            (board / "REVIEW_FINDINGS.md").write_text(
                "# Review findings\n\n## REQ-900 · APPROVED\n",
                encoding="utf-8",
            )
            code, out, _ = run_cli(
                "wait", "--role", "reviewer", "--board-dir", str(board), "--timeout", "0"
            )
            self.assertEqual(code, 0)
            self.assertEqual([r["id"] for r in out["pending_requests"]], ["REQ-900"])

            code, _, _ = run_cli(
                "wait", "--role", "builder", "--board-dir", str(board), "--timeout", "0"
            )
            self.assertEqual(code, 1)

            # Finding with END marker but empty body is also ignored
            (board / "REVIEW_FINDINGS.md").write_text(
                "# Review findings\n\n## REQ-900 · APPROVED\n<!-- END REQ-900 -->\n",
                encoding="utf-8",
            )
            code, out, _ = run_cli(
                "wait", "--role", "reviewer", "--board-dir", str(board), "--timeout", "0"
            )
            self.assertEqual(code, 0)

            # Finding header with trailing suffix (e.g. "APPROVED pending fixes")
            # MUST be rejected so ambiguous headers cannot hide pending requests
            (board / "REVIEW_FINDINGS.md").write_text(
                "# Review findings\n\n## REQ-900 · APPROVED pending fixes\nNotes.\n<!-- END REQ-900 -->\n",
                encoding="utf-8",
            )
            code, out, _ = run_cli(
                "wait", "--role", "reviewer", "--board-dir", str(board), "--timeout", "0"
            )
            self.assertEqual(code, 0)
            self.assertEqual([r["id"] for r in out["pending_requests"]], ["REQ-900"])
            code, _, _ = run_cli(
                "wait", "--role", "builder", "--board-dir", str(board), "--timeout", "0"
            )
            self.assertEqual(code, 1)

    def test_duplicate_complete_ids_rejected(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            board = init_board(Path(tmp))
            (board / "REVIEW_REQUESTS.md").write_text(
                "# Review requests\n\n"
                "## REQ-900 · first\nBody 1\n<!-- END REQ-900 -->\n\n"
                "## REQ-900 · duplicate\nBody 2\n<!-- END REQ-900 -->\n",
                encoding="utf-8",
            )
            code, out, _ = run_cli(
                "wait", "--role", "reviewer", "--board-dir", str(board), "--timeout", "0"
            )
            self.assertEqual(code, 2)
            self.assertEqual(out["status"], "invalid_board")
            self.assertTrue(any("REQ-900" in e for e in out["errors"]))

    def test_round_trip_and_restart_dedup_with_observed_hash(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            board = init_board(Path(tmp))

            (board / "REVIEW_REQUESTS.md").write_text(
                "# Review requests\n\n## REQ-900 · isolated test\nBase: aaa..bbb\n<!-- END REQ-900 -->\n",
                encoding="utf-8",
            )
            code, out, _ = run_cli(
                "wait", "--role", "reviewer", "--board-dir", str(board), "--timeout", "0"
            )
            self.assertEqual(code, 0)
            self.assertEqual([r["id"] for r in out["pending_requests"]], ["REQ-900"])

            # Complete CHANGES_REQUESTED finding wakes builder, clears reviewer
            (board / "REVIEW_FINDINGS.md").write_text(
                "# Review findings\n\n## REQ-900 · CHANGES_REQUESTED\nFix edge case.\n<!-- END REQ-900 -->\n",
                encoding="utf-8",
            )
            code, _, _ = run_cli(
                "wait", "--role", "reviewer", "--board-dir", str(board), "--timeout", "0"
            )
            self.assertEqual(code, 1)

            code, out, _ = run_cli(
                "wait", "--role", "builder", "--board-dir", str(board), "--timeout", "0"
            )
            self.assertEqual(code, 0)
            finding = out["new_findings"][0]
            self.assertEqual(finding["id"], "REQ-900")
            self.assertEqual(finding["verdict"], "CHANGES_REQUESTED")
            observed_sha = finding["sha256"]

            # Builder acks exact observed hash -> simulated restart skips it
            code, _, _ = run_cli(
                "ack",
                "--role",
                "builder",
                "--board-dir",
                str(board),
                "--req",
                f"REQ-900={observed_sha}",
            )
            self.assertEqual(code, 0)
            code, _, _ = run_cli(
                "wait", "--role", "builder", "--board-dir", str(board), "--timeout", "0"
            )
            self.assertEqual(code, 1)

            # Follow-up REQ-901 -> APPROVED -> builder sees REQ-901
            with (board / "REVIEW_REQUESTS.md").open("a", encoding="utf-8") as fh:
                fh.write("\n## REQ-901 · fix\nBase: bbb..ccc\n<!-- END REQ-901 -->\n")
            code, out, _ = run_cli(
                "wait", "--role", "reviewer", "--board-dir", str(board), "--timeout", "0"
            )
            self.assertEqual(code, 0)
            self.assertEqual([r["id"] for r in out["pending_requests"]], ["REQ-901"])

            with (board / "REVIEW_FINDINGS.md").open("a", encoding="utf-8") as fh:
                fh.write("\n## REQ-901 · APPROVED\nLooks good.\n<!-- END REQ-901 -->\n")
            code, out, _ = run_cli(
                "wait", "--role", "builder", "--board-dir", str(board), "--timeout", "0"
            )
            self.assertEqual(code, 0)
            self.assertEqual([f["id"] for f in out["new_findings"]], ["REQ-901"])
            self.assertEqual(out["new_findings"][0]["verdict"], "APPROVED")

    def test_concurrent_feedback_append_not_lost_on_ack(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            board = init_board(Path(tmp))
            fb = board / "USER_FEEDBACK.md"

            # Wait observes feedback A
            fb.write_text("# GUI feedback\n\nFeedback A.\n", encoding="utf-8")
            code, out, _ = run_cli(
                "wait", "--role", "builder", "--board-dir", str(board), "--timeout", "0"
            )
            self.assertEqual(code, 0)
            self.assertTrue(out["feedback_changed"])
            sha_a = out["feedback_sha256"]

            # User appends feedback B BEFORE builder acks A
            with fb.open("a", encoding="utf-8") as fh:
                fh.write("Feedback B.\n")

            # Builder acks ONLY observed sha_a
            code, _, _ = run_cli(
                "ack", "--role", "builder", "--board-dir", str(board), "--feedback-sha", sha_a
            )
            self.assertEqual(code, 0)

            # Next wait MUST still report feedback_changed because B is unacked!
            code, out, _ = run_cli(
                "wait", "--role", "builder", "--board-dir", str(board), "--timeout", "0"
            )
            self.assertEqual(code, 0)
            self.assertTrue(out["feedback_changed"])
            sha_ab = out["feedback_sha256"]
            self.assertNotEqual(sha_a, sha_ab)

            # Acking sha_ab clears it
            code, _, _ = run_cli(
                "ack", "--role", "builder", "--board-dir", str(board), "--feedback-sha", sha_ab
            )
            self.assertEqual(code, 0)
            code, out, _ = run_cli(
                "wait", "--role", "builder", "--board-dir", str(board), "--timeout", "0"
            )
            self.assertEqual(code, 1)
            self.assertFalse(out["feedback_changed"])

    def test_bounded_wait_wakes_on_append_and_heartbeats(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            board = init_board(Path(tmp))

            def writer() -> None:
                time.sleep(0.35)
                with (board / "REVIEW_REQUESTS.md").open("a", encoding="utf-8") as fh:
                    fh.write("\n## REQ-902 · async wake\nBody line\n<!-- END REQ-902 -->\n")

            t = threading.Thread(target=writer)
            t.start()
            code, out, stderr = run_cli(
                "wait",
                "--role",
                "reviewer",
                "--board-dir",
                str(board),
                "--timeout",
                "3",
                "--interval",
                "0.05",
                "--heartbeat",
                "0.15",
            )
            t.join()
            self.assertEqual(code, 0)
            self.assertEqual([r["id"] for r in out["pending_requests"]], ["REQ-902"])
            self.assertIn('"status": "heartbeat"', stderr)

    def test_stop_file_and_deadline(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            board = init_board(Path(tmp))
            (board / "desktop" / "STOP").write_text("Operator requested stop\n", encoding="utf-8")
            code, out, _ = run_cli(
                "wait", "--role", "builder", "--board-dir", str(board), "--timeout", "2"
            )
            self.assertEqual(code, 3)
            self.assertEqual(out["status"], "stopped")
            self.assertIn("Operator requested stop", out["reason"])

            (board / "desktop" / "STOP").unlink()
            past = (datetime.now(timezone.utc) - timedelta(seconds=5)).isoformat()
            code, out, _ = run_cli(
                "wait",
                "--role",
                "builder",
                "--board-dir",
                str(board),
                "--timeout",
                "2",
                "--deadline",
                past,
            )
            self.assertEqual(code, 3)
            self.assertEqual(out["status"], "deadline")

    def test_until_deadline_and_unbounded_wait(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            board = init_board(Path(tmp))

            # --until-deadline with short future deadline exits 3 (deadline), never 1
            soon = (datetime.now(timezone.utc) + timedelta(seconds=0.3)).isoformat()
            code, out, _ = run_cli(
                "wait",
                "--role",
                "reviewer",
                "--board-dir",
                str(board),
                "--until-deadline",
                "--deadline",
                soon,
                "--interval",
                "0.05",
                "--heartbeat",
                "0",
            )
            self.assertEqual(code, 3)
            self.assertEqual(out["status"], "deadline")

            # --until-deadline wakes immediately with exit 0 when work arrives before deadline
            later = (datetime.now(timezone.utc) + timedelta(seconds=5)).isoformat()

            def writer() -> None:
                time.sleep(0.2)
                with (board / "REVIEW_REQUESTS.md").open("a", encoding="utf-8") as fh:
                    fh.write("\n## REQ-903 · deadline wake\nBase: aaa..bbb\n<!-- END REQ-903 -->\n")

            t = threading.Thread(target=writer)
            t.start()
            code, out, _ = run_cli(
                "wait",
                "--role",
                "reviewer",
                "--board-dir",
                str(board),
                "--until-deadline",
                "--deadline",
                later,
                "--interval",
                "0.05",
                "--heartbeat",
                "0",
            )
            t.join()
            self.assertEqual(code, 0)
            self.assertEqual([r["id"] for r in out["pending_requests"]], ["REQ-903"])

            # --timeout -1 with future deadline also waits until deadline (exit 3)
            (board / "REVIEW_FINDINGS.md").write_text(
                "# Review findings\n\n## REQ-903 · APPROVED\nDone.\n<!-- END REQ-903 -->\n",
                encoding="utf-8",
            )
            soon2 = (datetime.now(timezone.utc) + timedelta(seconds=0.25)).isoformat()
            code, out, _ = run_cli(
                "wait",
                "--role",
                "reviewer",
                "--board-dir",
                str(board),
                "--timeout",
                "-1",
                "--deadline",
                soon2,
                "--interval",
                "0.05",
                "--heartbeat",
                "0",
            )
            self.assertEqual(code, 3)
            self.assertEqual(out["status"], "deadline")

    def test_blocked_review_wakes_builder_and_supports_hash_ack(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            board = init_board(Path(tmp))
            blocked_path = board / "desktop" / "reviewer-blocked.json"
            blocked_path.write_text(
                json.dumps(
                    {
                        "blocked": {
                            "REQ-900": {
                                "req_id": "REQ-900",
                                "req_sha256": "a" * 64,
                                "reason": "worker_nonzero_exit",
                                "detail": "worker exited with code 1",
                                "recovery": "Inspect logs and resubmit.",
                                "recorded_at": "2026-12-18T00:00:00Z",
                            }
                        }
                    }
                ),
                encoding="utf-8",
            )

            # Builder wakes immediately on unacked blocked review
            code, out, _ = run_cli(
                "wait", "--role", "builder", "--board-dir", str(board), "--timeout", "0"
            )
            self.assertEqual(code, 0)
            self.assertEqual(out["status"], "work")
            self.assertEqual(len(out["new_blocked"]), 1)
            blk = out["new_blocked"][0]
            self.assertEqual(blk["key"], "REQ-900")
            self.assertEqual(blk["req_id"], "REQ-900")
            self.assertEqual(blk["reason"], "worker_nonzero_exit")
            self.assertEqual(blk["recovery"], "Inspect logs and resubmit.")
            sha1 = blk["sha256"]

            # Reviewer role is unaffected by reviewer-blocked.json
            code_r, _, _ = run_cli(
                "wait", "--role", "reviewer", "--board-dir", str(board), "--timeout", "0"
            )
            self.assertEqual(code_r, 1)

            # Builder acks observed blocked hash -> next wait is idle (timeout)
            code_ack, ack_out, _ = run_cli(
                "ack",
                "--role",
                "builder",
                "--board-dir",
                str(board),
                "--blocked",
                f"REQ-900={sha1}",
            )
            self.assertEqual(code_ack, 0)
            self.assertEqual(ack_out["acked_blocked"]["REQ-900"], sha1)

            code2, out2, _ = run_cli(
                "wait", "--role", "builder", "--board-dir", str(board), "--timeout", "0"
            )
            self.assertEqual(code2, 1)
            self.assertEqual(out2["new_blocked"], [])

            # Concurrent update to blocked entry changes sha -> wakes builder again
            blocked_path.write_text(
                json.dumps(
                    {
                        "blocked": {
                            "REQ-900": {
                                "req_id": "REQ-900",
                                "req_sha256": "b" * 64,
                                "reason": "dirty_review_workspace",
                                "detail": "workspace modified",
                                "recovery": "Fix worker.",
                                "recorded_at": "2026-12-18T00:05:00Z",
                            }
                        }
                    }
                ),
                encoding="utf-8",
            )
            code3, out3, _ = run_cli(
                "wait", "--role", "builder", "--board-dir", str(board), "--timeout", "0"
            )
            self.assertEqual(code3, 0)
            self.assertEqual(out3["new_blocked"][0]["reason"], "dirty_review_workspace")
            self.assertNotEqual(out3["new_blocked"][0]["sha256"], sha1)

            # Corrupt reviewer-blocked.json surfaces invalid_board (exit 2)
            blocked_path.write_text("{corrupt", encoding="utf-8")
            code4, out4, _ = run_cli(
                "wait", "--role", "builder", "--board-dir", str(board), "--timeout", "0"
            )
            self.assertEqual(code4, 2)
            self.assertEqual(out4["status"], "invalid_board")
            self.assertTrue(any("reviewer-blocked.json" in e for e in out4["errors"]))
            self.assertEqual(blocked_path.read_text(encoding="utf-8"), "{corrupt")

            # Schema-invalid reviewer-blocked.json (missing req_id/reason) also fails closed
            bad_schema = json.dumps({"blocked": {"REQ-900": {"req_id": "REQ-900"}}})
            blocked_path.write_text(bad_schema, encoding="utf-8")
            code5, out5, _ = run_cli(
                "wait", "--role", "builder", "--board-dir", str(board), "--timeout", "0"
            )
            self.assertEqual(code5, 2)
            self.assertEqual(out5["status"], "invalid_board")
            self.assertTrue(any("reviewer-blocked.json" in e for e in out5["errors"]))
            self.assertEqual(blocked_path.read_text(encoding="utf-8"), bad_schema)


if __name__ == "__main__":
    unittest.main()
