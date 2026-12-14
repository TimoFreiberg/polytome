# Operator Status

- **State:** `REQ-010` desktop polish, smooth streaming, notifications, and workbench gestures verified.
- **Launch App:** `open "/Users/timo/src/polytoken-gui/target/release/bundle/macos/Polytoken GUI.app"`
- **Fast Rebuild (`~4s` warm) / Full Release:** `./scripts/build-macos-app.sh --fast` · `./scripts/build-macos-app.sh`
- **Live Native HMR (`<200ms`):** `./scripts/dev-macos-app.sh` (strict port `:5173` guard + native Tauri IPC)
- **In-App UI Feedback:** Point (`⌘⇧A`), annotate 1+ elements, press `⌘⇧↵` → appends to `.workspaces/msgboard/USER_FEEDBACK.md`
- **Clean-Checkout Lint:** `PT_GUI_FEEDBACK=1 pnpm --dir ui build && cargo clippy --workspace --all-targets -- -D warnings`

## Latest Polish & Hardening
- **`REQ-010` Desktop Polish & Responsiveness:** Smooth `rAF` live streaming (instant first words, surrogate-safe UTF-16, zero snapshot replay, instant terminal flush, selection-safe DOM updates); large-paste chip (`>=12` lines/`>=900` chars, inline edit, `⌘Z`, persistence); drag-drop images & `@file` paths; sticky code header + Copy; above-viewport reading anchor; queued-prompt recall (`[data-recall-queued]`); sidebar draft badge; unattended notifications (`interview`/`failure`/`completed`); double-click rename; project context menu (`Reveal in Finder`/`Copy Project Path`); `⌘⇧T` LIFO archive restore; 1-write divider drag, double-click equalize/maximize, pointer header reorder, and per-pane scroll memory.
- **`REQ-009` New Session & Project Picker:** `⌥N` / `+` instant lazy sessions + `⌘P` Project Picker + custom macOS menu without `⌘P` Print.

## Latest Gate Results
- **Rust & Compat:** `48/48` workspace tests pass, strict `clippy -D warnings` clean, `pt-check-compat` `0` drifts on `0.10.3`.
- **Browser E2E & Bundle:** `52/52` Playwright tests pass (Chromium + WebKit) + `codesign --verify --deep --strict` clean.
