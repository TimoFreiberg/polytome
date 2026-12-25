import { createSignal } from "solid-js";
import { type Session, type Client, local, persist } from "./model";
export function demo(): Client {
  const [aliases, setAliases] = createSignal(["mini"]);
  const base = {
    project: "atlas",
    host: "local",
    running: true,
    attachments: [],
  };
  const [rows, set] = createSignal<Session[]>([
    {
      ...base,
      id: "a",
      title: "Cold start regression",
      lastActiveAtMs: Date.now() - 2 * 60_000,
      latestFyi:
        "Verified plugin manifest cache; benchmarking warm startup delta across 3 runs.",
      prompt:
        "What made startup slower?\nCompare the last two builds and show me the fix.",
      answer:
        "Plugin discovery runs twice. The second scan adds 460 ms, accounting for 92% of the slowdown. Both passes return the same manifests.",
      attachments: [
        {
          id: "report",
          kind: "artifact",
          title: "startup.html",
          body: "Median start time · 1.10 s",
        },
        {
          id: "review",
          kind: "diff",
          title: "loader.rs",
          body: "- discover_plugins()?;\n+ reuse(manifests);",
        },
        {
          id: "test",
          kind: "job",
          title: "Integration tests",
          body: "27 passed · 0 failed",
        },
      ],
    },
    {
      ...base,
      id: "b",
      title: "Session recovery",
      busy: true,
      latestFyi: "Replaying buffered turn events after daemon reconnect.",
      attachments: [
        {
          id: "runner",
          kind: "job",
          title: "cargo test",
          body: "Running 27 tests",
        },
      ],
    },
    {
      ...base,
      id: "c",
      title: "Cache invalidation",
      waiting: true,
      warmUntil: Date.now() + 240000,
    },
    {
      ...base,
      id: "d",
      title: "Preview server",
      busy: true,
      prompt: "Show the preview server start command.",
      answer: "Run the dev server with:\n\n```bash\npnpm --dir ui dev --port 5173\n```",
    },
    {
      ...base,
      id: "e",
      host: "mini",
      project: "rex",
      title: "Remote shell",
      unread: true,
      lastActiveAtMs: Date.now() - 65 * 60_000,
    },
    {
      ...base,
      id: "f",
      host: "mini",
      project: "rex",
      title: "Linux runner",
      error: "Build failed",
      lastActiveAtMs: Date.now() - 26 * 3_600_000,
    },
  ]);
  const [hidden, hide] = createSignal(local<string[]>("demo-archive", []));
  const [starredIds, setStarredIds] = createSignal(
    local<string[]>("demo-starred", []),
  );
  const [sessionOrder, setSessionOrder] = createSignal(
    local<string[]>("demo-pinned-session-order", []),
  );
  const [pinnedProjects, setPinnedProjectsSignal] = createSignal(
    local<string[]>("demo-pinned-projects", []),
  );
  function update(ids: string[]) {
    hide(ids);
    persist("demo-archive", ids);
  }
  return {
    hosts: () => aliases().map(alias => ({
      host_id: "ssh:" + alias, label: alias, is_local: false, connection_state: "connected" as const,
    })),
    configure: async hosts => {
      setAliases(hosts.map(host => host.alias));
    },
    reconnectNow: () => setAliases([...new Set([...aliases(), "mini"])]),
    reconnectHost: async (hostId) => {
      const alias = hostId.replace(/^ssh:/, "");
      if (alias && alias !== "local") {
        setAliases([...new Set([...aliases(), alias])]);
      }
    },
    sessions: () =>
      rows()
        .filter((x) => !hidden().includes(x.id))
        .map((x) => ({ ...x, starred: starredIds().includes(x.id) })),
    pinnedSessionOrder: sessionOrder,
    setPinnedSessionOrder: async (ids) => {
      setSessionOrder(ids);
      persist("demo-pinned-session-order", ids);
    },
    pinnedProjects: () => pinnedProjects(),
    setPinnedProjects: async (projects) => {
      setPinnedProjectsSignal(projects);
      persist("demo-pinned-projects", projects);
    },
    toggleStar: async (id) => {
      const nextStarred = !starredIds().includes(id);
      const next = nextStarred
        ? [...starredIds(), id]
        : starredIds().filter((s) => s !== id);
      setStarredIds(next);
      persist("demo-starred", next);
      return nextStarred;
    },
    archived: () =>
      [...hidden()]
        .reverse()
        .map((hid) => rows().find((x) => x.id === hid))
        .filter((x): x is Session => !!x),
    rename: async (id, title) => {
      set(rows().map((x) => (x.id === id ? { ...x, title } : x)));
    },
    setUnread: async (id, unread) => {
      set(rows().map((x) => (x.id === id ? { ...x, unread, manualUnread: unread } : x)));
    },
    archive: async (id) => {
      set(
        rows().map((x) =>
          x.id === id
            ? { ...x, busy: false, waiting: false, running: false }
            : x,
        ),
      );
      update([...hidden(), id]);
      return "stopped" as const;
    },
    restore: async (id) => update(hidden().filter((i) => i !== id)),
    start: async (path, host) => {
      let id = crypto.randomUUID();
      set([
        ...rows(),
        { ...base, id, host, project: path, title: "New session" },
      ]);
      return id;
    },
  };
}
