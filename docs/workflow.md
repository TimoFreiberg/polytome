# Working together

Canonical overnight host: **`timos-mac-mini`**. Neon owns implementation and integration across Rust, Solid, and Tauri. Astra independently reproduces issues, reviews immutable commit ranges via `scripts/review-runner.py`, and checks maintainability. Keep moving on at most one independent slice while review is pending.

Use the shared board at `/Users/timo/src/polytoken-gui/.workspaces/msgboard`. Check it at startup and between batches. For desktop batches, end each request and finding with `<!-- END REQ-NNN -->` using its actual ID.

1. Neon takes the next dependency-ready slice from [docs/phase2-plan.md](phase2-plan.md) (see [PLAN.md](../PLAN.md)), incorporating any new `USER_FEEDBACK.md` entries and open findings. Keep a reproducer for each fix. Give small, independent tasks to cheaper models when useful and verify their output.
2. Commit a focused, tested `jj` change in an isolated workspace based on explicit local `main` (target < ~800 changed lines excluding generated code and fixtures). Append `## REQ-NNN · topic` to `REVIEW_REQUESTS.md` with full base..tip commit IDs, checks run, evidence paths, and remaining risks.
3. Astra checks unmatched IDs and appends `## REQ-NNN · APPROVED` or `CHANGES_REQUESTED` to `REVIEW_FINDINGS.md`. Include impact, location, and reproduction. Periodically check for redundant state, repeated work, dependency cost, and simpler designs. Separate optional cleanup.
4. Neon sends fixes under a fresh ID referencing the earlier request. Integrate verified changes into local `main` in order. Keep the default checkout aligned when clean. At handoff, record the last integrated commit, pending reviews, batched native checks, and next action.

## Development shell

On Apple Silicon macOS (`aarch64-darwin`), enter the pinned Nix shell for `node` 24, `pnpm` 11, and `python3`:

```sh
nix develop
```

Rust, `clippy`, Xcode CLT, signing tools, and system utilities stay on the host. `direnv` is opt-in locally (do not commit `.envrc`). Install Playwright's WebKit browser separately with `pnpm --dir ui exec playwright install webkit`; Chrome uses the system installation.

## Iteration

Run focused tests in the workspace under edit. Install UI dependencies locally with `pnpm --dir ui install --frozen-lockfile` on setup or lockfile changes. Keep dependencies out of `jj` changes. With this checkout’s installed dependencies, pnpm 11 may try to reinstall before each command. For that shell only, use `export pnpm_config_verify_deps_before_run=false` after confirming the lockfile is unchanged.

```sh
pnpm --dir ui check
pnpm --dir ui exec playwright test live.spec.ts --project=webkit -g 'queue recall'
cargo test -p pt-core
```

For visual iteration run `pnpm --dir ui dev` and open `http://127.0.0.1:5173/?demo`. Use isolated bridge fixtures for live behavior. Verify the server belongs to the revision under test. Playwright uses port 5187.

## Integrated checkpoint

Run from the default checkout after each milestone group converges. Close the test dev server first. Check for skipped tests and report any missing coverage.

```sh
set -e
export CARGO_TARGET_DIR="$PWD/target"
export PT_GUI_FEEDBACK=1
pnpm --dir ui build
cargo test --workspace --exclude pt-tauri
cargo clippy --workspace --all-targets --features pt-wire/cli -- -D warnings
cargo run -p pt-wire --features cli --bin pt-check-compat
cargo build -p pt-headless-host -p pt-sim
CI=1 PT_HOST="$PWD/target/debug/pt-headless-host" \
  PT_SIM_FIXTURE="$PWD/target/debug/pt-sim-fixture" \
  pnpm --dir ui exec playwright test --workers=2
```

Bundle once at handoff or for a native-only question. Both build modes replace the same app. Use `--fast` for intermediate native checks.

```sh
./scripts/build-macos-app.sh
codesign --verify --deep --strict "target/release/bundle/macos/Polytome.app"
```
