# Polytome · Phase 2 Ordered Vertical-Slice Implementation Plan

**Synthesized from the 3-model council (`astra`, `opus`, `neon`)** · Grounded in `polytoken-gui` (`e36bd1fe`) and upstream `polytoken` (`v0.10.4` / `844bd923`).

> [!NOTE]
> **Implementation record · 20 December 2026.** S0, Groups A–C, D1–D5, Groups E–F and T, N1–N6, Z1 and basic Z2 rebinding are implemented. The original slice descriptions and verification gates remain below for reference.
>
> [Phase 3](phase3-plan.md) carries D6, Z2b, Z3, Z4 and Z9, including attended release checks. N7 and Z5 were dropped. The planned [transcript link changes](transcript-file-links.md) revise E2–E3.

---

## 1. Locked Architectural Decisions & Hard Invariants

These decisions are settled and apply to every slice:

- **Stack:** Stay on **Tauri v2 + Solid + Rust**. General in-app browsing is dropped (external `http(s)://` URLs open in the system browser; interactive HTML artifacts stay first-class in `sandbox.rs`). Zero new Tauri-specific APIs in `ui/src/` — all RPCs and bulk streams go through `pt-bridge` → `Core` → `transport.ts` (keeping an Electron sidecar swap cheap if ever needed later).
- **Layout:** Replace horizontal tiling (`Strip.tsx`) with a **3-column Codex-style workbench**: Left project/session sidebar | Main conversation | Optional tabbed right sidebar (`File`, `Diff`, `Artifact`, `Terminal`, `Job`/`Subagent`, late `Session Info`).
- **Deferred (out of scope now):** Side-chat / `/fork`, split conversations, Promote (until upstream Polytoken adds `/fork`); SSH file/terminal parity (keep `HostFs`/PTY traits clean and return explicit `unsupported_remote` for SSH hosts); PR autodetection, voice, deep links, scheduled tasks, remote control, MCP Apps.
- **Files, Editor & Markdown:** Local-first `HostFs` trait in Rust with SHA-256 compare-and-swap saves; **pure CodeMirror 6** (`@codemirror/lang-markdown` GFM + Lezer decorations) for code & Markdown (styled source + Obsidian-style live preview; tables render cleanly outside cursor and drop to raw Markdown on click; no ProseMirror/Milkdown re-serialization diffs); read-only `.md` in app context via `DOMPurify` while HTML artifacts stay strictly isolated in `sandbox.rs`.
- **JJ Workspaces & Transcript Links:** Rust resolver indexing repo root + `.workspaces/*` + session tool-touch evidence. If a workspace is removed, **auto-fallback to `<repo_root>/<rel>` with an `"Opened from repo root; workspace removed"` banner** (or `"File no longer exists"` + retained `DiffPreview` link if absent from root too).
- **Terminal:** `@xterm/xterm` (v6) behind a thin single-file adapter (`ui/src/terminal/XtermAdapter.tsx`, so swapping to `ghostty-web` later is isolated) + Rust `portable-pty` in `pt-core`. Session-scoped, survives session switches, killed on session archive or app quit, no `tmux`.
- **Prompt History & Search:** Share upstream `prompt_history` per-project format safely (re-read + atomic temp-file rename + upstream byte-compatibility fixture test) with `Ctrl+R`; local `rusqlite` FTS5 index over public `log.jsonl` payloads invalidated on rewind/compaction/delete.
- **Security & Testing:** Credentials and process control stay in Rust; artifact content stays isolated from app IPC; no compatibility shims for old Polytoken versions; tests run strictly against temporary `HOME`/`XDG_*`/config dirs, `pt-sim`, real local FS/JJ/SQLite/PTYs, and Playwright WebKit.

---

## 2. Overnight Execution Contract & Verification Gates

Keep each slice under **~800 changed lines** (excluding generated code/fixtures). One slice = one review request.

| Gate | Requirement |
| --- | --- |
| **R** | Focused `cargo test -p <affected-crate>` + `cargo clippy --workspace --all-targets --features pt-wire/cli -- -D warnings`. |
| **U** | `pnpm --dir ui check` (`tsc --noEmit`). |
| **W** | Focused Playwright WebKit tests against `pt-headless-host` + isolated `pt-sim` (assert success, failure/cancel recovery, recipient & draft stability). |
| **V** | Normal (`1340×870`) and narrow (`760×520`) WebKit screenshots saved as evidence. |
| **F** | Disposable filesystem / `jj` repo fixtures (including external writes and deleted workspaces). |
| **P** | Upstream format/schema check (`pt-check-compat` or upstream fixture test). |
| **🖐** | Attended native macOS check — **batch for Timo at handoff** (`NATIVE_PENDING`), never block the overnight loop on it. |
| **I** | Full integrated checkpoint (run after each milestone group: `pnpm --dir ui build`, `cargo test --workspace --exclude pt-tauri`, `clippy -D warnings`, `pt-check-compat`, full Playwright WebKit suite). |

