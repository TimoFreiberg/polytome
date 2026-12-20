# Polytome · Follow-Ups (TUI Parity & Post-Review Polish)

Captured 20 December 2026 after landing all 30 items in [docs/feature-requests.md](feature-requests.md) (`07f05a29..62914151`).

---

## 1. Polytoken TUI Parity Gaps

1. **Inline `"Background"` button on running `shell_exec` tool rows**
   - `/bg-shell` works in the composer (`ui/src/Composer.tsx:1527`, `background_current_tool` RPC), but adding an inline `"Background"` action button on an in-flight `shell_exec` tool row in `ui/src/Transcript.tsx` makes detaching long-running commands immediately discoverable.
2. **Replace native `window.confirm()` / `window.prompt()` in `/clear` and `/feedback`**
   - `ui/src/Composer.tsx:1505` (`/clear`) and `ui/src/Composer.tsx:1628-1629` (`/feedback`) currently call browser `confirm()` / `prompt()`. Replace them with clean in-app modals matching Polytome's theme and keyboard navigation.
3. **Toggle gitignored files in `@` file completion**
   - Match Polytoken TUI's `toggle-file-ignores` action inside the composer's `@` file picker (`ui/src/Composer.tsx` / `ui/src/at-complete.ts`) so ignored files (e.g. build outputs, `.env`, local logs) can be included on demand.

---

## 2. Non-Blocking `astra` Review Polish Items (from `07f05a29..62914151`)

### Image Attachments & Lightbox (`FR #2 / #18`)
- **Strict chunked `read_attachment` assembly & byte-budgeted cache (`ui/src/Transcript.tsx:873-958`):** Validate `next.offset` against accumulated decoded length, enforce the size cap before accepting each chunk, throw on premature EOF / cap exhaustion instead of caching partial bytes, and replace `MAX_ATTACHMENT_CACHE = 200` (count-only) with a total byte budget + eviction.
- **Modal focus trap in `ImageLightbox` (`ui/src/ImageLightbox.tsx:69-85`):** Trap `Tab` / `Shift+Tab` inside the lightbox (or use native `<dialog>.showModal()`) so keyboard focus cannot reach controls behind the overlay (such as the underlying remove button).
- **Align `image/*` picker formats with previewable MIME types (`ui/src/Composer.tsx:1988-2005`, `ui/src/ImageLightbox.tsx:5`):** Convert browser-decodable non-listed formats (e.g. AVIF/BMP) to PNG in `prepareImageAttachment` or report unsupported formats rather than attaching an unpreviewable thumbnail.

### Tooltips (`FR #20`)
- **Deduplicate transcript minimap `title` (`ui/src/Tooltip.tsx:12, 75-77`, `ui/src/Transcript.tsx:3285-3290`):** Minimap buttons already render their own hover preview; remove the redundant `title` (keeping `aria-label`) or exclude `.minimap` so `<TooltipHost>` doesn't pop a second full-prompt bubble over it.
- **Accessible `aria-describedby` & dynamic `title`/disconnect handling (`ui/src/Tooltip.tsx:84, 307-335, 375`):** Give `[data-pt-tooltip]` a stable ID and wire `aria-describedby` on the active trigger while visible; observe target removal and reactive `title` changes while pending/open so detached nodes don't leave a stale bubble or restore an obsolete title.

### Right Sidebar, Terminal & Overview (`FR #7–10`)
- **Pass search query from empty right sidebar to `CommandPalette` (`ui/src/RightSidebar.tsx:645, 750-754`, `ui/src/Shell.tsx:2365`):** Forward `emptyQuery().trim()` into `onOpenSearch` so pressing `Enter` or clicking `"Search … in command palette"` pre-fills the palette instead of opening it blank.
- **Keep out-of-repo absolute paths distinct in `OverviewPopover` (`ui/src/OverviewPopover.tsx:107-131, 267`):** Don't strip leading `/` on absolute paths outside `projectPath` (avoiding collisions with project-relative paths).
- **Handle terminal EOF while unmounted (`ui/src/TerminalPane.tsx:157-163, 375`):** Track PTY EOF at the session/workbench level so a shell exiting while the right sidebar is collapsed or another session is active closes the persisted terminal tab instead of spawning a fresh PTY on return.

