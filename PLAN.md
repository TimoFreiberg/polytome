# Overnight polish

**Start in the default checkout.** Read [workflow](docs/workflow.md) and the shared board. Gemini continues the unfinished jj change in `.workspaces/carbon-req002` (change `omyozrro`, based on `1bb6a8b7`). Inspect `jj status` there and rebase onto local main if needed. The UI dependency symlink appears in the diff. Unlink only the workspace symlink and install locally before committing. Keep the shared dependency directory intact.

## 1. Protect work in progress

Finish the three open reviews together. Add focused tests for the failure cases in `REVIEW_FINDINGS.md`. Start with queue recall. The WebKit test at `ui/tests/live.spec.ts:2960` supplies only a preview. Cover refusal without a dequeue, then seed a real queued acknowledgement and verify full text, attachments and prior draft through reload. Exercise delayed first-send acknowledgement and stale lag recovery independently. Submit as REQ-012.

## 2. Make reading predictable

Fix the bottom-follow report in `USER_FEEDBACK.md`. Run the same turn through live, completed and reopened states. Combine expanding, streaming, sending, Find, resizing, loading images and switching sessions. Assert the visible passage or bottom gap after each transition. Include cancellation, failure and replies without final prose. Submit the scroll and transcript fixes together.

## 3. Polish daily workflows

Use realistic long sessions at normal and narrow widths. Inspect screenshots and keyboard focus at each transition. Fix clear friction as you find it, add small regressions and repeat.

- Start → choose project → dictate → attach → send. Check keyboard-only use, SSH destinations and error recovery.
- Interview → switch sessions → return → review → submit. Check focus, Escape and draft persistence.
- Open a job, subagent or diff → quote several passages → maximize → compose → revisit each source. Check recipient, selection, clipping and layout stability.
- Run a long unattended turn → receive attention → navigate back → archive and undo. Check stale actions, duplicate notifications and resource cleanup.

## 4. Measure and deliver

Replay identical bursty output and long history before and after changes. Compare typing delay, visible frame gaps, session switching, idle work and memory after repeated pane opens. Fix measured bottlenecks and remove redundant code. Use remaining time to repeat the weakest workflow. Prioritize lost work, wrong recipients and missing answers over visual refinements.

Run the [integrated checkpoint](docs/workflow.md#integrated-checkpoint), build one signed app and report the tested revision, outstanding reviews, skipped checks and any native behavior needing a human eye. Leave a short next action if interrupted.
