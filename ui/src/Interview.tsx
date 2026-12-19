import {
  createEffect,
  createSignal,
  onMount,
  onCleanup,
  For,
  Show,
} from "solid-js";
import DOMPurify from "dompurify";
import { marked } from "marked";
import { Check, ChevronDown, ChevronUp } from "lucide-solid";
import { local, persist } from "./model";
import type { PendingInterrogative } from "./bridge-contract";
import { openExternalUrl } from "./transport";
import { Markdown } from "./Transcript";

const TEXTAREA_MAX_HEIGHT = 240;

const INLINE_MD_SANITIZE_CONFIG = {
  ALLOWED_TAGS: [
    "code",
    "kbd",
    "em",
    "strong",
    "a",
    "del",
    "sup",
    "sub",
    "br",
  ],
  ALLOWED_ATTR: ["href", "title"],
  ALLOW_DATA_ATTR: false,
  ALLOWED_URI_REGEXP: /^https?:\/\//i,
};

function InlineMarkdown(p: { text: string }) {
  let el: HTMLSpanElement | undefined;
  createEffect(() => {
    const rawText = p.text;
    if (!el) return;
    const rawHtml = marked.parseInline(rawText, { async: false, gfm: true });
    const frag = DOMPurify.sanitize(rawHtml, {
      ...INLINE_MD_SANITIZE_CONFIG,
      RETURN_DOM_FRAGMENT: true,
    }) as unknown as DocumentFragment;
    el.replaceChildren(frag);
  });
  return (
    <span
      class="interview-inline-md"
      ref={el}
      onClick={(e) => {
        const target = e.target instanceof Element ? e.target : null;
        const a = target?.closest<HTMLAnchorElement>("a[href]");
        if (!a) return;
        e.preventDefault();
        e.stopPropagation();
        const href = a.getAttribute("href") || a.href;
        if (href && /^https?:\/\//i.test(href)) openExternalUrl(href);
      }}
    />
  );
}

function autoGrowTextarea(el: HTMLTextAreaElement | undefined) {
  if (!el || !el.isConnected) return;
  el.style.height = "auto";
  const sh = el.scrollHeight;
  const cs = getComputedStyle(el);
  const borderY =
    cs.boxSizing === "border-box"
      ? (parseFloat(cs.borderTopWidth) || 0) +
        (parseFloat(cs.borderBottomWidth) || 0)
      : 0;
  const needed = sh + borderY;
  const next = Math.min(needed, TEXTAREA_MAX_HEIGHT);
  if (next > 0) el.style.height = `${next}px`;
  el.style.overflowY = needed > TEXTAREA_MAX_HEIGHT ? "auto" : "hidden";
}

type Question = {
  id: string;
  question: string;
  context?: string;
  mode: "single_select" | "multi_select" | "text";
  options?: {
    id: string;
    label: string;
    description?: string;
    justification?: string;
  }[];
  allow_free_text?: boolean;
};
type Answer = {
  question_id: string;
  selected_option_ids: string[];
  free_text: string | null;
};
type PlanHandoffLabels = {
  implement_new_context?: string;
  implement_current_context?: string;
  cancel?: string;
  refuse?: string;
};
type ClassifierUnsureReport = {
  risk_level?: string;
  user_permissiveness_level?: string;
  explanation?: string;
};
type Props = {
  session: string;
  request: PendingInterrogative;
  contextClearDisabled?: boolean;
  submit: (value: unknown) => Promise<void>;
  saveDraft?: (value: unknown | null) => void;
};

export function Interview(p: Props) {
  const data = p.request.payload as {
    questions?: Question[];
    clarification_options?: { label: string; key?: string; id?: string }[];
    plan_text?: string;
    title?: string;
    command?: string;
    text?: string;
    question?: string;
    proposed_summary?: string;
    action_labels?: PlanHandoffLabels;
    permission_classifier_unsure_report?: ClassifierUnsureReport;
  };
  let mirror: number | undefined;
  let rootEl: HTMLDivElement | undefined;
  let answerTextarea: HTMLTextAreaElement | undefined;
  let feedbackTextarea: HTMLTextAreaElement | undefined;

  function mirrorDraft(value: unknown | null) {
    clearTimeout(mirror);
    if (!p.saveDraft) return;
    mirror = window.setTimeout(() => p.saveDraft?.(value), 180);
  }
  function promptText() {
    return (
      data.proposed_summary ||
      data.question ||
      p.request.question ||
      data.text ||
      JSON.stringify(data, null, 2)
    );
  }
  function planLabel(
    decision: "implement_new_context" | "implement_current_context",
  ) {
    return data.action_labels?.[decision] || decision.replaceAll("_", " ");
  }
  const list = data.questions ?? [],
    key = "interview:" + JSON.stringify([p.session, p.request.id]);
  const empty = {
    index: 0,
    answers: list.map<Answer>((q) => ({
      question_id: q.id,
      selected_option_ids: [],
      free_text: null,
    })),
  };
  const [draft, change] = createSignal(local(key, empty)),
    [error, fail] = createSignal(""),
    [pending, wait] = createSignal(false),
    [scope, setScope] = createSignal(""),
    [feedback, edit] = createSignal(""),
    [collapsed, setCollapsed] = createSignal(false);

  const i = () => draft().index,
    q = () => list[i()],
    a = () => draft().answers[i()];

  const answeredCount = () =>
    draft().answers.filter(
      (ans) =>
        ans.selected_option_ids.length > 0 || Boolean(ans.free_text?.trim()),
    ).length;

  function headerLabel() {
    if (list.length) {
      return q()
        ? `Question ${i() + 1} of ${list.length}`
        : `Review · ${answeredCount()}/${list.length} answered`;
    }
    return data.title || p.request.kind.replaceAll("_", " ");
  }

  function collapsedSummary() {
    if (list.length) {
      return `Question waiting · ${answeredCount()}/${list.length} answered`;
    }
    return `${data.title || p.request.kind.replaceAll("_", " ")} waiting`;
  }

  function save(value: typeof empty) {
    change(value);
    fail(persist(key, value) ? "" : "Draft storage unavailable");
    mirrorDraft(value);
  }
  function answer(patch: Partial<Answer>) {
    save({
      ...draft(),
      answers: draft().answers.map((ans, j) =>
        i() === j ? { ...ans, ...patch } : ans,
      ),
    });
  }
  function select(n: number) {
    const option = q()?.options?.[n];
    if (!option || pending()) return;
    const selected = a().selected_option_ids;
    answer({
      selected_option_ids: selected.includes(option.id)
        ? selected.filter((x) => x !== option.id)
        : [...(q().mode === "multi_select" ? selected : []), option.id],
    });
  }
  function step(index: number) {
    save({ ...draft(), index });
  }
  async function submit(value: unknown) {
    if (pending()) return;
    wait(true);
    try {
      await p.submit(value);
      localStorage.removeItem("pt:" + key);
      mirrorDraft(null);
    } catch (e) {
      wait(false);
      fail(String(e));
    }
  }
  function next() {
    if (pending()) return;
    if (!q())
      return void submit({
        kind: "ask_user_question_answers",
        answers: draft().answers,
      });
    if (!(a().free_text?.trim() || a().selected_option_ids.length))
      return fail("Choose an option or enter an answer.");
    step(i() + 1);
  }
  function keypress(e: KeyboardEvent) {
    if (
      !list.length ||
      collapsed() ||
      e.isComposing ||
      e.metaKey ||
      e.ctrlKey ||
      e.altKey ||
      document.querySelector(".overlay,.pin") ||
      document.querySelector(".interview")?.closest("[hidden]")
    )
      return;
    if ((e.target as Element).closest("textarea,input,[contenteditable=true]"))
      return;
    if (e.key === "Enter") {
      if (e.repeat) {
        e.preventDefault();
        return;
      }
      if (!(e.target as Element).closest("button, a")) {
        e.preventDefault();
        next();
      }
    }
    if (!e.repeat && /^[1-9]$/.test(e.key)) select(Number(e.key) - 1);
  }

  createEffect(() => {
    void i();
    void a()?.free_text;
    void feedback();
    if (collapsed()) return;
    queueMicrotask(() => {
      if (collapsed()) return;
      autoGrowTextarea(list.length ? answerTextarea : feedbackTextarea);
    });
  });

  onMount(() => {
    window.addEventListener("keydown", keypress);
    const chatEl = rootEl?.closest<HTMLElement>(".chat");
    function onChatMouseDown(e: MouseEvent) {
      if (collapsed() || !rootEl) return;
      if (e.button !== 0) return;
      if (e.composedPath().includes(rootEl)) return;
      if (
        (e.target as Element | null)?.closest?.(
          ".overview-popover, .pin, .overlay",
        )
      )
        return;
      setCollapsed(true);
    }
    chatEl?.addEventListener("mousedown", onChatMouseDown);
    onCleanup(() => {
      window.removeEventListener("keydown", keypress);
      chatEl?.removeEventListener("mousedown", onChatMouseDown);
      clearTimeout(mirror);
    });
  });

  return (
    <Show
      when={!collapsed()}
      fallback={
        <div
          class="interview interview-collapsed"
          ref={rootEl}
          data-interview-collapsed
          role="region"
          aria-label="Collapsed question"
          onClick={() => setCollapsed(false)}
        >
          <span class="interview-collapsed-summary">{collapsedSummary()}</span>
          <button
            type="button"
            class="interview-expand-btn"
            data-interview-expand
            onClick={(e) => {
              e.stopPropagation();
              setCollapsed(false);
            }}
          >
            <span>Expand</span>
            <ChevronUp />
          </button>
        </div>
      }
    >
      <div
        class="interview interview-overlay"
        ref={rootEl}
        data-interview-expanded
        role="region"
        aria-label={headerLabel()}
      >
        <div class="interview-header">
          <span class="interview-header-title">{headerLabel()}</span>
          <button
            type="button"
            class="interview-toggle-btn"
            data-interview-collapse
            aria-label="Collapse question"
            title="Collapse to view transcript"
            onClick={() => setCollapsed(true)}
          >
            <ChevronDown />
          </button>
        </div>
        <div class="interview-body scroll">
          <div class="interview-inner">
            <Show
              when={list.length}
              fallback={
                <>
                  <h2>{data.title || p.request.kind.replaceAll("_", " ")}</h2>
                  <Show
                    when={data.plan_text}
                    fallback={
                      <pre data-origin="Request details">{promptText()}</pre>
                    }
                  >
                    {(text) => (
                      <div data-origin="Plan handoff">
                        <Markdown text={text()} />
                      </div>
                    )}
                  </Show>
                  <Show when={p.request.kind === "clarification"}>
                    <For each={data.clarification_options}>
                      {(o) => (
                        <button
                          onClick={() =>
                            submit({
                              kind: "clarification_choice",
                              choice: o.id ?? o.key ?? o.label,
                            })
                          }
                        >
                          {o.label}
                        </button>
                      )}
                    </For>
                    <textarea
                      ref={feedbackTextarea}
                      rows={2}
                      aria-label="Clarification"
                      value={feedback()}
                      onInput={(e) => edit(e.currentTarget.value)}
                    />
                    <button
                      disabled={!feedback().trim()}
                      onClick={() =>
                        submit({
                          kind: "clarification_text",
                          text: feedback(),
                        })
                      }
                    >
                      Reply
                    </button>
                  </Show>
                  <Show
                    when={
                      p.request.kind === "confirmation" ||
                      p.request.kind === "capability"
                    }
                  >
                    <For each={[false, true]}>
                      {(yes) => (
                        <button
                          onClick={() =>
                            submit(
                              p.request.kind === "confirmation"
                                ? {
                                    kind: "confirmation_answer",
                                    confirmed: yes,
                                  }
                                : { kind: "capability_answer", granted: yes },
                            )
                          }
                        >
                          {yes ? "Yes" : "No"}
                        </button>
                      )}
                    </For>
                  </Show>
                  <Show when={p.request.kind === "permission"}>
                    <Show when={data.permission_classifier_unsure_report}>
                      {(report) => (
                        <div
                          class="classifier-report"
                          data-origin="Permission classifier"
                        >
                          <p>
                            <strong>Risk:</strong>{" "}
                            {report().risk_level || "unknown"} ·{" "}
                            <strong>Permissiveness:</strong>{" "}
                            {report().user_permissiveness_level || "unknown"}
                          </p>
                          <Show when={report().explanation}>
                            <p>{report().explanation}</p>
                          </Show>
                        </div>
                      )}
                    </Show>
                    <select
                      aria-label="Permission scope"
                      value={scope()}
                      onChange={(e) => setScope(e.currentTarget.value)}
                    >
                      <option value="">Once</option>
                      <For
                        each={[
                          "session",
                          "project_local",
                          "project",
                          "user_local",
                          "user",
                        ]}
                      >
                        {(t) => <option>{t}</option>}
                      </For>
                    </select>
                    <div class="row">
                      <button
                        onClick={() =>
                          submit({ kind: "permission_answer", granted: false })
                        }
                      >
                        Deny
                      </button>
                      <button
                        class="primary"
                        onClick={() =>
                          submit({
                            kind: "permission_answer",
                            granted: true,
                            persistence_target: scope() || null,
                          })
                        }
                      >
                        Allow
                      </button>
                    </div>
                  </Show>
                  <Show when={p.request.kind === "goal_proposal"}>
                    <button
                      onClick={() =>
                        submit({
                          kind: "goal_proposal_answer",
                          accepted: false,
                        })
                      }
                    >
                      Decline
                    </button>
                    <button
                      class="primary"
                      onClick={() =>
                        submit({
                          kind: "goal_proposal_answer",
                          accepted: true,
                        })
                      }
                    >
                      Accept goal
                    </button>
                  </Show>
                  <Show when={p.request.kind === "plan_handoff"}>
                    <textarea
                      ref={feedbackTextarea}
                      rows={2}
                      placeholder="Feedback on the plan"
                      value={feedback()}
                      onInput={(e) => edit(e.currentTarget.value)}
                    />
                    <button
                      disabled={!feedback().trim()}
                      onClick={() =>
                        submit({
                          kind: "plan_handoff_answer",
                          decision: { refuse: { feedback: feedback() } },
                        })
                      }
                    >
                      {data.action_labels?.refuse || "Request changes"}
                    </button>
                    <For
                      each={
                        p.contextClearDisabled
                          ? (["implement_current_context"] as const)
                          : ([
                              "implement_current_context",
                              "implement_new_context",
                            ] as const)
                      }
                    >
                      {(decision) => (
                        <button
                          onClick={() =>
                            submit({ kind: "plan_handoff_answer", decision })
                          }
                        >
                          {planLabel(decision)}
                        </button>
                      )}
                    </For>
                    <button
                      onClick={() =>
                        submit({
                          kind: "plan_handoff_answer",
                          decision: "cancel",
                        })
                      }
                    >
                      {data.action_labels?.cancel || "Cancel handoff"}
                    </button>
                  </Show>
                </>
              }
            >
              <Show
                when={q()}
                keyed
                fallback={
                  <>
                    <h2>Review answers</h2>
                    <For each={list}>
                      {(item, index) => {
                        const r = draft().answers[index()];
                        return (
                          <button
                            class="option"
                            onClick={() => step(index())}
                          >
                            <span class="option-body">
                              <b>
                                <InlineMarkdown text={item.question} />
                              </b>
                              <small class="option-meta">
                                {[
                                  ...(item.options || [])
                                    .filter((o) =>
                                      r.selected_option_ids.includes(o.id),
                                    )
                                    .map((o) => o.label),
                                  r.free_text,
                                ]
                                  .filter(Boolean)
                                  .join(" · ")}
                              </small>
                            </span>
                          </button>
                        );
                      }}
                    </For>
                  </>
                }
              >
                {(item) => (
                  <>
                    <h2>
                      <InlineMarkdown text={item.question} />
                    </h2>
                    <Show when={item.context?.trim()}>
                      {(ctx) => (
                        <div class="interview-context">
                          <Markdown text={ctx()} />
                        </div>
                      )}
                    </Show>
                    <For each={item.options}>
                      {(o, n) => {
                        const selected = () =>
                          a().selected_option_ids.includes(o.id);
                        return (
                          <button
                            class="option"
                            aria-pressed={selected()}
                            classList={{
                              chosen: selected(),
                            }}
                            onClick={() => select(n())}
                          >
                            <span
                              class="option-indicator"
                              classList={{
                                "is-multi": item.mode === "multi_select",
                                "is-selected": selected(),
                              }}
                              aria-hidden="true"
                            >
                              <Show when={selected()}>
                                <Check />
                              </Show>
                            </span>
                            <kbd>{n() + 1}</kbd>
                            <span class="option-body">
                              <span class="option-label">{o.label}</span>
                              <Show when={o.description || o.justification}>
                                <small class="option-meta">
                                  <Show when={o.description}>
                                    {(d) => <InlineMarkdown text={d()} />}
                                  </Show>
                                  <Show when={o.description && o.justification}>
                                    {" "}
                                  </Show>
                                  <Show when={o.justification}>
                                    {(j) => <InlineMarkdown text={j()} />}
                                  </Show>
                                </small>
                              </Show>
                            </span>
                          </button>
                        );
                      }}
                    </For>
                    <Show when={item.mode === "text" || item.allow_free_text}>
                      <textarea
                        ref={answerTextarea}
                        rows={2}
                        aria-label="Your answer"
                        value={a().free_text || ""}
                        onInput={(e) =>
                          answer({ free_text: e.currentTarget.value })
                        }
                      />
                    </Show>
                  </>
                )}
              </Show>
              <div class="row">
                <button
                  disabled={i() === 0 || pending()}
                  onClick={() => step(i() - 1)}
                >
                  Previous
                </button>
                <span class="fill" />
                <button class="primary" disabled={pending()} onClick={next}>
                  {!q()
                    ? "Submit answers"
                    : i() === list.length - 1
                      ? "Review answers"
                      : "Next"}
                </button>
              </div>
            </Show>
            <div class="error">{error()}</div>
            <button
              disabled={pending()}
              onClick={() => submit({ kind: "cancel" })}
            >
              Cancel request
            </button>
          </div>
        </div>
      </div>
    </Show>
  );
}
