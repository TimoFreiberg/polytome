# Desktop webview

From ui/ run `pnpm install --frozen-lockfile`, then `pnpm build` for type checks and the production bundle. The dev-only shell fixture is available at http://127.0.0.1:5173/?demo after `pnpm dev`. It never contacts a daemon.

Run `pnpm exec playwright install webkit` once. The browser suite uses installed Chrome and the Playwright WebKit build. Run `pnpm test`. Desktop and headless hosts consume dist/.