### Left Sidebar Filter Menu, Resize & Preview Card (`FR #4, #28–30`)
- **Keyboard navigation & viewport clamping on filter menu (`ui/src/Shell.tsx:1679-1681, 3074`):** Focus first/checked item on keyboard open, support arrow keys, dismiss when focus leaves menu/trigger, and cap menu height with vertical scrolling on short viewports.
- **Reserve split-mode width on window shrink (`ui/src/Shell.tsx:176, 197-198`):** Reserve `520px` (280px main + 240px right pane) when split layout is open so shrinking to ~`920px` with a wide stored left-sidebar width doesn't clip the right edge.
- **Re-clamp `.session-preview-card` on live `/fyi` growth (`ui/src/Shell.tsx:617-635`):** Attach a `ResizeObserver` while the card is open (or bottom-anchor for lower rows) so a live `/fyi` update growing a bottom-row card never pushes it offscreen.

### Composer `@` Completion, Effort Flyout & Hotkeys (`FR #15, #19, #27`)
- **Stale suggestion & focus preservation in `@` completion (`ui/src/Composer.tsx:1390-1417, 2307`):** Clear stale rows when a mixed query loses its last catalog match, preserve explicitly arrow-navigated selection when debounced file results merge in, invalidate pending file-search results on `Escape`, and require a valid collapsed non-chip caret token for `@` acceptance.
- **Reposition `.effort-flyout` on window resize (`ui/src/Controls.tsx:341`):** Re-run `positionFlyout` on window `resize` while the model picker is open.
- **Hotkeys migration & displaced-default restoration (`ui/src/keys.ts:470-475, 1000-1004`):** Add `toggleTerminal: ["Meta+KeyJ"]` to legacy default migration (non-Mac), and recompute the effective keymap via the two-pass resolver on `rebind()` so removing a conflict restores a displaced default immediately without reload.

---

## 3. Nix Development Environment

- **Add a root `flake.nix` dev shell for the non-Rust build tools, keeping Rust system-level.** Include `nodejs_24` (needed by `tsc`, `vite`, and Playwright), `python3` (for `scripts/*.py` and `crates/pt-wire/scripts/gen_inventory.py`, stdlib only), and a prebuilt pnpm. Leave `cargo`/`rustc`/clippy to the system (the repo has no `rust-toolchain.toml`). macOS system tools (`sips`, `iconutil`, `codesign`, `lsof`, `curl`, bash, Xcode CLT linker) stay outside the shell. Optionally add `.envrc` with `use flake` using the same nix-direnv 3.0.5 pattern as `/Users/timo/src/buck2/.envrc`; commit `flake.lock`.
- **pnpm must be a prebuilt download, not a source build.** Current nixpkgs (`f13cc2263`, nixpkgs-unstable) maps `pkgs.pnpm` to `pnpm_12` 12.9.0, which is a Rust rewrite built with `rustPlatform.buildRustPackage` (needs aws-lc/sqlite). It happens to be substitutable from cache today, but a cache miss would compile it. Prebuilt-only options:
  - **Recommended (simplest): `pkgs.pnpm_11` (11.27.0).** Nixpkgs fetches the `pnpm-11.27.0.tgz` npm tarball and only symlinks the JS; no build step, and it bundles `nodejs-slim` 24.22.3. Verified `pnpm --dir ui check` passes with this pnpm and the existing v9 lockfile; also matches the pnpm 11 behavior documented in `docs/workflow.md`.
  - **Alternative: package the upstream standalone binary.** pnpm 12 publishes `pnpm-darwin-arm64.tar.gz` (e.g. v12.30.1) containing a Mach-O `pnpm` plus `dist/`; install it with `fetchurl` + `stdenvNoCC`. Verified nixpkgs pnpm 12.9.0 accepts the existing v9 lockfile (`pnpm install --lockfile-only --frozen-lockfile`). Supporting x64/Linux needs per-platform URLs and hashes, and pnpm 12.9.0 prints an update notice.
- **Remaining setup downloads stay outside Nix:** run `pnpm --dir ui install --frozen-lockfile`, then `pnpm --dir ui exec playwright install webkit` once (see `ui/README.md`). WebKit lives in `~/Library/Caches/ms-playwright`, and the `chrome` Playwright project uses system-installed Chrome.

---

## 4. macOS `.app` Environment Hydration

