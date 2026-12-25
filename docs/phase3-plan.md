# Polytome · Phase 3 Overnight Implementation Plan (Deferred Capabilities & Late P2)

Synthesized from the council audit (`neon` + `opus`; `astra` exited twice on a harness `exit_tool` error) and operator decisions on 19 December 2026.

> [!NOTE]
> The [30 UX requests](feature-requests.md) are implemented. FR #19 and FR #11 are already in place for Z2b and D6. See [follow-ups](follow-ups.md) for the separate config reload work.

---

## 1. Confirmed Scope & Decisions

- **In scope (overnight):**
  - **Track 1 — Remaining P2 Local Slices:** `Z3` (Read-only Session Info tab), `Z4` (Agent Edits Across Earlier Turns in `DiffViewer`), `Z2b` (Shortcut search, category grouping & conflict naming), `D6` (Live Markdown table widgets, with 2-round escape hatch), and `Z9` (Final integrated release & signed bundle).
  - **Track 2 — Full SSH Parity (`H1`–`H12`, landed):** Superseded the earlier `ControlMaster`/SFTP sketch with a bundled, pure-Rust remote helper (`pt-ssh-helper`) over SSH stdio. Slices `H1`–`H11` are landed (shared `pt-host` crate, framed multiplexed protocol, 4-target cross-OS bundling & signing, one-click Install/Update UI with graceful agentless fallback, `RemoteHostFs` + transcript links + `@`-search, remote `notify` watching, remote integrated terminals, remote `scratch/` artifacts + subassets + raw-binary export, unified chunked file attachments up to 25 MB, shared remote prompt history, and per-host config auto-reload). OS-local actions (Open in Editor, Open in Terminal, Reveal in Finder) intentionally remain `unsupported_remote`.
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

## 4. Track 2 · Full SSH Parity *(Implemented via `pt-ssh-helper`, `H1`–`H11` landed)*

The initial OpenSSH `ControlMaster` + SFTP plan (`SSH-1`–`SSH-6`) was replaced by a bundled, pure-Rust remote helper (`pt-ssh-helper`, backed by the shared `pt-host` crate) running over SSH stdio. This reuses Polytome's native Rust primitives across local and SSH hosts without C cross-compilation dependencies, `ControlMaster` sockets, or SFTP.

### Landed Slices (`H1`–`H11`)

- **`H1` · Extract `pt-host`:** Moved `watcher`, `pty`, `stream_hub`, `prompt_history`, `file_links`, config-watch core, and shared artifact path policy into pure-Rust `pt-host`.
- **`H2` · Protocol & `pt-ssh-helper`:** Length-prefixed binary framing, per-stream flow control, cancellation, handshake, `SshRunner` duplex exec stream, and `pt-ssh-helper --stdio`.
- **`H3` · Cross-OS Build & `.app` Bundle:** 4-target build script (`x86_64`/`aarch64` Linux musl + macOS) with manifest, CI target + zero-C-deps check (`scripts/check-ssh-helper-deps.sh`), `CoreOptions.helper_dir`, and explicit macOS helper codesigning.
- **`H4` · Install & Update UI:** Remote probe, atomic upload/verify/rename under `~/.local/lib/polytome/`, one-click Install/Update banner, and graceful agentless fallback for session discovery, chat (`ssh -W`), create/resume, JJ diffs, and single-file artifact preview.
- **`H5` · Files & Transcript Links:** `RemoteHostFs` (reads, catalog, CAS writes), remote draft `@`-file search, remote `file_links`, and lifting `unsupported_remote` guards while keeping Open in Editor, Open in Terminal, and Reveal in Finder as `unsupported_remote`.
- **`H6` · File Watching:** Remote `notify` watches for open files and folders with overflow and reconnect rescanning.
- **`H7` · Integrated Terminal:** Remote `PtyManager` sessions over `pt-ssh-helper` with resize and clean teardown on archive, disconnect, and EOF.
- **`H8` · Artifacts & Export:** Remote `scratch/` scanning/watching (disabling local `reducer.rs` scans for remote sessions), remote `sandbox::FilePayload` HTML subassets, and raw-binary remote `polytoken export-session` streaming to local `exports/`.
- **`H9` · Unified Chunked Attachments:** Chunked uploads to `scratch/uploads/` (up to 25 MB, excluded from Overview artifacts) with `@` path insertion and safe create→upload→send first-send flow for both local and SSH sessions.
- **`H10` · Prompt History:** Shared remote read/append via native `PromptHistoryStore` file locking under the remote Polytoken config root.
- **`H11` · Per-Host Config Auto-Reload:** Per-host config watching, reconnect fingerprinting, and idle auto-reload of Polytome-started/resumed SSH daemons.
- **`H12` · Docs & Full Integrated Check:** Documentation updates and full workspace/clippy/cross-compile/UI/Playwright verification.

---

## 5. Final Release & Attended macOS Checks (`🖐`)

### `Z9` · Final Integrated Release & Signed Bundle
- Run full integrated checkpoint (`I`): `pnpm --dir ui build`, `cargo test --workspace --exclude pt-tauri`, `cargo clippy --workspace --all-targets --features pt-wire/cli -- -D warnings`, `pt-check-compat`, full Playwright WebKit suite.
- Build & verify signed bundle: `./scripts/build-macos-app.sh` + `codesign --verify --deep --strict`.

### Batched Attended Checks (`🖐`) for Handoff
- **`Z1`:** Real external editor launch (`code -g path:line` / `$VISUAL`) from bundled `.app`.
- **`H12` (`pt-ssh-helper`):** Real Mac→Linux and Mac→Mac install, update, reconnect, and `fish` login-shell smoke test (folder browse, CAS save + conflict, interactive remote terminal teardown, artifacts/export, attachments, and per-host config auto-reload).
- **`D6` (if landed):** macOS IME / selection entry & exit on Live Markdown tables in bundled WKWebView.
