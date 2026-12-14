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
} from "lucide-solid";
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
  busy,
  persist,
  local,
} from "./model";
import { Strip, type StripActions } from "./Strip";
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
    [confirm, arm] = createSignal<Session>();
  const current = createMemo(
      () => c.sessions().find((x) => x.id === id()) ?? c.sessions()[0],
    ),
    groups = createMemo(() => [
      ...new Set(c.sessions().map((x) => x.host + " / " + x.project)),
    ]);
  let history: string[] = [],
    api: StripActions,
    timer: number | undefined,
    armedAt = 0;
  function clear() {
    clearTimeout(timer);
    arm(undefined);
    notify("");
    allow("");
  }
  function note(t: string, ms = 5000) {
    clear();
    notify(t);
    timer = window.setTimeout(clear, ms);
  }
  function dialog(t = "") {
    setModal(t);
    setRecord(undefined);
    search("");
    clear();
    requestAnimationFrame(() =>
      document.querySelector<HTMLInputElement>(".modal input")?.focus(),
    );
  }
  function go(next: string) {
    let prev = current()?.id;
    if (prev && prev !== next)
      history = [prev, ...history.filter((x) => x !== prev)].slice(0, 100);
    choose(next);
    persist("last", next);
    dialog();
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
      history.find((v) => v !== x.id && rows.some((r) => r.id === v)) ??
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
    if (a === "back") {
      let next = history.find(
        (h) => h !== x.id && c.sessions().some((r) => r.id === h),
      );
      if (next) go(next);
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
    api?.action(a);
  }
  function key(e: KeyboardEvent) {
    if (e.isComposing || e.defaultPrevented) return;
    if (e.key === "Escape") {
      if (confirm() || modal() || alert()) {
        dialog();
        return;
      }
      (
        document.querySelector<HTMLButtonElement>('[title="Close overview"]') ??
        document.querySelector<HTMLButtonElement>('[title="Restore panes"]')
      )?.click();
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
    let action = keyAction(e);
    if (!action || e.defaultPrevented) return;
    if (
      action === "archive" &&
      e.target instanceof HTMLElement &&
      e.target.closest("textarea,input,[contenteditable=true]") &&
      !e.metaKey &&
      !e.ctrlKey
    )
      return;
    e.preventDefault();
    act(action);
  }
  const blur = () => {
    if (confirm()) clear();
  };
  onMount(() => {
    window.addEventListener("keydown", key);
    window.addEventListener("blur", blur);
  });
  onCleanup(() => {
    clear();
    window.removeEventListener("keydown", key);
    window.removeEventListener("blur", blur);
  });
  return (
    <div class="shell" data-theme={theme()}>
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
                            classList={{ chosen: current()?.id === x.id }}
                          >
                            <button class="fill" onClick={() => go(x.id)}>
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
              <For each={["alloy", "copper", "paper"]}>
                {(t) => (
                  <button
                    classList={{ chosen: t === theme() }}
                    onClick={() => {
                      setTheme(t);
                      persist("theme", t);
                    }}
                  >
                    {t}
                  </button>
                )}
              </For>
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
                <input name="host" placeholder="SSH alias (optional)" />
                <button type="submit">Start session</button>
              </form>
            </Show>
            <Show when={modal() === "Search sessions" || modal() === "Archive"}>
              <input
                aria-label="Search"
                placeholder="Search…"
                onInput={(e) => search(e.currentTarget.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter")
                    document
                      .querySelector<HTMLButtonElement>(".result")
                      ?.click();
                }}
              />
              <For each={matches()} fallback={<p>No matches</p>}>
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
    </div>
  );
}
