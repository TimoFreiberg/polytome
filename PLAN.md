# Active Implementation Plan

The active roadmap is the council-approved **Phase 2 Ordered Vertical-Slice Implementation Plan**:

- **[docs/phase2-plan.md](docs/phase2-plan.md)** — ordered vertical slices (`S0`, Groups `A`–`Z`, verification gates, parallel tracks, failure policy, and batched attended macOS checks).
- **[docs/ux.md](docs/ux.md)** — reconciled product and UX decisions.
- **[docs/workflow.md](docs/workflow.md)** — iteration, Neon/Astra review loop, and integrated checkpoint commands (canonical host: `timos-mac-mini`, board: `/Users/timo/src/polytoken-gui/.workspaces/msgboard`).

## Starting the Next Overnight Run

1. Start from an isolated `jj` workspace based on the latest local `main` on `timos-mac-mini` (after `S0` lands on `main`).
2. Take the next dependency-ready slice from [docs/phase2-plan.md](docs/phase2-plan.md), starting with Group `A` (`A1`, `A2`, `A3`).
3. Respect the slice verification gates (`R`, `U`, `W`, `V`, `F`, `P`) and run the full integrated checkpoint (`I`) at the end of each milestone group.
4. Batch all `🖐` attended macOS checks into the handoff note instead of blocking automated slices.
