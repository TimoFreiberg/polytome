import { untrack } from "solid-js";
import {
  For,
  Show,
  createSignal,
  createMemo,
  createEffect,
  onCleanup,
  onMount,
  type JSX,
} from "solid-js";
import {
  Check,
  ChevronLeft,
  ChevronRight,
  Copy,
  Maximize2,
  Minimize2,
  X,
  PanelsTopLeft,
  GripVertical,
  Columns2,
  PanelRight,
  MessageSquare,
  Terminal,
  FileText,
  GitCompare,
  ListChecks,
  Settings2,
} from "lucide-solid";
import {
  type Client,
  type Session,
  type Pane,
  conversation,
  local,
  persist,
} from "./model";
import type { Action } from "./keys";
export type StripActions = {
  open: (pane: Pane) => void;
  action: (a: Action) => void;
};
export function Strip(p: {
  session: Session;
  client?: Client;
  register: (api: StripActions) => void;
  renderPane: (pane: Pane) => JSX.Element;
}) {
  const key = "layout:" + p.session.id;
  const saved = local<{ ids: string[]; widths: Record<string, number> }>(key, {
    ids: [],
    widths: {},
  });
  const [ids, set] = createSignal(saved.ids),
    [widths, size] = createSignal(saved.widths),
    [focus, select] = createSignal("chat"),
    [max, zoom] = createSignal(""),
    [over, overview] = createSignal(false),
    [drawer, expand] = createSignal<boolean>();
  const views = createMemo(() => [conversation, ...p.session.attachments]);
  const pane = (id: string) => views().find((x) => x.id === id);
  const visible = createMemo(() =>
    Array.from(new Set([...ids(), "chat"])).filter(pane),
  );
  const full = () => drawer() ?? (visible().length === 1 && !max());
  const [floating, float] = createSignal(false);
  const [copiedId, setCopiedId] = createSignal(false);
  let copyTimer: number | undefined;
  const rawSessionId = () =>
    p.session.sessionId || p.session.id.split(":").at(-1) || "";
  async function copySessionId(sid: string) {
    if (!sid) return;
    try {
      await navigator.clipboard.writeText(sid);
    } catch {
      const ta = document.createElement("textarea");
      ta.value = sid;
      ta.style.position = "fixed";
      ta.style.opacity = "0";
      document.body.append(ta);
      ta.select();
      document.execCommand("copy");
      ta.remove();
    }
    clearTimeout(copyTimer);
    setCopiedId(true);
    copyTimer = window.setTimeout(() => setCopiedId(false), 1400);
  }
  onCleanup(() => clearTimeout(copyTimer));
  createEffect(() => {
    max();
    float(false);
  });
  let strip!: HTMLDivElement,
    drag = "",
    cleanup: (() => void) | undefined,
    mirror: number | undefined;
  createEffect(() => {
    const value = { ids: ids(), widths: widths() };
    persist(key, value);
    clearTimeout(mirror);
    mirror = window.setTimeout(() => {
      void p.client
        ?.putStore?.("view_strips", p.session.id, value)
        .catch(() => {});
    }, 160);
  });
  onCleanup(() => clearTimeout(mirror));
  createEffect(() => {
    if (!visible().includes(focus())) select("chat");
    if (max() && !visible().includes(max())) zoom("");
  });
  function show(id: string) {
    if (!pane(id)) return;
    if (!visible().includes(id)) {
      set([...visible(), id]);
      expand(undefined);
    }
    if (max()) zoom(id);
    select(id);
    overview(false);
    requestAnimationFrame(() =>
      Array.from(strip.children)
        .find((el) => el.getAttribute("data-pane") === id)
        ?.scrollIntoView({ block: "nearest", inline: "nearest" }),
    );
  }
  function move(id: string, delta: number) {
    let list = visible().slice(),
      n = list.indexOf(id);
    if (n < 0 || !list[n + delta]) return;
    list.splice(n, 1);
    list.splice(n + delta, 0, id);
    set(list);
  }
  function close(id: string) {
    let idx = visible().indexOf(id);
    set(visible().filter((x) => x !== id));
    zoom("");
    expand(undefined);
    show(visible()[Math.max(0, idx - 1)]);
  }
  function toggle(id: string) {
    zoom(max() ? "" : id);
    show(id);
  }
  function resize(e: PointerEvent, index: number) {
    let left = strip.children[index - 1],
      right = strip.children[index],
      w = left.clientWidth,
      total = w + right.clientWidth,
      x = e.clientX;
    const [a, b] = visible().slice(index - 1, index + 1);
    const change = (ev: PointerEvent) => {
      const n = Math.min(total - 320, Math.max(320, w + ev.clientX - x));
      size({ ...widths(), [a]: n, [b]: total - n });
    };
    cleanup = () => {
      window.removeEventListener("pointermove", change);
      window.removeEventListener("pointerup", cleanup!);
      window.removeEventListener("pointercancel", cleanup!);
    };
    window.addEventListener("pointermove", change);
    window.addEventListener("pointerup", cleanup);
    window.addEventListener("pointercancel", cleanup);
    e.preventDefault();
  }
  onCleanup(() => cleanup?.());
  function focusChatComposer() {
    requestAnimationFrame(() => {
      const comp = strip.querySelector<HTMLElement>("[data-composer]");
      if (!comp) return;
      comp.focus();
      const sel = getSelection();
      if (sel && (!sel.rangeCount || !comp.contains(sel.anchorNode))) {
        const r = document.createRange();
        r.selectNodeContents(comp);
        r.collapse(false);
        sel.removeAllRanges();
        sel.addRange(r);
      }
    });
  }
  onMount(() =>
    p.register({
      open: (x) => show(x.id),
      action: (a) => {
        const index = visible().indexOf(focus());
        if (a === "overview") overview(!over());
        if (a === "toggleDrawer") expand(!full());
        if (a === "zoom") toggle(focus());
        if (a === "nextPane" || a === "prevPane")
          show(visible()[index + (a === "nextPane" ? 1 : -1)]);
        if (a === "composer") {
          if (max() && max() !== "chat") {
            const next = !floating();
            float(next);
            if (next) focusChatComposer();
          } else {
            show("chat");
            focusChatComposer();
          }
        }
      },
    }),
  );
  return (
    <div class="workspace">
      <div class="strip" ref={strip}>
        <For each={visible()}>
          {(id, i) => (
            <section
              class="pane"
              data-pane={id}
              classList={{ floating: id === "chat" && floating() }}
              hidden={!!max() && max() !== id && !(id === "chat" && floating())}
              style={{
                "flex-basis":
                  max() || visible().length === 1
                    ? "100%"
                    : widths()[id]
                      ? widths()[id] + "px"
                      : "max(50%, 370px)",
              }}
              onPointerDown={() => select(id)}
            >
              <Show when={id === max() && id !== "chat"}>
                <button
                  class="float-button"
                  title="Compose"
                  onClick={() => {
                    const next = !floating();
                    float(next);
                    if (next) focusChatComposer();
                  }}
                >
                  <MessageSquare />
                </button>
              </Show>
              <Show when={i() && !max()}>
                <div class="resize" onPointerDown={(e) => resize(e, i())} />
              </Show>
              <div class="bar">
                <span class="truncate fill">
                  {id === "chat" ? p.session.title : pane(id)?.title}
                </span>
                <Show when={visible().length > 1}>
                  <button title="Pane overview" onClick={() => overview(true)}>
                    <PanelsTopLeft />
                  </button>
                  <button
                    title={max() ? "Restore panes" : "Maximize pane"}
                    onClick={() => toggle(id)}
                  >
                    {max() ? <Minimize2 /> : <Maximize2 />}
                  </button>
                  <Show when={id !== "chat"}>
                    <button title="Close pane" onClick={() => close(id)}>
                      <X />
                    </button>
                  </Show>
                </Show>
              </div>
              {untrack(() => p.renderPane(pane(id)!))}
            </section>
          )}
        </For>
      </div>
      <div class="drawer" classList={{ full: full() }}>
        <div class="bar">
          <button title="Toggle session drawer" onClick={() => expand(!full())}>
            <PanelRight />
          </button>
          <Show when={full()}>Session</Show>
        </div>
        <Show when={rawSessionId()}>
          {(sid) => (
            <button
              type="button"
              class="drawer-session-id"
              data-copy-session-id
              title={`Copy session ID (${sid()})`}
              onClick={() => void copySessionId(sid())}
            >
              <Show when={copiedId()} fallback={<Copy />}>
                <Check />
              </Show>
              <Show when={full()}>
                <code class="truncate">{copiedId() ? "Copied" : sid()}</code>
              </Show>
            </button>
          )}
        </Show>
        <For each={views()}>
          {(x) => {
            const Icon =
              (
                {
                  conversation: MessageSquare,
                  job: Terminal,
                  diff: GitCompare,
                  todos: ListChecks,
                  tools: Settings2,
                } as Partial<Record<string, typeof FileText>>
              )[x.kind] || FileText;
            return (
              <button
                title={"Open " + x.title}
                classList={{ chosen: focus() === x.id }}
                onClick={() => show(x.id)}
              >
                <Icon />
                <Show when={full()}>
                  <span class="truncate">{x.title}</span>
                </Show>
              </button>
            );
          }}
        </For>
      </div>
      <Show when={over()}>
        <div class="overlay" onClick={() => overview(false)}>
          <div
            class="modal"
            role="dialog"
            aria-label="Pane overview"
            onClick={(e) => e.stopPropagation()}
          >
            <div class="row">
              <Columns2 /> Open panes <span class="fill" />
              <button title="Close overview" onClick={() => overview(false)}>
                <X />
              </button>
            </div>
            <For each={visible()}>
              {(id, i) => (
                <div
                  class="row"
                  draggable
                  onDragStart={(e) => {
                    drag = id;
                    e.dataTransfer?.setData("text/plain", id);
                  }}
                  onDragOver={(e) => e.preventDefault()}
                  onDrop={(e) => {
                    e.preventDefault();
                    move(drag, i() - visible().indexOf(drag));
                  }}
                >
                  <GripVertical />
                  <button class="fill" onClick={() => show(id)}>
                    {pane(id)?.title}
                  </button>
                  <button title="Move left" onClick={() => move(id, -1)}>
                    <ChevronLeft />
                  </button>
                  <button title="Move right" onClick={() => move(id, 1)}>
                    <ChevronRight />
                  </button>
                </div>
              )}
            </For>
          </div>
        </div>
      </Show>
    </div>
  );
}
