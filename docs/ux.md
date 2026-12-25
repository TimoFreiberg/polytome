# Polytome · UX & Product Decisions

Personal macOS desktop client using **Tauri v2, Solid, and Rust**. Target the current Polytoken release (`v0.10.5`+). No runtime version gate or compatibility layer. Show unknown messages as inspectable errors. Cover all current tools and protocol messages. Keep client validation minimal.

Use Codex desktop styling with the active Polytoken palette from `pt-core/src/themes.rs`. As a deliberate exception for the built-in `Polytoken Default` dark theme, lift its pure-black surfaces and muted chrome to a softer dark grey ramp (`--bg: #181818`, `--rail: #212121`, `--box: #2d2d2d`, `--status-bg: #303030`) while keeping its accents, semantic, diff, syntax, and light-theme tokens intact and allowing a user's `themes/default.yaml` to override it. Use the system sans-serif for UI and prose, and monospace for code. Keep the sidebar lightly tinted, headers open, and dividers subtle. Use neutral fills for active sessions and tabs. Reserve Polytoken’s selection colors for selected text and preserve its semantic colors for activity, references, syntax, and diffs.

Show user prompts in right-aligned rounded bubbles and leave assistant prose unboxed. Keep the fading rule beside elapsed time. Give the composer a rounded outline and a circular send button.

## Everyday use

Concurrent clients can observe the same daemon. One window holds the user's coding sessions across local and remote hosts. The user alternates between interactive exploration, intensive planning interviews, and long unattended implementation and review runs. They read final answers, browse/edit project files, run short commands in an integrated terminal, and inspect activity, jobs, artifacts, or JJ diffs. They already use an external dictation tool, JJ, worktree automation (`.workspaces/*`), and personal task tracking.

## Workbench layout (3-column tabbed right sidebar)

The selected session determines the composer recipient. Focus determines what the user is looking at. Inspecting a file, diff, artifact, terminal, subagent, or job never redirects the main composer.

Use a **3-column Codex-style workbench**:
- **Left:** project-grouped session sidebar (with pinning and activity filters).
- **Center:** main conversation transcript and composer (plus a compact expandable `N/M steps` todo bar above the composer, and a compact chat-header **Overview** popover listing Changes, Subagents/Jobs, Artifacts, and Uploads). Keep the composer footer minimal (Attach `+`, Facet, Model & Effort, Permission mode, compact Context/Cache indicators, and Send/Stop); surface MCP server errors via a subtle amber dot on the topbar `⋯` session menu button only when a server has failed/errored.
- **Right (optional):** tabbed sidebar hosting typed tabs (`File`, `Diff`, `Artifact`, `Terminal`, `Job`/`Subagent`, and `Session Info` — housing MCP servers, Skills, Plugins, LSP status, Effective Tools, injected context, read-only session diagnostics, and Advanced runtime controls; reachable from the topbar `⋯` session menu, the Right Sidebar `+` launcher, and `⌘K`).
- Single-click opens/reuses one italicized **preview tab**; double-click, editing, or starting a comment pins it. Support reopen recently closed tabs (`⇧⌘T`), resize, maximize/restore, and cycling between `hidden`, `split`, and `full` layouts. A compact floating composer summoned over a maximized right-sidebar tab edits the same session draft. Preserve per-session tab state across switches and reloads. Avoid a general docking framework or separate application windows.

## Starting, switching & unified `⌘K`

⌥N and the project `+` open a focused draft in that project. `⌘P` searches recent projects, previous paths, and shallow project roots. Distinguish hosts, preserve drafts on retargeting, and start the daemon on first send. Target actions to the displayed session, turn, or queued prompt.

`⌘K` is a **unified command palette** backed by a single command/keymap registry, searching:
1. Sessions (live and historical)
2. Actions / commands (with shortcuts)
3. Project files (opening in the right sidebar)
4. Local saved-conversation full-text search (SQLite FTS5 over public `log.jsonl` payloads, invalidated on rewind/compaction/delete; jumping directly to the matching passage).

Back and Forward traverse visit history. Previous and next use stable sidebar order. `⌘1–9` select visible sessions. Show draft indicators. Notifications for unattended work lead back to the relevant session.

## Sidebar and archive

Group by project and label remote hosts. Keep pinned projects at the top in drag order, even when empty. List the remaining projects alphabetically while they have active, unsnoozed conversations. Open an empty project from the project chooser (⌘P).

