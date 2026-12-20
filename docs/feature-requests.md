# Polytome · Feature Requests & Bug Reports (UX Polish Pass)

**Implemented · FR 1–30.** This is the original request record. The observations and line numbers below describe the pre-change baseline. See [follow-ups](follow-ups.md) for review fixes and open work.

Captured 19 December 2026. Reference baselines inspected locally (read-only):
- **Codex (`ChatGPT.app` v26.1215.41732)** — `Contents/Resources/app.asar` and `webview.asar`
- **Antigravity (`Antigravity.app` v2.42.0)** — operator screenshots (empty right sidebar, composer, model/effort flyout)
- **Polytome** — current `ui/src/` and `crates/`

---

## Bugs

### 1. Queued prompts remain visible in the GUI after being sent (including `Esc` immediate submit)
- **Observed behavior:**
  - After a queued prompt is actually delivered and appears in the transcript, its row stays visible inside the composer with `Edit` and `Withdraw` buttons.
  - Pressing `Esc` to immediately submit a queued prompt leaves the queued row displayed with `Edit` / `Withdraw`. Clicking `Withdraw` then fails with:
    `Could not withdraw queued prompt: RpcCallError: queue_revision_conflict · queued input changed: expected revision 6, current revision 7`.
- **Where in Polytome:**
  - `crates/pt-client/src/reducer.rs:3242-3276` (`SyncRecordKindV1::PromptQueued`, `QueueChanged`, `QueueItemRemoved`)
  - `crates/pt-client/src/reducer.rs:2395-2412` (`queued_inputs()`)
  - `ui/src/live.ts:769-782` (applies `e.queued_inputs` from turn deltas)
  - `ui/src/Composer.tsx:1940-1960` (renders `p.view.queued_inputs`)
- **Root-cause lead & fix direction:**
  - `SyncRecordKindV1::QueueItemRemoved` mutates `sync.queue.items.retain(...)` **without emitting any delta event**, and `SyncRecordKindV1::PromptQueued` also emits no delta event.
  - `SyncRecordKindV1::QueueChanged` updates `sync.queue.revision` and only clears `sync.queue.items` when `body.size == 0`; if an item is dequeued/submitted while another remains (or if `QueueItemRemoved` / `UserMessage` arrives without a matching `QueueChanged`), `queued_inputs` and `queue_revision` in the UI go stale.
  - Ensure every queue mutation (`PromptQueued`, `QueueItemRemoved`, `QueueChanged`, and dequeued `UserMessage` / `TurnStarted`) reconciles `sync.queue.items` + `sync.queue.revision` and emits a state update to the frontend (even if no turn delta is otherwise emitted).

### 2. Sent user image attachments are not displayed in chat history
- **Observed behavior:** Images attached in the composer are delivered to Polytoken, but they do not render in the chat transcript history.
- **Where in Polytome:**
  - `crates/pt-bridge/src/lib.rs:520-526` (`UserPromptSummary` only has `images_count: Option<u32>`)
  - `crates/pt-client/src/reducer.rs:2956-2964` (drops `body.attachments` when building `UserPromptSummary`, keeping only `body.attachments.len()`)
  - `ui/src/Transcript.tsx:1521-1523` (only renders `{q().images_count ? " · " + q().images_count + " images" : ""}` as plain text)
