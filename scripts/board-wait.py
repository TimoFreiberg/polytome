#!/usr/bin/env python3
"""Durable, restart-safe wait/check notifier for the Polytoken GUI review board.

This tool is a durable notifier, NOT an integration authorization.

Reads authoritative markdown files from --board-dir (default:
/Users/timo/src/polytoken-gui/.workspaces/msgboard):
  - REVIEW_REQUESTS.md  (written by builder / Neon)
  - REVIEW_FINDINGS.md  (written by reviewer / Codex)
  - USER_FEEDBACK.md    (written by operator)

Record format (complete records only):
  Request:
    ## REQ-NNN · <topic>
    <non-empty body>
    <!-- END REQ-NNN -->

  Finding:
    ## REQ-NNN · APPROVED
    <non-empty body>
    <!-- END REQ-NNN -->
    (or CHANGES_REQUESTED)

Each role owns its own state file under <board-dir>/desktop/state-<role>.json
(never shared between roles). Acknowledgments require the exact observed SHA-256
hash returned by `wait`, so concurrent appends between `wait` and `ack` are never
swallowed.

Exit codes:
  0  Pending work found (JSON payload on stdout)
  1  Timeout reached with no pending work (JSON payload on stdout)
  2  Missing/invalid board files, duplicate complete IDs, or invalid ack args
  3  Explicit stop file present or deadline reached (JSON payload on stdout)
"""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import re
import sys
import tempfile
import time
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

DEFAULT_BOARD_DIR = Path("/Users/timo/src/polytoken-gui/.workspaces/msgboard")
REQUIRED_FILES = ("REVIEW_REQUESTS.md", "REVIEW_FINDINGS.md", "USER_FEEDBACK.md")

REQ_OPEN_RE = re.compile(r"^##\s+(REQ-\d+)\s+·\s+(.+)$")
FINDING_OPEN_RE = re.compile(
    r"^##\s+(REQ-\d+)\s+·\s+(APPROVED|CHANGES_REQUESTED)$"
)
END_MARKER_RE = re.compile(r"^<!--\s*END\s+(REQ-\d+)\s*-->$")
SHA256_RE = re.compile(r"^[0-9a-f]{64}$")
BLOCKED_KEY_RE = re.compile(r"^[A-Za-z0-9._-]+$")


def sha256_text(text: str) -> str:
    return hashlib.sha256(text.encode("utf-8")).hexdigest()


def parse_complete_records(
    text: str, *, is_finding: bool
) -> tuple[dict[str, dict[str, Any]], list[str]]:
    """Parse complete records delimited by exact header + non-empty body + END marker.

    Incomplete records (missing END marker, mismatched END ID, or empty body) are
    ignored. Duplicate complete REQ-NNN IDs are returned as errors.
    """
    open_re = FINDING_OPEN_RE if is_finding else REQ_OPEN_RE
    records: dict[str, dict[str, Any]] = {}
    errors: list[str] = []

    current: dict[str, Any] | None = None
    for raw_line in text.splitlines():
        line = raw_line.rstrip()

        end_m = END_MARKER_RE.match(line.strip())
        if end_m:
            if current is not None and end_m.group(1) == current["id"]:
                body = "\n".join(current["body_lines"]).strip()
                if body:
                    req_id = current["id"]
                    if req_id in records:
                        errors.append(f"duplicate complete record: {req_id}")
                    else:
                        canonical = f"{current['header']}\n{body}\n<!-- END {req_id} -->"
                        rec: dict[str, Any] = {
                            "id": req_id,
                            "header": current["header"],
                            "body": body,
                            "sha256": sha256_text(canonical),
                        }
                        if is_finding:
                            rec["verdict"] = current["verdict"]
                        records[req_id] = rec
            current = None
            continue

        if line.startswith("## "):
            # Any new level-2 heading terminates an unclosed/incomplete previous block.
            current = None
            m = open_re.match(line)
            if m:
                current = {
                    "id": m.group(1),
                    "header": line.strip(),
                    "body_lines": [],
                }
                if is_finding:
                    current["verdict"] = m.group(2)
            continue

        if current is not None:
            current["body_lines"].append(raw_line)

    return records, errors


