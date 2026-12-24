# Polytome · Phase 3 Overnight Implementation Plan (Deferred Capabilities & Late P2)

Synthesized from the council audit (`neon` + `opus`; `astra` exited twice on a harness `exit_tool` error) and operator decisions on 19 December 2026.

> [!NOTE]
> The [30 UX requests](feature-requests.md) are implemented. FR #19 and FR #11 are already in place for Z2b and D6. See [follow-ups](follow-ups.md) for the separate config reload work.

---

## 1. Confirmed Scope & Decisions

- **In scope (overnight):**
  - **Track 1 — Remaining P2 Local Slices:** `Z3` (Read-only Session Info tab), `Z4` (Agent Edits Across Earlier Turns in `DiffViewer`), `Z2b` (Shortcut search, category grouping & conflict naming), `D6` (Live Markdown table widgets, with 2-round escape hatch), and `Z9` (Final integrated release & signed bundle).
  - **Track 2 — Full SSH Parity (`SSH-1` through `SSH-6`):** Persistent OpenSSH `ControlMaster` multiplexing + SFTP `HostFs` (file browser, CodeMirror editor with CAS save, image viewer), remote transcript file links, lightweight open-file `stat` polling watcher, and SSH integrated terminal (`ssh -tt` inside local `portable-pty`). Remote HTML artifacts and remote external editor launch remain `unsupported_remote`.
