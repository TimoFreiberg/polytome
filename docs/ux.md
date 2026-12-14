# Polytoken GUI · UX handoff

Personal desktop client, 14 December 2026. Target the current Polytoken release. The inspected executable was `/Users/timo/.nix-profile/bin/polytoken` 0.10.3. No runtime version gate or compatibility layer. Show unknown messages as inspectable errors. Cover all current tools and protocol messages. Keep client validation minimal.

## Everyday use

One window holds the user's coding sessions across local and remote hosts. The user alternates between interactive exploration, intensive planning interviews, and long unattended implementation and review runs. They read final answers and occasionally inspect activity, jobs or diffs. They already use an external dictation tool, JJ, worktree automation and personal task tracking.

## Session and view

The selected session determines the recipient. Focus determines what the user is looking at. Inspecting a subagent or job never redirects the main composer.

Each session owns an ordered horizontal strip of views. Start with conversation alone and conversation beside a document. Allow additional adjacent views, resize, maximize, restore, close and navigate by keyboard or mouse. Reveal the focused view fully. Preserve per-session view state. Prioritize the one- and two-view cases before polishing horizontal overflow. A compact composer summoned over a maximized view edits the same session draft. Avoid a general window manager or separate application windows.

## Sidebar and archive

Group by project with remote host labels where useful. Keep rows stable as activity changes. Indicate waiting, running, unread completion, failure and disconnection without relying on color alone. Offer fuzzy switching, temporary filters, next waiting, next unread and navigation back to interrupted work. Defer a supervisor screen.

Archive stops the daemon and removes the session from the working set. Retain history and drafts. No hide-and-keep-running action. Bind a shortcut to the active session and provide a sidebar row action on hover or keyboard focus. Keep Archive separate from session navigation.
- For an idle session with no jobs or services, stop immediately. For an active turn, interview, job or service, show a brief inline warning naming the work at risk. Repeat the same shortcut or click the confirmation before it expires. Enforce a short minimum interval before accepting a second click or shortcut press. Require a separate press, ignore autorepeat, and disarm on Escape, session change or loss of focus.
- In production, verify shutdown and job/service cleanup. Keep failures and uncertain stop states visible. Never report success based solely on a disconnected stream.
- Return to the last visited unarchived session, then a neighboring row, then the new-session view. Archiving an inactive row leaves the current session alone.
- Show a short sidebar confirmation with Undo. Undo restores the session to the working set. It cannot revive interrupted work. Provide searchable history with explicit resume.

## Transcript

Right-align operator message blocks, keeping multiline text internally left-aligned. Agent content starts at the left. No avatars or chat bubbles. Support text selection, restrained typography, compact status and keyboard and pointer access. Use a subtle prompt minimap for long transcripts. Rewind on operator messages requires confirmation.

While running, stream agent prose and group adjacent activity deterministically. Show a few filenames or counts, real commands and elapsed time. Hide reasoning. Expand through summaries to individual details. Maintain access to services, live and retained jobs, shell output and subagent history independently of the transcript.

On confirmed successful main-turn completion, leave only the operator prompt, an expandable duration line and the final answer. Preserve scroll anchors and deliberate inspection. Keep failures, cancellation, unanswered questions and unknown messages legible. Never infer completion from a pause or the end of one assistant message. Use turn_outcome_v1 and history to test live and reopened sessions against one another. Verify edge cases including superseded prompts and successful turns with no final prose.

## Interviews and drafts

One question at a time with previous, next, position, keyboard choice selection and editable free text as supported. The last action, “Review answers”, opens a review of every question and answer. Label the final action “Submit answers”. Allow jumping back to edit. Only a separate explicit submission from review sends the batch. Protect against key repeat. Support confirmed rewind and re-ask when available.

Use standard editable fields compatible with external dictation. Grow the composer to a sensible limit. Preserve Polytoken @ references and slash-command conventions. Persist drafts locally across navigation, restarts and connection loss, including reference snapshots and partial interview answers. Match interview drafts to the exact request. Keep stale answers recoverable without applying them to a replacement question. Retain unsent content until acknowledged or explicitly discarded.

## Point and refer

Select text or point at an object. Pointing opens a small comment editor at the target. Keep each comment paired with its own reference in the draft and outgoing prompt, even when collecting many comments. Add to prompt inserts an inline reference at the caret. Click to revisit, hover to preview the outgoing content, remove with a hover control or keyboard. Keep both source identity and a snapshot. Preserve the snapshot when an origin disappears. Serialize understandable plain text and supported attachments. No LLM-generated summaries.

Support conversation passages, commands, tool results, jobs and output lines, subagent messages, files, source ranges, JJ hunks, HTML elements and text, images and regions. Use the same gesture for GUI feedback in development builds. Allow multiple comments before sending. Keep agent-authored HTML isolated from application privileges. Support plugin surfaces and local artifacts.

## Review

Treat a JJ diff as an explicitly scoped document. Recognize agent-provided review links that remain readable as text. Also allow opening a revision, working copy or explicit comparison manually. Prefer immutable endpoints for reproducible review. Avoid guessing session ownership, managing worktrees or embedding a terminal for this purpose.

## Deferred side conversations

Offer Ask in side chat beside Add to prompt only when faithful upstream support exists. Fork the main conversation at its current head even if the selected passage is older. Keep the provider prefix, model, tools and system prompt intact for cache eligibility. Exclude active jobs and pending operations. Append a side boundary and read-only research instruction with shell access. This is a behavioral request, not enforced isolation. Give the side view a clearly independent recipient and draft. Bring findings back only through explicit references.

No suitable main-session fork found in 0.10.3 CLI, daemon or Outpost schemas or published plugin docs. Subagent resume_from only forks a prior subagent. Avoid history copying, synthetic summaries, truncation and direct model integrations. Keep reference origin separate from composer destination. No side-chat infrastructure in the initial build.

## Next prototype and decisions

Exercise one session through live activity, completion, reopening details and referencing output. Try an interview through review and submission, switching away mid-answer. Open an artifact, maximize it, annotate it, then jump back to a source. Archive and undo. Use realistic compact desktop spacing. Stack, remote transport, test strategy and implementation sequencing remain open.
