# pt-remote-host

Tailnet-only host for the Polytome Phone PWA. Shares your ordinary Polytoken
sessions, config, and live daemons with the Polytoken TUI and Polytome Desktop,
while keeping remote UI preferences and paired device credentials in a private
state directory (`~/.local/state/pt-remote-host` by default).

## Install (verified release binary)

Install the latest signed release (macOS arm64, Linux x86_64, Linux aarch64) to
`~/.local/bin/pt-remote-host` (verifies both Ed25519 minisign and FIPS 204
ML-DSA-65 signatures):

```bash
(
  set -euo pipefail
  tmp="$(mktemp -t polytome-remote-host-install.XXXXXX)"
  trap 'rm -f "$tmp"' EXIT
  curl -q --globoff -fsSL --proto '=https' --proto-redir '=https' \
    https://raw.githubusercontent.com/TimoFreiberg/polytome/main/scripts/install-remote-host.sh -o "$tmp"
  bash "$tmp" --setup
)
```

Omit `--setup` to install without running setup immediately, or set
`INSTALL_DIR` / `POLYTOME_VERSION` to customize the target directory or version.

## One-command setup (persistent background service)

If building from source, build the UI (`cd ui && npm run build`) and compile
`pt-remote-host` (when `ui/dist` is present at build time, the UI bundle is
embedded directly into the binary), then run:

```sh
pt-remote-host setup
```

`setup` automatically:
1. Detects your Tailscale hostname and login from `tailscale status --json`.
2. Inspects `tailscale serve status --json` and picks two unused Tailnet HTTPS
   ports (defaulting to `8443` and `8444`, never overwriting existing routes).
3. Saves `~/.local/state/pt-remote-host/config.json` and configures persistent
   `tailscale serve --bg` for both ports (never Funnel).
4. Installs and starts a user service (`launchd` on macOS, `systemd --user` on
   Linux) so the host stays reachable across reboots.
5. Prints a scannable terminal QR code and one-time `/pair?token=…` link.

## Pairing, status, and uninstall

- **Pair another device (zero downtime):** `pt-remote-host pair` mints a fresh
  10-minute pairing token via `<state-dir>/control.sock` and prints a QR code.
- **Check status:** `pt-remote-host status` shows origins, ports, version, and
  paired device count.
- **Tear down:** `pt-remote-host uninstall` stops/removes the user service and
  disables the Tailscale Serve ports recorded in `config.json` (pass `--purge`
  to also delete `<state-dir>`).

## Manual foreground mode

All flags can still be passed explicitly (or loaded from `config.json`):

```sh
cargo run -p pt-remote-host -- \
  --public-origin https://node.tailnet.ts.net:8443 \
  --artifact-origin https://node.tailnet.ts.net:8444 \
  --allow-tailscale-user owner@example.com \
  --state-dir "$HOME/.local/state/pt-remote-host" \
  --port 8787 --artifact-port 8788 --dist ui/dist
```

Map the two HTTPS origins with **Tailscale Serve only** to
`127.0.0.1:8787` and `127.0.0.1:8788`, respectively. Never use Funnel.
Keep the original Host and Origin headers. Both endpoints trust Serve to
replace the Tailscale-User-Login header. Local processes can forge that
header, so protect the pairing link, logs, control socket, and state directory.
Use dedicated origins and avoid unrelated services on other ports of the same
hostname because browsers share cookies across ports (RFC 6265).

## Pairing and revocation

Open the printed one-time link (or scan the QR code) in the intended browser
within ten minutes. GET `/pair?token=…` shows a confirmation. POST to the same
URL consumes the token, sets the host-only HttpOnly cookie and redirects to
`/mobile`. Paired devices persist across restarts and upgrades in
`<state-dir>/devices`. Removing a device file revokes future HTTP requests and
upgrades; restarting closes existing sockets and discards artifact tickets.

## Phone integration

- `/mobile` serves `mobile.html` when present, falling back to `index.html`.
- `connect()` in `ui/src/transport.ts` opens `/api/bridge` with the browser
  cookie. Use `connectionState().status`, `connectionState().lastUpdatedAt`
  (epoch milliseconds or null) and `retryReconnect()`. Keep drafts and cached
  transcript visible, disable mutations while disconnected or reconnecting,
  and refresh session subscriptions in `onReconnected`. Check the session
  before retrying an uncertain send. Only bulk stream subscriptions resume
  automatically. Blocked requests return `remote_forbidden`.
- Use `open_artifact_ticket` with a file target. Pass the returned
  `sandbox_url` and nonce to `SandboxFrame`. The isolated listener requires
  the allowlisted identity and a capability under `/sandbox/{ticket}/`.
  Tickets expire after 30 minutes idle. Call `revoke_artifact_ticket` on close.
- POST and WebSocket requests require the exact Origin. Browser GETs that
  omit Origin require Fetch Metadata for navigation or same-origin loading.
  The artifact listener also permits no-CORS subresources by capability.
