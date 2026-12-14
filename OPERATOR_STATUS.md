# Operator Status

- **State:** `REQ-008` reading/navigation/copy/`⌘F` UX suite + all `REQ-007` fixes verified (`REQ-008` queued).
- **Launch App:** `open "/Users/timo/src/polytoken-gui/target/release/bundle/macos/Polytoken GUI.app"`
- **Fast Rebuild (`~4s` warm) / Full Release:** `./scripts/build-macos-app.sh --fast` · `./scripts/build-macos-app.sh`
- **Live Native HMR (`<200ms`):** `./scripts/dev-macos-app.sh` (strict port `:5173` guard + native Tauri IPC)
- **In-App UI Feedback:** Point (`⌘⇧C`), annotate 1+ elements, press `⌘⇧↵` → appends to `.workspaces/msgboard/USER_FEEDBACK.md`
- **Clean-Checkout Lint:** `PT_GUI_FEEDBACK=1 pnpm --dir ui build && cargo clippy --workspace --all-targets -- -D warnings`

## Latest Polish & Hardening
- **`REQ-008` Desktop UX Suite:** Assistant-message boundary & shared-prefix prose protection; folded `failed`/`cancelled` turns with `Diagnostics`; stable DOM across streaming; `@file` & `/slash` token replacement + keyboard nav; visual-line-aware prompt history; granular Point & Refer jumps; per-session scroll + open-turn persistence + `Jump to latest`; Markdown/code/prompt copy + relative timestamps + long-prompt folding; minimap active highlight/preview; `⌘F` Find-in-conversation; `⌘[`/`⌘]` Back/Forward, `⌘⇧[`/`⌘⇧]`, `⌘1`–`⌘9`, `⌘K` caret restore, and maximized `Compose` focus.
- **`REQ-007` Fixes:** Same-epoch failed settings hydration falls back to `"unknown"` / indeterminate autodrain; `open_external_url` preserves `?query` + `#fragment`; `O(N)` baseline replay + `inferred_outcome` reopen on `TurnStarted`.

## Latest Gate Results
- **Rust & Compat:** `47/47` workspace tests pass, strict `clippy -D warnings` clean, `pt-check-compat` `0` drifts on `0.10.3`.
- **Browser E2E & Bundle:** `44/44` Playwright tests pass (Chromium + WebKit) + `codesign --verify --deep --strict` clean.
