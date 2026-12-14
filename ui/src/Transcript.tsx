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
import { ChevronRight, LoaderCircle, RotateCcw } from "lucide-solid";
import DOMPurify from "dompurify";
import { marked } from "marked";
import type {
  TranscriptItem,
  DeterministicActivityGroup,
  ToolInvocationDetail,
} from "./bridge-contract";
import type { Live } from "./live";
import { openExternalUrl } from "./transport";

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
          if (a.href) openExternalUrl(a.href);
        }
      }}
    />
  );
}
export function Json(p: { value: unknown }) {
  return <pre>{JSON.stringify(p.value, null, 2)}</pre>;
}
function fmtElapsed(ms: number): string {
  const sec = Math.max(0, Math.floor(ms / 1000));
  return (
    (sec >= 60 ? Math.floor(sec / 60) + "m " : "") + (sec % 60) + "s"
  );
}
function duration(n?: number | null) {
  if (n == null) return "Worked";
  const sec = Math.max(0, Math.round(n / 1000));
  return (
    "Worked for " +
    (sec >= 60 ? Math.floor(sec / 60) + "m " : "") +
    (sec % 60) +
    "s"
  );
}
function singleLine(raw: string): string {
  return raw.replace(/\s*\n+\s*/g, " ⏎ ");
}
function tool(t: ToolInvocationDetail) {
  const rawLabel = t.summary_label || t.tool_name;
  return (
    <details data-origin={t.tool_name + " · " + t.tool_use_id}>
      <summary
        class="tool-summary"
        classList={{ error: t.status === "error" }}
        data-full-summary={rawLabel}
      >
        <ChevronRight class="disclosure" />
        <span class="summary-text truncate">{singleLine(rawLabel)}</span>
        <small class="summary-meta">· {t.status}</small>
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
      <summary class="tool-summary">
        <ChevronRight class="disclosure" />
        <span class="summary-text truncate">
          Context · {p.notices.length}{" "}
          {p.notices.length === 1 ? "item" : "items"}
        </span>
      </summary>
      <For each={p.notices}>
        {(n) => (
          <details data-origin={n.label}>
            <summary class="tool-summary" data-full-summary={n.label}>
              <ChevronRight class="disclosure" />
              <span class="summary-text truncate">{singleLine(n.label)}</span>
            </summary>
            <NoticeDetail detail={n.detail} label={n.label} />
          </details>
        )}
      </For>
    </details>
  );
}

function MetricBadge(p: { metric?: string | null; inProgress?: boolean }) {
  const diffCounts = () => {
    const m = p.metric?.match(/^\+(\d+)\s+[-−](\d+)$/);
    return m ? { add: m[1], del: m[2] } : null;
  };
  return (
    <Show when={p.metric || p.inProgress}>
      <small class="summary-meta">
        <Show when={diffCounts()} fallback={p.metric}>
          {(d) => (
            <>
              <span class="diff-add">+{d().add}</span>{" "}
              <span class="diff-del">-{d().del}</span>
            </>
          )}
        </Show>
        {p.inProgress ? (p.metric ? " …" : "…") : ""}
      </small>
    </Show>
  );
}