### Autonomous Escape Hatches (Failure Policy)
- **Upstream `live_display` absent in reopened history (checked in E1):** Retain verified `write_target` attribution, persist observed live previews locally, document the exact contract limit — do not invent diffs.
- **Live Markdown table widgets destabilize editing (D6):** If not green after 2 fix rounds, cut D6, keep raw Markdown tables in Live mode, and mark deferred.
- **Safe CAS save or concurrent prompt-history write uncertain:** Refuse unsafe overwrite, preserve unsaved buffer / existing history file, surface a visible notice.
- **PDF iframe needs extra privileges or breaks in WKWebView (Z5):** Drop it immediately.
- **Two failed fix attempts on any single issue:** Park with minimal reproducer and move to an independent dependency-ready slice.

---

## 3. Dependency Graph & Priority Tiers

```mermaid
flowchart TD
    S0["S0 · Doc Reconciliation"] --> A1["A1 · StreamHub"]
    S0 --> A2["A2 · Command Registry"]
    S0 --> A3["A3 · Fixture Builder"]

    A2 --> B1["B1–B3 · Workbench & Tabs"]
    A3 --> B1

    B1 --> C1["C1–C3 · HostFs, Tree & Watcher"]
    A1 --> C1
    C1 --> D1["D1–D6 · CodeMirror 6 & Live Markdown"]

    A3 --> E1["E1–E4 · Evidence, Links & Artifacts"]
    C1 --> E1
    B1 --> E1

    B1 --> F1["F1–F4 · JJ Diff & Turn Changes"]
    E1 --> F1

    A1 --> T1["T1–T2 · PTY & xterm Terminal"]
    B1 --> T1

    A2 --> N1["N1–N7 · ⌘K, FTS5, Overview, History, Fonts"]
    C1 --> N1
    F1 --> N1
    T1 --> N1

    N1 --> Z1["Z1–Z5 · Late Cheap Wins & Z9 Final Release"]
```

- **P0 (Core IDE replacement):** `S0`, Group `A`, Group `B`, Group `C`, Group `D`, Group `E`
- **P1 (Daily power workflow):** Group `F`, Group `T`, Group `N`
- **P2 (Polish & cuttable extras):** `D6`, Group `Z`
- **Mandatory:** `Z9` (Final integrated checkpoint + signed macOS bundle + batched 🖐 list)

---

## 4. Ordered Vertical Slices

### Group 0 · Doc Reconciliation (P0)

#### `S0` · Reconcile Docs & Canonical Overnight Contract
- **Behavior & acceptance:** `AGENTS.md` keeps **only** durable architectural invariants (workflow/board rules removed). `docs/ux.md` matches `FEATURES.md` + locked decisions (3-column tabbed right sidebar, local terminal, CM6 Markdown, deferred side-chat/SSH, dropped browser). `PLAN.md` points to this plan. Workflow docs reference `timos-mac-mini` (`/Users/timo/src/polytoken-gui/.workspaces/msgboard`) with consistent Neon/Astra naming.
- **Boundaries:** Docs only (`AGENTS.md`, `docs/ux.md`, `PLAN.md`, `docs/workflow.md`, `docs/desktop-workflow.md`).
- **Depends on:** None.
- **Verify:** Grep confirms zero stale references (`horizontal strip`, `embedding a terminal`, `/Users/tfreiberg`); existing `U` + `R` green.

---

### Group A · Foundations (P0)

#### `A1` · Bulk Streaming Channel (`StreamHub`)
- **Behavior & acceptance:** Rust can push ordered byte/JSON frames on named streams with backpressure and overflow signaling; UI subscribes/unsubscribes without saturating `BridgeEvent`.
- **Boundaries:** Rust: `pt-core/src/stream_hub.rs`, `pt-bridge`, `pt-tauri` (v2 `Channel`), `pt-headless-host` (WS frames). Solid: `ui/src/transport.ts` (`subscribeStream`).
- **Depends on:** `S0`.
- **Verify:** `R` (ordering, overflow, close) + `U` + `W` (1 MB burst arrives in order over headless WS). **🖐** Same burst in bundled `.app`.

