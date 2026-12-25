import { Show, createEffect, createSignal } from "solid-js";
import { CircleAlert, Download, LoaderCircle } from "lucide-solid";
import type { HostSummary, SshHelperStatus } from "./bridge-contract";
import { formatError } from "./formatError";

export function SshHelperBanner(p: {
  host: HostSummary;
  onInstall: (hostId: string) => Promise<void>;
  compact?: boolean;
}) {
  const [busy, setBusy] = createSignal(false);
  const [localError, setLocalError] = createSignal("");

  const status = (): SshHelperStatus | null | undefined => p.host.helper_status;

  createEffect(() => {
    const st = status();
    if (st?.state === "ready") {
      setLocalError("");
      setBusy(false);
    } else if (st?.state === "unavailable") {
      setBusy(false);
    }
  });

  const visible = () => {
    if (p.host.is_local) return false;
    const st = status();
    if (!st || st.state === "ready") return false;
    return true;
  };

  const installing = () => busy() || status()?.state === "installing";

  const errorText = () => {
    const st = status();
    if (st?.state === "unavailable" && st.reason) return st.reason;
    return localError();
  };

  const actionLabel = () => {
    const st = status();
    if (errorText() || st?.state === "unavailable") return "Retry";
    if (st?.state === "outdated") return "Update";
    return "Install";
  };

  const actionKind = () => {
    const st = status();
    if (errorText() || st?.state === "unavailable") return "retry";
    if (st?.state === "outdated") return "update";
    return "install";
  };

  async function triggerInstall() {
    if (installing()) return;
    setBusy(true);
    setLocalError("");
    try {
      await p.onInstall(p.host.host_id);
    } catch (err) {
      setLocalError(formatError(err, "Failed to install SSH helper."));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Show when={visible()}>
      <div
        class="ssh-helper-banner"
        classList={{ "is-compact": Boolean(p.compact), "is-error": Boolean(errorText()) }}
        data-ssh-helper-banner={p.host.host_id}
        data-ssh-helper-state={status()?.state ?? ""}
      >
        <div class="ssh-helper-banner-body">
          <div class="ssh-helper-banner-row">
            <Show
              when={!installing()}
              fallback={
                <LoaderCircle
                  class="spin ssh-helper-banner-icon"
                  aria-hidden="true"
                />
              }
            >
              <Show
                when={errorText()}
                fallback={
                  <Download
                    class="ssh-helper-banner-icon"
                    aria-hidden="true"
                  />
                }
              >
                <CircleAlert
                  class="ssh-helper-banner-icon error"
                  aria-hidden="true"
                />
              </Show>
            </Show>
            <span class="ssh-helper-banner-copy" data-ssh-helper-copy>
              Install a small helper on {p.host.label} to enable files, terminals and attachments.
            </span>
          </div>
          <Show when={errorText() && !installing()}>
            <small class="ssh-helper-banner-error error" data-ssh-helper-error>
              {errorText()}
            </small>
          </Show>
        </div>
        <button
          type="button"
          class="primary ssh-helper-banner-btn"
          data-ssh-helper-action={actionKind()}
          disabled={installing()}
          onClick={() => void triggerInstall()}
        >
          {installing() ? "Installing…" : actionLabel()}
        </button>
      </div>
    </Show>
  );
}
