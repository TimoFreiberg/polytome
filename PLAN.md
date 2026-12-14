# Polytoken GUI delivery plan

See [UX decisions](docs/ux.md). Build a single local macOS app with Tauri 2, Solid and TypeScript. Keep the Rust client the sole holder of credentials, process ownership and network access. The desktop and a development-only loopback host share a typed bridge. The latter must restrict access to the authorized test client. No production remote control. Artifacts and plugin pages are untrusted and must never gain app IPC access.

## Ownership and acceptance

Two active changes at most. Carbon owns Cargo, crates, protocol and native app. Astra owns ui/ including pnpm lock and browser tests. JJ workspaces under .workspaces, base main. Record decisions and review requests in .workspaces/msgboard. Review each other's diffs and tests before integration. Astra serializes integration and rechecks combined builds. Prefer deterministic generators to hand-maintained copies. Delegate bounded mechanical tasks to DeepSeek V4 Flash, keep design decisions and reviews with the two leads. Avoid exposing live session data and secrets to workers.

1. Carbon builds wire inventory, standalone check-compat and simulator. Astra builds shell, navigation, archive safety, multi-pane layout, action map, themes and test fixture. Agree bridge before integration. Standalone checks for schema drift, browser interactions and responsive geometry.
2. Carbon builds client and fleet. Read the ordered sync stream for authority, live daemon events for additional telemetry, resync after gaps. Cover local and SSH sessions, new/resume/stop, correlated requests, warm cache estimates and JJ. Astra builds transcript, jobs, interview and other interrogatives, durable drafts, references, composer, commands, MCP and tool details. Verify with replay fixtures and real isolated daemons without model spend.
3. Carbon delivers shared Rust core, Tauri and headless host, isolated surface and artifact handling. Astra connects the UI and implements point-and-comment across content and development UI. Verify isolation, preview accuracy, batch comments and origin navigation. No arbitrary agent HTML in privileged contexts.
4. Integrated QA on WebKit and Chromium with the real bridge. Smoke-test native bundle, record exact reproducible commands, known gaps and coverage for tools, messages and commands. Never use user sessions for destructive tests.

## Details from parallel design review

Use charcoal, gold and silver CSS tokens, proportional sans including headings and metadata except code, a fading hairline next to the duration. Quiet session rows show title, remote project host, running or waiting state, and cache time only when known warm. Keep controls out of the way. Central rebindable shortcuts. A session drawer for jobs, artifacts, flags, plans, todos and comparisons contracts beside secondary panes. Overview and reorder for long strips. No full configuration editor or side-chat emulation. No active version gates or backwards compatibility. Preserve and surface actual unknown protocol messages and unhandled fields, with a separate offline inventory check.