#### `A2` · Unified Command & Keymap Registry
- **Behavior & acceptance:** All existing keyboard shortcuts behave identically but live in one typed registry (`id`, `title`, `defaultKeys`, `when`, `handler`) ready for `⌘K` and later rebinding.
- **Boundaries:** Solid only: refactor `ui/src/keys.ts` + call sites in `Shell.tsx` / `Session.tsx`.
- **Depends on:** `S0`.
- **Verify:** `U` + `W` (all existing keyboard tests pass + duplicate-binding guard test).

#### `A3` · Shared Fixture Repo Builder & Scripted `pt-sim` Turns
- **Behavior & acceptance:** Test helper creates a temp `jj` repo with nested folders, repeated filenames, `.workspaces/a` and `.workspaces/b`, modified/deleted/multi-hunk files, interactive HTML with a button, GFM Markdown (tables + checkboxes), and PNG/SVG images. `pt-sim` scripts `write`/`edit`/`delete`/`pushd` tool results with `write_target` + `DiffPreview` (live & reopened).
- **Boundaries:** Rust: `pt-sim`. Solid/Tests: `ui/tests/fixtures/repo.ts`.
- **Depends on:** `S0`.
- **Verify:** `R` (`cargo test -p pt-sim`) + `W` (smoke test reopening scripted session).

---

### Group B · Codex-Style 3-Column Workbench (P0)

#### `B1` · Tabbed Right Sidebar for Existing Panes
- **Behavior & acceptance:** Main conversation sits center; optional right sidebar hosts typed tabs (`job`, `subagent`, `diff`, `artifact`, `plan`, `todos`, future `file`/`terminal`). Per-session tabs, active tab, and scroll positions persist across session switches and reloads. Main composer recipient never changes when inspecting tabs.
- **Boundaries:** Rust: `pt-bridge` + `pt-core/src/store.rs` (tab persistence namespace). Solid: new `ui/src/Workbench.tsx` + `ui/src/RightSidebar.tsx`; adapt `Documents.tsx`, `Shell.tsx`, `Session.tsx`.
- **Depends on:** `A2`.
- **Verify:** `R` + `U` + `W` + `V` (open job/diff/artifact, switch sessions, reload, assert draft/recipient stability).

#### `B2` · Remove Horizontal Strip & Full/Split/Hidden Layout Cycle
- **Behavior & acceptance:** Button + shortcut cycle right sidebar `hidden → split (resizable, width persisted) → full (maximized with compact floating composer editing the same session draft)`. Narrow windows default to `hidden` or `full`.
- **Boundaries:** Solid: delete `ui/src/Strip.tsx` and strip CSS; update strip-referencing tests.
- **Depends on:** `B1`.
- **Verify:** `U` + `W` + `V` (cycle all 3 states with draft + attachments + Escape order at normal & narrow sizes).

#### `B3` · Preview Tab, Pinning & Reopen Closed Tabs (`⇧⌘T`)
- **Behavior & acceptance:** Single-click opens/reuses one italic preview tab; double-click, edit, or starting a comment pins it. `⇧⌘T` reopens recently closed tabs (stack of 20 per session). Keyboard shortcuts cycle tabs.
- **Boundaries:** Solid only (`RightSidebar.tsx`, `keys.ts`).
- **Depends on:** `B2`.
- **Verify:** `U` + `W` (preview replacement, double-click pin, reopen 3 closed tabs in LIFO order across reload). **🖐** Verify `⇧⌘T` isn't hijacked by native macOS menu. *(Run Milestone `I` after B3.)*

---

### Group C · Local-First Filesystem, Tree & Watching (P0)

#### `C1` · `HostFs` Trait & Local Implementation
- **Behavior & acceptance:** Backend lists directories, stats, reads bounded text/image files with SHA-256 hash, writes atomically with compare-and-swap (`expected_hash` → `FileConflict{current_hash}` on mismatch), and builds a `.gitignore`-respecting file catalog that explicitly includes `.workspaces/*`. SSH hosts return explicit `unsupported_remote`.
- **Boundaries:** Rust: `pt-fleet/src/host_fs.rs` (`ignore`, `sha2`), `pt-bridge` (`FsList`, `FsRead`, `FsWrite`, `FsReadImage`, `FsCatalog`), `pt-core/src/core.rs`.
- **Depends on:** `S0`.
- **Verify:** `R` + `F` (`..` and symlink escape rejection, binary/size limits, CAS conflict never writes, `.workspaces/*` included, SSH returns `unsupported_remote`).