def load_state(state_path: Path) -> dict[str, Any]:
    default = {"acked_findings": {}, "acked_blocked": {}, "acked_feedback_sha256": None}
    if not state_path.exists():
        return default
    try:
        data = json.loads(state_path.read_text(encoding="utf-8"))
        if not isinstance(data, dict):
            return default
        if not isinstance(data.get("acked_findings"), dict):
            data["acked_findings"] = {}
        if not isinstance(data.get("acked_blocked"), dict):
            data["acked_blocked"] = {}
        data.setdefault("acked_feedback_sha256", None)
        return data
    except (OSError, json.JSONDecodeError):
        return default


class CorruptBlockedError(ValueError):
    """Raised when desktop/reviewer-blocked.json is unreadable or schema-invalid."""


def load_blocked_strict(path: Path) -> dict[str, dict[str, Any]]:
    if not path.exists():
        return {}
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as exc:
        raise CorruptBlockedError(
            f"desktop/reviewer-blocked.json: corrupt or unreadable JSON: {exc}"
        ) from exc
    if not isinstance(data, dict):
        raise CorruptBlockedError(
            "desktop/reviewer-blocked.json: top-level JSON must be an object"
        )
    if "blocked" not in data:
        raise CorruptBlockedError(
            "desktop/reviewer-blocked.json: missing required 'blocked' object"
        )
    blocked = data["blocked"]
    if not isinstance(blocked, dict):
        raise CorruptBlockedError(
            "desktop/reviewer-blocked.json: 'blocked' field must be an object"
        )
    for key, entry in blocked.items():
        if not isinstance(key, str) or not key.strip() or not isinstance(entry, dict):
            raise CorruptBlockedError(
                f"desktop/reviewer-blocked.json: invalid blocked entry for key {key!r}"
            )
        req_id = entry.get("req_id")
        reason = entry.get("reason")
        if not isinstance(req_id, str) or not req_id.strip():
            raise CorruptBlockedError(
                f"desktop/reviewer-blocked.json: entry {key!r} missing non-empty string 'req_id'"
            )
        if not isinstance(reason, str) or not reason.strip():
            raise CorruptBlockedError(
                f"desktop/reviewer-blocked.json: entry {key!r} missing non-empty string 'reason'"
            )
    return blocked


def load_blocked_entries(
    board_dir: Path,
) -> tuple[dict[str, dict[str, Any]], list[str]]:
    blocked_path = board_dir / "desktop" / "reviewer-blocked.json"
    try:
        return load_blocked_strict(blocked_path), []
    except CorruptBlockedError as exc:
        return {}, [str(exc)]


def save_state(state_path: Path, state: dict[str, Any]) -> None:
    state_path.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp_name = tempfile.mkstemp(
        prefix=state_path.name + ".", suffix=".tmp", dir=str(state_path.parent)
    )
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as fh:
            json.dump(state, fh, indent=2, sort_keys=True)
            fh.write("\n")
        os.replace(tmp_name, state_path)
    except BaseException:
        try:
            os.unlink(tmp_name)
        except OSError:
            pass
        raise


def check_stop(stop_file: Path, deadline_ts: float | None) -> tuple[str, str] | None:
    if stop_file.exists():
        reason = stop_file.read_text(encoding="utf-8", errors="replace").strip()
        return ("stopped", reason or f"stop file present: {stop_file}")
    if deadline_ts is not None and time.time() >= deadline_ts:
        return ("deadline", "deadline reached")
    return None


def check_missing_files(board_dir: Path) -> list[str]:
    if not board_dir.is_dir():
        return [str(board_dir)]
    return [name for name in REQUIRED_FILES if not (board_dir / name).is_file()]


def feedback_has_entries(text: str) -> bool:
    for line in text.splitlines():
        s = line.strip()
        if s and not s.startswith("#"):
            return True
    return False