- **Skipped / Dropped:**
  - `N7` (separate text/code font-family overrides) and `Z5` (native PDF preview).
  - In-app local web browser and linked PR inspection (likely won't do).
- **Deferred (not this run):**
  - **Side-chat, `/fork`, split conversations, and Promote:** Fully deferred for now. *(Doc note for next `docs/ux.md` edit: soften the wording from an absolute ban on client-side session duplication to a preference — Codex starts forks with a full cache miss anyway, so duplication wouldn't regress against Codex, we'd simply prefer a cleaner upstream `/fork` primitive when available.)*
  - **MCP Apps / MCP views:** Out of scope now (blocked on upstream Polytoken MCP resource routes; most likely stretch item to revisit later).

### Durable Invariants (from `AGENTS.md`)
- Target current Polytoken (`v0.10.4`+), no compatibility shims.
- Keep credentials, filesystem access, and process/PTY control in Rust; isolate HTML artifact content from app IPC.
- Route all UI RPCs and bulk streams through `pt-bridge` → `pt-core` → `ui/src/transport.ts` (zero new Tauri APIs in `ui/src/`).
- Keep review controls read-only and never attribute dirty working-copy edits to an agent turn.
- Keep each slice under ~800 changed lines with gates `R`, `U`, `W`, `V`, `F`, `P`, `I`, and batched `🖐` attended macOS checks.

---

## 2. Dependency Graph & Parallelism

```mermaid
flowchart TD
    Z3["Z3 · Read-Only Session Info Tab"] --> Z9["Z9 · Integrated Release & Signed Bundle"]
    Z4["Z4 · Earlier-Turn Agent Edits Filter"] --> Z9
    FR19["(Done) FR #19 Hotkey Audit"] -.sequence.-> Z2b["Z2b · Shortcut Search & Grouping"]
    FR11["(Done) FR #11 Live MD Default"] -.sequence.-> D6["D6 · Live Markdown Table Widgets"]
    Z2b --> Z9
    D6 --> Z9

    SSH1["SSH-1 · ControlMaster & SFTP Session Layer"] --> SSH2["SSH-2 · RemoteHostFs Reads & Catalog"]
    SSH2 --> SSH3["SSH-3 · RemoteHostFs CAS Writes"]
    SSH2 --> SSH4["SSH-4 · Remote Transcript File Links"]
    SSH2 --> SSH5["SSH-5 · Remote Open-File Polling Watcher"]
    SSH1 --> SSH6["SSH-6 · SSH Integrated Terminal (PTY)"]
    SSH3 --> Z9
    SSH4 --> Z9
    SSH5 --> Z9
    SSH6 --> Z9
```

**Parallel tracks:** Track 1 (`Z3`, `Z4`) is pure UI and can run in parallel with Track 2 (`SSH-1` → `SSH-2` → `SSH-3`/`SSH-4`/`SSH-5`/`SSH-6`).

**Recommended cut order if overnight budget runs short:** `D6` → `SSH-5` (polling watcher) → `SSH-4` (remote transcript links) → `Z2b`.

---

## 3. Track 1 · Remaining Phase 2 P2 Slices (Local UI)

### `Z3` · Read-Only Session Info Tab
- **Goal:** Consolidate the session inspection data currently scattered as raw JSON dumps in `Controls.tsx` / `Composer.tsx` into a clean, read-only right-sidebar tab.
- **Behavior & acceptance:**
  - Add `"session_info"` tab kind to `RightSidebar.tsx` / `Workbench.tsx`, openable via `⌘K` ("Open session info") and the right-sidebar launcher.
  - Display structured read-only sections backed by existing RPCs/state (zero new Rust required): **Permissions & Facet** (`permission_monitor`), **MCP Servers** (`catalog.mcp_servers` + status), **Plugins & Surfaces** (`catalog.plugins`), **Skills & Subagents** (`catalog.skills`, `catalog.subagents`), **LSP Status** (`lsp_status`), and **Effective Tools** (`get_effective_tools`).
  - Keep active MCP enable/disable/reconnect controls in `Controls.tsx` to avoid duplicating mutations.
- **Boundaries:** `ui/src/SessionInfo.tsx` (new), `ui/src/RightSidebar.tsx`, `ui/src/Workbench.tsx`, `ui/src/CommandPalette.tsx`, `ui/src/style.css`.
- **Verify:** `U` + `W` + `V` against `pt-sim` catalog/MCP/LSP fixtures (normal + narrow screenshots).

### `Z4` · Agent Edits Across Earlier Turns *(Implemented)*
- **Goal:** Let the operator filter changes in the Diff/Changes tab by any earlier turn in the session using the persisted `evidence.rs` index.
- **Operator note:** The operator is skeptical of per-turn diff filtering — for real workflows they prefer agents ending turns with clickable commit-range IDs, and only find per-turn diff useful for quick ad-hoc sessions. The selector therefore stays hidden when no tool-edit evidence exists and defaults to unfiltered workspace changes.
- **Behavior & acceptance:**
  - Add a turn-scope selector in `DiffViewer.tsx`: `All workspace changes`, `All agent-edited files (N)`, and per-turn entries `Turn K: <prompt snippet> (M files)` populated from `SessionEvidenceResponse`.
  - Selecting a turn filters the working-copy JJ diff (retaining the honest `"Working copy · may include other edits"` notice — never misattributing dirty working-copy edits) and exposes each file's retained `DiffPreview` from `EvidenceEntry` so overwritten/deleted earlier edits remain inspectable.
  - Reuses existing rewind truncation of `evidence.rs`.
- **Boundaries:** `ui/src/turnDiff.ts`, `ui/src/DiffViewer.tsx`, `ui/src/Transcript.tsx`, `ui/src/Workbench.tsx`, `ui/src/Session.tsx`, `ui/src/style.css`.
- **Verify:** `U` + `W` + `V` + `F` (multi-turn `pt-sim` fixture + rewind test).

### `Z2b` · Shortcut Search, Category Grouping & Conflict Naming
- **Goal:** Finish the Shortcuts modal (`Shell.tsx:2630-2686`), where rebinding and global reset already work.
- **Behavior & acceptance:**
  - Add a focused search/filter input (`data-modal-primary`) filtering by command title, category, or key chord.
  - Group shortcuts under category headers (`General`, `Navigation`, `Workbench`, `Session`, etc.), add per-row reset to default, and name the conflicting command clearly when a rebind collides.
- **Boundaries:** `ui/src/Shell.tsx`, `ui/src/keys.ts`, `ui/src/style.css`.
- **Verify:** `U` + `W` (search filter, rebind filtered row, conflict message naming clashing command, per-row + full reset).

### `D6` · Live Markdown Table Widgets *(Cuttable — 2-round escape hatch)*
- **Goal:** Render GFM tables cleanly in CodeMirror Live Markdown mode (`editor/markdown-live.ts`), dropping back to raw Markdown when the cursor/selection enters the table.
- **Behavior & acceptance:**
  - Block-level `WidgetType` built from Lezer GFM `Table` nodes when no selection range overlaps the table.
  - Clicking or arrowing into the table reveals raw Markdown cleanly with stable caret placement; no re-serialization diffs on save.
  - **Escape hatch:** If table widgets destabilize editing/selection after 2 fix rounds, cut `D6`, keep raw Markdown tables in Live mode, and mark deferred.
- **Boundaries:** `ui/src/editor/markdown-live.ts`, `ui/src/CodeEditor.tsx`, `ui/src/style.css`.
- **Verify:** `U` + `W` + `V` (render, click-to-edit, arrow navigation, round-trip save without spurious diff).

---

## 4. Track 2 · Full SSH Parity

### Technical Design Choices
- **Multiplexing (`ControlMaster`):** Extend `SystemSshRunner` (`crates/pt-fleet/src/ssh.rs`) with app-owned OpenSSH multiplexing (`-o ControlMaster=auto`, `-o ControlPersist=60s`, `-o ControlPath=<short hashed path under runtime/temp dir with 0700 perms>` to stay well under macOS's 104-byte Unix socket limit), with clean shutdown on app quit and automatic fallback to non-multiplexed `ssh` if socket creation fails.
- **File operations (`SshHostFs`):** Primary transport is **SFTP (`ssh -s sftp`)** behind a Rust SFTP client over stdio (no remote tool/GNU-vs-BSD quoting fragility, respects `~/.ssh/config`, testable offline by spawning local `/usr/libexec/sftp-server`). Remote repo file catalog uses `jj file list` (falling back to `rg --files` / `find`) over the multiplexed SSH connection.
  - **Escape hatch:** If async SFTP crate framing hits friction after 1 attempt, fall back to a minimal POSIX shell helper over `ControlMaster`-multiplexed `SystemSshRunner` (with `realpath` containment + remote `sha256sum`/`shasum` CAS).
- **Terminal (`PtyTarget::Ssh`):** Spawn `ssh -tt -o BatchMode=yes <alias> "cd <quoted_cwd> && exec \"\${SHELL:-/bin/sh}\" -l"` inside local `portable-pty` (`PtyManager`). This reuses native `SIGWINCH` window-change forwarding, `StreamHub` coalescing, scrollback, and `XtermAdapter.tsx` with minimal UI changes.

### Ordered SSH Slices

1. **`SSH-1` · `ControlMaster` Multiplexing & SFTP Session Layer**
   - Boundaries: `crates/pt-fleet/src/ssh.rs` (plus SFTP client module in `pt-fleet`), keeping `MockSshRunner` working for all existing tests.
   - Verify: `R` (short `ControlPath` hashing, cleanup on drop, SFTP framing integration test against local `sftp-server` child — no `sshd` needed).

2. **`SSH-2` · `SshHostFs` Read Operations & Catalog (`list`, `stat`, `read_text`, `read_image`, `catalog`)**
   - Boundaries: `crates/pt-fleet/src/host_fs.rs`, `crates/pt-core/src/core.rs` (`resolve_fs_target`), `ui/src/FileTree.tsx`, `ui/src/Documents.tsx`, `ui/src/ImageViewer.tsx` (lift `"Not available over SSH yet"` guard for connected SSH hosts).
   - Enforce canonical root containment, symlink escape rejection, binary/size limits, and existing image magic-byte/dimension validation. Include `.workspaces/*` in catalog.
   - Verify: `R` + `F` (parity suite matching `LocalHostFs` against temp dir via local `sftp-server` / mock runner) + `U` + `W`.

3. **`SSH-3` · `SshHostFs` Compare-and-Swap Writes (`write_text_cas`)**
   - Boundaries: `crates/pt-fleet/src/host_fs.rs`, `crates/pt-core/src/core.rs`.
   - Read current remote bytes + compute SHA-256 → refuse with CAS conflict on mismatch → write temp file in same directory preserving file mode → atomic rename. Refuse on any uncertainty and preserve unsaved UI buffer.
   - Verify: `R` + `F` (clean save, concurrent external modification conflict → `Reload · Compare · Overwrite`, `.git`/`.jj` metadata rejection) + `U` + `W`.

4. **`SSH-4` · Remote Transcript File Links**
   - Boundaries: `crates/pt-core/src/file_links.rs` (remove the `host_id != "local"` short-circuit; resolve via async `HostFs::catalog` + `HostFs::stat` for both local and SSH hosts).
   - Keep remote HTML artifacts and remote external editor returning explicit `unsupported_remote`.
   - Verify: `R` + `U` + `W` (SSH session fixture: relative path, `path:line`, bare filename, ambiguity chooser, deleted-workspace fallback).

5. **`SSH-5` · Lightweight Remote Open-File Polling Watcher**
   - Boundaries: `crates/pt-core/src/watcher.rs`.
   - Add a `RemotePollWatch` mode polling SFTP `stat` (mtime + size) with backoff **only** for currently open files (and optionally expanded folders on focus), emitting standard `FsWatchEvent` frames over `StreamHub` so existing clean-reload and dirty-conflict banners work identically. Immediately stop on tab close or session archive.
   - Escape hatch: If polling contends with interactive SSH latency, switch to poll-on-focus + manual Refresh button.
   - Verify: `R` + `W` (simulated remote modification triggers reload on clean buffer and conflict banner on dirty buffer).

6. **`SSH-6` · SSH Integrated Terminal (`PtyTarget::Ssh`)**
   - Boundaries: `crates/pt-core/src/pty.rs`, `crates/pt-core/src/core.rs` (`resolve_terminal_target`), `ui/src/TerminalPane.tsx`.
   - Spawn `ssh -tt` inside `portable-pty`, wire resize, and guarantee clean `ssh` child teardown on tab close, session archive, and app quit (zero orphan `ssh` processes).
   - Verify: `R` (mock/local PTY spawn, resize, archive teardown PID check) + `U` + `W` + `V`.

---

## 5. Final Release & Attended macOS Checks (`🖐`)

### `Z9` · Final Integrated Release & Signed Bundle
- Run full integrated checkpoint (`I`): `pnpm --dir ui build`, `cargo test --workspace --exclude pt-tauri`, `cargo clippy --workspace --all-targets --features pt-wire/cli -- -D warnings`, `pt-check-compat`, full Playwright WebKit suite.
- Build & verify signed bundle: `./scripts/build-macos-app.sh` + `codesign --verify --deep --strict`.

### Batched Attended Checks (`🖐`) for Handoff
- **`Z1`:** Real external editor launch (`code -g path:line` / `$VISUAL`) from bundled `.app`.
- **`SSH-1/2/3/6`:** Real SSH host smoke test (e.g. `timos-mac-mini`) — verify `ControlMaster` latency, folder browse, CAS save + external-edit conflict, and interactive remote `jj log` + `Ctrl+D` terminal teardown with no orphan `ssh` process.
- **`D6` (if landed):** macOS IME / selection entry & exit on Live Markdown tables in bundled WKWebView.
