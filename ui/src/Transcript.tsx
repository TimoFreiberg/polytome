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
      <Json value={t.input_json} />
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
function Group(p: { g: DeterministicActivityGroup }) {
  return (
    <details class="group" data-origin={p.g.label}>
      <summary>
        {p.g.label} {p.g.metric} {p.g.in_progress ? "…" : ""}
      </summary>
      <For each={p.g.items}>{tool}</For>
    </details>
  );
}
type Turn = Extract<TranscriptItem, { kind: "turn" }>;
function TurnView(p: { t: Turn; rewind?: (target: string) => Promise<void> }) {
  const done = () => p.t.completion.state === "completed_collapsed";
  const [expanded, expand] = createSignal(false),
    [ask, setAsk] = createSignal(false),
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
          aria-expanded={expanded()}
          onClick={() => expand(!expanded())}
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
      <Show when={!done() || expanded()}>
        <div
          class="activity"
          onClick={(e) => {
            if ((e.target as HTMLElement).closest("summary")) expand(true);
          }}
        >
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
export function Transcript(p: {
  items: TranscriptItem[];
  rewind?: (id: string) => Promise<void>;
  children?: JSX.Element;
}) {
  let el!: HTMLDivElement,
    content!: HTMLDivElement,
    follow = true;
  onMount(() => {
    const observer = new ResizeObserver(() => {
      if (follow) el.scrollTop = el.scrollHeight;
    });
    observer.observe(content);
    el.scrollTop = el.scrollHeight;
    onCleanup(() => observer.disconnect());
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
        <For each={p.items}>
          {(t) =>
            t.kind === "turn" ? (
              <TurnView t={t} rewind={p.rewind} />
            ) : t.kind === "lifecycle_marker" ? (
              <details>
                <summary>{t.label}</summary>
                <Json value={t.detail} />
              </details>
            ) : (
              <details class="error">
                <summary>Unhandled wire message / field</summary>
                <Json value={t} />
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