def scan_board(board_dir: Path, role: str, state_path: Path) -> dict[str, Any]:
    req_text = (board_dir / "REVIEW_REQUESTS.md").read_text(encoding="utf-8")
    find_text = (board_dir / "REVIEW_FINDINGS.md").read_text(encoding="utf-8")
    fb_text = (board_dir / "USER_FEEDBACK.md").read_text(encoding="utf-8")

    requests, req_errors = parse_complete_records(req_text, is_finding=False)
    findings, find_errors = parse_complete_records(find_text, is_finding=True)
    errors = [f"REVIEW_REQUESTS.md: {e}" for e in req_errors] + [
        f"REVIEW_FINDINGS.md: {e}" for e in find_errors
    ]

    blocked_entries: dict[str, dict[str, Any]] = {}
    if role == "builder":
        blocked_entries, blocked_errors = load_blocked_entries(board_dir)
        errors.extend(blocked_errors)

    if errors:
        return {
            "invalid": True,
            "errors": errors,
            "role": role,
            "board_dir": str(board_dir),
        }

    state = load_state(state_path)
    acked_findings: dict[str, str] = state.get("acked_findings", {})
    acked_blocked: dict[str, str] = state.get("acked_blocked", {})

    fb_sha = sha256_text(fb_text)
    fb_changed = feedback_has_entries(fb_text) and (
        state.get("acked_feedback_sha256") != fb_sha
    )

    pending_requests: list[dict[str, str]] = []
    new_findings: list[dict[str, str]] = []
    new_blocked: list[dict[str, str]] = []

    if role == "reviewer":
        for req_id, req in requests.items():
            if req_id not in findings:
                pending_requests.append(
                    {"id": req_id, "header": req["header"], "sha256": req["sha256"]}
                )
    elif role == "builder":
        for req_id, finding in findings.items():
            if acked_findings.get(req_id) != finding["sha256"]:
                new_findings.append(
                    {
                        "id": req_id,
                        "verdict": finding["verdict"],
                        "header": finding["header"],
                        "sha256": finding["sha256"],
                    }
                )
        for key, entry in sorted(blocked_entries.items()):
            canonical = json.dumps(entry, sort_keys=True, separators=(",", ":"))
            entry_sha = sha256_text(canonical)
            if acked_blocked.get(key) != entry_sha:
                new_blocked.append(
                    {
                        "key": key,
                        "req_id": str(entry.get("req_id") or key),
                        "reason": str(entry.get("reason") or "unknown"),
                        "detail": str(entry.get("detail") or ""),
                        "sha256": entry_sha,
                        "recovery": str(
                            entry.get("recovery")
                            or "Inspect desktop/reviewer-blocked.json, resolve the failure or resubmit under a new REQ ID, then acknowledge."
                        ),
                    }
                )

    has_work = bool(pending_requests or new_findings or new_blocked or fb_changed)
    return {
        "invalid": False,
        "has_work": has_work,
        "role": role,
        "board_dir": str(board_dir),
        "state_file": str(state_path),
        "pending_requests": pending_requests,
        "new_findings": new_findings,
        "new_blocked": new_blocked,
        "feedback_changed": fb_changed,
        "feedback_sha256": fb_sha,
    }


def parse_deadline(value: str | None) -> float | None:
    if not value:
        return None
    dt = datetime.fromisoformat(value.replace("Z", "+00:00"))
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=timezone.utc)
    return dt.timestamp()


def emit(payload: dict[str, Any], stream=None) -> None:
    out = stream or sys.stdout
    out.write(json.dumps(payload, sort_keys=True) + "\n")
    out.flush()