#### `C2` · File Tree Tab & Image Viewer
- **Behavior & acceptance:** Right-sidebar **Files** tab shows a lazy-loading folder tree of repo root + separate collapsible **Workspaces** group for `.workspaces/*`. Works **before the first prompt is sent** (no live daemon needed). Clicking text opens read-only line-numbered view; clicking PNG/JPG/GIF/WebP/SVG opens inline `ImageViewer` with zoom/fit. SSH sessions display `"Not available over SSH yet"`.
- **Boundaries:** Solid: `ui/src/FileTree.tsx`, `ui/src/ImageViewer.tsx`, `ui/src/Documents.tsx`, `bridge-contract.ts`, `responses.ts`.
- **Depends on:** `B3`, `C1`, `A3`.
- **Verify:** `U` + `W` + `V` + `F` (draft session with no daemon: expand nested folders, open file, jump to line 40, view image, keyboard tree nav).

#### `C3` · File Watching & External-Change Notifications
- **Behavior & acceptance:** Clean open files reload in place on external disk changes; dirty open files show an inline banner (`Changed on disk · Reload · Keep mine`). File tree updates as files are added/removed.
- **Boundaries:** Rust: `notify` watcher in `pt-core/src/watcher.rs` publishing over `A1` `StreamHub` (scoped to open files + expanded dirs). Solid: `FileTree.tsx`, `Documents.tsx`.
- **Depends on:** `A1`, `C2`.
- **Verify:** `R` (debounce) + `U` + `W` + `F` (external write while file open, both clean and dirty states).

---

### Group D · CodeMirror 6 Editor & Live-Preview Markdown (P0; D6 cuttable)

#### `D1` · CodeMirror 6 Read-Only Viewer
- **Behavior & acceptance:** Text/code files render in CodeMirror 6 with lazy-loaded language packs (Rust, TS/JS, JSON, YAML, TOML, CSS, HTML, Python, Shell, Markdown), Polytoken theme CSS vars, in-editor `⌘F`, and jump-to-line highlight.
- **Boundaries:** Solid: add `@codemirror/*` packages; new `ui/src/CodeEditor.tsx`.
- **Depends on:** `C2`.
- **Verify:** `U` + `W` + `V` (10k-line file open performance, jump-to-line, `⌘F`, theme switch).

#### `D2` · Editing & Compare-and-Swap Save Conflict UX
- **Behavior & acceptance:** Typing auto-pins preview tab and marks dirty; `⌘S` saves via `FsWrite` CAS. Concurrent agent/external edit triggers inline conflict banner (`Reload · Compare · Overwrite`) where `Compare` opens disk-vs-buffer diff. Closing/archiving with dirty buffers prompts confirmation; buffers persist across session switches.
- **Boundaries:** Solid: `CodeEditor.tsx`, `RightSidebar.tsx`. Rust: `C1` `FsWrite`.
- **Depends on:** `D1`, `C3`.
- **Verify:** `R` + `U` + `W` + `V` + `F` (save happy path, simulated concurrent agent write → all 3 conflict actions, dirty-close guard). **🖐** Verify `⌘S` and Edit menu Undo/Redo/Copy/Paste in bundled `.app`.

#### `D3` · Read-Only Rendered Markdown in App Context
- **Behavior & acceptance:** `.md` files open cleanly rendered via `marked` + `DOMPurify` in app typography (GFM tables, task lists, callouts, folded frontmatter, repo-relative images, clickable relative links opening sidebar tabs). Mode switcher toggles `Read` / `Source`. HTML files remain strictly in `sandbox.rs`.
- **Boundaries:** Solid: `ui/src/MarkdownView.tsx`, `Documents.tsx`.
- **Depends on:** `D1`.
- **Verify:** `U` + `W` + `V` (XSS `<script>`/`onerror` stripped, relative link opens file tab, relative image renders).

#### `D4` · Styled Markdown Source Mode
- **Behavior & acceptance:** In `Source` mode, CM6 uses `@codemirror/lang-markdown` (GFM) + Lezer decorations to style headings, bold, italic, inline code, and dimmed syntax marks while keeping lossless byte-exact editing.
- **Boundaries:** Solid: `ui/src/editor/markdown.ts`, `CodeEditor.tsx`.
- **Depends on:** `D2`, `D3`.
- **Verify:** `U` + `W` (open → edit → undo → save produces byte-identical file; decoration classes present).

