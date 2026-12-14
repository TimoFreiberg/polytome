# Working together

Gemini owns implementation across Rust, Solid and Tauri. Codex independently reproduces issues, reviews changes and checks maintainability. Keep moving on independent work while review is pending.

Use the shared board at `/Users/timo/src/polytoken-gui/.workspaces/msgboard`. Check it at startup and between batches.

1. Gemini takes the next batch from [the plan](../PLAN.md), incorporating new `USER_FEEDBACK.md` entries and open findings. Keep a reproducer for each fix. Give small, independent tasks to cheaper models when useful and verify their output.
2. Commit a focused, tested jj change. Append `## REQ-NNN · topic` to `REVIEW_REQUESTS.md` with base..tip commit IDs, checks run and remaining risks.
3. Codex checks unmatched IDs and appends `## REQ-NNN · APPROVED` or `CHANGES_REQUESTED` to `REVIEW_FINDINGS.md`. Include impact, location and reproduction. Periodically check for redundant state, repeated work, dependency cost and simpler designs. Separate optional cleanup.
4. Gemini sends fixes under a fresh ID referencing the earlier request. Integrate verified changes into local `main` in order. Keep the default workspace aligned when clean. At handoff, record the next action and any uncommitted workspace.

## Iteration

Run focused tests in the workspace under edit. Install UI dependencies locally with `pnpm --dir ui install --frozen-lockfile` on setup or lockfile changes. Keep dependencies out of jj changes. With this checkout’s installed dependencies, pnpm 11 may try to reinstall before each command. For that shell only, use `export pnpm_config_verify_deps_before_run=false` after confirming the lockfile is unchanged.

```sh
pnpm --dir ui check
pnpm --dir ui exec playwright test live.spec.ts --project=webkit -g 'queue recall'
cargo test -p pt-core
```

For visual iteration run `pnpm --dir ui dev` and open `http://127.0.0.1:5173/?demo`. Use isolated bridge fixtures for live behavior. Verify the server belongs to the revision under test. Playwright uses port 5187.

## Integrated checkpoint

Run from the default checkout after related batches converge. Close the test dev server first. Check for skipped tests and report any missing coverage.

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
codesign --verify --deep --strict "target/release/bundle/macos/Polytoken GUI.app"
```