- **Fix direction:**
  - Carry attachment metadata (`attachment_id`, `media_type`, and/or inline base64 for live turns) on `UserPromptSummary` instead of only a count.
  - Render image thumbnails inside the user prompt bubble in `Transcript.tsx`, fetching persisted attachments via the existing `read_attachment` RPC (`ui/src/bridge-contract.ts:879`) and wiring click-to-preview to the same fullscreen lightbox as composer attachments (see #16).

### 3. Spurious highlight border around transcript after sending a queued prompt
- **Observed behavior:** Pressing `Enter` to send a prompt (observed when queued; check idle sessions too) leaves the composer focused, but displays a highlight border around the transcript. Clicking the transcript does not show that border, and the border disappears as soon as the user types anything.
- **Where in Polytome:**
  - `ui/src/Transcript.tsx:2714-2716` (`.thread.scroll` has `tabIndex={-1}`)
  - `ui/src/Transcript.tsx:2050-2057` (`jumpToLatest()` calls `el.focus({ preventScroll: true })`)
  - `ui/src/style.css:227-230` (global `:focus-visible { outline: 2px solid var(--gold); outline-offset: -1px; }`)
- **Fix direction:**
  - Reproduce with keyboard `Enter` submission during an active turn. Programmatic focus (or transient focus transfer to `.thread` on send/scroll-pinning before returning focus to `[data-composer]`) triggers WebKit's `:focus-visible` ring on `.thread` because the last user input was a keypress (`Enter`).
  - Keep focus on `[data-composer]` throughout prompt submission without transiently focusing `.thread`, and suppress `:focus-visible` outline on `.thread.scroll` when not explicitly keyboard-navigated.

---

## Left Sidebar

### 4. Move left sidebar filter buttons into a filter menu
- **Request:** Replace the inline filter chip row in the left sidebar with a compact filter dropdown/popover menu.
- **Current Polytome:** `ui/src/Shell.tsx:103-121, 2025-2057` renders `.sidebar-filters` / `.filter-chip` / `.filter-count` for `all | waiting | running | unread | failed` (`ui/src/style.css:1275-1301`).
- **Codex reference (`webview.asar` `792831` / `749749`):** Single transparent icon button (`bkPj`, `aria-label="Chat sidebar options"`) opening a popover menu with `Organize sidebar`, `Sort by`, `Filter by` (checkbox items with `closeOnSelect: false`), and `Collapse all projects`.
- **Implementation direction:**
  - Replace `.sidebar-filters` with a single filter menu icon button in the sidebar header (showing an active indicator/badge when a non-`all` filter is active).
  - Inside the menu, offer Polytome's activity filters (`All`, `Waiting`, `Running`, `Unread`, `Failed`) with live counts, plus a quick clear-filter action.

### 5. Remove "Clear all unreads" button; consider Codex-style "View activity" bell
- **Request:** Remove the standalone `"Clear all unreads"` button below the filters. Optionally replace with Codex's `"View activity"` bell button when `>= 2` unread sessions exist.
- **Current Polytome:** `.sidebar-clear-unreads` at `ui/src/Shell.tsx:2058-2067` (`clearAllUnreads()` at `:1494-1523`, `unreadCount` at `:1575-1577`; also registered as a command palette action at `:1613-1620`).
- **Codex reference (`webview.asar` `792831` `sC`/`sw`/`ys6k`):**
  - Bell icon button (`aria-label="View activity"`, `"View activity, needs attention"` when `>= 1` session needs attention, `"Turn off activity view"` when active; shortcut `Cmd+Alt+U`).
  - Auto-opens a dismissible coachmark when **`>= 2` unread threads** exist (`"See chats that are unread, active, or awaiting a response"`).
  - Clicking toggles **Activity view** (replacing the sidebar list with `Priority` [unread/active/awaiting], `Pinned`, and `Recent` sections) and exposes an options menu containing `Mark all as read`.
- **Implementation direction:**
  - Remove `.sidebar-clear-unreads` from the sidebar (keep `Clear all unreads` available in the command palette and/or inside the Activity view options menu).
  - Add a compact `"View activity"` bell button that appears/highlights on unread/attention sessions (surfacing when `>= 2` unread sessions exist) and toggles a priority/activity-focused sidebar view.

---

## Right Sidebar, Overview & Terminal

### 6. Remove the terminal "Repo root" dropdown
- **Request:** Remove the `"Repo root"` dropdown in the terminal pane unless it's genuinely important.
- **Current Polytome:** `ui/src/TerminalPane.tsx:377-397, 417-450` renders `.term-cwd-select` (`aria-label="Terminal working directory"`). It is **not** a multi-shell selector — Polytome only supports one terminal tab per session (`Workbench.tsx:92-96`, `RightSidebar.tsx:386-398`). It only switches `cwd` between repo root and `.workspaces/*`, which restarts the PTY and clears the buffer. When no `.workspaces/*` exist, it only contains `"Repo root"`.
- **Implementation direction:** Remove `.term-cwd-select` from `TerminalPane.tsx` (the user can `cd` in the shell if needed; if workspace switching is ever wanted later, only render it when `.workspaces/*` is non-empty, or omit entirely).

### 7. Terminal `Ctrl+D` should close the terminal immediately
- **Request:** Pressing `Ctrl+D` (or otherwise exiting the shell) should close the terminal tab instead of leaving it open with a `"Terminal closed" <Restart>` banner.
- **Current Polytome:** `ui/src/TerminalPane.tsx:174-185, 510-518` sets status to `closed` on PTY stream EOF and renders `.term-banner` (`"Terminal closed"` + `Restart`). Closing via tab `×` (`RightSidebar.tsx:368-379` → `Workbench.tsx:608-650`) removes the tab and hides the sidebar if it was the last tab, without disposing the PTY entry.
- **Implementation direction:** When the PTY exits cleanly (EOF / `Ctrl+D` — and optionally on any exit unless an error occurred), dispose the terminal entry and invoke `onCloseTab` for the terminal tab so it closes cleanly (and hides the right sidebar if no other tabs remain).

### 8. Remove top-right `Files` and `Terminal` buttons from the main view
- **Request:** Remove the `Files` and `Terminal` launcher buttons on the top right of the main conversation header; the right sidebar already exposes them when opened.
- **Current Polytome:** `ui/src/Workbench.tsx:1133-1182` renders `.workbench-launchers` / `.wb-launcher` populated from `session.attachments` (`live.ts:160, 190` injects `Files` and `Terminal`).
- **Implementation direction:** Remove `Files` and `Terminal` from the main chat header launcher strip (keep the Overview trigger and the right-sidebar toggle button).

### 9. Empty right sidebar styled like Antigravity
- **Request:** When the right sidebar is opened with no active tabs, show an Antigravity-style launcher rather than the current plain text + button list.
- **Current Polytome:** `ui/src/RightSidebar.tsx:483-513` renders `.rs-empty` (`"Select an item to inspect in the right sidebar."`) and `.rs-quick-list`. Closing the last tab currently hides the sidebar (`Workbench.tsx:628-633`).
- **Antigravity reference (operator Screenshot 1):**
  - Top: pill-shaped search input (`Search files or commands…` — adapted from `"Search or enter a URL"`, since general browsing is out of scope) with subtle double-ring focus accent and a `⋮` menu icon on the right.
  - Vertical quick-action list with clean monochrome line icons:
    - `Review` (opens JJ Diff / Changes)
    - `Open File` (opens File browser / fuzzy picker)
    - `Terminal` (opens integrated terminal)
    - *(Omit `Browser`, `Plugins`, and `Side Question` until/unless those exist in Polytome.)*
  - Below a vertical gap: `Background Tasks` section header with a subtle pill count badge (e.g. `1`) listing running/recent jobs and subagents with terminal/task icons, clickable to inspect in a tab.
- **Implementation direction:** Replace `.rs-empty` in `RightSidebar.tsx` with this layout, and allow opening the right sidebar (e.g. via `Cmd+Shift+B`) even when no tabs are open.

### 10. "Overview" popup card styled like Antigravity
- **Request:** Update the chat-header `"Overview"` popup card to mirror Antigravity's structure and show **`[Review / Files / Jobs]`** (mapping directly to existing Polytoken sidebar concepts).
- **Current Polytome:** `ui/src/OverviewPopover.tsx:41-77, 102-275`, mounted in `ui/src/Session.tsx:370-417` and triggered by `.wb-overview-trigger` (`Workbench.tsx:1138-1150`). Currently lists `Changes`, `Subagents / Jobs`, `Artifacts`, and `Uploads / Surfaces`.
- **Implementation direction:**
  - *(Note: Antigravity's `language_server` Hub UI bundle was not directly readable during static inspection; base layout on the operator's description and Screenshot 1's visual language.)*
  - Organize the Overview popover cleanly around three primary sections — **Review** (changed files / diff counts + open-diff action), **Files** (touched/referenced files, artifacts, uploads), and **Jobs** (subagents, background tasks, services with live status) — hiding empty sections cleanly and opening clicked items in the right sidebar.

---

## Editor, Markdown & Selection Comments

### 11. Markdown file editor defaults to editable rendered view (Obsidian style)
- **Request:** Opening a `.md` file should default to an editable rendered view (like Codex), not a read-only `"read"` view. Obsidian-style live preview ("show markdown control chars on the active line") is explicitly preferred.
- **Current Polytome:** `ui/src/Documents.tsx:1364-1376, 1408-1414` defaults `.md` files to `"read"` (`MarkdownView.tsx`), even though editable Obsidian-style `"live"` mode (`CodeEditor.tsx:820-864` + `ui/src/editor/markdown-live.ts:351`) is **already implemented**!
- **Codex reference (`webview.asar` `922649` / `367422`):** Defaults `.md` files to `"preview"`, which is an editable **CodeMirror 6** editor using Lezer Markdown syntax tree decorations (`HeaderMark`, `QuoteMark`, `ListMark`, `LinkMark`, `EmphasisMark`, `CodeMark`, etc.) that hide syntax markers outside the active selection/cursor line and reveal them on focus. Mode switcher offers `Preview` / `View source` / `Side by side`.
- **Implementation direction:** Change `FileViewer`'s default markdown mode in `ui/src/Documents.tsx:1364-1376` from `"read"` to `"live"` (still allowing toggle to `source` or `read` via `.md-mode-switch`). Verify cursor editing, checkboxes, and tables feel smooth out of the box.

### 12. Fix selection "Comment" round button text overflow
- **Request:** The floating `"Comment"` submit button when highlighting text in the sidebar has a round button with text overflowing outside it; replace the text with a single icon (checkmark, right arrow, etc.).
- **Current Polytome:** `Point` is mounted *inside* `.compose` (`Composer.tsx:1798-1820`), so its `.pin .row button.primary` (`ui/src/point.tsx:297-345`, labeled `"Add to draft"`) inherits `.compose .row button.primary` (`ui/src/style.css:1062-1072`), which forces `width: 32px; height: 32px; border-radius: 50%` (meant for the circular send button).
- **Implementation direction:**
  - Replace the `"Add to draft"` text inside `.pin` with a single Lucide icon (`Check` or `ArrowRight` / `CornerDownLeft`) with an accessible `aria-label` and tooltip.
  - Also scope `.compose .row button.primary` more tightly (e.g. `.compose-send`) so descendant popovers never accidentally inherit send-button dimensions.

### 13. Preserve composer scroll/display position when adding a selection to chat
- **Request:** Adding a text selection card to the composer currently jumps the composer's display position back to the start; it should stay where the user is.
- **Current Polytome:** `Point.add()` (`ui/src/point.tsx:147-153`) and `DiffViewer` (`ui/src/DiffViewer.tsx:1101-1127`) invoke `Composer`'s `insert()` (`ui/src/Composer.tsx:745-776`). `insert()` uses a previously `remember()`ed range (or appends), inserts the `.chip`, calls `el.focus()`, and replaces the browser selection without saving/restoring `el.scrollTop` or passing `preventScroll: true`. A stale remembered range or focus-triggered scroll can jump the composer viewport to the top.
- **Implementation direction:**
  - Capture `const prevScrollTop = el.scrollTop` before insertion, validate that any remembered range is still attached inside `el` (falling back to end-of-content rather than offset 0), call `el.focus({ preventScroll: true })`, and restore `el.scrollTop` (only scrolling minimally if the newly inserted chip itself is out of view).

### 14. Unify "Add to chat" and "Comment" on text selection with same-spot double-click submit
- **Request:** Combine `"Add to chat"` and `"Comment"` into one flow (empty comment = just add selection to chat, like Codex), with the **submit button positioned at the exact same screen coordinates as the initial `"Comment"` button** so a user can double-click to reference a selection immediately. The comment textarea should appear nearby and be auto-focused so typing works right away.
- **Current Polytome:** `ui/src/point.tsx:130-153, 182-189, 297-345` shows two buttons (`Add to prompt` and `Comment`). Clicking `Comment` opens a textarea + `Add to draft` button, and `pop()` adds `+10px` to `y` again on edit mode, shifting the button away from the cursor. `add()` already accepts an empty note.
- **Codex reference (`webview.asar` `PDHe` / `PI0d` / `whHh`):** Floating selection toolbar triggers `SelectionNoteInput` (`"Add an optional comment…"`) with `allowEmptySubmit: true` so submitting without text attaches the selection to chat.
- **Implementation direction:**
  - Show a single `Comment` button on text selection in `.pin`.
  - On click, record the button's exact `getBoundingClientRect()` (`left`, `top`, `width`, `height`), open the comment popover anchored so the circular icon submit button sits at the **exact same `(left, top)` coordinates**, place the textarea adjacent (left or above depending on viewport space), and auto-focus the textarea.
  - Submitting with empty text inserts the selection reference chip with no comment; submitting with text attaches the comment.
- **Unintended consequences / edge cases to watch for:**
  1. **Accidental empty submit on nervous double-click:** A user who accidentally double-clicks `Comment` will immediately insert the snippet without a comment and lose the chance to type a note (low severity since they can just type after the chip in the composer, or undo).
  2. **Viewport-edge clamping:** If the initial `Comment` button was already near the right or bottom edge of the window, expanding the textarea to the right/bottom would force clamping and move the submit button off the cursor. Anchor the textarea to the *left* or *above* the locked submit button position when near edges so the submit button never shifts.
  3. **Focus & DOM-swap race:** Replacing the `Comment` `<button>` element with a different DOM node on `click` can cause WebKit to swallow the second click of a fast double-click or blur the newly focused textarea on `mousedown` of the submit button. Keep the button element mounted (or handle `onPointerDown` with `preventDefault()` so clicking submit doesn't steal/jitter focus before `onClick` fires) and test fast double-click in Playwright WebKit.

---

## Composer

### 15. Composer visuals styled like Antigravity + layout tweaks
- **Request:** Adjust composer visuals to look like Antigravity's sleek unified card (operator Screenshots 3 & 4), with specific Polytome adjustments:
  - **Unified rounded container:** Put the bottom controls *inside* the composer container rather than in a separate external footer row (`Session.tsx:566-578` currently renders `SessionFooter` below `Composer`). Generous border-radius (~18–20px), clean dark slate surface, subtle border, circular send button on the right, `+` attachment button on the left.
  - **Model & Thinking effort picker (Screenshot 4):** Compact `ModelName Effort ∨` button (bold model name + muted effort label + chevron). Clicking opens a `Model` popover (with refresh icon if applicable) listing models with muted current effort and right chevron `>`, hovering/selecting a model opens a right-hand `Thinking effort` flyout submenu (`Low`, `Medium` ✓, `High`, `Extra` — mapped to Polytome's supported effort levels).
  - **Permission mode next to Model:** Place the permission mode control immediately next to the model selector (like current Polytome, *not* on the far right like Antigravity's `Turbo`). Keep facet selector nearby if still needed.
  - **Remove `Goal` from GUI:** Remove the `Goal` footer pill (`ui/src/Controls.tsx:1623-1644`). Rely on the `/goal` slash command (already wired at `ui/src/Composer.tsx:1570-1575`) to open the goal management popup for setting, pausing, resuming, and clearing.
  - **Project selector above composer in new-session draft only:** Move the project picker (`ui/src/Composer.tsx:169-179, 2290-2309`) *above* the composer card when composing a new-session draft, and **hide it completely** once a session is active (matching Codex's home/draft-only gating in `186351.fac2d3fbc5.js` / `359005.80a43c0241.js`).
  - **Keep MCP settings & cache warmth next to Context:** Keep the `MCP` settings button and cache warmth indicator (`Controls.tsx:1648-1699`) grouped neatly beside the circular context ring on the right side of the composer bar, just left of the circular send button.
  - **Remove Point-and-Comment & Send-Feedback-to-Builder buttons:** Remove both buttons from `ui/src/Composer.tsx:2258-2274` (keep `/feedback` slash command for Polytoken feedback intact).

### 16. Composer max height ≥ 40% of screen height
- **Request:** Make the composer grow much taller before scrolling — at least **40% of the viewport height**.
- **Current Polytome:** `ui/src/style.css:1043-1053` hardcodes `.compose [data-composer] { max-height: 200px; min-height: 48px; overflow: auto; }`.
- **Codex reference (`webview.asar` `0eb91555b5de.css`):** Caps at `25dvh` and snaps to whole line heights via `round(down, var(--frame-height-cap), 1lh)`.
- **Implementation direction:** Raise `--composer-max-height` to `40dvh` (optionally snapping to `1lh` increments via `round(down, 40dvh, 1lh)` with a `40dvh` fallback for WebKit versions without `round()`), and ensure the parent flex container lets the composer expand cleanly up to `40dvh` while keeping the transcript scrollable above it.

### 17. Typing ```` ``` ```` opens a visible code box in the composer (Obsidian-style markdown)
- **Request:** Typing ```` ``` ```` in the composer should open a visible code block (and support Obsidian-style inline markdown rendering in the composer).
- **Current Polytome:** `ui/src/Composer.tsx:2120-2145` uses a plain `<div contenteditable="true" data-composer>` with non-editable `.chip` DOM nodes serialized to `DraftPart[]` (`ui/src/drafts.ts:5-20`).
- **Codex reference (`webview.asar` `868961` / `749749`):** Uses **ProseMirror** + `prosemirror-unified` with a dedicated `code_block` node (`<pre data-composer-code-block><code class="hljs">`) with auto language detection and syntax highlighting; `Enter` inside a `code_block` inserts a newline rather than submitting the prompt.
- **Implementation direction:**
  - Evaluate migrating the composer editor to **CodeMirror 6** (already in `ui/package.json` with `markdown-live.ts`!) using widget decorations for `.chip` reference/paste nodes, OR adding a ProseMirror/CM6 fenced-code-block mode. CodeMirror 6 is attractive because Polytome already bundles `@codemirror/lang-markdown` and `markdown-live.ts`, giving Obsidian-style inline markdown + visible fenced code blocks with minimal extra bundle weight.
  - Ensure `Enter` inside an open fenced code block inserts a newline instead of sending the prompt, while `Cmd/Ctrl+Enter` or exiting the fence submits normally, and `DraftPayload` serialization remains lossless plain text + chips.

### 18. Attached images: click thumbnail for fullscreen preview, click `×` to delete
- **Request:** Clicking the body of an attached screenshot/image thumbnail in the composer should open a ~fullscreen preview; only clicking the actual `×` button should delete it.
- **Current Polytome:** `ui/src/Composer.tsx:1965-1980` wraps *both* the `<img>` thumbnail and the `×` inside a single `<button title="Remove image">` that deletes the image on click.
- **Codex reference (`webview.asar` `106147` `hL9c`):** Relative wrapper container holding two **sibling** buttons:
  1. Thumbnail `<button>` (`size-full`) wrapping `<img class="object-cover">` → opens `ImagePreviewOverlay` lightbox modal (with `Esc`/backdrop click to close and prev/next navigation when multiple images are attached).
  2. Remove `<button>` (`×`) positioned at `-top-0.5 -right-0.5` (`aria-label="Remove {filename}"`) → removes the attachment without triggering preview.
- **Implementation direction:** Split the thumbnail and `×` into sibling buttons in `Composer.tsx:1965-1980`, and add a lightweight fullscreen lightbox overlay (reusable for sent user-message images in `Transcript.tsx` per bug #2) with `Esc`, backdrop-click close, and prev/next keyboard navigation.

---

## Global UX: Hotkeys & Tooltips

### 19. Hotkeys audit — default unbound/conflicting actions to Codex shortcuts
- **Request:** Audit all Polytome actions that currently lack hotkeys (and check existing defaults), defaulting to Codex's keyboard shortcuts where Codex defines one (starting with `Cmd+Shift+B` for the right sidebar).
- **Current Polytome (`ui/src/keys.ts:53-82`, `CommandPalette.tsx:734-787`, `Shell.tsx:1579-1622`):**
  - Currently bound: `⌘K` search/palette, `⌘P` project, `⌥N` new session, `⌥A` archive, `⌘⇧T` reopen tab/archived, `⌥W` next waiting, `⌥U` next unread, `⌘[`/`⌘]` back/forward, `⌘⇧[`/`⌘⇧]` prev/next session, `⌥O` overview, `⌥Z` maximize pane, `⌘⌥←/→` prev/next pane, `⌘\` left sidebar, `⌘⇧D` right sidebar, `⌘J` terminal, `⌘⇧A` pointing, `⌥R` add selection ref, `⌥M` focus composer, `⌘⇧F` facet, `⌘⇧M` model/effort, `⌘⇧S` session/MCP settings, `⌘/` shortcuts, `⌘+`/`⌘-`/`⌘0` font size, `⌘1–9` visible sessions.
  - Currently **unbound** actions: Files / file tree, Review / Changes tab, Activity filter toggle, Mark read/unread, Clear all unreads, Pin/unpin session, Rename session, Close right-sidebar tab, Attach image/files, Settings/Appearance, Permission mode, Focus transcript/chat, Go to line.
- **Codex verified shortcut table (`ChatGPT.app/Contents/Resources/app.asar`):**

  | Action | Codex Default | Current Polytome | Recommendation |
  | --- | --- | --- | --- |
  | Right sidebar / cycle layout | `Cmd+Shift+B` | `Cmd+Shift+D` | Change default to **`Cmd+Shift+B`** |
  | Left sidebar toggle | `Cmd+B` (also `Cmd+Shift+S`) | `Cmd+\` | Adopt **`Cmd+B`** (keep `Cmd+\` alias if helpful) |
  | Toggle Files / file tree | `Cmd+Shift+E` | *(unbound)* | Bind **`Cmd+Shift+E`** |
  | Open Review / Changes panel | `Cmd+Alt+B` / `Ctrl+Shift+G` | *(unbound)* | Bind **`Cmd+Alt+B`** (or `Ctrl+Shift+G`) |
  | Toggle Terminal | `Cmd+J` / ``Ctrl+` `` | `Cmd+J` | Keep `Cmd+J` + add ``Ctrl+` `` |
  | Close active tab | `Cmd+W` | *(unbound)* | Bind **`Cmd+W`** (for right-sidebar tab when open) |
  | Reopen closed tab | `Cmd+Shift+T` | `Cmd+Shift+T` | Matches |
  | Next / Prev tab | `Cmd+Shift+]` / `Cmd+Shift+[` | `⌘⌥→` / `⌘⌥←` (sessions use `⌘⇧[`/`]`) | Check conflict with session nav (`Codex` uses `Cmd+Alt+[/]` for prev/next thread and `Cmd+Shift+[/]` for prev/next tab) |
  | Toggle Activity / Priority filter | `Cmd+Alt+U` | *(unbound)* | Bind **`Cmd+Alt+U`** |
  | Mark session unread | `Cmd+Shift+U` | *(unbound)* | Bind **`Cmd+Shift+U`** |
  | Clear all unreads | `Shift+Escape` | *(unbound)* | Consider **`Shift+Escape`** (careful vs Focus Main Chat) |
  | Pin / unpin session | `Cmd+Alt+P` | *(unbound)* | Bind **`Cmd+Alt+P`** |
  | Rename session | `Cmd+Alt+R` | *(unbound)* | Bind **`Cmd+Alt+R`** |
  | Archive session | `Cmd+Shift+A` | `⌥A` | Consider **`Cmd+Shift+A`** (once pointing button/mode is removed) |
  | Attach files / images | `Cmd+U` | *(unbound)* | Bind **`Cmd+U`** |
  | Settings / Appearance | `Cmd+,` | *(unbound)* | Bind **`Cmd+,`** |
  | Go to line (in editor) | `Cmd+L` | *(unbound)* | Bind **`Cmd+L`** |
  | Copy last code block | `Cmd+Shift+;` | *(unbound)* | Nice-to-have: **`Cmd+Shift+;`** |
  | Copy working directory | `Cmd+Shift+C` | *(unbound)* | Nice-to-have: **`Cmd+Shift+C`** |
  | Search files | `Cmd+P` | `Cmd+P` (project picker) | Keep `Cmd+P` deliberate per `docs/ux.md` (or align with `Cmd+Alt+Shift+O` for project picker) |

- **Implementation direction:** Update default bindings in `ui/src/keys.ts` (preserving user overrides in saved keymap config), wire handlers for currently unbound actions in `Shell.tsx` / `Workbench.tsx` / `Composer.tsx`, and surface all shortcuts in the `Cmd+/` sheet and tooltips.

### 20. Hover tooltips faster and larger (like Codex)
- **Request:** Hover tooltips on UI elements should appear much faster and be displayed larger and more legibly (like Codex).
- **Current Polytome:** Almost all controls (`Composer.tsx`, `Controls.tsx`, `RightSidebar.tsx`, `Workbench.tsx`, `Shell.tsx`) rely on native HTML `title="..."` attributes, which suffer from macOS/WebKit's ~1000ms+ delay and tiny system styling. There is no shared custom `<Tooltip>` component.
- **Codex reference (`webview.asar` `183223` / `b3d12022e3ce.css` / `4ee1ff793df8.css`):**
  - Custom Tooltip wrapper (Radix Tooltip) with **`150ms`** default open delay (`skipDelayDuration: 300ms` when moving between adjacent toolbar buttons).
  - **Typography & box:** `12px–13px` font size, `18px` line-height, `5px 12px` padding, `max-width: 320px`, generous border radius (`~10–12px`), `1px solid` subtle border, `box-shadow: 0 8px 18px rgba(15, 23, 42, 0.2)`.
  - **Shortcut hint:** Renders an inline `<kbd>` badge next to the tooltip label when the action has a keybinding.
- **Implementation direction:**
  - Build a shared Solid `<Tooltip>` component (portal-rendered with viewport collision clamping, `150ms` hover open delay, instant warm-hover transition across sibling buttons, `12.5–13px` text, `5px 12px` padding, `max-width: 320px`, optional `shortcut` `<kbd>` pill using Polytoken theme tokens).
  - Migrate native `title="..."` attributes across toolbar buttons, sidebar controls, composer pills, and right-sidebar tabs to `<Tooltip>`.

### 21. Wider transcript column (like Codex)
- **Request:** The conversation transcript feels too cramped; make it wider like Codex.
- **Current Polytome:**
  - `ui/src/style.css:473-479` caps `.prose` at `max-width: 720px` inside `.thread` (`padding: 22px clamp(16px, 4%, 48px) 44px`, `:267-271`).
  - `ui/src/style.css:1027-1034` caps `.foot, .note` (and composer column) around `min(760px, 94%)`.
- **Codex reference (`webview.asar` `4ee1ff793df8.css`):** Uses `--thread-content-max-width` scaling from `48rem` (`768px`) up to **`60rem` (`960px`)** (and `none` in wide/full modes), with the composer aligned to the same thread column variable.
- **Implementation direction:** Introduce a shared `--thread-max-width` CSS token (e.g. `min(920px, 100%)` or `60rem` / `960px`) and apply it consistently to `.prose`, `.compose`, `.todo-bar`, and `.foot` so the transcript and composer align cleanly and use available horizontal space without feeling cramped (while remaining responsive when the right sidebar is open).

### 22. Trim verbose copy on the "Edited N files" card
- **Request:** Change `"Edited x file(s) (via tools)"` to `"Edited x file(s)"` (delete `(via tools)`) and remove `"Shell edits excluded"` — both are too verbose.
- **Current Polytome:** `ui/src/Transcript.tsx:1201` (`{p.files().length === 1 ? "file" : "files"} (via tools)`) and `ui/src/Transcript.tsx:1209` (`<span class="turn-edits-note muted">Shell edits excluded</span>`).
- **Implementation direction:** Remove `(via tools)` from the heading and delete the `.turn-edits-note` `"Shell edits excluded"` span.

### 23. Auto-start daemon immediately when opening a stopped session from the sidebar
- **Request:** Clicking/selecting a session in the Polytome sidebar whose daemon is not running should start/resume it immediately instead of requiring a separate click on a `"Session stopped"` / `Resume` banner.
- **Current Polytome:** `ui/src/Session.tsx:196, 314, 418-420` checks `c.summary(session_key)?.lifecycle === "stopped"` and renders `.stopped-banner` (`"Session stopped"`) waiting for the operator to manually trigger `c.resume(summary.host_id, summary.session_id)` (`ui/src/live.ts:1768`).
- **Implementation direction:** When a stopped session is explicitly opened/selected in the sidebar (or via switcher/palette), automatically invoke `c.resume(summary.host_id, summary.session_id)` once (guarded against duplicate in-flight resumes, and NOT auto-restarting a session that was just archived by the user). Show a brief `"Starting session…"` status while the daemon comes up, falling back to an error + retry button only if startup fails.

### 24. `ask_user_question` (`Interview`) overlay layout, Markdown rendering, option highlight & auto-growing textarea
- **Request:** Four UX fixes for `ask_user_question` (`ui/src/Interview.tsx`, mounted at `ui/src/Session.tsx:583`, styled at `ui/src/style.css:714-760`):
  1. **Bottom-anchored collapsible overlay instead of full-screen:** Anchor the overlay at the composer and expand upward up to ~80% of the transcript height so the rest of the transcript remains visible behind/above it. Allow collapsing it down to a compact bar by clicking outside the overlay or clicking a down-arrow collapse button at the top (so the user can read the transcript and re-expand without losing answers).
  2. **Render Markdown:** Render `context` (and question/option descriptions where appropriate) through Polytome's sanitized Markdown renderer (`MarkdownView` / `marked` + `DOMPurify`) instead of plain text.
  3. **Stronger answer button highlighting:** Make selected `.option` answer buttons stand out much more clearly (stronger border, background tint, and/or check/accent indicator) so chosen options are unmistakable at a glance.
  4. **Auto-growing free-response field:** Auto-resize the free-response `<textarea>` (`style.css:724`) as the user types (up to a sensible max-height) instead of staying fixed at `min-height: 84px`.

### 25. `Cmd+W` closes active tab or transcript instead of the entire app
- **Request:** Pressing `Cmd+W` currently closes the entire `Polytome.app` window. It should close the selected right-sidebar tab if one is open; if no right-sidebar tab is open (only the transcript is visible), close the active transcript and navigate to the new-session draft view for that project (matching Codex).
- **Current Polytome:** `crates/pt-tauri/src/main.rs:90` includes `&PredefinedMenuItem::close_window(app, None)?` in the macOS Window menu, which intercepts `Cmd+W` natively before the webview receives it (unlike `Cmd+P`, which was explicitly omitted on `:51`). `ui/src/keys.ts` has no `closeTab` binding yet.
- **Implementation direction:**
  - Remove `PredefinedMenuItem::close_window(app, None)` from `build_app_menu` in `crates/pt-tauri/src/main.rs` (just like `File -> Print` was omitted for `Cmd+P`).
  - Register `closeTab` (`Cmd+W`) in `ui/src/keys.ts` and handle it in `Workbench.tsx` / `Shell.tsx`: if the right sidebar is open with an active tab, close that tab (`onCloseTab`); otherwise, if a live/stopped session transcript is open, switch to a new-session draft for the same project.

### 26. Fix ghost second `"Comment"` popup when clicking transcript to clear text selection
- **Request:** After selecting text in the transcript (showing the `.pin` comment button), clicking once in the transcript to clear the selection pops up a *second* comment button next to the click, requiring a second click to dismiss it. That second appearance must not happen.
- **Current Polytome:** `ui/src/point.tsx:182-189` listens to `window` `mouseup` and reads `getSelection().toString()` synchronously; when clicking inside an existing selection to clear it, WebKit fires `mouseup` before collapsing the selection, causing `select()` to call `pop(..., e.clientX, e.clientY, false)` a second time.
- **Implementation direction:** Defer selection inspection on `mouseup` by one microtask/frame (`requestAnimationFrame` or `setTimeout(..., 0)`), verify `!sel.isCollapsed && sel.toString().trim().length > 0`, and dismiss `.pin` cleanly on `mousedown` outside `.pin` / `selectionchange` when the selection collapses.

### 27. Composer `@` reference autocompletion (`@skill:`, `@m:`, `@mg:`, `@a:`, etc.)
- **Request:** Autocomplete Polytoken `@` references in the composer (not just `@path/to/file`).
- **Polytoken contract ([Prompting and Input](https://docs.polytoken.dev/using-polytoken/prompting-and-input)):**
  - Files: `@path/to/file`, `@./path`, `@../path`, `@~/path`, `@/path`
  - Skills: `@skill:<name>` (short form: `@s:<name>`)
  - Subagents: `@subagent:<name>` (short form: `@a:<name>`)
  - Models: `@model:<name>` (short form: `@m:<name>`)
  - Model groups: `@modelgroup:<name>` (short form: `@mg:<name>`)
  - Case-insensitive fuzzy matching in the completion popup above the composer.
- **Current Polytome:** `ui/src/Composer.tsx:1320-1410` handles slash commands and file-path `@` completion, but does not offer `@skill:`/`@s:`, `@subagent:`/`@a:`, `@model:`/`@m:`, or `@modelgroup:`/`@mg:` completions.
- **Implementation direction:** Feed skills, subagents, models, and model groups from the session catalog / boot state (`pt-bridge` `SessionCatalogState` + model list) into the `@` completion menu in `Composer.tsx`, supporting both full prefixes (`@skill:`, `@subagent:`, `@model:`, `@modelgroup:`) and short prefixes (`@s:`, `@a:`, `@m:`, `@mg:`) as well as bare `@<query>` fuzzy matching across categories.

### 28. Resizable left sidebar (able to be made tiny)
- **Request:** The left sidebar needs to be resizable via a drag handle; enforce a small minimum width (e.g. ~120–140px or compact icon/title width) so it can be made very narrow/tiny, and persist the chosen width.
- **Current Polytome:** Left sidebar width in `ui/src/Shell.tsx` / `ui/src/style.css` is fixed with no resize handle.
- **Implementation direction:** Add a vertical resize handle on the right edge of the left sidebar, updating width smoothly via a CSS custom property (`--left-sidebar-width`) with a small minimum width (e.g. `120px`) and reasonable max width, persisting width on `pointerup`.

### 29. Left sidebar session hover preview card (like Codex) showing current `/fyi` text
- **Request:** Hovering over a session row in the left sidebar should display a larger hover preview card (like Codex's), showing the session's full title, status/project, and its **current `/fyi` (`conversation_update`) text**.
- **Current Polytome:** Session rows in `ui/src/Shell.tsx` show truncated titles with native `title` tooltips; `fyi_updates` are stored on session view/summary state (`ui/src/live.ts`, `crates/pt-bridge/src/lib.rs` — verify whether `SessionSummary` exposes the latest `conversation_update` / `fyi` text so it works even for background sessions not currently open!).
- **Implementation direction:** Ensure the latest `/fyi` (`conversation_update`) text is available on `SessionSummary` (or live session cache), and render a portal-positioned Codex-style hover preview card to the right of the hovered sidebar row (short hover delay, clean card with title, project/status, and current `/fyi` update text).

### 30. Smooth right (and left) sidebar resizing
- **Request:** Resizing the right sidebar is currently super choppy; make resizing ultra smooth across the app without sacrificing correctness.
- **Current Polytome:** Inspect `ui/src/RightSidebar.tsx` / `ui/src/Workbench.tsx` resize drag handler — likely triggering Solid reactive state updates, `localStorage` writes, CodeMirror/xterm `fit()` reflows, or iframe pointer capture on every raw `pointermove` pixel.
- **Implementation direction:** During resize drag, apply width updates directly to a CSS custom property (`--right-sidebar-width` / `--left-sidebar-width`) batched via `requestAnimationFrame`, set `pointer-events: none` on iframes/xterm during drag (`data-resizing="true"`), and defer `localStorage` persistence + heavy terminal `fit()`/PTY resize RPCs to `pointerup` (or a light trailing throttle).
