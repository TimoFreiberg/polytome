# Operator Status

- **State:** `REQ-011` Neon/Opus leanness & speed pass + `REQ-010` desktop polish verified.
- **Launch App:** `open "/Users/timo/src/polytoken-gui/target/release/bundle/macos/Polytoken GUI.app"`
- **Fast Rebuild (`~4s` warm) / Full Release:** `./scripts/build-macos-app.sh --fast` · `./scripts/build-macos-app.sh`
- **Live Native HMR (`<200ms`):** `./scripts/dev-macos-app.sh` (strict port `:5173` guard + native Tauri IPC)
- **In-App UI Feedback:** Point (`⌘⇧A`), annotate 1+ elements, press `⌘⇧↵` → appends to `.workspaces/msgboard/USER_FEEDBACK.md`
- **Clean-Checkout Lint:** `PT_GUI_FEEDBACK=1 pnpm --dir ui build && cargo clippy --workspace --all-targets -- -D warnings`

## Latest Polish & Hardening
- **`REQ-011` Leanness & Speed Pass (Neon + Opus Reviews):** Deleted dead per-token `inner.snapshots` clone/disk-scan hot path; replaced `serde_json::to_value` fleet/summary equality with `PartialEq`; shared process-wide `reqwest::Client`; dropped unused `rustls-tls` & library-target `clap`; unified workspace `tokio` features; `emptyOutDir` purging stale embedded assets (`-580 KB`); resync backoff; typed `bridge_lagged` recovery; memoized `sessions()`; batched turn deltas; collapsed-sidebar `/theme` & `/quit` fix; live `⌘⇧A` hint & clean `AGENTS.md` UI copy.
- **`REQ-010` Desktop Polish:** Smooth `rAF` live streaming, large-paste chips, file/image drop, sticky code bar, reading anchor, queue recall, draft badge, notifications, double-click rename, Finder context menu, `⌘⇧T`, and workbench gestures/scroll memory.

## Latest Gate Results
- **Rust & Compat:** `48/48` workspace tests pass, strict `clippy -D warnings` clean, `pt-check-compat` `0` drifts on `0.10.3`.
- **Browser E2E & Bundle:** `52/52` Playwright tests pass (Chromium + WebKit) + `codesign --verify --deep --strict` clean.
