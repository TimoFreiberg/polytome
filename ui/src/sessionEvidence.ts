import {
  createEffect,
  createMemo,
  createRoot,
  createSignal,
  onCleanup,
} from "solid-js";
import type { EvidenceEntry } from "./bridge-contract";
import type { Live } from "./live";
import { buildSessionTurnDiffSummary } from "./turnDiff";

function createEvidence(client: Live, key: string) {
  const trigger = createMemo(
    () => {
      const view = client.view(key);
      if (!view || key.startsWith("new:")) return null;
      const project =
        client.summary(key)?.project_path ||
        view.header.project_cwd ||
        view.header.cwd;
      const turns = view.transcript.filter((item) => item.kind === "turn");
      const signature = JSON.stringify([
        view.daemon_epoch,
        project,
        turns.map((t) => [
          t.turn_id,
          t.prompt_id,
          t.turn_index,
          t.completion.state,
          t.activity_groups.reduce((n, g) => n + g.items.length, 0),
        ]),
        view.attached.jobs.map((j) => [j.handle, j.status]),
      ]);
      const scope = JSON.stringify([
        view.daemon_epoch,
        project,
        turns.map((t) => [t.turn_id, t.prompt_id, t.turn_index]),
      ]);
      return { signature, project, turns, scope };
    },
    undefined,
    { equals: (a, b) => a?.signature === b?.signature },
  );

  const [retry, setRetry] = createSignal(0);
  const [status, setStatus] = createSignal<"loading" | "success" | "error">(
    "loading",
  );
  const [confirmed, setConfirmed] = createSignal<{
    scope: string;
    entries: EvidenceEntry[];
  }>();
  // Index-only entries must never be attached to a replacement turn.
  const entries = createMemo(() => {
    const last = confirmed();
    return last && last.scope === trigger()?.scope ? last.entries : [];
  });
  // Commit the summary with its evidence. A replacement transcript alone
  // cannot establish that the previously selected turn has disappeared.
  const [summary, setSummary] = createSignal(
    buildSessionTurnDiffSummary([], []),
  );
  createEffect(() => {
    retry();
    const snapshot = trigger();
    setStatus("loading");
    if (!snapshot) return;
    let cancelled = false;
    onCleanup(() => {
      cancelled = true;
    });
    void client
      .call({ type: "session_evidence", session_key: key })
      .then(({ entries }) => {
        if (cancelled) return;
        const next = buildSessionTurnDiffSummary(
          snapshot.turns,
          entries,
          snapshot.project || undefined,
        );
        setConfirmed({ scope: snapshot.scope, entries });
        setSummary(next);
        setStatus("success");
      })
      .catch(() => {
        if (!cancelled) setStatus("error");
      });
  });
  return { entries, summary, status, retry: () => setRetry((n) => n + 1) };
}

type SharedEvidence = {
  resource: ReturnType<typeof createEvidence>;
  dispose: () => void;
  users: number;
};

const clients = new WeakMap<Live, Map<string, SharedEvidence>>();

// Conversation and review panes mount independently and can close in either order.
export function useSessionEvidence(client: Live, key: string) {
  let sessions = clients.get(client);
  if (!sessions) {
    sessions = new Map();
    clients.set(client, sessions);
  }
  let shared = sessions.get(key);
  if (!shared) {
    shared = createRoot((dispose) => ({
      resource: createEvidence(client, key),
      dispose,
      users: 0,
    }));
    sessions.set(key, shared);
  }
  shared.users++;
  onCleanup(() => {
    if (--shared.users === 0) {
      sessions.delete(key);
      shared.dispose();
    }
  });
  return shared.resource;
}
