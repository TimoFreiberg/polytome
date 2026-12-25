import { createEffect, createSignal, onCleanup, untrack } from "solid-js";
import type { Client, Session } from "./model";
import type { SessionActivitySummary as Activity } from "./bridge-contract";

export function readFields(activity?: Activity) {
  const state =
    activity?.read_state ??
    (activity?.unread_error
      ? "error"
      : activity?.unread_completion
        ? "completion"
        : "read");
  return {
    unread: state !== "read",
    unreadError: state === "error",
    manualUnread: state === "manual",
    readRevision: activity?.read_revision,
  };
}

// Fleet snapshots can race both RPC responses and other fleet publishers.
// Order only the read decision. Job counts, titles, etc. still come from the snapshot.
export function mergeReadState(
  incoming: Activity,
  previous?: Activity,
): Activity {
  if (
    !previous ||
    (incoming?.read_revision ?? 0) >= (previous.read_revision ?? 0)
  )
    return incoming;
  return {
    ...incoming,
    read_revision: previous.read_revision,
    read_state: previous.read_state,
    last_completed_turn_id: previous.last_completed_turn_id,
    unread_completion: previous.unread_completion,
    unread_error: previous.unread_error,
  };
}

export interface ViewedSession {
  id: string;
  focused: boolean;
  unread: boolean;
  manual: boolean;
  revision?: number;
}

// Hydration (including restoration of the last selected row) is not navigation.
export function shouldRead(
  previous: ViewedSession | undefined,
  now: ViewedSession,
  opened: boolean,
) {
  if (!now.id || !now.focused || !now.unread) return false;
  if (opened) return true;
  if (!previous || previous.id !== now.id || now.manual) return false;
  return (
    !previous.focused || !previous.unread || previous.revision !== now.revision
  );
}

export function trackViewedSession(
  client: Pick<Client, "setUnread" | "clearSessionNotifications">,
  current: () => Session | undefined,
  report: (error: unknown) => void,
) {
  const active = () =>
    document.visibilityState === "visible" && document.hasFocus();
  const [focused, setFocused] = createSignal(active());
  const [opened, setOpened] = createSignal<{ id: string }>();
  let previous: ViewedSession | undefined;
  let retry = "";
  let visit = 0;
  const blur = () => setFocused(false);
  const focus = () => {
    if (active() && retry) setOpened({ id: retry });
    setFocused(active());
  };
  window.addEventListener("blur", blur);
  window.addEventListener("focus", focus);
  document.addEventListener("visibilitychange", focus);
  onCleanup(() => {
    window.removeEventListener("blur", blur);
    window.removeEventListener("focus", focus);
    document.removeEventListener("visibilitychange", focus);
  });

  createEffect(() => {
    const row = current();
    const now = {
      id: row && !row.isDraft ? row.id : "",
      focused: focused(),
      unread: !!row?.unread,
      manual: !!row?.manualUnread,
      revision: row?.readRevision,
    };
    const intent = opened();
    const entered = now.id !== previous?.id || !previous?.focused;
    if (now.id !== previous?.id || now.revision !== previous?.revision) retry = "";
    if (row?.readPending) return;
    const read = shouldRead(previous, now, intent?.id === now.id);
    previous = now;
    if (intent && (now.focused || intent.id !== now.id)) setOpened(undefined);
    if (!now.id || !now.focused) return;
    untrack(() => {
      if (read && client.setUnread) {
        retry = "";
        const attempt = visit;
        void client.setUnread(now.id, false).catch((err) => {
          if (visit === attempt && current()?.id === now.id && !opened()) {
            retry = now.id;
            report(err);
          }
        });
      } else if (entered && !now.unread) {
        void client.clearSessionNotifications?.(now.id).catch(() => {});
      }
    });
  });
  return (id: string) => {
    visit++;
    setOpened({ id });
  };
}
