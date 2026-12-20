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