#### `D5` · Live Preview: Inline Elements & Checkboxes
- **Behavior & acceptance:** Adds `Live` mode (default editable mode for `.md`): hides formatting markers outside active cursor line/selection, styles headings/emphasis/links (`⌘`-click), renders inline images, and makes `- [ ]`/`- [x]` checkboxes clickable (mutating exact source text).
- **Boundaries:** Solid: `ui/src/editor/markdown-live.ts`, `CodeEditor.tsx`.
- **Depends on:** `D4`.
- **Verify:** `U` + `W` + `V` (cursor enters/leaves `**bold**` revealing/hiding marks; clicking checkbox writes exact `[x]` diff via CAS; zero unintended reformatting). **🖐** Verify macOS IME composition in Live mode.

#### `D6` · Live Preview: Rendered Tables *(Cuttable — P2)*
- **Behavior & acceptance:** GFM tables render as formatted blocks when cursor is outside them and drop to raw Markdown on click/arrow-in.
- **Boundaries:** Solid: `ui/src/editor/markdown-live.ts`.
- **Depends on:** `D5`.
- **Verify:** `U` + `W` (widget ↔ raw transition and cell edit). **Exit rule:** Cut & defer if not green after 2 fix rounds. *(Run Milestone `I` after D5/D6.)*

---

### Group E · Session Evidence, Transcript Links & HTML Artifacts (P0)

#### `E1` · Wire Verification Spike & Session Evidence Index
- **Behavior & acceptance:** **First step:** verify whether reopened v0.10.4 public history exposes `write_target` and `live_display` (or only live `ToolResultDaemonEvent`) and record the finding in the review request. Rust maintains a persisted per-session ordered evidence log `{prompt_id, turn_index, kind: write|edit|delete|read|cwd, abs_path, diff_preview?}` across main + subagent tool results, truncated cleanly on `POST /rewind`.
- **Boundaries:** Rust: `pt-client/src/reducer.rs`, `pt-core/src/evidence.rs`, `pt-core/src/store.rs`.
- **Depends on:** `A3`.
- **Verify:** `R` + `P` (live vs. reopened parity, rewind truncation, subagent tool inclusion).

#### `E2` · Clickable File Links & External URL Routing in Transcript
- **Behavior & acceptance:** Relative paths, `path:line[:col]`, absolute paths, and bare filenames in assistant prose and inline `<code>` (not fenced code blocks) render as clickable links with file icons; `http(s)://` URLs open directly in the system default browser. Rust `ResolveTranscriptPaths` resolves in priority order: explicit path → turn `write_target` → earlier session evidence → repo root + `.workspaces/*` catalog (ties broken by turn cwd then repo root). Clicking opens the file in the right sidebar at the line without disturbing the draft.
- **Boundaries:** Rust: `pt-core/src/file_links.rs`, `pt-bridge`. Solid: `ui/src/links.ts`, `ui/src/Transcript.tsx`.
- **Depends on:** `E1`, `C1`, `B3`.
- **Verify:** `R` (resolution priority table tests) + `U` + `W` + `F` (bare `notes.md` edited in `.workspaces/a` opens `.workspaces/a/notes.md`, not root; `path:line` jumps; fenced block unlinked; URL hits external opener stub).

#### `E3` · Ambiguity Chooser & Deleted Workspace Auto-Fallback
- **Behavior & acceptance:** Re-resolves on click. If live copies tie, opens best match with `"N other locations ▾"` chooser in tab header. If `.workspaces/<ws>/<rel>` was removed, **automatically falls back to `<repo_root>/<rel>` with an `"Opened from repo root; workspace removed"` banner**; if missing from root too, shows `"File no longer exists"` with a 1-click link to any retained `DiffPreview`.
- **Boundaries:** Rust: `pt-core/src/file_links.rs`. Solid: `ui/src/Documents.tsx`, `RightSidebar.tsx`.
- **Depends on:** `E2`. *(Never ship E2 without E3.)*
- **Verify:** `U` + `W` + `V` + `F` (delete `.workspaces/a` mid-session, test tie chooser, root fallback banner, and missing-everywhere `DiffPreview` view).

