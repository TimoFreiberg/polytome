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
import { ChevronRight, RotateCcw } from "lucide-solid";
import DOMPurify from "dompurify";
import { marked } from "marked";
import type {
  TranscriptItem,
  DeterministicActivityGroup,
  ToolInvocationDetail,
} from "./bridge-contract";
import type { Live } from "./live";

export function Markdown(p: { text: string }) {
  const html = createMemo(() =>
    DOMPurify.sanitize(marked.parse(p.text, { async: false }), {
      ALLOWED_TAGS: [
        "p",
        "ul",
        "ol",
        "li",
        "pre",
        "code",
        "kbd",
        "em",
        "strong",
        "blockquote",
        "hr",
        "br",
        "h1",
        "h2",
        "h3",
        "h4",
        "h5",
        "h6",
        "table",
        "thead",
        "tbody",
        "th",
        "tr",
        "td",
        "a",
        "del",
        "sup",
        "sub",
        "details",
        "summary",
      ],
      ALLOWED_ATTR: ["href", "title", "start"],
      ALLOW_DATA_ATTR: false,
      ALLOWED_URI_REGEXP: /^https?:\/\//i,
    }),
  );
  return (
    <div
      class="markdown"
      innerHTML={html()}
      onClick={(e) => {
        const a = (e.target as HTMLElement).closest("a");
        if (a) {
          e.preventDefault();
          if (a.href) window.open(a.href, "_blank", "noopener,noreferrer");
        }
      }}
    />
  );
}
export function Json(p: { value: unknown }) {
  return <pre>{JSON.stringify(p.value, null, 2)}</pre>;
}
function duration(n?: number | null) {
  if (n == null) return "Worked";
  let sec = Math.max(0, Math.round(n / 1000));
  return (
    "Worked for " +
    (sec >= 60 ? Math.floor(sec / 60) + "m " : "") +
    (sec % 60) +
    "s"
  );
}
function tool(t: ToolInvocationDetail) {
  return (
    <details data-origin={t.tool_name + " · " + t.tool_use_id}>
      <summary classList={{ error: t.status === "error" }}>
        {t.summary_label || t.tool_name} · {t.status}
      </summary>
      <Show when={t.input_json !== null && t.input_json !== undefined}>
        <Json value={t.input_json} />
      </Show>
      <Show when={t.output_text}>
        <pre>{t.output_text}</pre>
      </Show>
      <Show when={t.diff_preview}>
        <Json value={t.diff_preview} />
      </Show>
      <For each={t.images}>
        {(x) => (
          <Show
            when={
              x.data_base64 &&
              /^image\/(png|jpeg|gif|webp)$/.test(x.media_type || "")
            }
            fallback={<Json value={{ attachment: x.attachment_id }} />}
          >
            <img
              alt={t.tool_name}
              src={"data:" + x.media_type + ";base64," + x.data_base64}
            />
          </Show>
        )}
      </For>
    </details>
  );
}
type Turn = Extract<TranscriptItem, { kind: "turn" }>;
type Marker = Extract<TranscriptItem, { kind: "lifecycle_marker" }>;

function NoticeDetail(p: { detail: unknown; label: string }) {
  if (p.detail && typeof p.detail === "object" && !Array.isArray(p.detail)) {
    const rec = p.detail as Record<string, unknown>;
    if (typeof rec.body === "string" && rec.body.trim().length > 0) {
      const meta = [rec.reason, rec.slug]
        .filter(
          (v): v is string =>
            typeof v === "string" && v.length > 0 && v !== p.label,
        )
        .join(" · ");
      return (
        <>
          <Show when={meta}>
            <small class="muted">{meta}</small>
          </Show>
          <pre>{rec.body}</pre>
        </>
      );
    }
    if (
      typeof rec.text === "string" &&
      rec.text.trim().length > 0 &&
      rec.text !== p.label
    ) {
      return <pre>{rec.text}</pre>;
    }
  }
  return (
    <Show when={p.detail !== undefined && p.detail !== null}>
      <Json value={p.detail} />
    </Show>
  );
}

function ContextGroup(p: { notices: Marker[] }) {
  return (
    <details class="group" data-origin="Session context">
      <summary>
        Context · {p.notices.length}{" "}
        {p.notices.length === 1 ? "item" : "items"}
      </summary>
      <For each={p.notices}>
        {(n) => (
          <details data-origin={n.label}>
            <summary>{n.label}</summary>
            <NoticeDetail detail={n.detail} label={n.label} />
          </details>
        )}
      </For>
    </details>
  );
}

