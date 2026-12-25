import { Show, createSignal, onCleanup } from "solid-js";
import { connectionState, retryReconnect } from "../transport";
import { lastUpdatedLabel } from "./state";

/** Shown whenever the bridge is not connected; drafts and transcript stay usable. */
export function ReconnectBanner() {
  const [now, setNow] = createSignal(Date.now());
  const t = setInterval(() => setNow(Date.now()), 15000);
  onCleanup(() => clearInterval(t));
  return (
    <Show when={connectionState().status !== "connected"}>
      <div class="reconnect-bar" role="status" data-reconnect-banner>
        <span>
          Reconnecting · last updated{" "}
          {lastUpdatedLabel(connectionState().lastUpdatedAt, now())}
        </span>
        <button type="button" data-reconnect-retry onClick={() => retryReconnect()}>
          Retry
        </button>
      </div>
    </Show>
  );
}
