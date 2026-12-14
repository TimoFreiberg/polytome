import { createSignal } from "solid-js";
import { createStore, reconcile } from "solid-js/store";
import type {
  BootstrapSnapshot,
  BridgeEvent,
  ClientStoreSnapshot,
  SessionViewSnapshot,
  SessionSummary,
  HostSummary,
  ArchivedSessionEntry,
  TranscriptItem,
} from "./bridge-contract";
import { connect, setExternalOpener, type Rpc } from "./transport";
import { applyKeyOverrides, setKeySync } from "./keys";
import { reconcileAcceptedDraft, type DraftPayload } from "./drafts";
import type {
  Client,
  ClientStoreNamespace,
  Pane,
  Session,
  SshHostInput,
} from "./model";
export interface Live extends Client {
  call: Rpc;
  boot: BootstrapSnapshot;
  view: (id: string) => SessionViewSnapshot | undefined;
  summary: (id: string) => SessionSummary | undefined;
  refresh: (id: string) => Promise<void>;
  older: (id: string) => Promise<void>;
  subscribe: (id: string) => () => void;
  failure: () => string;
  putStore: (
    namespace: ClientStoreNamespace,
    key: string,
    value: unknown | null,
  ) => Promise<void>;
  savePrefs: (
    preferences: Partial<ClientStoreSnapshot["preferences"]>,
  ) => Promise<void>;
}
function attachments(v?: SessionViewSnapshot): Pane[] {
  if (!v) return [];
  const a = v.attached;
  const out: Pane[] = [];
  if (a.active_plan)
    out.push({
      id: "plan",
      kind: "plan",
      title: "Plan",
      body: a.active_plan.content,
    });
  for (const j of a.jobs)
    out.push({
      id: "job:" + j.handle,
      kind: j.job_kind === "subagent" ? "agent" : "job",
      title: j.label || j.handle,
    });
  for (const f of a.artifacts)
    out.push({
      id: "file:" + f.artifact_key,
      kind: "artifact",
      title: f.title || f.path,
    });
  for (const f of a.surfaces)
    out.push({
      id: "surface:" + f.plugin + ":" + f.surface_id,
      kind: "surface",
      title: f.surface_id,
    });
  if (a.todos.length) out.push({ id: "todos", kind: "todos", title: "Todos" });
  out.push({ id: "jj", kind: "diff", title: "JJ diff" });
  return out;
}
function row(x: SessionSummary, v?: SessionViewSnapshot): Session {
  return {
    id: x.session_key,
    sessionId: x.session_id,
    title: x.title || x.session_id,
    project: x.project_name,
    host: x.remote_host_label || "local",
    running: x.lifecycle === "live",
    waiting: !!x.activity?.waiting_interrogative,
    risk: x.archive_risk?.at_risk_items,
    busy:
      !!x.activity?.turn_in_flight ||
      !!x.archive_risk?.requires_double_confirm,
    unread: !!x.activity?.unread_completion,
    error: x.activity?.discreet_error || undefined,
    warmUntil:
      x.warm_cache?.state === "warm" ? x.warm_cache.expires_at_ms : undefined,
    attachments: attachments(v),
  };
}
function writeIfAbsent(storageKey: string, value: unknown) {
  try {
    if (localStorage.getItem(storageKey) === null)
      localStorage.setItem(storageKey, JSON.stringify(value));
  } catch {
    // Storage may be unavailable; the live session still works.
  }
}
function hydrateClientStore(store: ClientStoreSnapshot | undefined) {
  if (!store) return;
  for (const [key, value] of Object.entries(store.prompt_drafts ?? {}))
    writeIfAbsent("pt:draft:" + key, value);
  for (const [key, value] of Object.entries(store.interview_drafts ?? {})) {
    if (key.startsWith("[")) {
      writeIfAbsent("pt:interview:" + key, value);
      continue;
    }
    const split = key.lastIndexOf(":");
    if (split > 0)
      writeIfAbsent(
        "pt:interview:" + JSON.stringify([key.slice(0, split), key.slice(split + 1)]),
        value,
      );
  }
  for (const [key, value] of Object.entries(store.view_strips ?? {}))
    writeIfAbsent("pt:layout:" + key, value);
  const preferences = store.preferences;
  if (preferences) {
    if (preferences.theme_id)
      writeIfAbsent("pt:theme", preferences.theme_id);
    const overrides = preferences.keymap_overrides ?? {};
    let hasStoredKeys = false;
    try {
      hasStoredKeys = localStorage.getItem("keys.bindings.v1") !== null;
    } catch {
      hasStoredKeys = false;
    }
    if (Object.keys(overrides).length || !hasStoredKeys)
      applyKeyOverrides(overrides);
  }
}
export async function live(): Promise<Live> {
  const [failure, fail] = createSignal("");
  const [views, set] = createStore<Record<string, SessionViewSnapshot>>({});
  const [rows, update] = createStore<{
    sessions: SessionSummary[];
    archive: ArchivedSessionEntry[];
    hosts: HostSummary[];
  }>({ sessions: [], archive: [], hosts: [] });
  const [active, select] = createSignal("");
  const replace = (id: string, v: SessionViewSnapshot) =>
    set(id, reconcile(v, { key: null, merge: true }));
  let rpcRef: Rpc | undefined;
  const writeDraftStore = async (key: string, value: DraftPayload | null) => {
    if (!rpcRef) return;
    await rpcRef({
      type: "put_client_store_entry",
      namespace: "prompt_drafts",
      key,
      value,
    });
  };
  const events = (e: BridgeEvent) => {
    if (e.type === "hosts_updated") {
      update("hosts", reconcile(e.hosts ?? [], { key: "host_id" }));
      return;
    }
    if (e.type === "sessions_updated") {
      update("sessions", reconcile(e.sessions, { key: "session_key" }));
      update("archive", e.archived_recent ?? []);
      return;
    }
    if (e.type === "prompt_acknowledged") {
      if (e.disposition === "accepted" || e.disposition === "queued")
        reconcileAcceptedDraft(
          e.session_key,
          e.client_draft_id,
          writeDraftStore,
        );
      return;
    }
    if (!("session_key" in e) || active() !== e.session_key) return;
    const id = e.session_key;
    if (e.type === "session_snapshot_replaced") return replace(id, e.snapshot);
    if (!views[id]) return;
    switch (e.type) {
      case "session_header_updated":
        set(id, "header", e.header);
        break;
      case "session_catalog_updated":
        set(id, "catalog", e.catalog);
        break;
      case "session_turn_delta": {
        const idx = views[id].transcript.findIndex(
          (t) => t.kind === "turn" && t.turn_id === e.turn.turn_id,
        );
        set(
          id,
          "transcript",
          idx < 0 ? views[id].transcript.length : idx,
          reconcile(e.turn as TranscriptItem, { key: null, merge: true }),
        );
        set(id, "fyi_updates", e.fyi_updates);
        set(id, "queued_inputs", e.queued_inputs);
        break;
      }
      case "session_transcript_appended":
        set(id, "transcript", (t) => [...t, ...e.items]);
        break;
      case "session_interrogatives_updated":
        set(
          id,
          "interrogatives",
          e.interrogatives.map((item) => ({
            ...item,
            payload:
              item.payload && typeof item.payload === "object"
                ? { ...(item.payload as Record<string, unknown>) }
                : item.payload,
          })),
        );
        break;
      case "session_attached_updated":
        set(id, "attached", reconcile(e.attached, { key: null, merge: true }));
        break;
      case "session_unknown_wire":
        set(id, "transcript", (t) => [
          ...t,
          { kind: "unknown_wire", diagnostic: e.diagnostic },
        ]);
        break;
      default:
        fail("Unknown bridge message · " + JSON.stringify(e));
    }
  };
  const call = await connect(events, fail);
  rpcRef = call;
  setExternalOpener(async (url) => {
    await call({ type: "open_external_url", url });
  });
  const boot = await call({ type: "get_bootstrap" });
  update("sessions", boot.sessions ?? []);
  update("archive", boot.archived_recent ?? []);
  update("hosts", boot.hosts ?? []);
  hydrateClientStore(boot.client_store);
  setKeySync((overrides) => {
    void call({
      type: "save_preferences",
      preferences: { keymap_overrides: overrides },
    }).catch(() => {});
  });
  const putStore: Live["putStore"] = async (namespace, key, value) => {
    await call({
      type: "put_client_store_entry",
      namespace,
      key,
      value,
    });
  };
  const savePrefs: Live["savePrefs"] = async (preferences) => {
    await call({ type: "save_preferences", preferences });
  };
  let generation = 0;
  const stable = new Map<string, Session>();
  function session(x: SessionSummary) {
    if (!stable.has(x.session_key)) {
      const id = x.session_key;
      const current = () =>
        rows.sessions.find((y) => y.session_key === id) ?? x;
      const record = row(x);
      for (const key of Object.keys(record) as (keyof Session)[])
        Object.defineProperty(record, key, {
          get: () =>
            key === "attachments"
              ? attachments(views[id])
              : row(current())[key],
        });
      stable.set(id, record);
    }
    return stable.get(x.session_key)!;
  }
  return {
    boot,
    call,
    failure,
    putStore,
    savePrefs,
    view: (id) => views[id],
    summary: (id) => rows.sessions.find((x) => x.session_key === id),
    async refresh(id) {
      const v = await call({ type: "subscribe_session", session_key: id });
      if (id === active()) replace(id, v);
    },
    async older(id) {
      const v = views[id],
        before_token = v.oldest_history_token;
      if (!before_token) return;
      try {
        const res = await call({
          type: "load_older_history",
          session_key: id,
          before_token,
        });
        if (views[id]?.oldest_history_token !== before_token) return;
        set(id, "transcript", (t) => [...res.prepended_items, ...t]);
        set(id, "has_older_history", res.has_older_history);
        set(id, "oldest_history_token", res.oldest_history_token);
      } catch (e) {
        fail(String(e));
      }
    },
    subscribe(id) {
      let rev = ++generation;
      select(id);
      void call({ type: "subscribe_session", session_key: id })
        .then((v) => {
          if (rev === generation && v?.session_key === id) replace(id, v);
        })
        .catch((e) => {
          if (rev === generation) fail(String(e));
        });
      return () => {
        ++generation;
        select("");
        void call({ type: "unsubscribe_session", session_key: id }).catch((e) =>
          fail(String(e)),
        );
      };
    },
    sessions: () => rows.sessions.map(session),
    archived: () =>
      rows.archive.map((x) => ({
        id: x.session_key,
        host: x.host_id,
        project: x.project_name,
        title: x.title,
        running: false,
        attachments: [],
      })),
    hosts: () => rows.hosts,
    themes: () => boot.themes ?? [],
    history: async (query) => {
      const res = await call({
        type: "list_historical_sessions",
        query: query.trim() || undefined,
        limit: 50,
      });
      return res.entries ?? [];
    },
    resume: async (host_id, session_id) => {
      const res = await call({ type: "resume_session", host_id, session_id });
      const summary = res.session;
      if (summary && !rows.sessions.some((x) => x.session_key === summary.session_key))
        update("sessions", (xs) => [...xs, summary]);
      return summary.session_key;
    },
    configure: async (hosts: SshHostInput[]) => {
      const res = await call({ type: "configure_ssh_hosts", hosts });
      update("hosts", reconcile(res.hosts ?? [], { key: "host_id" }));
    },
    archive: async (id, confirmed) => {
      const entry = await call({
        type: "archive_session",
        session_key: id,
        confirmed_active_work: confirmed,
      });
      if (!entry.accepted) {
        update("sessions", (s) => s.session_key === id, entry.session);
        throw Error("Session became active. Retry to confirm.");
      }
      if (entry.archived.stop_outcome !== "stopped")
        throw Error(entry.archived.stop_detail || entry.archived.stop_outcome);
      update({ sessions: entry.sessions, archive: entry.archived_recent });
    },
    restore: async (id) => {
      const x = rows.archive.find((a) => a.session_key === id);
      if (!x) throw Error("Session no longer available");
      const r = await call({
        type: "undo_archive_session",
        undo_token: x.undo_token,
      });
      update({ sessions: r.sessions, archive: r.archived_recent });
    },
    start: async (path, host) => {
      const result = await call({
        type: "create_session",
        project_path: path,
        host_id: host && host !== "local" ? "ssh:" + host : "local",
      });
      if (
        !rows.sessions.some((x) => x.session_key === result.session.session_key)
      )
        update("sessions", (xs) => [...xs, result.session]);
      return result.session.session_key;
    },
  };
}