def cmd_wait(args: argparse.Namespace) -> int:
    board_dir = Path(args.board_dir)
    state_path = (
        Path(args.state_file)
        if args.state_file
        else board_dir / "desktop" / f"state-{args.role}.json"
    )
    stop_file = (
        Path(args.stop_file) if args.stop_file else board_dir / "desktop" / "STOP"
    )
    deadline_ts = parse_deadline(args.deadline)

    if args.until_deadline:
        effective_timeout: float | None = None
    elif args.timeout is None:
        effective_timeout = None if deadline_ts is not None else 300.0
    elif args.timeout < 0:
        effective_timeout = None
    else:
        effective_timeout = args.timeout

    start = time.monotonic()
    last_heartbeat = start

    while True:
        stop_info = check_stop(stop_file, deadline_ts)
        if stop_info is not None:
            status, reason = stop_info
            emit(
                {
                    "status": status,
                    "reason": reason,
                    "role": args.role,
                    "board_dir": str(board_dir),
                    "elapsed_s": round(time.monotonic() - start, 2),
                }
            )
            return 3

        missing = check_missing_files(board_dir)
        if missing:
            emit(
                {
                    "status": "missing_board",
                    "missing": missing,
                    "role": args.role,
                    "board_dir": str(board_dir),
                    "elapsed_s": round(time.monotonic() - start, 2),
                }
            )
            return 2

        scan = scan_board(board_dir, args.role, state_path)
        if scan.get("invalid"):
            emit(
                {
                    "status": "invalid_board",
                    "errors": scan["errors"],
                    "role": args.role,
                    "board_dir": str(board_dir),
                    "elapsed_s": round(time.monotonic() - start, 2),
                }
            )
            return 2

        if scan["has_work"]:
            out = {k: v for k, v in scan.items() if k != "invalid"}
            emit(
                {
                    "status": "work",
                    "elapsed_s": round(time.monotonic() - start, 2),
                    **out,
                }
            )
            return 0

        now = time.monotonic()
        elapsed = now - start
        if effective_timeout is not None and elapsed >= effective_timeout:
            out = {k: v for k, v in scan.items() if k != "invalid"}
            emit(
                {
                    "status": "timeout",
                    "elapsed_s": round(elapsed, 2),
                    **out,
                }
            )
            return 1

        if args.heartbeat > 0 and (now - last_heartbeat) >= args.heartbeat:
            if effective_timeout is not None:
                remaining_s: float | None = round(max(0.0, effective_timeout - elapsed), 2)
            elif deadline_ts is not None:
                remaining_s = round(max(0.0, deadline_ts - time.time()), 2)
            else:
                remaining_s = None
            emit(
                {
                    "status": "heartbeat",
                    "role": args.role,
                    "board_dir": str(board_dir),
                    "elapsed_s": round(elapsed, 2),
                    "remaining_s": remaining_s,
                },
                stream=sys.stderr,
            )
            last_heartbeat = now

        sleep_for = args.interval
        if effective_timeout is not None:
            sleep_for = min(sleep_for, max(0.05, effective_timeout - elapsed))
        if deadline_ts is not None:
            sleep_for = min(sleep_for, max(0.05, deadline_ts - time.time()))
        time.sleep(sleep_for)


def parse_req_sha(spec: str) -> tuple[str, str] | None:
    if "=" not in spec:
        return None
    req_id, sha = spec.split("=", 1)
    if not re.match(r"^REQ-\d+$", req_id):
        return None
    if not SHA256_RE.match(sha):
        return None
    return req_id, sha


def parse_blocked_sha(spec: str) -> tuple[str, str] | None:
    if "=" not in spec:
        return None
    key, sha = spec.split("=", 1)
    if not BLOCKED_KEY_RE.match(key):
        return None
    if not SHA256_RE.match(sha):
        return None
    return key, sha


