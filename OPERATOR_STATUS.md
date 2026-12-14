# Operator Status

- **State:** Contextual footer popups + shell summary clamp + scrollable chip preview verified & rebuilt (`REQ-006` queued).
- **Launch App:** `open "/Users/timo/src/polytoken-gui/target/release/bundle/macos/Polytoken GUI.app"`
- **Fast Rebuild (`~4s` warm) / Full Release:** `./scripts/build-macos-app.sh --fast` · `./scripts/build-macos-app.sh`
- **Live Native HMR (`<200ms`):** `./scripts/dev-macos-app.sh` (strict port `:5173` guard + native Tauri IPC)
- **In-App UI Feedback:** Point (`⌘⇧C`), annotate 1+ elements, press `⌘⇧↵` → appends to `.workspaces/msgboard/USER_FEEDBACK.md`
- **Clean-Checkout Lint:** `PT_GUI_FEEDBACK=1 pnpm --dir ui build && cargo clippy --workspace --all-targets -- -D warnings`

## Latest Polish & Hardening
- **Live Feedback Wave 2:** Contextual footer popups for Facet, Model+Effort, Permission Mode (`Standard`/`Bypass`/`Bypass+`/`Autonomous`), paragraph Goal popup, `pantoken`-style Context Window popup (authoritative `fixed_overhead_tokens` breakdown + click-twice Compact/Clear), and compact MCP + `Advanced` sub-view (replacing full-pane Session settings); single-line shell `<summary>` + hover tooltip; scrollable reference `.preview`.
- **Live Feedback Wave 1 (`REQ-005 · APPROVED`):** `system_notice` folded into `Worked for Xs`; multi-step `AssistantMessage` + `Thinking` expansion; `SyncEventEnvelope` SSE; `Escape` turn cancel; transient `↑`/`↓` prompt history; sidebar `Shift+Click` mass-archive.

## Latest Gate Results
- **Rust & Compat:** `44/44` workspace tests pass, strict `clippy -D warnings` clean, `pt-check-compat` `0` drifts on `0.10.3`.
- **Browser E2E & Bundle:** `38/38` Playwright tests pass (Chromium + WebKit) + `codesign --verify --deep --strict` clean.
