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
| §5B | Planned | Watch config saves and schedule automatic reloads for eligible daemons. |
| §5C | Deferred | Live credential rotation requires separate verification. |

## 1. TUI parity

### Background a running shell

- In `Transcript.tsx`, render the action only for a uniquely identified live foreground `shell_exec` in the active session. Exclude history, subagents, completed and already promoted jobs. Recheck identity on activation and disable while pending.
- `BackgroundCurrentTool` in `pt-core` sends only the session's current-tool operation. A UI check cannot close the race. For exact targeting, first add upstream conditional promotion, then carry the expected ID through client, core, bridge, transport and simulator. Keep slash command semantics intact.
- Use daemon events for row state. Surface the returned job handle when available and show an actionable failure. Simulate double click, completion and replacement between click and receipt. Exact targeting must leave the successor untouched.

## 4. macOS app environment

**Attended check outstanding.** Launch from Finder in a disposable macOS account or VM with fixture config and fake credentials. Verify isolation inside the app before creating or resuming a session. Check that the local child receives missing exports and preserves inherited values without exposing either in the UI or logs.

## 5. Live config and credential reload

Manual reload uses the daemon’s existing environment. Saving config does not yet trigger a reload. For the watcher, reuse `pt_fleet::resolve_polytoken_config_root` and respect its isolation rules. A data override without a matching config override disables ambient lookup.

### B. Watch and schedule

1. Give pt-core a dedicated watcher independent of project tabs. Watch the resolved local parent directory, filter to config changes, follow symlink target replacements and rearm on rename or recreation. Coalesce save bursts (start at 300 ms). Surface watcher failure and keep manual refresh usable.
2. Advance a generation for each settled change. Mark affected local daemon instances dirty once, even if multiple views share one. Auto-reload idle app-managed local daemons even when another client is attached. Leave externally managed and SSH daemons on manual reload. Keep scheduling independent of the mounted UI and stop tracking retired instances.
3. Require fresh connected activity with no turn, jobs, services, waiting interrogative or pending reload. Recheck at dispatch. Unknown activity blocks automation. A long-running service can hold this indefinitely, so show the reason and retain manual controls. Never stop work to make a daemon idle.
4. Serialize requests per daemon. Capture instance and generation at dispatch. Clear only the confirmed generation and schedule a newer edit when idle. Events lack request IDs. Treat unsolicited, ambiguous or stale completions as insufficient evidence, reconcile after disconnect or timeout and offer retry if uncertain. Failed, partial or deferred results stay visible until resolved. Avoid tight retry loops.

### C. Deferred — live credential rotation

Keep manual config reload accessible through `/daemon-reload` and Settings. Defer live rotation and restart orchestration. A shell-only change produces no config event. Reserve “Refresh credentials” for a mechanism that can verify adoption. Prefer an upstream operation that resolves credentials inside the daemon and reports success without returning secrets. If restart is chosen, first design ownership and other-client checks, explicit confirmation of lost shell state, idle revalidation, safe resume and recovery after failed startup. Define how a fresh value overrides a stale inherited one for this action. Until then explain the limitation and keep existing sessions running.

### Verification

- Reuse the existing immediate, queued, delayed, partial, deferred and failed reload fixtures in `pt-sim`. Test two daemons at different activity levels, manual/automatic overlap, an edit during reload, foreign completion, disconnect, stale generation, unknown fields, retry and SSH exclusion.
- Exercise atomic saves, symlink changes, invalid config and repair under isolated roots. Confirm provider changes using existing fixture variables. For rotation require a fixture provider to accept the new test credential and reject the old one without exposing either value. A successful HTTP response alone is insufficient.

## Intermittent test to investigate

On 20 December, `dual_stream_subscription_groups_activity_and_collapses_only_on_turn_outcome` timed out with two copies of “Working on it.” in `pre_answer_prose`. The workspace rerun passed that test. Exercise both arrival orders of assistant history and live text around a tool call. Preserve legitimate repeated prose across separate messages.

## Completion checks

Use temporary HOME, XDG and config state for every test. Run focused Rust tests for touched crates, `pnpm --dir ui check` and affected Playwright specs with isolated fixtures on WebKit and Chrome. Use the current Polytoken contract (v0.10.4+). Keep all filesystem, process, PTY and credential operations in Rust.