- **Finder / Dock launches lose shell environment variables.** A `.app` started through LaunchServices gets launchd's minimal environment, not variables exported in the user's shell config. The Polytoken daemon requires every environment variable referenced in `~/.config/polytoken/config.yaml` (e.g. provider API keys written as `${PROVIDER_API_KEY}`) to be present. Running `scripts/dev-macos-app.sh` or the bare binary from a terminal inherits the variables and hides the problem.
- **Current code only hydrates `PATH`.** `crates/pt-fleet/src/env.rs` builds an augmented `PATH` for Finder launches, and `LocalHostProvider::apply_env` (`crates/pt-fleet/src/local.rs:300`) adds `POLYTOKEN_DATA_PATH` before spawning `polytoken` for `new`, `continue`, and `export-session`. The child process otherwise inherits the app's launchd environment, so those provider keys are missing.
- **Fix in Rust when the app starts (or when `pt-fleet` spawns `polytoken`), keeping values out of logs and JS:**
  - **Preferred narrow option:** resolve the `config.yaml` path (respect `POLYTOKEN_CONFIG_PATH`, `XDG_CONFIG_HOME`, then `~/.config/polytoken`), extract `${VAR}` / env references from the YAML, look up only those names via a bounded login-shell environment query (e.g. `"$SHELL" -lic 'env -0'`, parse NUL-delimited), and pass the resolved values to `polytoken` spawns through `Command::env`. Avoid importing the entire shell environment and never print values. Add explicit missing-variable diagnostics.
  - **Broader option:** hydrate the app's own environment once with the login shell's exported variables so `polytoken` and PTY children inherit them; handle shell startup noise, timeouts, and env precedence carefully.
  - Avoid relying on a LaunchAgent plist or manually launching from a terminal unless we only want a workaround; those do not fix Finder launches for normal use.
- **Acceptance:** launch the built `.app` from Finder with a temp/isolated `HOME` and a `config.yaml` that references a test variable exported only in the login shell, then create/resume a session successfully without leaking the variable value into logs or UI state; also test the missing-variable error path.

---

## 5. Live Config and Credential Reload

- **Goal:** editing `~/.config/polytoken/config.yaml` (e.g. adding a provider that references a new env var) or rotating an API key should not require restarting the Polytome app. Reload the config and environment at runtime and refresh affected Polytoken daemons, ideally fully automatically with a convenient fallback.
- **Existing plumbing:** `/daemon-reload` is already callable from the Composer (`ui/src/Composer.tsx:2223`) and Settings (`ui/src/Controls.tsx:1613`) via `reload_daemon` (`ui/src/bridge-contract.ts:850`) → `BridgeRequest::ReloadDaemon` (`crates/pt-core/src/core.rs:3583`) → client `POST /reload` (`crates/pt-client/src/client.rs:1464`). Daemons emit `reload_queued` / `reload_completed` (`crates/pt-wire/src/generated.rs`), but the UI does not consume them yet. Nothing watches the Polytoken config directory; `FsWatcherManager` (`crates/pt-core/src/watcher.rs`) only watches project paths. Session idle state is already available on `SessionSummary.activity` (`turn_in_flight`, `active_job_count`, `active_service_count`, waiting interrogative; `ui/src/bridge-contract.ts:92`, computed in `core.rs`).
- **Implementation direction:**
  - Add a debounced watcher for the resolved Polytoken config directory/`config.yaml` in `pt-core` (respect `POLYTOKEN_CONFIG_PATH` / `XDG_CONFIG_HOME` / `~/.config/polytoken`, matching `themes.rs` and `prompt_history.rs`). On change, mark every affected daemon dirty and notify the UI. Decide whether SSH hosts (with their own configs) are out of scope.
  - Auto-reload dirty daemons once each is confirmed idle (no active turn, active jobs/services, or pending interrogative); when a dirty daemon later becomes idle, reload then. Do not interrupt active work. Keep dirty state and surface warnings/failures if `/reload` fails or reports problems; consume `reload_queued` / `reload_completed` to reflect progress.
  - For added or rotated env vars: before reloading, re-resolve the variables referenced by `config.yaml` through the section 4 login-shell hydration path so the daemon receives new values. A key rotation that leaves `config.yaml` unchanged needs an explicit "Reload config & environment" action (or a watched env source), since shell environment changes are otherwise undetectable.
  - UX: show an unobtrusive stale indicator on the session (header/sidebar/overview) that reloads on click and explains its state (queued behind an active turn, failed with reason); full-auto-reload is the preferred primary path.
- **Acceptance:** config edits while idle auto-reload without restarting the app; edits during an active turn wait for idle without disrupting the turn; newly added or rotated env vars are picked up; broken config or failed reload remains visibly stale and retryable; verify with isolated `HOME`/config state and `pt-sim` fixtures, and keep manual `/daemon-reload` working.
