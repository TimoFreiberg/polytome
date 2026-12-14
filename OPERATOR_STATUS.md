# Operator Status

- **State:** `REQ-009` lazy new-session (`⌥N` / `+`), `⌘P` project picker, and `REQ-008` fixes verified.
- **Launch App:** `open "/Users/timo/src/polytoken-gui/target/release/bundle/macos/Polytoken GUI.app"`
- **Fast Rebuild (`~4s` warm) / Full Release:** `./scripts/build-macos-app.sh --fast` · `./scripts/build-macos-app.sh`
- **Live Native HMR (`<200ms`):** `./scripts/dev-macos-app.sh` (strict port `:5173` guard + native Tauri IPC)
- **In-App UI Feedback:** Point (`⌘⇧C`), annotate 1+ elements, press `⌘⇧↵` → appends to `.workspaces/msgboard/USER_FEEDBACK.md`
- **Clean-Checkout Lint:** `PT_GUI_FEEDBACK=1 pnpm --dir ui build && cargo clippy --workspace --all-targets -- -D warnings`

## Latest Polish & Hardening
- **`REQ-009` New Session & Project Picker:** `⌥N` + sidebar group `+` open instant lazy conversations in the target project (skipping Scratch; zero unwanted daemons); project pill near composer; configurable `⌘P` Project Picker (recents, archived, shallow `~/src` roots, canonical host+path dedup, SSH host badges, manual path, native `Open Folder…`, in-place draft destination switching, abandoned draft preservation, background late-start promotion); custom macOS menu without `⌘P` Print.
- **`REQ-008` & Polish Fixes:** `⌘F` match/scroll stability across turn deltas, Unicode (`İstanbul`) & inline Markdown (`**Fixed** the file`) matching; `.thread` bottom-anchoring on composer/window resize; shared boolean `writeClipboard` + WebKit popup focus guard.

## Latest Gate Results
- **Rust & Compat:** `48/48` workspace tests pass, strict `clippy -D warnings` clean, `pt-check-compat` `0` drifts on `0.10.3`.
- **Browser E2E & Bundle:** `48/48` Playwright tests pass (Chromium + WebKit) + `codesign --verify --deep --strict` clean.
