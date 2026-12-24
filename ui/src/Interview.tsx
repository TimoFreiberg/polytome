import {
  createEffect,
  createSignal,
  onMount,
  onCleanup,
  For,
  Show,
} from "solid-js";
import { Portal } from "solid-js/web";
import DOMPurify from "dompurify";
import { marked } from "marked";
import { Check, ChevronDown, ChevronUp } from "lucide-solid";
import { local, persist } from "./model";
import {
  interviewDraftStoreKey,
  restoreInterviewDraft,
  type InterviewAnswer,
  type InterviewDraft,
} from "./drafts";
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
type Answer = InterviewAnswer;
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
type PermissionToolCall = {
  tool_use_id?: string;
  tool_name?: string;
  input?: unknown;
};
type PermissionCandidateRule = {
  candidate_rule_raw?: string;
  candidate_rule_resolved_today?: string;
  keep_targets?: string[];
  default_target?: string;
  floor_context?: unknown;
};
type Props = {
  session: string;
  request: PendingInterrogative;
  contextClearDisabled?: boolean;
  submit: (value: unknown) => Promise<void>;
  saveDraft?: (value: unknown | null) => void;
};

const PERMISSION_SCOPE_META: Record<string, { label: string; desc: string }> = {
  "": { label: "Once", desc: "Allow this request only" },
  session: { label: "This session", desc: "Allow until this session ends" },
  project_local: {
    label: "Project (local)",
    desc: "Save to local project settings",
  },
  project: {
    label: "Project (shared)",
    desc: "Save to shared project settings",
  },
  user_local: {
    label: "User (local)",
    desc: "Save to local user settings",
  },
  user: {
    label: "User (global)",
    desc: "Save to global user settings",
  },
};

const DEFAULT_PERMISSION_TARGETS = [
  "session",
  "project_local",
  "project",
  "user_local",
  "user",
] as const;

function permissionScopeInfo(target: string): { label: string; desc: string } {
  return (
    PERMISSION_SCOPE_META[target] ?? {
      label: target.replaceAll("_", " "),
      desc: `Save to ${target.replaceAll("_", " ")}`,
    }
  );
}

function isPlainRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function formatToolInputValue(v: unknown): {
  text: string;
  multiline: boolean;
} {
  if (typeof v === "string") {
    return { text: v, multiline: v.includes("\n") || v.length > 80 };
  }
  if (typeof v === "number" || typeof v === "boolean" || v === null) {
    return { text: String(v), multiline: false };
  }
  const text = JSON.stringify(v, null, 2);
  return { text, multiline: text.includes("\n") || text.length > 80 };
}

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
    permission_tool_call?: PermissionToolCall;
    permission_candidate_rule?: PermissionCandidateRule;
    permission_classifier_unsure_report?: ClassifierUnsureReport;
  };
  let mirror: number | undefined;
  let pendingMirrorValue: { hasValue: boolean; value: unknown | null } = {
    hasValue: false,
    value: null,
  };
  let rootEl: HTMLDivElement | undefined;
  let scopeWrapEl: HTMLDivElement | undefined;
  let scopeMenuEl: HTMLDivElement | undefined;
  let scopeToggleEl: HTMLButtonElement | undefined;
  let answerTextarea: HTMLTextAreaElement | undefined;
  let feedbackTextarea: HTMLTextAreaElement | undefined;

  function flushMirrorDraft() {
    if (mirror !== undefined) {
      clearTimeout(mirror);
      mirror = undefined;
    }
    if (!pendingMirrorValue.hasValue) return;
    const value = pendingMirrorValue.value;
    pendingMirrorValue = { hasValue: false, value: null };
    p.saveDraft?.(value);
  }

  function mirrorDraft(value: unknown | null, immediate = false) {
    if (mirror !== undefined) {
      clearTimeout(mirror);
      mirror = undefined;
    }
    if (!p.saveDraft) {
      pendingMirrorValue = { hasValue: false, value: null };
      return;
    }
    if (immediate) {
      pendingMirrorValue = { hasValue: false, value: null };
      p.saveDraft(value);
      return;
    }
    pendingMirrorValue = { hasValue: true, value };
    mirror = window.setTimeout(() => {
      mirror = undefined;
      if (!pendingMirrorValue.hasValue) return;
      const latest = pendingMirrorValue.value;
      pendingMirrorValue = { hasValue: false, value: null };
      p.saveDraft?.(latest);
    }, 180);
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
  function permissionPromptSummary() {
    return data.proposed_summary || data.question || p.request.question || data.text || "";
  }
  function permissionScopeTargets(): string[] {
    const keepTargets = data.permission_candidate_rule?.keep_targets;
    const raw = Array.isArray(keepTargets)
      ? keepTargets
      : [...DEFAULT_PERMISSION_TARGETS];
    const seen = new Set<string>([""]);
    const out = [""];
    for (const t of raw) {
      if (t && !seen.has(t)) {
        seen.add(t);
        out.push(t);
      }
    }
    return out;
  }
  const hasPersistenceScopes = () => permissionScopeTargets().length > 1;
  function planLabel(
    decision: "implement_new_context" | "implement_current_context",
  ) {
    return data.action_labels?.[decision] || decision.replaceAll("_", " ");
  }
  const list = data.questions ?? [],
    key = "interview:" + interviewDraftStoreKey(p.session, p.request.id);
  const [draft, change] = createSignal<InterviewDraft>(
      restoreInterviewDraft(local(key, null), p.request),
    ),
    [error, fail] = createSignal(""),
    [pending, wait] = createSignal(false),
    [scope, setScope] = createSignal(""),
    [scopeOpen, setScopeOpen] = createSignal(false),
    [scopePos, setScopePos] = createSignal({
      top: 8,
      left: 8,
      maxHeight: 320,
    }),
    [collapsed, setCollapsed] = createSignal(false);

  const feedback = () => draft().feedback;
  function edit(value: string) {
    save({ ...draft(), feedback: value });
  }

  const i = () => draft().index,
    q = () => list[i()],
    a = () => draft().answers[i()];

  function isAnswered(ans: Answer | undefined): boolean {
    return Boolean(
      ans && (ans.selected_option_ids.length > 0 || ans.free_text?.trim()),
    );
  }

  function firstUnansweredIndex(): number {
    const answers = draft().answers;
    for (let idx = 0; idx < list.length; idx++) {
      if (!isAnswered(answers[idx])) return idx;
    }
    return -1;
  }

  const answeredCount = () => draft().answers.filter(isAnswered).length;

  function positionScopeMenu() {
    if (!scopeWrapEl) return;
    const anchor = scopeWrapEl.getBoundingClientRect();
    const gap = 6;
    const margin = 8;
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const menuWidth = Math.min(
      Math.max(240, scopeMenuEl?.offsetWidth ?? 240),
      Math.max(120, vw - margin * 2),
    );
    const menuHeight = scopeMenuEl?.scrollHeight ?? 260;
    const left = Math.max(
      margin,
      Math.min(anchor.right - menuWidth, vw - menuWidth - margin),
    );
    const spaceAbove = Math.max(0, anchor.top - gap - margin);
    const spaceBelow = Math.max(0, vh - anchor.bottom - gap - margin);
    const openDown = spaceAbove < menuHeight && spaceBelow > spaceAbove;
    const available = Math.max(
      80,
      Math.min(openDown ? spaceBelow : spaceAbove, vh - margin * 2),
    );
    const renderedHeight = Math.min(menuHeight, available);
    const top = openDown
      ? Math.max(
          margin,
          Math.min(anchor.bottom + gap, vh - margin - renderedHeight),
        )
      : Math.max(margin, anchor.top - gap - renderedHeight);
    setScopePos({
      top: Math.round(top),
      left: Math.round(left),
      maxHeight: Math.round(available),
    });
  }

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

  function save(value: InterviewDraft) {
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
    setScopeOpen(false);
    wait(true);
    try {
      await p.submit(value);
      try {
        localStorage.removeItem("pt:" + key);
      } catch {
        // Ignore storage removal errors.
      }
      mirrorDraft(null, true);
    } catch (e) {
      wait(false);
      fail(String(e));
    }
  }
  function next() {
    if (pending()) return;
    if (!q()) {
      const missing = firstUnansweredIndex();
      if (missing !== -1) {
        step(missing);
        fail(
          `Answer question ${missing + 1} of ${list.length} before submitting.`,
        );
        queueMicrotask(() => {
          if (collapsed()) return;
          rootEl
            ?.querySelector<HTMLElement>(
              "button.option, .option-other textarea",
            )
            ?.focus();
        });
        return;
      }
      return void submit({
        kind: "ask_user_question_answers",
        answers: draft().answers,
      });
    }
    if (!isAnswered(a()))
      return fail("Choose an option or enter an answer.");
    step(i() + 1);
  }
  function keypress(e: KeyboardEvent) {
    if (
      e.defaultPrevented ||
      collapsed() ||
      e.isComposing ||
      e.metaKey ||
      e.ctrlKey ||
      e.altKey ||
      document.querySelector(".overlay,.pin") ||
      rootEl?.closest("[hidden]")
    )
      return;

    const targetEl = e.target instanceof Element ? e.target : null;
    if (
      targetEl?.closest(
        "aside.sidebar, .context-menu, .diff-comment-form, .rewind-confirm, [data-find-bar]",
      )
    ) {
      return;
    }
    const targetPane = targetEl?.closest("[data-pane]");
    const ownPane = rootEl?.closest("[data-pane]");
    if (targetPane && targetPane !== ownPane) {
      return;
    }

    const inEditable = Boolean(
      targetEl?.closest("textarea,input,[contenteditable=true]"),
    );

    if (e.key === "Escape") {
      if (scopeOpen()) {
        e.preventDefault();
        setScopeOpen(false);
        scopeToggleEl?.focus();
        return;
      }
      if (inEditable && !(targetEl && rootEl?.contains(targetEl))) return;
      if (document.querySelector(".overview-popover, .foot-pop")) return;
      e.preventDefault();
      setCollapsed(true);
      return;
    }

    if (!list.length) return;

    if (e.key === "ArrowUp" || e.key === "ArrowDown") {
      const navEls = Array.from(
        rootEl?.querySelectorAll<HTMLElement>(
          "button.option, .option-other textarea",
        ) ?? [],
      );
      if (!navEls.length) return;
      const active = document.activeElement as HTMLElement | null;
      const idx = active ? navEls.indexOf(active) : -1;
      if (inEditable) {
        if (
          active === answerTextarea &&
          e.key === "ArrowUp" &&
          answerTextarea.selectionStart === 0 &&
          answerTextarea.selectionEnd === 0 &&
          idx > 0
        ) {
          e.preventDefault();
          navEls[idx - 1].focus();
        }
        return;
      }
      e.preventDefault();
      if (idx === -1) {
        (e.key === "ArrowDown" ? navEls[0] : navEls[navEls.length - 1]).focus();
      } else {
        const nextIdx =
          e.key === "ArrowDown"
            ? (idx + 1) % navEls.length
            : (idx - 1 + navEls.length) % navEls.length;
        navEls[nextIdx].focus();
      }
      return;
    }

    if (inEditable) return;

    if (e.key === "ArrowLeft") {
      if (i() > 0 && !pending()) {
        e.preventDefault();
        step(i() - 1);
      }
      return;
    }
    if (e.key === "ArrowRight") {
      if (i() < list.length && !pending()) {
        e.preventDefault();
        step(i() + 1);
      }
      return;
    }

    if (e.key === "Enter") {
      if (e.repeat) {
        e.preventDefault();
        return;
      }
      if (!targetEl?.closest("button, a")) {
        e.preventDefault();
        next();
      }
      return;
    }

    if (!e.repeat && /^[1-9]$/.test(e.key)) {
      const cur = q();
      if (!cur) return;
      const digit = Number(e.key);
      const optLen = cur.options?.length ?? 0;
      const hasFreeText = cur.mode === "text" || Boolean(cur.allow_free_text);
      if (digit >= 1 && digit <= optLen) {
        e.preventDefault();
        select(digit - 1);
      } else if (hasFreeText && digit === optLen + 1 && answerTextarea) {
        e.preventDefault();
        answerTextarea.focus();
      }
    }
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

  createEffect(() => {
    if (collapsed() && scopeOpen()) setScopeOpen(false);
  });

  createEffect(() => {
    if (!scopeOpen()) return;
    positionScopeMenu();
    const rafId = requestAnimationFrame(() => {
      if (scopeOpen()) positionScopeMenu();
    });
    function onDocMouseDown(e: MouseEvent) {
      if (e.button !== 0) return;
      const path = e.composedPath();
      if (
        (scopeWrapEl && path.includes(scopeWrapEl)) ||
        (scopeMenuEl && path.includes(scopeMenuEl))
      ) {
        return;
      }
      setScopeOpen(false);
    }
    function onScroll(e: Event) {
      const target = e.target;
      if (target instanceof Node && scopeMenuEl?.contains(target)) return;
      setScopeOpen(false);
    }
    document.addEventListener("mousedown", onDocMouseDown, true);
    window.addEventListener("scroll", onScroll, true);
    window.addEventListener("resize", positionScopeMenu);
    onCleanup(() => {
      cancelAnimationFrame(rafId);
      document.removeEventListener("mousedown", onDocMouseDown, true);
      window.removeEventListener("scroll", onScroll, true);
      window.removeEventListener("resize", positionScopeMenu);
    });
  });

  onMount(() => {
    window.addEventListener("keydown", keypress);
    const chatEl = rootEl?.closest<HTMLElement>(".chat");
    function onChatMouseDown(e: MouseEvent) {
      if (collapsed() || !rootEl) return;
      if (e.button !== 0) return;
      const path = e.composedPath();
      if (scopeMenuEl && path.includes(scopeMenuEl)) return;
      if (path.includes(rootEl)) return;
      if (
        (e.target as Element | null)?.closest?.(
          ".overview-popover, .pin, .overlay, .foot, .permission-scope-popover",
        )
      )
        return;
      setCollapsed(true);
    }
    chatEl?.addEventListener("mousedown", onChatMouseDown);
    onCleanup(() => {
      window.removeEventListener("keydown", keypress);
      chatEl?.removeEventListener("mousedown", onChatMouseDown);
      flushMirrorDraft();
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
            title="Collapse to view transcript (Esc)"
            onClick={() => setCollapsed(true)}
          >
            <kbd class="interview-esc-hint" aria-hidden="true">
              Esc
            </kbd>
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
                      <Show
                        when={
                          p.request.kind === "permission" &&
                          (permissionPromptSummary() ||
                            data.permission_tool_call ||
                            data.permission_candidate_rule)
                        }
                        fallback={
                          <pre data-origin="Request details">{promptText()}</pre>
                        }
                      >
                        <div class="permission-details" data-permission-details>
                          <Show when={permissionPromptSummary()}>
                            {(summary) => (
                              <p class="interview-prompt-text">{summary()}</p>
                            )}
                          </Show>
                          <Show when={data.permission_tool_call}>
                            {(tc) => (
                              <div
                                class="permission-card"
                                data-permission-tool-call
                                data-origin="Tool call"
                              >
                                <div class="permission-card-head">
                                  <span class="permission-card-label">
                                    Tool
                                  </span>
                                  <code class="permission-tool-name">
                                    {tc().tool_name || "unknown"}
                                  </code>
                                </div>
                                <Show
                                  when={
                                    isPlainRecord(tc().input) &&
                                    Object.keys(tc().input as Record<string, unknown>).length > 0
                                  }
                                  fallback={
                                    <Show
                                      when={
                                        tc().input !== undefined &&
                                        tc().input !== null &&
                                        tc().input !== ""
                                      }
                                    >
                                      <pre class="permission-code">
                                        {formatToolInputValue(tc().input).text}
                                      </pre>
                                    </Show>
                                  }
                                >
                                  <dl class="permission-kv">
                                    <For
                                      each={Object.entries(
                                        tc().input as Record<string, unknown>,
                                      )}
                                    >
                                      {([k, v]) => {
                                        const fmt = formatToolInputValue(v);
                                        return (
                                          <div
                                            class="permission-kv-row"
                                            classList={{
                                              "is-multiline": fmt.multiline,
                                            }}
                                          >
                                            <dt>{k}</dt>
                                            <dd>
                                              <Show
                                                when={fmt.multiline}
                                                fallback={<code>{fmt.text}</code>}
                                              >
                                                <pre class="permission-code">
                                                  {fmt.text}
                                                </pre>
                                              </Show>
                                            </dd>
                                          </div>
                                        );
                                      }}
                                    </For>
                                  </dl>
                                </Show>
                              </div>
                            )}
                          </Show>
                          <Show when={data.permission_candidate_rule}>
                            {(rule) => (
                              <div
                                class="permission-rule"
                                data-permission-candidate-rule
                                data-origin="Candidate rule"
                              >
                                <div class="permission-card-head">
                                  <span class="permission-card-label">
                                    Rule
                                  </span>
                                  <code class="permission-rule-value">
                                    {rule().candidate_rule_resolved_today ||
                                      rule().candidate_rule_raw}
                                  </code>
                                </div>
                                <Show
                                  when={
                                    rule().candidate_rule_raw &&
                                    rule().candidate_rule_resolved_today &&
                                    rule().candidate_rule_raw !==
                                      rule().candidate_rule_resolved_today
                                  }
                                >
                                  <small class="permission-rule-raw muted">
                                    Pattern:{" "}
                                    <code>{rule().candidate_rule_raw}</code>
                                  </small>
                                </Show>
                              </div>
                            )}
                          </Show>
                        </div>
                      </Show>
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
                          type="button"
                          class="option"
                          onClick={() =>
                            submit({
                              kind: "clarification_choice",
                              choice: o.id ?? o.key ?? o.label,
                            })
                          }
                        >
                          <span class="option-label">{o.label}</span>
                        </button>
                      )}
                    </For>
                    <textarea
                      ref={feedbackTextarea}
                      rows={2}
                      aria-label="Clarification"
                      placeholder="Type your clarification…"
                      value={feedback()}
                      onInput={(e) => edit(e.currentTarget.value)}
                    />
                    <div class="row interview-actions">
                      <button
                        type="button"
                        class="primary"
                        disabled={!feedback().trim() || pending()}
                        onClick={() =>
                          submit({
                            kind: "clarification_text",
                            text: feedback(),
                          })
                        }
                      >
                        Reply
                      </button>
                    </div>
                  </Show>
                  <Show
                    when={
                      p.request.kind === "confirmation" ||
                      p.request.kind === "capability"
                    }
                  >
                    <div class="row interview-actions">
                      <button
                        type="button"
                        class="btn-outline"
                        disabled={pending()}
                        onClick={() =>
                          submit(
                            p.request.kind === "confirmation"
                              ? {
                                  kind: "confirmation_answer",
                                  confirmed: false,
                                }
                              : { kind: "capability_answer", granted: false },
                          )
                        }
                      >
                        No
                      </button>
                      <button
                        type="button"
                        class="primary"
                        disabled={pending()}
                        onClick={() =>
                          submit(
                            p.request.kind === "confirmation"
                              ? {
                                  kind: "confirmation_answer",
                                  confirmed: true,
                                }
                              : { kind: "capability_answer", granted: true },
                          )
                        }
                      >
                        Yes
                      </button>
                    </div>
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
                    <div class="row interview-actions">
                      <button
                        type="button"
                        class="btn-outline"
                        disabled={pending()}
                        onClick={() =>
                          submit({ kind: "permission_answer", granted: false })
                        }
                      >
                        Deny
                      </button>
                      <Show
                        when={hasPersistenceScopes()}
                        fallback={
                          <button
                            type="button"
                            class="primary"
                            data-permission-allow
                            disabled={pending()}
                            onClick={() =>
                              submit({
                                kind: "permission_answer",
                                granted: true,
                                persistence_target: null,
                              })
                            }
                          >
                            Allow
                          </button>
                        }
                      >
                        <div class="permission-split" ref={scopeWrapEl}>
                          <button
                            type="button"
                            class="primary permission-split-main"
                            data-permission-allow
                            disabled={pending()}
                            onClick={() =>
                              submit({
                                kind: "permission_answer",
                                granted: true,
                                persistence_target: scope() || null,
                              })
                            }
                          >
                            {scope()
                              ? `Allow · ${permissionScopeInfo(scope()).label}`
                              : "Allow"}
                          </button>
                          <button
                            type="button"
                            class="primary permission-split-caret"
                            ref={scopeToggleEl}
                            data-permission-scope-toggle
                            aria-label="Permission scope"
                            aria-haspopup="listbox"
                            aria-expanded={scopeOpen()}
                            disabled={pending()}
                            onClick={() => setScopeOpen((prev) => !prev)}
                          >
                            <ChevronDown />
                          </button>
                          <Show when={scopeOpen()}>
                            <Portal
                              mount={
                                rootEl?.closest(".shell") ??
                                document.querySelector(".shell") ??
                                document.body
                              }
                            >
                              <div
                                class="permission-scope-popover"
                                ref={scopeMenuEl}
                                role="listbox"
                                aria-label="Permission scope"
                                data-permission-scope-menu
                                style={{
                                  top: `${scopePos().top}px`,
                                  left: `${scopePos().left}px`,
                                  "max-height": `${scopePos().maxHeight}px`,
                                }}
                              >
                                <For each={permissionScopeTargets()}>
                                  {(target) => {
                                    const info = permissionScopeInfo(target);
                                    const active = () => scope() === target;
                                    return (
                                      <button
                                        type="button"
                                        role="option"
                                        class="permission-scope-option"
                                        classList={{ chosen: active() }}
                                        aria-selected={active()}
                                        data-permission-scope={target || "once"}
                                        onClick={() => {
                                          setScope(target);
                                          setScopeOpen(false);
                                        }}
                                      >
                                        <span class="permission-scope-option-body">
                                          <span class="permission-scope-option-label">
                                            {info.label}
                                          </span>
                                          <small class="permission-scope-option-desc">
                                            {info.desc}
                                          </small>
                                        </span>
                                        <Show when={active()}>
                                          <Check class="permission-scope-check" />
                                        </Show>
                                      </button>
                                    );
                                  }}
                                </For>
                              </div>
                            </Portal>
                          </Show>
                        </div>
                      </Show>
                    </div>
                  </Show>
                  <Show when={p.request.kind === "goal_proposal"}>
                    <div class="row interview-actions">
                      <button
                        type="button"
                        class="btn-outline"
                        disabled={pending()}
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
                        type="button"
                        class="primary"
                        disabled={pending()}
                        onClick={() =>
                          submit({
                            kind: "goal_proposal_answer",
                            accepted: true,
                          })
                        }
                      >
                        Accept goal
                      </button>
                    </div>
                  </Show>
                  <Show when={p.request.kind === "plan_handoff"}>
                    <textarea
                      ref={feedbackTextarea}
                      rows={2}
                      placeholder="Feedback on the plan"
                      value={feedback()}
                      onInput={(e) => edit(e.currentTarget.value)}
                    />
                    <div class="row interview-actions interview-actions-wrap">
                      <button
                        type="button"
                        class="btn-outline"
                        disabled={!feedback().trim() || pending()}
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
                        {(decision) => {
                          const isPrimary = p.contextClearDisabled
                            ? decision === "implement_current_context"
                            : decision === "implement_new_context";
                          return (
                            <button
                              type="button"
                              class={isPrimary ? "primary" : "btn-outline"}
                              disabled={pending()}
                              onClick={() =>
                                submit({
                                  kind: "plan_handoff_answer",
                                  decision,
                                })
                              }
                            >
                              {planLabel(decision)}
                            </button>
                          );
                        }}
                      </For>
                      <button
                        type="button"
                        class="btn-ghost"
                        disabled={pending()}
                        onClick={() =>
                          submit({
                            kind: "plan_handoff_answer",
                            decision: "cancel",
                          })
                        }
                      >
                        {data.action_labels?.cancel || "Cancel handoff"}
                      </button>
                    </div>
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
                        const summary = [
                          ...(item.options || [])
                            .filter((o) =>
                              r.selected_option_ids.includes(o.id),
                            )
                            .map((o) => o.label),
                          r.free_text?.trim(),
                        ]
                          .filter(Boolean)
                          .join(" · ");
                        return (
                          <button
                            type="button"
                            class="option interview-review-row"
                            classList={{ "is-unanswered": !summary }}
                            data-interview-review-step={index() + 1}
                            onClick={() => step(index())}
                          >
                            <span class="interview-review-step mono">
                              {index() + 1}
                            </span>
                            <span class="option-body">
                              <b>
                                <InlineMarkdown text={item.question} />
                              </b>
                              <Show
                                when={summary}
                                fallback={
                                  <small class="option-meta interview-review-unanswered">
                                    Unanswered
                                  </small>
                                }
                              >
                                <small class="option-meta">{summary}</small>
                              </Show>
                            </span>
                            <span class="interview-review-edit">Edit</span>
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
                            type="button"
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
                      <div
                        class="option option-other"
                        classList={{
                          chosen: Boolean(a().free_text?.trim()),
                        }}
                        onClick={() => answerTextarea?.focus()}
                      >
                        <Show when={(item.options?.length ?? 0) > 0}>
                          <kbd>{(item.options?.length ?? 0) + 1}</kbd>
                        </Show>
                        <textarea
                          ref={answerTextarea}
                          rows={2}
                          aria-label="Your answer"
                          placeholder={
                            (item.options?.length ?? 0) > 0
                              ? "Other…"
                              : "Your answer…"
                          }
                          value={a().free_text || ""}
                          onInput={(e) =>
                            answer({ free_text: e.currentTarget.value })
                          }
                        />
                      </div>
                    </Show>
                  </>
                )}
              </Show>
              <div class="row">
                <button
                  type="button"
                  class="btn-outline"
                  disabled={i() === 0 || pending()}
                  onClick={() => step(i() - 1)}
                >
                  Previous
                </button>
                <span class="fill" />
                <button
                  type="button"
                  class="primary"
                  disabled={pending()}
                  onClick={next}
                >
                  <span>
                    {!q()
                      ? "Submit answers"
                      : i() === list.length - 1
                        ? "Review answers"
                        : "Next"}
                  </span>
                  <kbd class="cta-kbd" aria-hidden="true">
                    ⏎
                  </kbd>
                </button>
              </div>
            </Show>
            <Show when={error()}>
              <div class="error" role="alert">
                {error()}
              </div>
            </Show>
            <div class="interview-footer">
              <button
                type="button"
                class="btn-ghost interview-cancel-btn"
                disabled={pending()}
                onClick={() => submit({ kind: "cancel" })}
              >
                Cancel request
              </button>
            </div>
          </div>
        </div>
      </div>
    </Show>
  );
}
