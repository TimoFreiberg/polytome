# Polytoken GUI

Start at [PLAN.md](PLAN.md). [Workflow](docs/workflow.md) covers testing and review. [UX](docs/ux.md) records product decisions.

Gemini implements and integrates. Codex reviews. Use the shared board at `/Users/timo/src/polytoken-gui/.workspaces/msgboard` from every workspace.

- Test against temporary state, pt-sim and isolated fixtures. Keep operator sessions untouched.
- Target the current Polytoken contract. Surface unknown messages and fields as inspectable errors.
- Keep credentials and process control in Rust. Isolate artifact content from app IPC.
- Write short, standalone UI copy. Explain consequential actions and real constraints.
