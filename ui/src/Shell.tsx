import {
  createSignal,
  createMemo,
  For,
  Show,
  onCleanup,
  onMount,
  type JSX,
} from "solid-js";
import {
  Archive,
  FolderOpen,
  Folder,
  Search,
  SquarePen,
  PanelLeft,
  ChevronRight,
  ChevronDown,
  LoaderCircle,
  CircleHelp,
  CircleAlert,
  Keyboard,
  Palette,
  Zap,
  X,
  ArchiveRestore,
  Server,
} from "lucide-solid";
import type { HistoricalSessionEntry, HostSummary } from "./bridge-contract";
import {
  binding,
  pretty,
  defaults,
  chordOf,
  rebind,
  resetKeys,
  keyAction,
  type Action,
} from "./keys";
import {
  type Client,
  type Session,
  type Pane,
  type SshHostInput,
  busy,
  persist,
  local,
} from "./model";
import { Strip, type StripActions } from "./Strip";
type ThemeOption = { id: string; title: string; tokens: Record<string, string> };
const fallbackThemes: ThemeOption[] = ["alloy", "copper", "paper"].map((id) => ({
  id,
  title: id,
  tokens: {},
}));
function Cache(p: { until: number }) {
  const [now, set] = createSignal(Date.now()),
    left = () => Math.ceil((p.until - now()) / 1000);
  const t = setInterval(() => set(Date.now()), 1000);
  onCleanup(() => clearInterval(t));
  return (
    <Show when={left() > 0}>
      <small title="Estimated prompt cache lifetime">
        <Zap />
        {left() > 599
          ? Math.ceil(left() / 60) + "m"
          : Math.floor(left() / 60) +
            ":" +
            String(left() % 60).padStart(2, "0")}
      </small>
    </Show>
  );
}
export function Shell(p: {
  client: Client;
  render: (
    session: Session,
    pane: Pane,
    api: () => StripActions,
  ) => JSX.Element;
}) {
  const c = p.client,
    [id, choose] = createSignal(local("last", "")),
    [fold, setFold] = createSignal(local<string[]>("fold", [])),
    [side, toggle] = createSignal(true),
    [theme, setTheme] = createSignal(local("theme", "alloy"));
  const [modal, setModal] = createSignal(""),
    [query, search] = createSignal(""),
    [record, setRecord] = createSignal<Action>(),
    [pending, stop] = createSignal(""),
    [alert, notify] = createSignal(""),
    [undo, allow] = createSignal(""),
    [confirm, arm] = createSignal<Session>(),
    [confirmBatch, armBatch] = createSignal<{
      ids: string[];
      busyIds: Set<string>;
    }>(),
    [selected, setSelected] = createSignal<string[]>([]),
    [anchor, setAnchor] = createSignal(""),
    [ctxMenu, setCtxMenu] = createSignal<{
      x: number;
      y: number;
      ids: string[];
    } | null>(null),
    [historyRows, setHistoryRows] = createSignal<HistoricalSessionEntry[]>([]),
    [historyNote, setHistoryNote] = createSignal(""),
    [hostAlias, setHostAlias] = createSignal(""),
    [hostNote, setHostNote] = createSignal("");
  let historySeq = 0;
  const current = createMemo(
      () => c.sessions().find((x) => x.id === id()) ?? c.sessions()[0],
    ),
    groups = createMemo(() => [
      ...new Set(c.sessions().map((x) => x.host + " / " + x.project)),
    ]),
    visibleSessions = createMemo(() =>
      groups()
        .filter((g) => !fold().includes(g))
        .flatMap((g) =>
          c.sessions().filter((x) => x.host + " / " + x.project === g),
        ),
    ),
    themes = createMemo<ThemeOption[]>(() => {
      const list = c.themes?.() ?? [];
      return list.length
        ? list.map((t) => ({
            id: t.id,
            title: t.title || t.id,
            tokens: t.tokens ?? {},
          }))
        : fallbackThemes;
    }),
    themeStyle = createMemo(() => {
      const tokens = themes().find((t) => t.id === theme())?.tokens ?? {};
      const style: Record<string, string> = {};
      for (const key of [
        "bg",
        "rail",
        "fg",
        "mut",
        "line",
        "gold",
        "error",
        "sel",
        "box",
      ]) {
        const value = tokens[key];
        if (value) style["--" + key] = value;
      }
      return style;
    }),
    sshAliases = createMemo(() =>
      (c.hosts?.() ?? [])
        .filter((x) => !x.is_local)
        .map((x) => x.ssh_target || x.host_id.replace(/^ssh:/, "")),
    );
  function hostState(host: HostSummary) {
    if (host.connection_state === "connected") return "connected";
    if (host.connection_state === "connecting") return "connecting";
    if (host.connection_state === "reconnecting") return "reconnecting";
    return host.last_error ? "error · " + host.last_error : "error";
  }
  function fetchHistory(text: string) {
    const seq = ++historySeq;
    setHistoryNote("");
    if (!c.history) {
      setHistoryRows([]);
      return;
    }
    void c
      .history(text)
      .then((rows) => {
        if (seq === historySeq) setHistoryRows(rows);
      })
      .catch((e) => {
        if (seq === historySeq) {
          setHistoryRows([]);
          setHistoryNote(String(e));
        }
      });
  }
  function historicalMatches() {
    const working = new Set(c.sessions().map((x) => x.id));
    return historyRows().filter(
      (entry) =>
        !entry.is_live &&
        !working.has(entry.host_id + ":" + entry.session_id),
    );
  }
  async function saveHosts(hosts: SshHostInput[]) {
    if (!c.configure) {
      setHostNote("Host configuration unavailable");
      return;
    }
    try {
      await c.configure(hosts);
      setHostAlias("");
      setHostNote("Saved");
    } catch (e) {
      setHostNote(String(e));
    }
  }
  async function resumeHistory(entry: HistoricalSessionEntry) {
    try {
      if (!c.resume) throw Error("Resume unavailable");
      const key = await c.resume(entry.host_id, entry.session_id);
      go(key);
    } catch (e) {
      dialog();
      note(String(e), 8000);
    }
  }
  let navStack: string[] = [],
    navIndex = -1,
    modalReturnEl: HTMLElement | null = null,
    modalReturnRange: Range | null = null,
    api: StripActions,
    timer: number | undefined,
    armedAt = 0;
  function recentVisited(accept: (sid: string) => boolean): string | undefined {
    for (let k = Math.min(navIndex, navStack.length - 1); k >= 0; k -= 1) {
      if (accept(navStack[k])) return navStack[k];
    }
    for (let k = navStack.length - 1; k > navIndex; k -= 1) {
      if (accept(navStack[k])) return navStack[k];
    }
    return undefined;
  }
  function clear() {
    clearTimeout(timer);
    arm(undefined);
    armBatch(undefined);
    notify("");
    allow("");
  }
  function note(t: string, ms = 5000) {
    clear();
    notify(t);
    timer = window.setTimeout(clear, ms);
  }
  function dialog(t = "", restoreFocus = true) {
    const wasOpen = !!modal();
    if (t && !wasOpen) {
      modalReturnEl =
        document.activeElement instanceof HTMLElement
          ? document.activeElement
          : null;
      const sel = getSelection();
      modalReturnRange =
        modalReturnEl &&
        sel?.rangeCount &&
        modalReturnEl.contains(sel.anchorNode) &&
        modalReturnEl.contains(sel.focusNode)
          ? sel.getRangeAt(0).cloneRange()
          : null;
    }
    setModal(t);
    setRecord(undefined);
    search("");
    setHostNote("");
    clear();
    if (t === "Archive") fetchHistory("");
    if (t) {
      requestAnimationFrame(() =>
        document.querySelector<HTMLInputElement>(".modal input")?.focus(),
      );
      return;
    }
    const targetEl = restoreFocus && wasOpen ? modalReturnEl : null;
    const targetRange = restoreFocus && wasOpen ? modalReturnRange : null;
    modalReturnEl = null;
    modalReturnRange = null;
    if (targetEl) {
      requestAnimationFrame(() => {
        if (!targetEl.isConnected) return;
        targetEl.focus();
        if (targetRange && targetEl.contains(targetRange.startContainer)) {
          const sel = getSelection();
          sel?.removeAllRanges();
          sel?.addRange(targetRange);
        }
      });
    }
  }
  async function archiveBatch(targetIds: string[]) {
    setCtxMenu(null);
    if (pending()) return;
    const targets = c.sessions().filter((s) => targetIds.includes(s.id));
    if (!targets.length) return;
    if (targets.length === 1) {
      setSelected([]);
      return archive(targets[0]);
    }
    const orderedIds = targets.map((s) => s.id);
    const nowBusyIds = new Set(targets.filter(busy).map((s) => s.id));
    const armed = confirmBatch();
    if (nowBusyIds.size > 0) {
      const sameTargets =
        !!armed &&
        armed.ids.length === orderedIds.length &&
        armed.ids.every((sid, i) => sid === orderedIds[i]);
      const allBusyCovered =
        !!armed && [...nowBusyIds].every((sid) => armed.busyIds.has(sid));
      if (!sameTargets || !allBusyCovered) {
        note(
          "Stop and archive " +
            targets.length +
            " sessions (" +
            nowBusyIds.size +
            " active)?",
          6000,
        );
        armBatch({ ids: orderedIds, busyIds: nowBusyIds });
        armedAt = performance.now();
        return;
      }
      if (performance.now() - armedAt < 400) return;
    }
    const authorizedBusyIds = armed?.busyIds ?? new Set<string>();
    const removing = new Set(orderedIds);
    const wasCurrentRemoved = !!current() && removing.has(current()!.id);
    const rows = c.sessions();
    const fallbackNext =
      recentVisited((v) => !removing.has(v) && rows.some((r) => r.id === v)) ??
      rows.find((r) => !removing.has(r.id))?.id ??
      "";
    clear();
    stop(targets[0].id);
    let archivedCount = 0;
    let lastArchivedId = "";
    let firstError = "";
    try {
      for (const target of targets) {
        try {
          await c.archive(target.id, authorizedBusyIds.has(target.id));
          archivedCount += 1;
          lastArchivedId = target.id;
        } catch (err) {
          if (!firstError) firstError = String(err);
        }
      }
      setSelected((prev) =>
        prev.filter((sid) => c.sessions().some((r) => r.id === sid)),
      );
      if (
        wasCurrentRemoved &&
        (!id() ||
          removing.has(id()) ||
          !c.sessions().some((r) => r.id === id()))
      ) {
        go(fallbackNext);
      }
      if (firstError) {
        note(
          "Archived " +
            archivedCount +
            "/" +
            targets.length +
            " sessions. " +
            firstError,
          10000,
        );
      } else if (archivedCount === 1) {
        const only = targets.find((t) => t.id === lastArchivedId);
        note("Archived “" + (only?.title || "session") + "”");
        allow(lastArchivedId);
      } else if (archivedCount > 1) {
        note("Archived " + archivedCount + " sessions");
      }
    } finally {
      stop("");
    }
  }
  function onSessionClick(e: MouseEvent, x: Session) {
    setCtxMenu(null);
    if (e.shiftKey) {
      e.preventDefault();
      const list = visibleSessions();
      const baseId = anchor() || current()?.id || x.id;
      const a = list.findIndex((s) => s.id === baseId);
      const b = list.findIndex((s) => s.id === x.id);
      if (a >= 0 && b >= 0) {
        const [lo, hi] = a <= b ? [a, b] : [b, a];
        setSelected(list.slice(lo, hi + 1).map((s) => s.id));
        if (!anchor()) setAnchor(baseId);
      } else {
        setSelected([x.id]);
        setAnchor(x.id);
      }
      return;
    }
    if (e.metaKey || e.ctrlKey) {
      e.preventDefault();
      const seed = selected().length
        ? selected()
        : current()
          ? [current()!.id]
          : [];
      const next = seed.includes(x.id)
        ? seed.filter((sid) => sid !== x.id)
        : [...seed, x.id];
      setSelected(next);
      setAnchor(x.id);
      return;
    }
    setSelected([]);
    setAnchor(x.id);
    go(x.id);
  }
  function onSessionContextMenu(e: MouseEvent, x: Session) {
    e.preventDefault();
    const cur = selected();
    const targetIds =
      cur.length > 0 && cur.includes(x.id) ? cur : [x.id];
    if (!cur.includes(x.id)) {
      setSelected([x.id]);
      setAnchor(x.id);
    }
    setCtxMenu({
      x: Math.max(8, Math.min(e.clientX, innerWidth - 220)),
      y: Math.max(8, Math.min(e.clientY, innerHeight - 100)),
      ids: targetIds,
    });
  }
  function go(next: string) {
    const prev = current()?.id;
    if (prev && navStack.length === 0) {
      navStack = [prev];
      navIndex = 0;
    } else if (prev && navStack[navIndex] !== prev) {
      navStack = [...navStack.slice(0, navIndex + 1), prev].slice(-100);
      navIndex = navStack.length - 1;
    }
    if (next && next !== navStack[navIndex]) {
      navStack = [...navStack.slice(0, navIndex + 1), next].slice(-100);
      navIndex = navStack.length - 1;
    }
    choose(next);
    persist("last", next);
    dialog("", false);
  }
  async function archive(x: Session) {
    if (pending()) return;
    if (busy(x)) {
      if (confirm()?.id !== x.id) {
        note(
          "Stop and archive “" +
            x.title +
            "”? This stops " +
            (x.risk?.join(", ") || "active work") +
            ".",
          4000,
        );
        arm(x);
        armedAt = performance.now();
        return;
      }
      if (performance.now() - armedAt < 400) return;
    }
    const confirmed = confirm()?.id === x.id;
    clear();
    stop(x.id);
    const was = current()?.id === x.id,
      rows = c.sessions(),
      idx = rows.indexOf(x);
    const next =
      recentVisited((v) => v !== x.id && rows.some((r) => r.id === v)) ??
      rows[idx + 1]?.id ??
      rows[idx - 1]?.id;
    try {
      await c.archive(x.id, confirmed);
      if (
        was &&
        id() !== next &&
        (!id() || id() === x.id || !c.sessions().some((r) => r.id === id()))
      )
        go(next ?? "");
      note("Archived “" + x.title + "”");
      allow(x.id);
    } catch (e) {
      note("Could not confirm shutdown. " + String(e), 10000);
    } finally {
      stop("");
    }
  }
  async function restore(x: string) {
    try {
      await c.restore(x);
      go(x);
    } catch (e) {
      dialog();
      note(String(e));
    }
  }
  const matches = createMemo(() => {
    let list =
      modal() === "Archive"
        ? c.archived()
        : [...c.sessions()].sort(
            (a, b) =>
              Number(!!b.waiting) - Number(!!a.waiting) ||
              (a.warmUntil || Infinity) - (b.warmUntil || Infinity),
          );
    return list.filter((x) => {
      let src = [
          x.title,
          x.project,
          x.host,
          modal() === "Archive" ? x.answer : "",
        ]
          .join(" ")
          .toLowerCase(),
        pos = 0;
      return Array.from(query().toLowerCase()).every((ch) => {
        let i = src.indexOf(ch, pos);
        pos = i + 1;
        return i >= 0;
      });
    });
  });
  function act(a: Action) {
    if (a === "search") return dialog("Search sessions");
    if (a === "shortcuts") return dialog("Shortcuts");
    if (a === "newSession") return dialog("New session");
    if (a === "toggleSidebar") return toggle(!side());
    const x = current();
    if (!x) return;
    if (a === "archive") return archive(x);
    if (a === "back" || a === "forward") {
      if (navStack.length === 0) {
        navStack = [x.id];
        navIndex = 0;
        return;
      }
      const step = a === "back" ? -1 : 1;
      for (
        let k = navIndex + step;
        k >= 0 && k < navStack.length;
        k += step
      ) {
        const candidate = navStack[k];
        if (
          candidate !== x.id &&
          c.sessions().some((r) => r.id === candidate)
        ) {
          navIndex = k;
          choose(candidate);
          persist("last", candidate);
          dialog("", false);
          return;
        }
      }
      return;
    }
    if (a === "prevSession" || a === "nextSession") {
      const list = visibleSessions();
      if (!list.length) return;
      const idx = list.findIndex((r) => r.id === x.id);
      const delta = a === "nextSession" ? 1 : -1;
      const target =
        idx < 0
          ? list[delta > 0 ? 0 : list.length - 1]
          : list[(idx + delta + list.length) % list.length];
      if (target && target.id !== x.id) go(target.id);
      return;
    }
    if (a === "nextWaiting" || a === "nextUnread") {
      let rows = c.sessions(),
        i = rows.indexOf(x),
        y = [...rows.slice(i + 1), ...rows.slice(0, i)].find((r) =>
          a === "nextWaiting" ? r.waiting : r.unread,
        );
      if (y) go(y.id);
      return;
    }
    if (a === "facetMenu" || a === "modelMenu" || a === "mcpMenu") {
      const kind =
        a === "facetMenu" ? "facet" : a === "modelMenu" ? "model" : "settings";
      window.dispatchEvent(
        new CustomEvent("pt-session-popup", {
          detail: { session_key: x.id, kind, toggle: true },
        }),
      );
      return;
    }
    api?.action(a);
  }
  function key(e: KeyboardEvent) {
    if (e.isComposing || e.defaultPrevented) return;
    if (e.key === "Escape") {
      if (ctxMenu()) {
        e.preventDefault();
        setCtxMenu(null);
        return;
      }
      if (confirm() || confirmBatch() || modal() || alert()) {
        e.preventDefault();
        e.stopPropagation();
        dialog("", true);
        return;
      }
      const paneBtn =
        document.querySelector<HTMLButtonElement>('[title="Close overview"]') ??
        document.querySelector<HTMLButtonElement>('[title="Restore panes"]');
      if (paneBtn) {
        e.preventDefault();
        paneBtn.click();
        return;
      }
      if (selected().length > 0) {
        e.preventDefault();
        setSelected([]);
      }
      return;
    }
    const a = record();
    if (a) {
      e.preventDefault();
      let k = chordOf(e);
      if (k && !e.repeat && rebind(a, k)) setRecord(undefined);
      return;
    }
    if (modal()) {
      if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        let opts = Array.from(
          document.querySelectorAll<HTMLButtonElement>(".result"),
        );
        if (opts.length) {
          e.preventDefault();
          let i = opts.indexOf(document.activeElement as HTMLButtonElement);
          opts[
            (i + (e.key === "ArrowDown" ? 1 : -1) + opts.length) % opts.length
          ]?.focus();
        }
      }
      return;
    }
    if (
      e.metaKey &&
      !e.ctrlKey &&
      !e.altKey &&
      !e.shiftKey &&
      /^Digit[1-9]$/.test(e.code)
    ) {
      e.preventDefault();
      const target = visibleSessions()[Number(e.code.slice(5)) - 1];
      if (target) go(target.id);
      return;
    }
    const inEditable =
      e.target instanceof Element &&
      !!e.target.closest(
        'textarea, input, select, [contenteditable="true"], [contenteditable=""]',
      );
    if (
      inEditable &&
      !e.metaKey &&
      !e.ctrlKey &&
      (e.code.startsWith("Arrow") ||
        e.code === "Backspace" ||
        e.code === "Delete" ||
        e.code === "Home" ||
        e.code === "End" ||
        e.code === "PageUp" ||
        e.code === "PageDown")
    )
      return;
    let action = keyAction(e);
    if (!action || e.defaultPrevented) return;
    if (action === "archive" && inEditable && !e.metaKey && !e.ctrlKey) return;
    e.preventDefault();
    act(action);
  }
  const blur = () => {
    if (confirm() || confirmBatch()) clear();
    setCtxMenu(null);
  };
  const closeMenu = (e: PointerEvent) => {
    if (
      ctxMenu() &&
      !(e.target instanceof Element && e.target.closest(".context-menu"))
    ) {
      setCtxMenu(null);
    }
  };
  onMount(() => {
    window.addEventListener("keydown", key);
    window.addEventListener("blur", blur);
    window.addEventListener("pointerdown", closeMenu);
  });
  onCleanup(() => {
    clear();
    window.removeEventListener("keydown", key);
    window.removeEventListener("blur", blur);
    window.removeEventListener("pointerdown", closeMenu);
  });
  return (
    <div
      class="shell"
      data-theme={theme()}
      style={themeStyle() as JSX.CSSProperties}
    >
      <Show
        when={side()}
        fallback={
          <button
            class="reopen"
            title="Show sidebar"
            onClick={() => toggle(true)}
          >
            <PanelLeft />
          </button>
        }
      >
        <aside class="sidebar">
          <div class="bar">
            <span class="mark">
              <i />
              <i />
              <i />
            </span>
            <b class="fill">Polytoken</b>
            <button title="Hide sidebar" onClick={() => toggle(false)}>
              <PanelLeft />
            </button>
          </div>
          <button onClick={() => act("newSession")}>
            <SquarePen />
            New session
          </button>
          <button onClick={() => act("search")}>
            <Search />
            Search sessions
            <span class="fill" />
            <kbd>{pretty(binding("search"))}</kbd>
          </button>
          <div class="fill scroll">
            <For each={groups()}>
              {(g) => {
                const closed = () => fold().includes(g);
                return (
                  <>
                    <button
                      class="project"
                      onClick={() => {
                        let f = closed()
                          ? fold().filter((x) => x !== g)
                          : [...fold(), g];
                        setFold(f);
                        persist("fold", f);
                      }}
                    >
                      {closed() ? <Folder /> : <FolderOpen />}
                      <span class="fill truncate">
                        {g.slice(g.indexOf(" / ") + 3)}
                      </span>
                      {!g.startsWith("local / ") && (
                        <small>{g.split(" / ")[0]}</small>
                      )}
                      {closed() ? <ChevronRight /> : <ChevronDown />}
                    </button>
                    <Show when={!closed()}>
                      <For
                        each={c
                          .sessions()
                          .filter((x) => x.host + " / " + x.project === g)}
                      >
                        {(x) => (
                          <div
                            class="session row"
                            classList={{
                              chosen: current()?.id === x.id,
                              selected: selected().includes(x.id),
                            }}
                            onContextMenu={(e) => onSessionContextMenu(e, x)}
                          >
                            <button
                              class="fill"
                              onClick={(e) => onSessionClick(e, x)}
                            >
                              <span class="state">
                                {x.waiting ? (
                                  <CircleHelp class="gold" />
                                ) : x.error ? (
                                  <CircleAlert class="error" />
                                ) : x.busy ? (
                                  <LoaderCircle class="spin" />
                                ) : x.unread ? (
                                  <i />
                                ) : null}
                              </span>
                              <span class="fill truncate">{x.title}</span>
                              <Show when={x.warmUntil}>
                                {(t) => <Cache until={t()} />}
                              </Show>
                            </button>
                            <button
                              class="archive"
                              disabled={!!pending()}
                              title={"Archive " + x.title}
                              onClick={() => archive(x)}
                            >
                              <Archive />
                            </button>
                          </div>
                        )}
                      </For>
                    </Show>
                  </>
                );
              }}
            </For>
          </div>
          <div class="row">
            <button onClick={() => dialog("Archive")}>
              <Archive />
              Archive
            </button>
            <span class="fill" />
            <button title="Hosts" onClick={() => dialog("Hosts")}>
              <Server />
            </button>
            <button title="Appearance" onClick={() => dialog("Appearance")}>
              <Palette />
            </button>
            <button title="Shortcuts" onClick={() => dialog("Shortcuts")}>
              <Keyboard />
            </button>
          </div>
        </aside>
      </Show>
      <Show
        when={current()?.id}
        keyed
        fallback={
          <div class="empty">
            <button onClick={() => act("newSession")}>
              <SquarePen />
              New session
            </button>
          </div>
        }
      >
        {(sid) => (
          <Strip
            session={c.sessions().find((x) => x.id === sid)!}
            client={c}
            register={(a) => (api = a)}
            renderPane={(pane) => p.render(current()!, pane, () => api)}
          />
        )}
      </Show>
      <Show when={alert()}>
        <div role="status" class="toast">
          {alert()}
          <div class="row">
            <Show when={confirm()}>
              {(x) => (
                <button class="danger" onClick={() => archive(x())}>
                  Stop &amp; archive　{pretty(binding("archive"))}
                </button>
              )}
            </Show>
            <Show when={confirmBatch()}>
              {(batch) => (
                <button
                  class="danger"
                  onClick={() => void archiveBatch(batch().ids)}
                >
                  Stop &amp; archive {batch().ids.length} sessions
                </button>
              )}
            </Show>
            <Show when={undo()}>
              <button onClick={() => restore(undo())}>Undo</button>
            </Show>
            <button title="Dismiss" onClick={clear}>
              <X />
            </button>
          </div>
        </div>
      </Show>
      <Show when={modal()}>
        <div class="overlay" onClick={() => dialog()}>
          <div
            class="modal"
            role="dialog"
            aria-label={modal()}
            onClick={(e) => e.stopPropagation()}
          >
            <div class="row">
              <strong class="fill">{modal()}</strong>
              <button title="Close" onClick={() => dialog()}>
                <X />
              </button>
            </div>
            <Show when={modal() === "Appearance"}>
              <For each={themes()}>
                {(t) => (
                  <button
                    classList={{ chosen: t.id === theme() }}
                    onClick={() => {
                      setTheme(t.id);
                      persist("theme", t.id);
                      void c
                        .savePrefs?.({ theme_id: t.id })
                        .catch(() => {});
                    }}
                  >
                    <span class="fill truncate">{t.title}</span>
                    <small>{t.id}</small>
                  </button>
                )}
              </For>
            </Show>
            <Show when={modal() === "Hosts"}>
              <p class="muted">
                Connection state for configured local and SSH hosts.
              </p>
              <For each={c.hosts?.() ?? []}>
                {(h) => (
                  <div class="row host-row">
                    <span class="fill truncate">
                      {h.label}
                      <small> · {h.host_id}</small>
                    </span>
                    <small>{hostState(h)}</small>
                    <Show when={!h.is_local}>
                      <button
                        title={"Remove host " + h.label}
                        onClick={() =>
                          void saveHosts(
                            sshAliases()
                              .filter(
                                (alias) =>
                                  alias !==
                                  (h.ssh_target || h.host_id.replace(/^ssh:/, "")),
                              )
                              .map((alias) => ({ alias })),
                          )
                        }
                      >
                        Remove
                      </button>
                    </Show>
                  </div>
                )}
              </For>
              <form
                class="row"
                onSubmit={async (e) => {
                  e.preventDefault();
                  const alias = hostAlias().trim();
                  if (!alias) return;
                  const next = sshAliases().includes(alias)
                    ? sshAliases()
                    : [...sshAliases(), alias];
                  await saveHosts(next.map((a) => ({ alias: a })));
                }}
              >
                <input
                  class="fill"
                  aria-label="SSH host alias"
                  placeholder="SSH host alias"
                  value={hostAlias()}
                  onInput={(e) => setHostAlias(e.currentTarget.value)}
                />
                <button type="submit">Add host</button>
              </form>
              <Show when={hostNote()}>
                <p class="muted">{hostNote()}</p>
              </Show>
            </Show>
            <Show when={modal() === "Shortcuts"}>
              <For each={Object.keys(defaults) as Action[]}>
                {(a) => (
                  <button class="result" onClick={() => setRecord(a)}>
                    {a.replace(/[A-Z]/g, (l) => " " + l.toLowerCase())}
                    <span class="fill" />
                    <kbd>
                      {record() === a ? "Press shortcut…" : pretty(binding(a))}
                    </kbd>
                  </button>
                )}
              </For>
              <button
                onClick={() => {
                  resetKeys();
                  setRecord(undefined);
                }}
              >
                Reset shortcuts
              </button>
            </Show>
            <Show when={modal() === "New session"}>
              <form
                onSubmit={async (e) => {
                  e.preventDefault();
                  let f = new FormData(e.currentTarget);
                  try {
                    go(
                      await c.start(
                        String(f.get("path")),
                        String(f.get("host") || "").trim() || "local",
                      ),
                    );
                  } catch (e) {
                    dialog();
                    note(String(e));
                  }
                }}
              >
                <input
                  name="path"
                  placeholder="Absolute project path"
                  required
                />
                <input
                  name="host"
                  list="pt-ssh-hosts"
                  placeholder="SSH alias (optional)"
                />
                <datalist id="pt-ssh-hosts">
                  <For each={sshAliases()}>
                    {(alias) => <option value={alias} />}
                  </For>
                </datalist>
                <div class="row">
                  <button
                    type="button"
                    onClick={() => dialog("Hosts")}
                  >
                    Configure hosts
                  </button>
                  <span class="fill" />
                  <button type="submit">Start session</button>
                </div>
              </form>
            </Show>
            <Show when={modal() === "Search sessions" || modal() === "Archive"}>
              <input
                aria-label="Search"
                placeholder="Search…"
                onInput={(e) => {
                  search(e.currentTarget.value);
                  if (modal() === "Archive")
                    fetchHistory(e.currentTarget.value);
                }}
                onKeyDown={(e) => {
                  if (e.key === "Enter")
                    document
                      .querySelector<HTMLButtonElement>(".result")
                      ?.click();
                }}
              />
              <Show when={modal() === "Archive"}>
                <Show
                  when={
                    historicalMatches().length > 0 || !!historyNote()
                  }
                >
                  <h3 class="modal-section">Stopped history</h3>
                </Show>
                <For each={historicalMatches()}>
                  {(entry) => (
                    <button
                      class="result"
                      onClick={() => void resumeHistory(entry)}
                    >
                      <span class="fill truncate">{entry.title}</span>
                      <small>{entry.project_name}</small>
                    </button>
                  )}
                </For>
                <Show when={historyNote()}>
                  <p class="error">{historyNote()}</p>
                </Show>
              </Show>
              <Show when={modal() === "Archive" && matches().length > 0}>
                <h3 class="modal-section">Recently archived</h3>
              </Show>
              <For
                each={matches()}
                fallback={
                  <Show
                    when={
                      modal() !== "Archive" ||
                      historicalMatches().length === 0
                    }
                  >
                    <p>No matches</p>
                  </Show>
                }
              >
                {(x) => (
                  <button
                    class="result"
                    onClick={() =>
                      modal() === "Archive" ? restore(x.id) : go(x.id)
                    }
                  >
                    {modal() === "Archive" ? <ArchiveRestore /> : null}
                    <span class="fill truncate">{x.title}</span>
                    <small>{x.project}</small>
                  </button>
                )}
              </For>
            </Show>
          </div>
        </div>
      </Show>
      <Show when={ctxMenu()}>
        {(menu) => (
          <div
            class="context-menu"
            role="menu"
            style={{ left: menu().x + "px", top: menu().y + "px" }}
          >
            <button
              role="menuitem"
              disabled={!!pending()}
              onClick={() => void archiveBatch(menu().ids)}
            >
              <Archive />
              {menu().ids.length > 1
                ? "Archive " + menu().ids.length + " sessions"
                : "Archive session"}
            </button>
            <Show when={menu().ids.length > 1}>
              <button
                role="menuitem"
                onClick={() => {
                  setSelected([]);
                  setCtxMenu(null);
                }}
              >
                <X />
                Clear selection
              </button>
            </Show>
          </div>
        )}
      </Show>
    </div>
  );
}