Within a project, keep starred conversations first. New stars go to the top. Drag stars to reorder them within that project. Show drafts next, newest first, then sort conversations by **Last prompt**, newest first. Use the session start time until the first prompt. Sending a prompt moves the conversation up. Viewing, renaming, and agent replies leave it in place.

Support temporary activity filters (`Waiting`, `Running`, `Unread`, `Failed`). Keep rows stable as activity changes. Indicate waiting, running, unread completion, failure, and disconnection without relying on color alone.

A successful or failed turn leaves an unread badge until the operator views that session in a focused window. Restoring the previous selection at startup leaves badges intact. **Mark as unread** sets a reminder that survives focus changes and further activity until the operator opens the session again. **Mark as read**, **Mark all as read**, and sending a prompt also clear the corresponding badges. Cancelling a turn or dismissing a desktop notification leaves earlier badges intact.

Archive stops the daemon (and terminates any session-owned terminals) and removes the session from the working set. Retain history and drafts. No hide-and-keep-running action. Bind a shortcut to the active session and provide a sidebar row action on hover or keyboard focus. Keep Archive separate from session navigation.
- For an idle session with no jobs or services, stop immediately. For an active turn, interview, job, or service, show a brief inline warning naming the work at risk. Repeat the same shortcut or click the confirmation before it expires. Enforce a short minimum interval before accepting a second click or shortcut press. Require a separate press, ignore autorepeat, and disarm on Escape, session change, or loss of focus.
- In production, verify shutdown and job/service cleanup. Keep failures and uncertain stop states visible. Never report success based solely on a disconnected stream.
- Return to the last visited unarchived session, then a neighboring row, then the new-session view. Archiving an inactive row leaves the current session alone.
- Show a short sidebar confirmation with Undo. Undo restores the session to the working set. It cannot revive interrupted work. Provide searchable history with explicit resume.

## Files, editor, Markdown & clickable transcript links

Provide a Rust-owned, host-aware filesystem abstraction (`HostFs`) across both local and SSH hosts (backed by `LocalHostFs` locally and the bundled `pt-ssh-helper` over SSH).
- **File browser & watching:** Lazy-loading folder tree of the repo root + a separate collapsible **Workspaces** group for discovered jj workspaces and Git worktrees. Works before the first prompt is sent (no live daemon needed). Inline image viewer for PNG/JPG/GIF/WebP/SVG. Native `notify` file watching runs on both local and SSH hosts, re-arming watches and rescanning on helper reconnect.
- **Editor:** **CodeMirror 6** for code and text files, with Polytoken theme tokens, jump-to-line, and SHA-256 compare-and-swap save conflict detection (`Reload · Compare · Overwrite`) so operator edits never silently clobber concurrent agent edits.
- **Markdown:** Pure CodeMirror 6 (`@codemirror/lang-markdown` GFM + Lezer decorations) supporting **Live Preview** (editable, hiding syntax marks outside the active cursor line, clickable checkboxes, rendered tables that drop to raw Markdown on click), **Source** (styled lossless Markdown), and **Read** (DOMPurify-sanitized rendering in app context).
- **[Clickable transcript links](transcript-file-links.md):** A file icon opens the exact live absolute path in the sidebar. Show the filename and line, with the full path on hover or focus. A search icon on a matching relative path or bare filename opens prefilled file search. ⌘K uses selected transcript text. Missing targets offer search and any retained diff. Never automatically open another copy.
- **Browser policy:** General in-app web browsing is out of scope. External `http(s)://` URLs open directly in the system default browser. Interactive HTML artifacts (including remote `scratch/` artifacts and their subassets via `pt-ssh-helper`) stay first-class inside the isolated `sandbox.rs` iframe (with refresh and element pointing).

## Integrated terminal

Provide an interactive terminal tab in the right sidebar for both local and SSH sessions, backed by Rust `portable-pty` (directly locally and via `pt-ssh-helper` on SSH hosts) and `@xterm/xterm` v6 behind a thin single-file frontend adapter (`ui/src/terminal/XtermAdapter.tsx`) so the renderer can be swapped cleanly later.
- Starts `$SHELL -l` at the repo root with a quick directory switcher for `.workspaces/*`.
- **Session-scoped:** survives session switches across the GUI, is cleanly terminated on session archive, helper disconnect, or app quit, and has no `tmux` or app-restart persistence.
- Terminal output flows over a dedicated bulk stream (`StreamHub`) with per-stream flow control so bursts or large uploads never lag interactive typing or main session events.