def cmd_ack(args: argparse.Namespace) -> int:
    board_dir = Path(args.board_dir)
    missing = check_missing_files(board_dir)
    if missing:
        emit(
            {
                "status": "missing_board",
                "missing": missing,
                "role": args.role,
                "board_dir": str(board_dir),
            }
        )
        return 2

    if not args.req and not args.blocked and not args.feedback_sha:
        emit(
            {
                "status": "error",
                "reason": "provide at least one --req REQ-NNN=<sha256>, --blocked <key>=<sha256>, or --feedback-sha <sha256>",
                "role": args.role,
            }
        )
        return 2

    parsed_reqs: list[tuple[str, str]] = []
    for spec in args.req:
        parsed = parse_req_sha(spec)
        if parsed is None:
            emit(
                {
                    "status": "error",
                    "reason": f"invalid --req spec (expected REQ-NNN=<64-hex-sha256>): {spec}",
                    "role": args.role,
                }
            )
            return 2
        parsed_reqs.append(parsed)

    parsed_blocked: list[tuple[str, str]] = []
    for spec in args.blocked:
        parsed = parse_blocked_sha(spec)
        if parsed is None:
            emit(
                {
                    "status": "error",
                    "reason": f"invalid --blocked spec (expected <key>=<64-hex-sha256>): {spec}",
                    "role": args.role,
                }
            )
            return 2
        parsed_blocked.append(parsed)

    if args.feedback_sha is not None and not SHA256_RE.match(args.feedback_sha):
        emit(
            {
                "status": "error",
                "reason": f"invalid --feedback-sha (expected 64-hex sha256): {args.feedback_sha}",
                "role": args.role,
            }
        )
        return 2

    state_path = (
        Path(args.state_file)
        if args.state_file
        else board_dir / "desktop" / f"state-{args.role}.json"
    )
    state = load_state(state_path)

    # Save ONLY the observed hashes passed by the caller so concurrent appends
    # after `wait` are never silently swallowed.
    acked_reqs: dict[str, str] = {}
    for req_id, sha in parsed_reqs:
        state["acked_findings"][req_id] = sha
        acked_reqs[req_id] = sha

    acked_blocked: dict[str, str] = {}
    for key, sha in parsed_blocked:
        state["acked_blocked"][key] = sha
        acked_blocked[key] = sha

    if args.feedback_sha is not None:
        state["acked_feedback_sha256"] = args.feedback_sha

    save_state(state_path, state)
    emit(
        {
            "status": "acked",
            "role": args.role,
            "state_file": str(state_path),
            "acked_reqs": acked_reqs,
            "acked_blocked": acked_blocked,
            "acked_feedback_sha256": args.feedback_sha,
        }
    )
    return 0


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        description="Durable wait/check notifier for Polytoken GUI review board."
    )
    sub = parser.add_subparsers(dest="command", required=True)

    common = argparse.ArgumentParser(add_help=False)
    common.add_argument(
        "--role",
        choices=("builder", "reviewer"),
        required=True,
        help="builder (Neon) watches findings/feedback; reviewer (Codex) watches requests/feedback.",
    )
    common.add_argument(
        "--board-dir",
        default=str(DEFAULT_BOARD_DIR),
        help="Path to msgboard directory.",
    )
    common.add_argument(
        "--state-file",
        default=None,
        help="Role-owned state JSON path (default: <board-dir>/desktop/state-<role>.json).",
    )

    p_wait = sub.add_parser(
        "wait", parents=[common], help="Scan immediately, then wait up to --timeout or --deadline."
    )
    p_wait.add_argument(
        "--timeout",
        type=float,
        default=None,
        help="Max wait seconds (0 = one-shot check; <0 = unbounded; default 300 unless --deadline/--until-deadline is set).",
    )
    p_wait.add_argument(
        "--until-deadline",
        action="store_true",
        default=False,
        help="Wait without an idle timeout until work, error, STOP file, or --deadline.",
    )
    p_wait.add_argument("--interval", type=float, default=2.0, help="Poll interval in seconds.")
    p_wait.add_argument(
        "--heartbeat", type=float, default=60.0, help="Heartbeat interval on stderr (0 = off)."
    )
    p_wait.add_argument(
        "--stop-file", default=None, help="Path to stop sentinel (default: <board-dir>/desktop/STOP)."
    )
    p_wait.add_argument(
        "--deadline", default=None, help="ISO-8601 UTC/offset stop time (e.g. 2026-12-19T07:00:00Z)."
    )
    p_wait.set_defaults(func=cmd_wait)

    p_ack = sub.add_parser(
        "ack",
        parents=[common],
        help="Record observed finding/feedback SHA-256 hashes in role state.",
    )
    p_ack.add_argument(
        "--req",
        action="append",
        default=[],
        help="Observed finding to acknowledge as REQ-NNN=<64-hex-sha256> (repeatable).",
    )
    p_ack.add_argument(
        "--blocked",
        action="append",
        default=[],
        help="Observed blocked review entry to acknowledge as <key>=<64-hex-sha256> (repeatable).",
    )
    p_ack.add_argument(
        "--feedback-sha",
        default=None,
        help="Observed USER_FEEDBACK.md SHA-256 hash from `wait`.",
    )
    p_ack.set_defaults(func=cmd_ack)

    return parser


def main(argv: list[str] | None = None) -> int:
    parser = build_parser()
    args = parser.parse_args(argv)
    return args.func(args)


if __name__ == "__main__":
    raise SystemExit(main())
