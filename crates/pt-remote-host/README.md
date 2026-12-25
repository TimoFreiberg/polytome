# pt-remote-host

Run as the desktop user on a trusted machine. Build the UI in `ui` with
`npm run build`, then run from the repository root.

```sh
cargo run -p pt-remote-host -- \
  --public-origin https://node.tailnet.ts.net \
  --artifact-origin https://node.tailnet.ts.net:8443 \
  --allow-tailscale-user owner@example.com \
  --state-dir "$HOME/.local/state/pt-remote-host" \
  --port 8787 --artifact-port 8788 --dist ui/dist
```

Map the two HTTPS origins with **Tailscale Serve only** to
`127.0.0.1:8787` and `127.0.0.1:8788`, respectively. Never use Funnel.
Keep the original Host and Origin headers. Both endpoints trust Serve to
replace the Tailscale-User-Login header. Local processes can forge that
header, so protect the pairing link, logs and state directory. Use dedicated
origins and avoid unrelated services on other ports of the same hostname
because browsers share cookies across ports.

The last three flags above show their defaults. Use canonical origins without
trailing slashes or explicit default ports. The host reads desktop SSH preferences
at startup and uses ordinary Polytoken config, binary and daemon discovery.
Restart after changing SSH hosts. Remote preferences, drafts and sidebar
membership are separate from desktop state.

## Pairing and revocation

Open the printed one-time link in the intended browser within ten minutes.
GET `/pair?token=…` shows a confirmation. POST to the same URL consumes the
token, sets the host-only HttpOnly cookie and redirects to `/mobile`.
Restart for a fresh link. Each file in `<state-dir>/devices` represents one
pairing, identified by a scoped SHA-256 digest. List files by creation time
to identify a device. Removing its file revokes future HTTP requests and
upgrades. Restart to close existing sockets and discard artifact tickets.

## Phone integration

- `/mobile` serves `mobile.html` when present at startup, falling back to
  `index.html`. The app serves other built assets from the dist root.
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