function Group(p: { g: DeterministicActivityGroup }) {
  const isThinking = () =>
    p.g.items.length > 0 && p.g.items.every((i) => i.tool_name === "thinking");
  return (
    <details class="group" data-origin={p.g.label}>
      <summary>
        {p.g.label} {p.g.metric} {p.g.in_progress ? "…" : ""}
      </summary>
      <Show
        when={isThinking()}
        fallback={<For each={p.g.items}>{tool}</For>}
      >
        <Show
          when={p.g.items.length === 1}
          fallback={
            <For each={p.g.items}>
              {(item, idx) => (
                <details data-origin={"Thinking · " + (idx() + 1)}>
                  <summary>Step {idx() + 1}</summary>
                  <Show when={item.output_text}>
                    <pre>{item.output_text}</pre>
                  </Show>
                </details>
              )}
            </For>
          }
        >
          <Show when={p.g.items[0]?.output_text}>
            <pre>{p.g.items[0].output_text}</pre>
          </Show>
        </Show>
      </Show>
    </details>
  );
}

function TurnView(p: {
  t: Turn;
  notices: Marker[];
  expanded: () => boolean;
  setExpanded: (v: boolean) => void;
  rewind?: (target: string) => Promise<void>;
}) {
  const done = () => p.t.completion.state === "completed_collapsed";
  const [ask, setAsk] = createSignal(false),
    [error, fail] = createSignal("");
  const order = createMemo(
    () =>
      p.t.content_order?.length
        ? p.t.content_order
        : [
            ...p.t.pre_answer_prose.map((_, prose_index) => ({ prose_index })),
            ...p.t.activity_groups.map((g) => ({ group_id: g.group_id })),
          ],
    undefined,
    { equals: (a, b) => JSON.stringify(a) === JSON.stringify(b) },
  );
  return (
    <article data-turn={p.t.turn_id}>
      <Show when={p.t.user_prompt}>
        {(q) => (
          <div class="operator" data-origin="Your prompt">
            {q().text}
            {q().images_count ? " · " + q().images_count + " images" : ""}
            <Show when={p.rewind && p.t.rewind_target_id}>
              <button
                class="rewind"
                title="Rewind to this prompt"
                onClick={() => setAsk(true)}
              >
                <RotateCcw />
              </button>
            </Show>
          </div>
        )}
      </Show>
      <Show when={ask()}>
        <div class="row">
          <span class="fill">Discard the conversation after this point?</span>
          <button onClick={() => setAsk(false)}>Cancel</button>
          <button
            class="danger"
            onClick={async () => {
              setAsk(false);
              try {
                await p.rewind!(p.t.rewind_target_id!);
              } catch (e) {
                fail(String(e));
              }
            }}
          >
            Rewind
          </button>
        </div>
      </Show>
      <Show when={error()}>
        <div class="error">{error()}</div>
      </Show>
      <Show when={done()}>
        <button
          class="duration"
          aria-expanded={p.expanded()}
          onClick={() => p.setExpanded(!p.expanded())}
        >
          <ChevronRight />
          {duration(
            (
              p.t.completion as Extract<
                Turn["completion"],
                { state: "completed_collapsed" }
              >
            ).duration_ms,
          )}
        </button>
      </Show>
      <Show when={!done() || p.expanded()}>
        <div
          class="activity"
          onClick={(e) => {
            if ((e.target as HTMLElement).closest("summary"))
              p.setExpanded(true);
          }}
        >
          <Show when={p.notices.length > 0}>
            <ContextGroup notices={p.notices} />
          </Show>
          <For each={order()}>
            {(item) =>
              "prose_index" in item ? (
                <Markdown text={p.t.pre_answer_prose[item.prose_index] || ""} />
              ) : (
                <Show
                  when={p.t.activity_groups.find(
                    (g) => g.group_id === item.group_id,
                  )}
                >
                  {(g) => <Group g={g()} />}
                </Show>
              )
            }
          </For>
          <Show
            when={
              done() &&
              p.expanded() &&
              order().length === 0 &&
              p.notices.length === 0
            }
          >
            <small class="muted">
              No intermediate tool calls or context updates in this turn.
            </small>
          </Show>
        </div>
      </Show>
      <Show when={["failed", "cancelled"].includes(p.t.completion.state)}>
        <div class="error">
          Turn {p.t.completion.state}
          <Json value={p.t.completion} />
        </div>
      </Show>
      <Show when={p.t.final_answer_markdown}>
        {(text) => (
          <div data-origin="Agent answer">
            <Markdown text={text()} />
          </div>
        )}
      </Show>
    </article>
  );
}

