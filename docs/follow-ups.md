# Polytome follow-ups

Updated 20 December 2026 after the [UX polish pass](feature-requests.md) and review of `07f05a29..62914151`. See [UX](ux.md) for product decisions. Section numbers match the original review.

## Implementation status

| Section | Status | What changed |
| --- | --- | --- |
| §1.1 | Blocked upstream | Inline Background needs a daemon operation that checks the invocation ID. |
| §1.2 | Done | `/clear` and `/feedback` use the shared modal with session and draft checks. `/gui-feedback` stays separate. |
| §1.3 | Done | The file picker supports Include ignored files and Shift+Tab. Search defaults to excluding ignored files. Likely secret references trigger a brief warning. |
| §2 | Done | Fixed image validation, caching and modal focus, tooltip lifecycle, sidebar layout and keyboard handling, search seeding, overview paths, terminal EOF, completion races, effort positioning and hotkey migration. |
| §3 | Done | The pinned Apple Silicon [Nix shell](workflow.md) supplies Node, pnpm and Python. Rust and system utilities stay on the host. |
| §4 | Implemented | Local macOS launch resolves missing config exports at spawn for new, continue and export-session. Fake-shell fixtures cover all three paths. Finder smoke check remains below. |
| §5A | Done | Settings and `/daemon-reload` share session status. Queued requests wait for completion. Failures, deferred work and unexpected fields remain inspectable. |
| §5B | Done | Watches local and per-host SSH Polytoken configs (via `pt-ssh-helper`) and automatically reloads idle Polytome-managed daemons; externally managed daemons stay on manual reload. |
| §5C | Deferred | Live credential rotation requires separate verification. |

## 1. TUI parity

### Background a running shell

- In `Transcript.tsx`, render the action only for a uniquely identified live foreground `shell_exec` in the active session. Exclude history, subagents, completed and already promoted jobs. Recheck identity on activation and disable while pending.
- `BackgroundCurrentTool` in `pt-core` sends only the session's current-tool operation. A UI check cannot close the race. For exact targeting, first add upstream conditional promotion, then carry the expected ID through client, core, bridge, transport and simulator. Keep slash command semantics intact.
- Use daemon events for row state. Surface the returned job handle when available and show an actionable failure. Simulate double click, completion and replacement between click and receipt. Exact targeting must leave the successor untouched.

## 4. macOS app environment

**Attended check outstanding.** Launch from Finder in a disposable macOS account or VM with fixture config and fake credentials. Verify isolation inside the app before creating or resuming a session. Check that the local child receives missing exports and preserves inherited values without exposing either in the UI or logs.

## 5. Live config and credential reload

Manual reload uses the daemon’s existing environment. Automatic reload (`§5B`) is implemented for both local and SSH Polytome-started/resumed daemons via per-host config watching (`pt-host` locally and `pt-ssh-helper` on SSH hosts, including reconnect fingerprinting). Externally managed daemons stay on manual reload.

### C. Deferred — live credential rotation

Keep manual config reload accessible through `/daemon-reload` and Settings. Defer live rotation and restart orchestration. A shell-only change produces no config event. Reserve “Refresh credentials” for a mechanism that can verify adoption. Prefer an upstream operation that resolves credentials inside the daemon and reports success without returning secrets. If restart is chosen, first design ownership and other-client checks, explicit confirmation of lost shell state, idle revalidation, safe resume and recovery after failed startup. Define how a fresh value overrides a stale inherited one for this action. Until then explain the limitation and keep existing sessions running.

## Intermittent test to investigate

On 20 December, `dual_stream_subscription_groups_activity_and_collapses_only_on_turn_outcome` timed out with two copies of “Working on it.” in `pre_answer_prose`. The workspace rerun passed that test. Exercise both arrival orders of assistant history and live text around a tool call. Preserve legitimate repeated prose across separate messages.

## Completion checks

Use temporary HOME, XDG and config state for every test. Run focused Rust tests for touched crates, `pnpm --dir ui check` and affected Playwright specs with isolated fixtures on WebKit and Chrome. Use the current Polytoken contract (v0.10.4+). Keep all filesystem, process, PTY and credential operations in Rust.