function Group(p: { g: DeterministicActivityGroup }) {
  const isThinking = () =>
    p.g.items.length > 0 && p.g.items.every((i) => i.tool_name === "thinking");
  return (
    <details class="group" data-origin={p.g.label}>
      <summary class="tool-summary" data-full-summary={p.g.label}>
        <ChevronRight class="disclosure" />
        <span class="summary-text truncate">{singleLine(p.g.label)}</span>
        <MetricBadge metric={p.g.metric} inProgress={p.g.in_progress} />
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
  const inProg = () => p.t.completion.state === "in_progress";
  const collapsible = () => done() || inProg();
  const [ask, setAsk] = createSignal(false),
    [error, fail] = createSignal(""),
    [nowMs, setNowMs] = createSignal(Date.now());
  createEffect(() => {
    if (!inProg()) return;
    setNowMs(Date.now());
    const timer = window.setInterval(() => setNowMs(Date.now()), 1000);
    onCleanup(() => clearInterval(timer));
  });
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
  const splitOrder = createMemo(() => {
    const items = order();
    if (!inProg()) return { activity: items, trailingProse: [] as number[] };
    let lastGroupIdx = -1;
    for (let i = items.length - 1; i >= 0; i -= 1) {
      if ("group_id" in items[i]) {
        lastGroupIdx = i;
        break;
      }
    }
    const trailingProse: number[] = [];
    for (let i = lastGroupIdx + 1; i < items.length; i += 1) {
      const entry = items[i];
      if ("prose_index" in entry) trailingProse.push(entry.prose_index);
    }
    const activity =
      lastGroupIdx >= 0 ? items.slice(0, lastGroupIdx + 1) : [];
    return { activity, trailingProse };
  });
  const inProgressSummary = createMemo(() => {
    if (p.t.completion.state !== "in_progress")
      return { label: "", elapsed: "" };
    const elapsed = fmtElapsed(nowMs() - p.t.completion.started_at_ms);
    const toolGroups = p.t.activity_groups.filter((g) =>
      g.items.some((i) => i.tool_name !== "thinking"),
    );
    const totalTools = toolGroups.reduce(
      (sum, g) =>
        sum + g.items.filter((i) => i.tool_name !== "thinking").length,
      0,
    );
    const phase = p.t.completion.phase?.trim() || "";
    const phaseNote =
      phase && !["started", "starting", "streaming", "tool_execution", "finalizing"].includes(phase)
        ? phase
        : "";
    let label = "Working";
    if (totalTools > 0) {
      const latest = singleLine(toolGroups[toolGroups.length - 1].label);
      if (toolGroups.length === 1 && totalTools > 1) {
        label = latest;
      } else if (totalTools === 1) {
        label = `1 tool call · ${latest}`;
      } else {
        label = `${totalTools} tool calls · ${latest}`;
      }
      if (phaseNote) label += ` · ${phaseNote}`;
    } else if (
      p.t.activity_groups.some((g) =>
        g.items.every((i) => i.tool_name === "thinking"),
      )
    ) {
      label = phaseNote ? `Thinking · ${phaseNote}` : "Thinking";
    } else if (phaseNote) {
      label = phaseNote;
    }
    return { label, elapsed };
  });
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
      <Show when={collapsible()}>
        <button
          class="duration"
          classList={{ running: inProg() }}
          aria-expanded={p.expanded()}
          onClick={() => p.setExpanded(!p.expanded())}
        >
          <ChevronRight />
          <Show
            when={inProg()}
            fallback={
              <span>
                {duration(
                  (
                    p.t.completion as Extract<
                      Turn["completion"],
                      { state: "completed_collapsed" }
                    >
                  ).duration_ms,
                )}
              </span>
            }
          >
            <LoaderCircle class="spin duration-spin" />
            <span class="summary-text truncate">
              {inProgressSummary().label}
            </span>
            <span class="duration-time">{inProgressSummary().elapsed}</span>
          </Show>
        </button>
      </Show>
      <Show when={!collapsible() || p.expanded()}>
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
          <For each={inProg() ? splitOrder().activity : order()}>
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
              collapsible() &&
              p.expanded() &&
              (inProg() ? splitOrder().activity : order()).length === 0 &&
              p.notices.length === 0
            }
          >
            <small class="muted">
              No intermediate tool calls or context updates in this turn.
            </small>
          </Show>
        </div>
      </Show>
      <Show when={inProg() && splitOrder().trailingProse.length > 0}>
        <div data-origin="Agent answer">
          <For each={splitOrder().trailingProse}>
            {(idx) => <Markdown text={p.t.pre_answer_prose[idx] || ""} />}
          </For>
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
    follow = true,
    suppressFollowUntil = 0,
    lastScrollTop = 0;
  const [expandedTurns, setExpandedTurns] = createSignal<
    Record<string, boolean>
  >({});
  const [summaryTip, setSummaryTip] = createSignal<{
    text: string;
    x: number;
    top?: string;
    bottom?: string;
  } | null>(null);
  let tipTimer: number | undefined,
    hoveredSummary: HTMLElement | null = null;
  function clearTip() {
    clearTimeout(tipTimer);
    tipTimer = undefined;
    hoveredSummary = null;
    setSummaryTip(null);
  }
  function onSummaryHover(e: PointerEvent) {
    const sum =
      e.target instanceof Element
        ? e.target.closest<HTMLElement>(".tool-summary[data-full-summary]")
        : null;
    if (sum && sum === hoveredSummary && (tipTimer !== undefined || summaryTip()))
      return;
    clearTip();
    if (!sum) return;
    const full = sum.dataset.fullSummary || "";
    const textSpan = sum.querySelector<HTMLElement>(".summary-text");
    const truncated =
      !!textSpan && textSpan.scrollWidth > textSpan.clientWidth + 1;
    if (!truncated && !full.includes("\n")) return;
    hoveredSummary = sum;
    tipTimer = window.setTimeout(() => {
      tipTimer = undefined;
      if (!sum.isConnected) return;
      const r = sum.getBoundingClientRect();
      const above = r.top > 180;
      setSummaryTip({
        text: full,
        x: Math.max(12, Math.min(r.left, innerWidth - 520)),
        top: above ? undefined : r.bottom + 6 + "px",
        bottom: above ? innerHeight - r.top + 6 + "px" : undefined,
      });
    }, 180);
  }
  onCleanup(() => clearTimeout(tipTimer));
  onMount(() => {
    const observer = new ResizeObserver(() => {
      if (follow && performance.now() > suppressFollowUntil) {
        el.scrollTop = el.scrollHeight;
        lastScrollTop = el.scrollTop;
      }
    });
    observer.observe(content);
    el.scrollTop = el.scrollHeight;
    lastScrollTop = el.scrollTop;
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
      onScroll={() => {
        if (Math.abs(el.scrollTop - lastScrollTop) > 2) clearTip();
        lastScrollTop = el.scrollTop;
        follow = el.scrollHeight - el.scrollTop - el.clientHeight < 45;
      }}
    >
      <div
        class="prose"
        ref={content}
        onPointerOver={onSummaryHover}
        onPointerMove={onSummaryHover}
        onPointerLeave={clearTip}
        onClick={() => {
          suppressFollowUntil = performance.now() + 300;
          clearTip();
        }}
      >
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
      <Show when={summaryTip()}>
        {(tip) => (
          <pre
            class="summary-tooltip"
            data-summary-tooltip
            style={{
              left: tip().x + "px",
              top: tip().top,
              bottom: tip().bottom,
            }}
          >
            {tip().text}
          </pre>
        )}
      </Show>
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
