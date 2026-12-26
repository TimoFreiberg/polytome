import { For, Show, createMemo, createSignal, onCleanup, onMount } from "solid-js";
import { canonicalProjectPath } from "../live";
import { orderProjects, orderSessions } from "../sidebarOrder";
import { useM } from "./ctx";
import { ReconnectBanner } from "./Reconnect";
import {
  FILTERS,
  filterCounts,
  hostCount,
  liveSummary,
  matchesFilter,
  needsYou,
  shortAgo,
  swipeReduce,
  type Filter,
  type RowInfo,
  type SwipeState,
} from "./state";
import { ROW_ACTION_PX, attachRowSwipe } from "./gestures";
import { Spinner } from "./icons";

function groupKey(r: RowInfo) {
  const s = r.session;
  return (s.hostId || "local") + "\0" + canonicalProjectPath(s.projectPath || s.project || "");
}

export function SessionsScreen(p: { filter: Filter; setFilter: (f: Filter) => void }) {
  const m = useM();
  const [swipe, setSwipe] = createSignal<SwipeState>({ openId: null, armedId: null });
  let scroller!: HTMLDivElement;

  const counts = createMemo(() => filterCounts(m.rows()));
  const hosts = () => hostCount(m.client.sessions(), (m.client.hosts?.() ?? []).map((h) => h.host_id));
  const needs = createMemo(() => needsYou(m.rows()));

  const groups = createMemo(() => {
    const filtered = m.rows().filter((r) => matchesFilter(r, p.filter));
    const byGroup = new Map<string, RowInfo[]>();
    const names = new Map<string, string>();
    for (const r of filtered) {
      const k = groupKey(r);
      if (!byGroup.has(k)) byGroup.set(k, []);
      byGroup.get(k)!.push(r);
      names.set(k, r.session.project);
    }
    const pins = m.client.pinnedProjects?.() ?? [];
    const pinOrder = m.client.pinnedSessionOrder?.() ?? [];
    const pinnedSet = new Set(
      pins.map((pin) => {
        const match = /^(local|ssh:[^:]+):(.+)$/.exec(pin);
        return match ? match[1] + "\0" + match[2] : "";
      }),
    );
    return orderProjects(names, pins)
      .filter((k) => byGroup.has(k))
      .map((k) => {
        const list = byGroup.get(k)!;
        const ordered = orderSessions(list.map((r) => r.session), pinOrder);
        const byId = new Map(list.map((r) => [r.session.id, r]));
        return {
          key: k,
          name: names.get(k) || k.split("\0")[1],
          host: list[0].session.host,
          pinned: pinnedSet.has(k),
          rows: ordered.map((s) => byId.get(s.id)!),
        };
      });
  });

  function dispatch(action: Parameters<typeof swipeReduce>[1]) {
    const res = swipeReduce(swipe(), action);
    setSwipe(res.state);
    if (res.archive) void archive(res.archive);
  }

  async function archive(id: string) {
    if (m.offline()) return;
    try {
      await m.client.archive(id, true);
      m.toast("Archived");
    } catch (e) {
      m.toast("Couldn't archive: " + String((e as Error)?.message ?? e));
    }
  }

  function pressArchive(r: RowInfo) {
    // Sessions with active work go through the sheet that names what stops.
    if (r.session.requiresArchiveConfirm && swipe().armedId !== r.session.id) {
      setSwipe({ openId: null, armedId: null });
      m.openSheet({ type: "archive-confirm", id: r.session.id });
      return;
    }
    dispatch({ type: "press", id: r.session.id });
  }

  onMount(() => {
    const top = m.scrollMemory("sessions");
    if (top) scroller.scrollTop = top;
  });

  return (
    <>
      <div class="top-chrome">
        <ReconnectBanner />
        <div class="nav-bar">
          <div class="nav-title-block" style={{ "padding-left": "4px" }}>
            <div class="nav-title">Polytome</div>
            <div class="nav-sub" data-live-summary>
              {liveSummary(m.rows(), hosts())}
            </div>
          </div>
          <button
            type="button"
            class="icon-btn"
            aria-label={
              m.updateState()?.status === "available"
                ? "Remote host (update available)"
                : "Remote host"
            }
            data-host-info
            onClick={() => m.openSheet({ type: "host-info" })}
          >
            ⋯
            <Show when={m.updateState()?.status === "available"}>
              <span class="update-dot" data-update-dot aria-hidden="true" />
            </Show>
          </button>
        </div>
      </div>
      <div class="filter-strip" role="tablist" data-hscroll>
        <For each={FILTERS}>
          {(f) => (
            <button
              type="button"
              role="tab"
              class="chip"
              classList={{ active: p.filter === f.id }}
              aria-selected={p.filter === f.id}
              data-filter={f.id}
              onClick={() => {
                setSwipe({ openId: null, armedId: null });
                p.setFilter(f.id);
              }}
            >
              {f.label}
              <span class="cnt">{counts()[f.id]}</span>
            </button>
          )}
        </For>
      </div>
      <div
        class="scroll-body"
        ref={scroller}
        data-sessions-scroll
        onScroll={() => m.rememberScroll("sessions", scroller.scrollTop)}
      >
        <Show when={p.filter === "all" && needs().total > 0}>
          <div class="needs-you" data-needs-you>
            <div class="needs-you-head">
              <span>Needs you · {needs().total}</span>
              <Show when={needs().total > 2}>
                <button type="button" data-see-all onClick={() => p.setFilter("waiting")}>
                  See all
                </button>
              </Show>
            </div>
            <For each={needs().shown}>
              {(r) => (
                <button
                  type="button"
                  class="needs-row"
                  data-needs-row={r.session.id}
                  onClick={() => m.openSession(r.session.id)}
                >
                  <div class={"needs-icon " + (r.state === "permission" ? "perm" : "ask")}>
                    {r.state === "permission" ? "🛡" : "?"}
                  </div>
                  <div class="needs-text">
                    <div class="needs-main">
                      {r.state === "permission" ? "Permission · " : ""}
                      {r.detail || r.session.title}
                    </div>
                    <div class="needs-meta">
                      {r.session.project} · <span class="host-tag">{r.session.host}</span> ·{" "}
                      {r.session.title}
                    </div>
                  </div>
                  <span class="chev">›</span>
                </button>
              )}
            </For>
          </div>
        </Show>
        <Show
          when={groups().length}
          fallback={
            <div class="empty-list" data-empty-list>
              {m.rows().length ? "No sessions match this filter." : "No sessions yet."}
            </div>
          }
        >
          <For each={groups()}>
            {(g) => (
              <div class="proj-group" data-project-group={g.key}>
                <div class="proj-header">
                  <div class="proj-header-left">
                    <Show when={g.pinned}>
                      <span class="pin-dot" title="Pinned">★</span>
                    </Show>
                    <span class="proj-name">{g.name}</span>
                    <span class="host-badge" data-host-badge>{g.host}</span>
                  </div>
                  <span class="proj-count">{g.rows.length}</span>
                </div>
                <For each={g.rows}>
                  {(r) => (
                    <SessionRow
                      row={r}
                      open={swipe().openId === r.session.id}
                      armed={swipe().armedId === r.session.id}
                      onOpenChange={(open) =>
                        dispatch(open ? { type: "open", id: r.session.id } : { type: "close" })
                      }
                      onArchive={() => pressArchive(r)}
                      onTap={() => {
                        if (swipe().openId) {
                          dispatch({ type: "close" });
                          return;
                        }
                        m.openSession(r.session.id);
                      }}
                    />
                  )}
                </For>
              </div>
            )}
          </For>
        </Show>
        <div style={{ height: "82px" }} />
      </div>
      <button
        type="button"
        class="fab"
        data-new-session
        onClick={() => m.openSheet({ type: "new-session" })}
      >
        ＋ New
      </button>
    </>
  );
}

