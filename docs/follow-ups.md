# Polytome follow-ups

Follow-up to [the 30 feature requests](feature-requests.md) and review of `07f05a29..62914151`, 20 December 2026. These are implementation plans. Record accepted product choices in [UX](ux.md).

## Implementation order

Start with §2 regression fixes and §3 independently. Reuse the dialog and completion work in §1. Share config resolution between §§4–5. Implement manual reload reporting before automatic dispatch.

## 1. TUI parity

### Background a running shell

- In `Transcript.tsx`, render the action only for a uniquely identified live foreground `shell_exec` in the active session. Exclude history, subagents, completed and already promoted jobs. Recheck identity on activation and disable while pending.
- `BackgroundCurrentTool` in `pt-core` sends only the session's current-tool operation. A UI check cannot close the race. For exact targeting, first add upstream conditional promotion, then carry the expected ID through client, core, bridge, transport and simulator. Keep slash command semantics intact.
- Use daemon events for row state. Surface the returned job handle when available and show an actionable failure. Simulate double click, completion and replacement between click and receipt. Exact targeting must leave the successor untouched.

### Clear and feedback dialogs

- Replace the two native flows in `Composer.tsx` with the modal behavior in §2. Capture session and draft identity. Cancel on session switch, suppress underlying shortcuts and preserve the draft on cancellation or failure. Resolve the command once and clear only the submitted draft after success.
- For `/clear`, describe the working context being cleared and focus Cancel. For `/feedback [text]`, focus an editable multiline report seeded from the argument. Name Polytoken as recipient and require an explicit Send. Disable blank or pending sends. Keep `artifact_ids: []` and the separate `/gui-feedback` path unchanged.
- Exercise Escape, focus return, multiline Enter, repeated submit and RPC failure. Assert zero calls on cancel and one correctly scoped call on success.

### Include ignored files in @ completion

- After the completion race fixes below, add an “Include ignored files” toggle with pressed state and picker-scoped Shift+Tab. Default off on each opening. Keep focus and query, invalidate old results and reissue only file search. Insert likely secret references such as `.env` or `.env.local` immediately. Show a brief, high-contrast “May contain secrets” notice directly above the reference and announce it politely. Test keyboard and pointer insertion, uninterrupted typing and sending, and dismissal on timeout or reference removal. Never require acknowledgement.
- Pass `include_ignored` through `search_session_files`. Add it to `SearchProjectFiles` and forward it in `pt-core::search_project_files` when reusing a daemon. Keep unrelated callers off. Update bridge types, simulator and fixtures together. Make `pt-sim` honor the flag it currently discards.
- The local pre-session walk skips dotfiles and fixed directories without evaluating gitignore rules. Use an ignore-aware bounded Rust walk, preserve traversal/result limits, exclude VCS internals and prevent symlink escape in both modes. Verify daemon hidden-file semantics before promising dotfile results. Never search the local disk for a remote draft. Disable the toggle where search is unavailable.
- In `composer-at-complete.spec.ts` and Rust fixtures, cover a nested ignored file, build output, dotfile, tracked path, rapid toggling, close/reopen and both live and draft sessions. Verify catalog rows and unrelated drop resolution stay unchanged.

## 2. Review fixes

Each row is independently testable unless a dependency is stated. UI paths are under `ui/src`. Extend the corresponding specs in `ui/tests` with deterministic fixtures.

### Images and overlays · FR 2, 18

| Change | Implementation and acceptance |
| --- | --- |
| Attachment integrity | In `Transcript.tsx` validate every chunk including the first. Start at offset zero, advance by decoded bytes, require progress and consistent declared totals, and reject malformed data, gaps, overlaps, overshoot or truncation. Enforce 32 MiB and 64 chunks before appending. Verify the wire completion signal for absent totals before caching. Test exact limits, premature EOF, oversized first chunk and retry after failure. |
| Cache budget | Keep in-flight deduplication and clear pending entries on every exit. Replace the 200-entry cap with LRU eviction, initially 64 MiB of encoded data URLs measured as ASCII bytes. Account for replacements and refresh recency on hits. Test concurrent readers, mixed sizes and eviction order. This bounds retained payload, not total renderer memory. |
| Modal focus | Use a shared modal primitive in `ImageLightbox.tsx` and §1. Name the dialog, focus Close for images, contain Tab in both directions, isolate global shortcuts, close only the top layer on Escape and restore the opener or a safe fallback. Test that the underlying Remove button stays unreachable. |
| Image formats | Share the safe MIME list between picker, preview and `prepareImageAttachment`. Normalize aliases and validate picker, paste and drop before adding a chip. Reject unsupported formats with a short explanation. Test a supported image, corrupt bytes and unsupported AVIF/BMP without losing other valid files. |

### Tooltips · FR 20