#### `E4` · Interactive HTML Artifacts End-to-End Verification & Discovery
- **Behavior & acceptance:** Clicking an agent-written `.html` link in transcript (or Overview) opens it in an isolated right-sidebar **Artifact** tab via `sandbox.rs` ticket (with a `"View source"` toggle to open in CM6). Refresh reloads from disk; pointing overlay attaches paired comment reference to draft. Strictly verified: scripts inside iframe have zero access to Tauri IPC, app origin, or paths outside allowed roots.
- **Boundaries:** Rust: `pt-core/src/sandbox.rs` (safe `.workspaces/*` + scratch path containment). Solid: `Documents.tsx`, `point.tsx`, `Transcript.tsx`.
- **Depends on:** `E2`.
- **Verify:** `R` (containment/CSP tests) + `U` + `W` + `V` (click HTML link → click button → edit & refresh → point at element → draft reference added; assert `window.__TAURI_INTERNALS__` & `parent` access fail). **🖐** Verify pointing inside bundled `.app` WKWebView. *(Run Milestone `I` after E4.)*

---

### Group F · Upgraded JJ Diff & Last-Turn Changes (P1)

#### `F1` · Diff File List, Hunk Jumping & Collapse-All
- **Behavior & acceptance:** Diff tab shows a changed-file list with status (`A`/`M`/`D`/`R`) and `+N -M` counts, click-to-scroll, `n`/`p` hunk jumping preserving scroll, Collapse/Expand All, and existing per-line draft commenting.
- **Boundaries:** Solid: split into `ui/src/DiffViewer.tsx`. Rust: `pt-fleet/src/jj.rs` if counts need exposing.
- **Depends on:** `B1`, `A3`.
- **Verify:** `U` + `W` + `V` + `F` (hunk jump, collapse all, line quote reaches draft with file/side/line).

#### `F2` · Side-by-Side Diff & Context Expansion
- **Behavior & acceptance:** Toggle between Unified and Side-by-Side (persisted; narrow view auto-uses Unified). `"Show N more lines"` expands surrounding context via `jj file show`. Per-line commenting works in both modes.
- **Boundaries:** Rust: `pt-fleet/src/jj.rs` (`jj_file_lines`), `pt-bridge`, `pt-core`. Solid: `DiffViewer.tsx`.
- **Depends on:** `F1`.
- **Verify:** `R` + `U` + `W` + `V` + `F` (toggle, context expansion, normal & narrow screenshots).

#### `F3` · Preset Comparison Menu
- **Behavior & acceptance:** Dropdown offers `Working copy (@)`, `Parent..@ (@-..@)`, `Base..@ (trunk()..@)`, workspace selector for `.workspaces/*`, and custom rev/range input. Invalid revspecs show JJ error inline.
- **Boundaries:** Rust: `pt-fleet/src/jj.rs`, `pt-bridge`. Solid: `DiffViewer.tsx`.
- **Depends on:** `F1`.
- **Verify:** `R` + `U` + `W` + `F` (all presets + invalid revspec error).

#### `F4` · `"Edited N files (via tools)"` Turn Card
- **Behavior & acceptance:** Completed turns with built-in tool edits render a compact inline card (`Edited N files (via tools) +a -b`, clearly noting shell edits excluded). Expanding shows files + bounded `DiffPreview`s; clicking a file uses `E3` rules; `"View working-copy diff"` opens JJ diff filtered to those paths and labeled `"Working copy · may include other edits"`. Rewind removes cards past the rewind boundary.
- **Boundaries:** Solid: `Transcript.tsx`, `DiffViewer.tsx`. Rust: `E1` evidence index.
- **Depends on:** `E1`, `E3`, `F3`.
- **Verify:** `U` + `W` + `V` + `F` (live vs. reopened parity, shell-created file excluded, rewind truncates card, deleted workspace handled). *(Run Milestone `I` after F4.)*

---

### Group T · Integrated Local Terminal (P1)

#### `T1` · Session-Scoped Rust PTY Manager
- **Behavior & acceptance:** Spawns `$SHELL -l` at repo root (or selected `.workspaces/*` dir), handles write/resize/kill, streams output over `A1` `StreamHub` (so bursts never lag `BridgeEvent`), kills cleanly on session archive or app quit (zero orphan processes). SSH hosts return `unsupported_remote`.
- **Boundaries:** Rust: `portable-pty` in `pt-core/src/pty.rs`, `pt-fleet/src/archive.rs` hook, `pt-tauri` quit hook, `pt-bridge` (`TerminalCreate/Write/Resize/Close/List`).
- **Depends on:** `A1`.
- **Verify:** `R` (echo round-trip, `stty size` resize, archive teardown, no orphan PID, SSH returns `unsupported_remote`).