## SSH parity & bundled remote helper

Rich SSH capabilities run through a slim, pure-Rust `pt-ssh-helper` binary bundled in `Polytome.app` (`x86_64`/`aarch64` Linux musl and macOS), launched over SSH stdio (one helper per SSH host, shared across its sessions, exiting cleanly on stdin EOF).
- **One-click install / update:** When an SSH host is missing the helper or its protocol version mismatches, prompt the operator with a single-sentence banner and a one-click **Install** or **Update** action that atomically uploads, verifies, and activates the matching binary under `~/.local/lib/polytome/`.
- **Graceful agentless fallback:** Session discovery, daemon HTTP/WS chat (`ssh -W`), create/resume, JJ diffs, and single-file artifact preview remain agentless so hosts without the helper still work and active chat survives a helper crash.
- **Remote parity with helper:** Remote file browsing/CAS editing/watching, `@`-file search and transcript links, integrated terminals, remote `scratch/` artifacts and HTML subassets, raw-binary session export to local `exports/`, shared remote prompt history, chunked file attachments, and per-host config auto-reload.
- **OS-local actions:** **Open in Editor**, **Open in Terminal**, and **Reveal in Finder** intentionally remain `unsupported_remote` on SSH hosts.

## Transcript

Right-align operator message blocks, keeping multiline text internally left-aligned. Agent content starts at the left. No avatars or chat bubbles. Support text selection, restrained typography, compact status, and keyboard and pointer access. Use a subtle prompt minimap for long transcripts. Rewind on operator messages requires confirmation and touches conversation state only (disk edits remain intact).

While running, stream agent prose and group adjacent activity deterministically. Show a few filenames or counts, real commands, and elapsed time. Hide reasoning. Expand through summaries to individual details. Maintain access to services, live and retained jobs, shell output, and subagent history independently of the transcript.

On confirmed successful main-turn completion, leave only the operator prompt, an expandable duration line, the final answer, and (when built-in edit tools modified files) a compact `"Edited N files"` card. Preserve scroll anchors and deliberate inspection. Keep failures, cancellation, unanswered questions, and unknown messages legible. Never infer completion from a pause or the end of one assistant message. Use `turn_outcome_v1` and history to test live and reopened sessions against one another. Verify edge cases including superseded prompts and successful turns with no final prose.

Collapse failed and cancelled activity too, with the reason visible. Use subtle relative timestamps and a single current FYI. Animate only incoming live prose, catch up on bursts, and respect reduced motion. Copy original Markdown for answers and exact plain text for code. Fold only very long prompts.

Stay pinned when already at the bottom, including when expanding live activity. Send resumes following. Preserve the passage when reading earlier history. Show Jump to latest only away from the bottom. Highlight the current minimap turn and preview on hover or focus. `⌘F` searches across inline formatting and folded conversation content. Restore temporary disclosures on dismissal.

## Interviews, drafts & prompt history

One question at a time with previous, next, position, keyboard choice selection, and editable free text as supported. The last action, “Review answers”, opens a review of every question and answer. Label the final action “Submit answers”. Allow jumping back to edit. Only a separate explicit submission from review sends the batch. Protect against key repeat. Support confirmed rewind and re-ask when available.

Use standard editable fields compatible with external dictation. Grow the composer to a sensible limit. Preserve Polytoken `@` references and slash-command conventions. Persist drafts locally across navigation, restarts, and connection loss, including reference snapshots and partial interview answers. Match interview drafts to the exact request. Keep stale answers recoverable without applying them to a replacement question. Retain unsent content until acknowledged or explicitly discarded.

Share each host's per-project `prompt_history` files safely with the Polytoken TUI (re-read + native file locking + atomic temp-file rename, locally and via `pt-ssh-helper` on SSH hosts, never rewriting unparseable files) and support `Ctrl+R` reverse-incremental history search. Keep image attachments inline as base64 (4 MiB UI cap); upload other attached files on send via unified chunked transfers to the session's `scratch/uploads/` (unique filename, up to 25 MB, excluded from Overview artifacts) and insert an `@` path for both local and SSH sessions (on first send, creating the session before uploading and preserving the draft without creating a duplicate session on retry). Treat queued prompts as one unified newline-separated block matching Polytoken TUI: `↑` (or Edit) recalls the full queued block into the composer, Steer (replacing Stop while prompts are queued) interrupts the running turn so Polytoken drains and runs the combined queued prompt immediately (matching `Esc` / `⏎`), and Cancel withdraws all queued entries. Up on the first visual line when nothing is queued stashes even a nonempty draft and recalls history; Down past newest restores it, including images and references. Fold large pastes losslessly. Preserve both the original draft and the complete queued payload when editing queued input. Escape dismisses transient UI first.

