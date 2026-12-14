# Desktop webview

From ui/ run `pnpm install --frozen-lockfile`, then `pnpm build` for type checks and the production bundle. The dev-only shell fixture is available at http://127.0.0.1:5173/?demo after `pnpm dev`. It never contacts a daemon.

Run `pnpm exec playwright install webkit` once. The browser suite uses installed Chrome and the Playwright WebKit build. Run `pnpm test`. Desktop and headless hosts consume dist/.

Set PT_GUI_FEEDBACK=1 before building to add source labels to rendered JSX controls. The dev server always includes them. Interactive app annotation additionally requires the host's dev_ui_feedback_enabled flag.

After building pt-headless-host and ui/dist, set PT_HOST to the absolute path of the host executable for the Playwright host suite. Each host runs with fresh temporary state and data roots. Launch manually from the repository root with:

    cargo run -p pt-headless-host -- --state-dir /path/to/isolated-state --data-dir /path/to/isolated-data

The printed single-process URL authorizes access to daemon controls including local shell. Keep it private. The host listens only on loopback. Never share Playwright traces from real sessions. The desktop release uses Tauri IPC without starting this test host.