#### `T2` · Terminal Tab (`@xterm/xterm` v6 Behind Thin Adapter)
- **Behavior & acceptance:** Right-sidebar Terminal tab (`⌘J` or `+`), repo-root default with `.workspaces/*` quick-switch dropdown, survives session switches, follows theme colors/fonts, supports copy/paste & clickable web-links, shows `"Terminal closed"` cleanly on session archive.
- **Boundaries:** Solid: add `@xterm/xterm` v6 + `fit` + `webgl` + `web-links`; **only** `ui/src/terminal/XtermAdapter.tsx` imports `@xterm/*` (isolating future `ghostty-web` swap); wire into `RightSidebar.tsx`.
- **Depends on:** `T1`, `B3`.
- **Verify:** `U` + `W` + `V` (`printf`, resize, session switch preserves buffer, 50k-line burst doesn't lag session events, archive kills PTY). **🖐** Verify `jj log` TUI paging, `⌘C`/`⌘V`, IME, and clean teardown on app quit in bundled `.app`. *(Run Milestone `I` after T2.)*

---

### Group N · Navigation, Search, Overview, Prompt History & Fonts (P1)

#### `N1` · Unified `⌘K` Palette (Sessions & Actions)
- **Behavior & acceptance:** `⌘K` opens unified palette with grouped Sessions + Actions (fed by `A2` registry, showing shortcuts); `⌘P` stays Project Picker. Escape restores focus to composer.
- **Boundaries:** Solid: `ui/src/CommandPalette.tsx`, `Shell.tsx`.
- **Depends on:** `A2`.
- **Verify:** `U` + `W` + `V` (fuzzy match, action execution, Escape/focus restoration).

#### `N2` · Files in `⌘K`
- **Behavior & acceptance:** Adds Files section to `⌘K` backed by `C1` `FsCatalog` (recently opened first, workspace prefix shown for repeated filenames). Enter opens preview tab; `⌘Enter` pins it.
- **Boundaries:** Solid: `CommandPalette.tsx`.
- **Depends on:** `N1`, `C2`.
- **Verify:** `U` + `W` (workspace disambiguation, ranking under 100ms on large catalog).

#### `N3` · Local SQLite FTS5 Cross-Session Search
- **Behavior & acceptance:** Adds Text section to `⌘K` + full search view over local saved conversations (`sessions-v1` public `log.jsonl` payloads). Clicking a hit opens/resumes the session, scrolls to the exact message, and highlights the match. Rewind, compaction, clear, and delete re-index/invalidate immediately; unknown log format version surfaces an inspectable error rather than silently skipping.
- **Boundaries:** Rust: `rusqlite` (bundled FTS5) in `pt-core/src/search.rs`, `pt-bridge` (`SearchConversations`). Solid: `CommandPalette.tsx`, `Transcript.tsx`.
- **Depends on:** `N1`.
- **Verify:** `R` (FTS5 indexing, rewind invalidation, unknown format error) + `U` + `W` (search → jump → highlight).

#### `N4` · Sidebar Pinning & Activity Filters
- **Behavior & acceptance:** Pin projects and sessions (persisted across reload; sessions reuse star); filter chips (`All`, `Waiting`, `Running`, `Unread`, `Failed`) keep row order stable.
- **Boundaries:** Rust: `pt-core/src/store.rs`. Solid: `Shell.tsx`.
- **Depends on:** `B1`.
- **Verify:** `R` + `U` + `W` + `V` (pin persistence, filter combinations, narrow layout).

#### `N5` · Overview Popover & Compact Todo Bar
- **Behavior & acceptance:** Compact chat-header Overview popover lists Changes (`F4`), Subagents/Jobs, Artifacts (`E1`), and Uploads (hiding empty groups; clicking opens right-sidebar tab). Compact expandable `"N/M steps"` todo bar sits above the composer.
- **Boundaries:** Solid: `ui/src/OverviewPopover.tsx`, `ui/src/TodoBar.tsx`, `Session.tsx`.
- **Depends on:** `F4`, `B3`.
- **Verify:** `U` + `W` + `V` (scripted turn with todos, subagent, HTML artifact; popover opens right tabs; empty groups hidden).

#### `N6` · Shared Upstream Prompt History & `Ctrl+R`
- **Behavior & acceptance:** Reads/writes Polytoken's per-project `prompt_history` files (`re-read + atomic temp-file rename`; never overwrites an unparseable file — falls back read-only with notice). `Ctrl+R` opens inline reverse-incremental search in composer; Escape restores stashed draft with attachments.
- **Boundaries:** Rust: `pt-core/src/prompt_history.rs`, `pt-bridge`. Solid: `Composer.tsx`.
- **Depends on:** `S0`.
- **Verify:** `R` + `P` (byte-level fixture compatibility test against upstream `prompt_history.rs` added to `pt-check-compat` + concurrent-append test) + `U` + `W` (`Ctrl+R` cycle, accept, Escape draft restore). **🖐** Verify interop with real `polytoken` TUI on local project.

#### `N7` · Text & Code Font Overrides *(Cuttable — P2)*
- **Behavior & acceptance:** Preferences allow overriding proportional text font and monospace code font family/size on top of Polytoken themes (`themes.rs`), applied consistently to transcript, CM6 editor, and xterm terminal.
- **Boundaries:** Rust: `ClientPreferences` in `pt-bridge`/`pt-core`. Solid: `Shell.tsx`, `style.css`, `CodeEditor.tsx`, `XtermAdapter.tsx`.
- **Depends on:** `D1`, `T2`.
- **Verify:** `U` + `W` + `V` (computed font-family verified across all 3 surfaces). *(Run Milestone `I` after N7.)*

---

### Group Z · Late Cheap Wins & Final Release Checkpoint (P2 / Mandatory Z9)

| Slice | Deliverable | Boundaries | Depends on | Verify |
| --- | --- | --- | --- | --- |
| **`Z1`** | **Open in External Editor** (local files/projects via `$VISUAL` / `code -g path:line` / `open`) | `pt-core`, `FileTree.tsx`, `Documents.tsx` | `C2` | `R` (opener stub) + `U` + `W`. **🖐** Real launch. |
| **`Z2`** | **Shortcut Search & Rebinding** (filterable table, rebind, conflict detection, reset defaults) | `keys.ts`, `Shell.tsx` | `A2`, `N1` | `U` + `W` (rebind, conflict, reset). |
| **`Z3`** | **Read-Only Session Info Tab** (plugins, skills, MCP, LSP, effective tools, permissions via existing routes) | `ui/src/SessionInfo.tsx`, `RightSidebar.tsx` | `B3` | `U` + `W` (against `pt-sim` MCP/plugin fixtures). |
| **`Z4`** | **Agent Edits Across Earlier Turns** (optional per-turn filter in Diff/Changes tab built on `E1`/`F4`; operator is skeptical of per-turn diff filtering, preferring agents ending turns with clickable commit-range IDs for real workflows and finding per-turn diff useful only for quick ad-hoc sessions) | `turnDiff.ts`, `DiffViewer.tsx` | `F4` | `U` + `W` (multi-turn fixture). |
| **`Z5`** | **Free Native PDF Preview** (`application/pdf` in `sandbox.rs` iframe; drop if non-trivial) | `pt-core/src/sandbox.rs`, `Documents.tsx` | `C2`, `E4` | `R` + **🖐** Bundled `.app` WKWebView check. |
| **`Z9`** | **Final Integrated Release & Signed Bundle** (full `I` checkpoint + `./scripts/build-macos-app.sh` + `codesign --verify --deep --strict` + end-to-end journey tests + batched 🖐 checklist for Timo) | All crates + `ui/` | All landed slices | `I` + signed `.app` + handoff summary. |

---

## 5. Parallel Tracks & Overnight Handoff

- **Safe parallel work while Astra reviews an in-flight slice** (obeying the "at most 1 extra independent change" rule): `C → D`, `T`, `N1/N4/N6`, and `E/F` (once `A3` lands).
- **Recommended cut order if overnight budget runs short:** `D6` → `Z5` → `Z1–Z4` → `N7`.
- **Batched attended macOS checks (`🖐`) for Timo at handoff:** `A1` (Channel burst), `B3` (`⇧⌘T` menu collision), `D2` (`⌘S` + Edit menu in CM6), `D5` (IME in Live Markdown), `E4` (WKWebView artifact pointing), `T2` (`jj log` TUI + `⌘C`/`⌘V` + quit teardown), `N6` (TUI history interop), `Z1` (external editor launch), `Z5` (native PDF iframe).