- **Minimap** — Remove the redundant button title in `Transcript.tsx`, retain its accessible name and custom preview. Hover and focus must never create a second prompt bubble.
- **Tooltip lifecycle** — In `Tooltip.tsx`, give the tooltip a stable ID and role. While visible append its ID to the trigger's description tokens. On close remove only that token. Observe pending and open targets for disconnection and title changes, distinguishing host suppression from author changes. Cancel timers and observers on teardown. Test replacement, removal, rapid retargeting, Escape and pre-existing descriptions in `tooltips.spec.ts`.

### Right sidebar, terminal and overview · FR 7–10

- **Search** — Pass the trimmed query through `RightSidebar.onOpenSearch` and `Shell` into `CommandPalette` as a one-time opening value. Apply before initial search, then allow edits. Test Enter and click, whitespace and a subsequent unseeded shortcut opening.
- **Path identity** — In `OverviewPopover.tsx`, relativize only at a project directory boundary. Preserve absolute external paths in grouping keys, display and open targets. Test `/repo/a`, `/repo2/a` and relative `repo2/a` together, including a trailing slash on the root.
- **Terminal EOF** — Keep Rust PTY state authoritative. Move ownership of the close-on-exit transition from the mounted `TerminalPane` to the persistent session/workbench owner. Match session, terminal ID and generation. Remove and persist the matching tab once, release resources and reconcile missed exits on reconnect before auto-spawn. Test collapse, session switch, repeated EOF, late EOF after replacement and explicit reopen in `terminal.spec.ts`. Returning alone must never spawn a replacement.

### Left sidebar · FR 4, 28–30

- **Filters** — In `Shell.tsx` focus the checked or first enabled option on keyboard open. Support arrows, Home/End, activation and Escape with focus return. Dismiss when focus leaves trigger and menu without stealing Tab. Clamp to viewport and scroll focused options into view. Test keyboard-only use in a short window.
- **Split width** — Use the same available-width calculation for drag, restore, split changes and resize. Reserve 280 px main + 240 px right plus actual dividers. Clamp rendered width without overwriting the stored preference. Test a wide saved sidebar at 920 px, below the split breakpoint and after expansion.
- **Preview growth** — Observe the open card with `ResizeObserver`, recompute from the current anchor on size or viewport changes and cap tall content with internal scrolling. Disconnect on close or row change. Grow a bottom-row preview via live `/fyi` and verify all edges remain reachable.

### Composer and controls · FR 15, 19, 27

- **Completion** — In `Composer.tsx` and `at-complete.ts`, invalidate pending requests on token, mode, session or dismissal changes. Clear obsolete matches immediately. Merge by stable row identity, preserving explicit arrow selection when it survives. Revalidate a collapsed non-chip caret and matching token before keyboard or pointer insertion. Test delayed results after Escape, last catalog match disappearing, selection movement and range/chip rejection.
- **Effort flyout** — While open, rerun `Controls.tsx`'s `positionFlyout` on resize against the current connected anchor. Dispose on close. Test shrinking near each edge and closing during resize.
- **Hotkeys** — In `keys.ts` use the default change in `3dbc1e8` to recognize the exact legacy non-Mac `toggleTerminal: ["Meta+KeyJ"]` default only for legacy default records. Preserve explicit overrides when provenance is ambiguous. Run the startup two-pass resolver from persisted overrides after each rebind/reset. Test conflict, removal, immediate default restoration, reload, explicit unbinding and unchanged Mac behavior.

## 3. Nix development shell

1. Add root `flake.nix` and commit `flake.lock`. Start with Apple Silicon macOS. Pin nixpkgs providing `nodejs_24`, `python3` and `pnpm_11` (11.27.0 at the reviewed pin). Inspect the locked derivation for the prebuilt npm tarball. A cache hit alone cannot establish that pnpm won't compile. Avoid the moving `pkgs.pnpm` alias.
2. Keep Rust, clippy, Xcode CLT, signing and system utilities on the host. Document `nix develop` in [workflow](workflow.md). Leave direnv opt-in locally. Keep the pnpm dependency verification workaround conditional as documented.
3. In an isolated checkout compare Cargo resolution before and inside the shell. Check tool versions, run `pnpm --dir ui install --frozen-lockfile`, then `pnpm --dir ui check` and verify the UI lockfile stayed unchanged. Install WebKit separately with `pnpm --dir ui exec playwright install webkit`. Chrome uses the system installation.

## 4. macOS app environment

Finder and Dock launches can lack variables exported by shell startup files. The existing PATH augmentation in `pt-fleet/src/env.rs` doesn't provide them. Automatically run the user’s interactive login shell without prompting only when trusted local user config requires missing exports. Scope this fix to local Polytoken children. Keep app-wide environment and terminal startup unchanged.