function SessionRow(p: {
  row: RowInfo;
  open: boolean;
  armed: boolean;
  onOpenChange: (open: boolean) => void;
  onArchive: () => void;
  onTap: () => void;
}) {
  const m = useM();
  const [drag, setDrag] = createSignal<number | null>(null);
  let el!: HTMLButtonElement;
  onMount(() => {
    const dispose = attachRowSwipe(el, {
      isOpen: () => p.open,
      onDrag: setDrag,
      onSettle: (s) => p.onOpenChange(s === "open"),
    });
    onCleanup(dispose);
  });
  const s = () => p.row.session;
  const time = () =>
    shortAgo(s().lastActiveAtMs ?? s().lastUserPromptAtMs ?? s().createdAtMs, m.now());
  const transform = () => {
    const d = drag();
    if (d !== null) return `translateX(${d}px)`;
    return p.open ? `translateX(-${ROW_ACTION_PX}px)` : undefined;
  };
  return (
    <div class="swipe-wrap" data-session-row={s().id} data-row-state={p.row.state}>
      <div class="swipe-action" aria-hidden={!p.open}>
        <button
          type="button"
          class="swipe-archive-btn"
          classList={{ armed: p.armed }}
          data-swipe-archive={s().id}
          tabIndex={p.open ? 0 : -1}
          disabled={m.offline()}
          onClick={p.onArchive}
        >
          {p.armed ? "Confirm" : "Archive"}
        </button>
      </div>
      <button
        ref={el}
        type="button"
        class="sess-row"
        classList={{ unread: !!s().unread, dragging: drag() !== null }}
        style={{ transform: transform() }}
        data-open-session={s().id}
        onClick={p.onTap}
      >
        <div class="sess-top">
          <div class="sess-title">
            {s().starred ? "★ " : ""}
            {s().title}
          </div>
          <div class="sess-time">{time()}</div>
        </div>
        <div class="sess-sub">
          <Show when={s().unread && p.row.state !== "unread"}>
            <span class="state-pill unread">● Unread</span>
          </Show>
          <StatePill state={p.row.state} />
          <Show when={p.row.detail}>
            <span class="dot-sep">·</span>
            <span class="sess-detail">{p.row.detail}</span>
          </Show>
        </div>
      </button>
    </div>
  );
}

export function StatePill(p: { state: RowInfo["state"] }) {
  return (
    <span class={"state-pill " + pillClass(p.state)} data-state-pill={p.state}>
      {p.state === "permission" && "🛡 Permission"}
      {p.state === "interview" && "? Interview"}
      {p.state === "waiting" && "? Needs input"}
      {p.state === "running" && (
        <>
          <Spinner /> Running
        </>
      )}
      {p.state === "unread" && "● Unread"}
      {p.state === "failed" && "✕ Failed"}
      {p.state === "draft" && "✎ Draft"}
      {p.state === "idle" && "Idle"}
    </span>
  );
}

function pillClass(s: RowInfo["state"]) {
  switch (s) {
    case "permission":
      return "perm";
    case "interview":
    case "waiting":
      return "ask";
    case "running":
      return "run";
    case "unread":
      return "unread";
    case "failed":
      return "fail";
    case "draft":
      return "draft";
    default:
      return "idle";
  }
}