## Point and refer

Select text or point at an object. Pointing opens a small comment editor at the target. Keep each comment paired with its own reference in the draft and outgoing prompt, even when collecting many comments. Add to prompt inserts an inline reference at the caret. Click to revisit, hover to preview the outgoing content, remove with a hover control or keyboard. Keep both source identity and a snapshot. Preserve the snapshot when an origin disappears. Serialize understandable plain text and supported attachments. No LLM-generated summaries.

Support conversation passages, commands, tool results, jobs and output lines, subagent messages, files, source ranges, JJ hunks, isolated HTML artifact elements and text, images, and regions. Allow multiple comments before sending. Keep agent-authored HTML isolated from application privileges. Support plugin surfaces and local artifacts.

## Review

Treat a JJ diff as an explicitly scoped, read-only document. Provide a changed-file list with counts, hunk jumping, unified and side-by-side modes, context expansion, collapse-all, and a preset comparison menu (`@`, `@-..@`, `trunk()..@`, workspace working copies, and custom revspecs). Prefer immutable endpoints for reproducible review. Do not mutate VCS state from review controls.

For completed turns, show an honest `"Edited N files"` card built from Polytoken's built-in file tool results (`write_target` + bounded `DiffPreview`, explicitly excluding shell edits and truncated on rewind). Never label a dirty working copy as “Last turn”.

When a session has persisted built-in tool edits, the Diff tab optionally exposes a quiet per-turn filter (`All workspace changes`, `All agent-edited files (N)`, and `Turn K: <prompt snippet> (M files)`) backed by `evidence.rs`. Selecting a turn filters the working-copy JJ diff while keeping the honest `"Working copy · may include other edits"` notice and exposes a collapsible drawer of each file's retained tool `DiffPreview` so overwritten or deleted earlier edits stay inspectable. Note that the operator is skeptical of per-turn diff filtering in general — for real workflows they prefer agents ending turns with clickable commit-range IDs, and only find per-turn diff useful for quick ad-hoc sessions — so the selector stays hidden whenever no tool-edit evidence exists and never clutters the default diff view.

## Composer and transcript follow-ups

- `/clear` asks for confirmation with Cancel focused. `/feedback` opens an editable report to Polytoken and requires an explicit Send. Preserve the draft on cancellation or failure.
- Each `@` picker opens with ignored files excluded. Toggle Include ignored files with Shift+Tab while the picker is open. Insert a reference such as `.env` immediately and briefly show “May contain secrets” directly above it. Keep focus in the composer and allow typing and sending without confirmation.
- Inline Background must target the exact shell invocation shown. Wait for daemon-side identity checking before exposing the button. Keep `/bg-shell` as the current-tool command.

## macOS launch environment

When trusted local Polytoken config references missing exports, automatically query the user’s interactive login shell with a timeout. Preserve inherited values. Pass only the requested missing exports to local Polytoken child processes. Keep values out of the UI, logs and persistent storage.

## Config reload

Use Settings → Advanced or `/daemon-reload` for manual reload. The session header shows Reloading, Waiting for idle or Config needs attention. Open it for details and Retry when available. Clear the status on confirmed success or a daemon epoch change. Reloading config cannot refresh a running daemon’s inherited environment.

**Automatic reload.** Watch each host's own Polytoken config (locally, and per-host on SSH via `pt-ssh-helper`) and automatically reload Polytome-started or resumed live daemons on that host once idle, including daemons shared with another client. Wait for turns, jobs, services, and pending questions to finish, and reconcile offline config edits on helper reconnect. Keep externally managed daemons on manual reload.

## Deferred capabilities

- **Side-chat, session fork, split conversations, and Promote:** Deferred until upstream Polytoken adds a native `/fork` primitive (no client-side session directory copying or synthetic transcript summaries).