1. **Resolve one config root.** Share a Rust helper between fleet and core. Honor explicit isolated config first. With a data override and no matching config override, disable ambient lookup and watching. Otherwise use nonblank `POLYTOKEN_CONFIG_PATH` literally as a directory, then `XDG_CONFIG_HOME/polytoken`, then `HOME/.config/polytoken`. Append `config.yaml`. Compare `prompt_history.rs` with the separate `POLYTOKEN_CONFIG_DIR` handling in `themes.rs` and test both before changing any existing consumer.
2. **Discover requirements.** Mirror the supported Polytoken config parser's variable syntax and field semantics with fixture tests for comments, defaults, explicit env-name fields and invalid YAML. Only use trusted user config. Reject invalid names and prevent shell-derived overrides of executable lookup, loader settings and Polytome's isolation paths. Skip the shell when nothing is missing.
3. **Query narrowly.** Use a fixed command invoking an absolute Rust helper that returns only requested exported names via a dedicated framed channel. Keep config text out of shell code. Bound runtime and bytes, close stdin, discard startup noise and stderr, and terminate timed-out children. Test zsh and fish invocation separately. Explain missing or unsupported shells without exposing values. Never collect a full environment dump.
4. **Apply at spawn.** Resolve asynchronously before `LocalHostProvider::apply_env` for new, continue and export-session. Preserve inherited values and existing PATH/data overrides. Pass only missing validated entries via child environment. Avoid persistent caches. Report missing required names and safe remediation without shell output, config fragments or values in errors, traces, IPC or UI.
5. **Verify.** Use fake shells and a recording fixture binary in temporary HOME/XDG/config roots. Cover noise, multiline values, missing names, inherited precedence, timeout, oversized output, isolation and redaction across all three paths. For a Finder smoke test use a disposable macOS account or VM with fixture config and fake credentials. Verify isolation inside the launched app before creating or resuming a session.

## 5. Live config and credential reload

**All three reviewers identified the same contract limit.** `pt-client::reload_daemon` posts to `/reload` without a body. A daemon can rebuild providers with values it already has. Re-reading the parent shell cannot replace a running daemon's environment. Ship and verify config reload separately from rotation.

### A. Make manual reload truthful first

- Match the current Polytoken response in Rust for both HTTP and `reload_completed.response`. Preserve queued, failed subsystems, safe failure details and deferred work. Replace the client's missing-field success fallback and the literal `reloaded: true` in `ui/src/responses.ts`. Surface unknown fields/messages as inspectable, redacted errors.
- Route `reload_queued` and `reload_completed` through pt-client and pt-core to the bridge and UI transport. Use the same coordinator for Settings and `/daemon-reload`. A synchronous success can finish immediately. A queued acknowledgement stays pending until verified completion.
- Show one session-header status with details on activation. Use “Waiting for idle”, “Reloading”, or “Config needs attention” with a safe reason and Retry when appropriate. Remove on confirmed success. Keep status available after session switching. Never claim that credentials refreshed from a config-only response.

### B. Watch and schedule

1. Give pt-core a dedicated watcher independent of project tabs. Watch the resolved local parent directory, filter to config changes, follow symlink target replacements and rearm on rename or recreation. Coalesce save bursts (start at 300 ms). Surface watcher failure and keep manual refresh usable.
2. Advance a generation for each settled change. Mark affected local daemon instances dirty once, even if multiple views share one. Auto-reload idle app-managed local daemons even when another client is attached. Leave externally managed and SSH daemons on manual reload. Keep scheduling independent of the mounted UI and stop tracking retired instances.
3. Require fresh connected activity with no turn, jobs, services, waiting interrogative or pending reload. Recheck at dispatch. Unknown activity blocks automation. A long-running service can hold this indefinitely, so show the reason and retain manual controls. Never stop work to make a daemon idle.
4. Serialize requests per daemon. Capture instance and generation at dispatch. Clear only the confirmed generation and schedule a newer edit when idle. Events lack request IDs. Treat unsolicited, ambiguous or stale completions as insufficient evidence, reconcile after disconnect or timeout and offer retry if uncertain. Failed, partial or deferred results stay visible until resolved. Avoid tight retry loops.

### C. Deferred — live credential rotation

Keep manual config reload accessible through `/daemon-reload` and Settings. Defer live rotation and restart orchestration. A shell-only change produces no config event. Reserve “Refresh credentials” for a mechanism that can verify adoption. Prefer an upstream operation that resolves credentials inside the daemon and reports success without returning secrets. If restart is chosen, first design ownership and other-client checks, explicit confirmation of lost shell state, idle revalidation, safe resume and recovery after failed startup. Define how a fresh value overrides a stale inherited one for this action. Until then explain the limitation and keep existing sessions running.

### Verification

- Extend `pt-sim` with immediate, queued, delayed, partial, deferred and failed reloads. Test two daemons at different activity levels, manual/automatic overlap, an edit during reload, foreign completion, disconnect, stale generation, unknown fields, retry and SSH exclusion.
- Exercise atomic saves, symlink changes, invalid config and repair under isolated roots. Confirm provider changes using existing fixture variables. For rotation require a fixture provider to accept the new test credential and reject the old one without exposing either value. A successful HTTP response alone is insufficient.

## Completion checks

Use temporary HOME, XDG and config state for every test. Run focused Rust tests for touched crates, `pnpm --dir ui check` and affected Playwright specs with isolated fixtures on WebKit and Chrome. Use the current Polytoken contract (v0.10.4+). Keep all filesystem, process, PTY and credential operations in Rust.
