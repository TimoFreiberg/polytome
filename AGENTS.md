# Polytoken GUI

Product decisions live in [docs/ux.md](docs/ux.md). Active slice plans live in [PLAN.md](PLAN.md) and [docs/phase2-plan.md](docs/phase2-plan.md).

## Durable Invariants

- Test against temporary `HOME`/`XDG_*`/config state, `pt-sim`, and isolated fixtures. Keep operator sessions, credentials, and real prompt history untouched.
- Target the current Polytoken contract (`v0.10.4`+). Surface unknown messages and fields as inspectable errors. Do not add compatibility shims for older Polytoken versions.
- Keep credentials, filesystem access, and process/PTY control in Rust. Isolate agent-authored HTML artifact content from application IPC.
- Route all UI RPCs and bulk streams through `pt-bridge` → `pt-core` → `ui/src/transport.ts`. Do not add new Tauri-specific APIs in `ui/src/`.
- Keep review controls read-only (no VCS mutations from review UI) and never attribute dirty working-copy edits to an agent turn.
- Write short, standalone UI copy. Explain consequential actions and real constraints.