type DisplayEntry =
  | { kind: "turn"; turn: Turn; notices: Marker[] }
  | { kind: "context_only"; notices: Marker[] }
  | { kind: "marker"; marker: Marker }
  | { kind: "unknown"; item: Extract<TranscriptItem, { kind: "unknown_wire" }> };

export function Transcript(p: {
  items: TranscriptItem[];
  rewind?: (id: string) => Promise<void>;
  children?: JSX.Element;
}) {
  let el!: HTMLDivElement,
    content!: HTMLDivElement,
    follow = true;
  const [expandedTurns, setExpandedTurns] = createSignal<
    Record<string, boolean>
  >({});
  onMount(() => {
    const observer = new ResizeObserver(() => {
      if (follow) el.scrollTop = el.scrollHeight;
    });
    observer.observe(content);
    el.scrollTop = el.scrollHeight;
    onCleanup(() => observer.disconnect());
  });
  const displayEntries = createMemo<DisplayEntry[]>(() => {
    const rows: DisplayEntry[] = [];
    const noticesByTurn = new Map<string, Marker[]>();
    let pendingNotices: Marker[] = [];
    let lastTurnEntry: Extract<DisplayEntry, { kind: "turn" }> | undefined;

    for (const item of p.items) {
      if (item.kind === "turn") {
        const list = noticesByTurn.get(item.turn_id) ?? [];
        if (pendingNotices.length > 0) {
          list.push(...pendingNotices);
          pendingNotices = [];
        }
        noticesByTurn.set(item.turn_id, list);
        const entry: Extract<DisplayEntry, { kind: "turn" }> = {
          kind: "turn",
          turn: item,
          notices: list,
        };
        rows.push(entry);
        lastTurnEntry = entry;
      } else if (
        item.kind === "lifecycle_marker" &&
        item.marker_type === "system_notice"
      ) {
        const targetId = item.rewind_target_id;
        if (targetId && noticesByTurn.has(targetId)) {
          noticesByTurn.get(targetId)!.push(item);
        } else {
          pendingNotices.push(item);
        }
      } else if (item.kind === "lifecycle_marker") {
        rows.push({ kind: "marker", marker: item });
      } else {
        rows.push({ kind: "unknown", item });
      }
    }

    if (pendingNotices.length > 0) {
      if (lastTurnEntry) {
        lastTurnEntry.notices.push(...pendingNotices);
      } else {
        rows.unshift({ kind: "context_only", notices: pendingNotices });
      }
    }
    return rows;
  });
  const prompts = () =>
    p.items.filter((t): t is Turn => t.kind === "turn" && !!t.user_prompt);
  return (
    <div
      class="thread scroll"
      ref={el}
      onScroll={() =>
        (follow = el.scrollHeight - el.scrollTop - el.clientHeight < 45)
      }
    >
      <div class="prose" ref={content}>
        {p.children}
        <For each={displayEntries()}>
          {(entry) =>
            entry.kind === "turn" ? (
              <TurnView
                t={entry.turn}
                notices={entry.notices}
                expanded={() => !!expandedTurns()[entry.turn.turn_id]}
                setExpanded={(v) =>
                  setExpandedTurns((prev) => ({
                    ...prev,
                    [entry.turn.turn_id]: v,
                  }))
                }
                rewind={p.rewind}
              />
            ) : entry.kind === "context_only" ? (
              <ContextGroup notices={entry.notices} />
            ) : entry.kind === "marker" ? (
              <details>
                <summary>{entry.marker.label}</summary>
                <NoticeDetail
                  detail={entry.marker.detail}
                  label={entry.marker.label}
                />
              </details>
            ) : (
              <details class="error">
                <summary>Unhandled wire message / field</summary>
                <Json value={entry.item} />
              </details>
            )
          }
        </For>
      </div>
      <Show when={prompts().length > 1}>
        <div class="minimap">
          <For each={prompts()}>
            {(t) => (
              <button
                title={t.user_prompt?.text}
                aria-label={"Jump to " + t.user_prompt?.text}
                onClick={() =>
                  content
                    .querySelector(
                      '[data-turn="' + CSS.escape(t.turn_id) + '"]',
                    )
                    ?.scrollIntoView({ block: "start" })
                }
              />
            )}
          </For>
        </div>
      </Show>
    </div>
  );
}
