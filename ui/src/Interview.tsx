import {
  createEffect,
  createSignal,
  createUniqueId,
  onMount,
  onCleanup,
  For,
  Show,
} from "solid-js";
import { Portal } from "solid-js/web";
import DOMPurify from "dompurify";
import { marked } from "marked";
import { Check, ChevronDown, ChevronUp } from "lucide-solid";
import {
  clearInterviewDraft,
  flushPendingDraftWrites,
  getInterviewDraft,
  getInterviewDraftWriteFailure,
  interviewDraftStoreKey,
  recordInterviewDraftEdit,
  retryDraftWrite,
  type InterviewAnswer,
  type InterviewDraft,
} from "./drafts";
import type { PendingInterrogative } from "./bridge-contract";
import { openExternalUrl } from "./transport";
import { Markdown } from "./Transcript";
import { registerInteractionScope } from "./interactionScope";
import { createPointerHoverGuard } from "./pointerHover";
import {
  KEYBOARD_GRACE_MS,
  interviewPlanLabel,
  interviewPromptTitle,
  isFocusInOverview,
  nextScopeOptionIndex,
  shouldAutoFocusInterview,
} from "./interviewHelpers";
import { cycleTab } from "./cycleTab";
import { isImeEvent, isMacPlatform, pretty } from "./keys";
import { formatError } from "./formatError";

const focusShortcut = isMacPlatform ? pretty("Alt+Shift+KeyI") : "Alt+Shift+I";
const advanceShortcut = isMacPlatform ? "⌘⏎" : "⌃⏎";
const TEXTAREA_MAX_HEIGHT = 240;

function isEditableElement(el: Element | null): boolean {
  if (!el) return false;
  if (el.closest("textarea, input, [contenteditable='true'], [contenteditable='']")) {
    return true;
  }
  return Boolean(el.closest("[data-composer]"));
}

function shouldSuppressGraceActivation(
  key: string,
  target: Element | null,
): boolean {
  if (key !== "Enter" && key !== " ") return false;
  if (!target || isEditableElement(target)) return false;
  return Boolean(target.closest("button, a, [role='button'], [role='option']"));
}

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
  const cssMax = parseFloat(cs.maxHeight);
  const maxHeight =
    Number.isFinite(cssMax) && cssMax > 0
      ? Math.min(TEXTAREA_MAX_HEIGHT, cssMax)
      : TEXTAREA_MAX_HEIGHT;
  const needed = sh + borderY;
  const next = Math.min(needed, maxHeight);
  if (next > 0) el.style.height = `${next}px`;
  el.style.overflowY = needed > maxHeight ? "auto" : "hidden";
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

function nonEmptyString(v: unknown): string {
  return typeof v === "string" && v.length > 0 ? v : "";
}

export function Interview(p: Props) {
  const data = (isPlainRecord(p.request.payload) ? p.request.payload : {}) as {
    questions?: Question[];
    clarification_options?: { label: string; key?: string; id?: string }[];
    plan_text?: string;
    title?: unknown;
    command?: unknown;
    text?: unknown;
    question?: unknown;
    interrogative_type?: unknown;
    proposed_summary?: unknown;
    action_labels?: PlanHandoffLabels;
    permission_tool_call?: PermissionToolCall;
    permission_candidate_rule?: PermissionCandidateRule;
    permission_classifier_unsure_report?: ClassifierUnsureReport;
    raw_event?: unknown;
    raw_payload?: unknown;
  };
  let rootEl: HTMLDivElement | undefined;
  let scopeWrapEl: HTMLDivElement | undefined;
  let scopeMenuEl: HTMLDivElement | undefined;
  let scopeToggleEl: HTMLButtonElement | undefined;
  let answerTextarea: HTMLTextAreaElement | undefined;
  let feedbackTextarea: HTMLTextAreaElement | undefined;
  let submittedWithFocus = false;
  function promptText() {
    return (
      nonEmptyString(data.proposed_summary) ||
      nonEmptyString(data.question) ||
      nonEmptyString(p.request.question) ||
      nonEmptyString(data.text) ||
      JSON.stringify(data, null, 2)
    );
  }
  function permissionPromptSummary() {
    return (
      nonEmptyString(data.proposed_summary) ||
      nonEmptyString(data.question) ||
      nonEmptyString(p.request.question) ||
      nonEmptyString(data.text)
    );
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
    return interviewPlanLabel(decision, data.action_labels);
  }
  function promptTitle() {
    return interviewPromptTitle(p.request.kind, {
      title: data.title,
      command: data.command,
      toolName: data.permission_tool_call?.tool_name,
      interrogativeType: data.interrogative_type,
    });
  }
  function unknownRequestSummary() {
    return (
      nonEmptyString(data.question) ||
      nonEmptyString(p.request.question) ||
      nonEmptyString(data.proposed_summary) ||
      nonEmptyString(data.text)
    );
  }
  function unknownRawPayload(): unknown {
    if (data.raw_event !== undefined) return data.raw_event;
    if (data.raw_payload !== undefined) return data.raw_payload;
    return p.request.payload;
  }
  const mountedAt = Date.now();
  const inGracePeriod = () => Date.now() - mountedAt < KEYBOARD_GRACE_MS;
  const scopeUid = createUniqueId();
  const scopeListboxId = `pt-perm-scope-listbox-${scopeUid}`;
  const scopeOptionId = (idx: number) => `pt-perm-scope-opt-${scopeUid}-${idx}`;
  const isAskUserQuestion = p.request.kind === "ask_user_question";
  const list =
    isAskUserQuestion && Array.isArray(data.questions) ? data.questions : [];
  const [draft, change] = createSignal<InterviewDraft>(
      getInterviewDraft(p.session, p.request),
    ),
    [error, fail] = createSignal(""),
    [pending, wait] = createSignal(false),
    [scope, setScope] = createSignal(""),
    [scopeOpen, setScopeOpen] = createSignal(false),
    [scopeActiveIdx, setScopeActiveIdx] = createSignal(0),
    scopeHover = createPointerHoverGuard(),
    [scopePos, setScopePos] = createSignal({
      top: 8,
      left: 8,
      maxHeight: 320,
    }),
    [collapsed, setCollapsed] = createSignal(false),
    [textFocused, setTextFocused] = createSignal(false),
    [promptFocused, setPromptFocused] = createSignal(false),
    [liveAnnouncement, setLiveAnnouncement] = createSignal("");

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

  function openScopeMenu() {
    if (pending()) return;
    // Keep focus on the listbox owner even after a WebKit pointer click.
    scopeToggleEl?.focus({ preventScroll: true });
    const targets = permissionScopeTargets();
    const selIdx = targets.indexOf(scope());
    scopeHover.reset();
    setScopeActiveIdx(selIdx >= 0 ? selIdx : 0);
    positionScopeMenu();
    setScopeOpen(true);
  }

  function closeScopeMenu(restoreFocus = false) {
    const active = document.activeElement;
    const shouldRestore =
      restoreFocus &&
      (!active ||
        active === document.body ||
        active === document.documentElement ||
        active === scopeToggleEl ||
        (active instanceof Node && !!scopeMenuEl?.contains(active)));
    setScopeOpen(false);
    if (shouldRestore) {
      requestAnimationFrame(() =>
        scopeToggleEl?.focus({ preventScroll: true }),
      );
    }
  }

  function selectScopeTarget(target: string) {
    setScope(target);
    closeScopeMenu(true);
  }

  function headerLabel() {
    if (list.length) {
      return q()
        ? `Question ${i() + 1} of ${list.length}`
        : `Review · ${answeredCount()}/${list.length} answered`;
    }
    return promptTitle();
  }

  function collapsedSummary() {
    if (list.length) {
      return `Question waiting · ${answeredCount()}/${list.length} answered`;
    }
    return `${promptTitle()} · Waiting`;
  }

  function save(value: InterviewDraft) {
    change(value);
    recordInterviewDraftEdit(p.session, p.request.id, value);
    p.saveDraft?.(value);
  }
  const draftSaveFailure = () =>
    getInterviewDraftWriteFailure(p.session, p.request.id);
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
  function focusPromptTarget() {
    if (collapsed() || !rootEl) return;
    const cur = q();
    if (
      cur &&
      (cur.options?.length ?? 0) === 0 &&
      answerTextarea &&
      answerTextarea.isConnected
    ) {
      answerTextarea.focus({ preventScroll: true });
      return;
    }
    rootEl.focus({ preventScroll: true });
  }
  function step(index: number) {
    const wasFocused = Boolean(
      rootEl &&
        document.activeElement instanceof Node &&
        rootEl.contains(document.activeElement),
    );
    save({ ...draft(), index });
    if (wasFocused) {
      queueMicrotask(() => {
        if (collapsed() || !rootEl) return;
        const cur = q();
        if (
          cur &&
          (cur.options?.length ?? 0) === 0 &&
          answerTextarea &&
          answerTextarea.isConnected
        ) {
          answerTextarea.focus({ preventScroll: true });
          return;
        }
        const active = document.activeElement;
        if (!(active instanceof Node) || !rootEl.contains(active)) {
          rootEl.focus({ preventScroll: true });
        }
      });
    }
  }
  function expandPrompt() {
    setCollapsed(false);
    queueMicrotask(() => {
      focusPromptTarget();
    });
  }
  async function submit(value: unknown) {
    if (pending()) return;
    const active = document.activeElement;
    if (rootEl && active instanceof Node && rootEl.contains(active)) {
      submittedWithFocus = true;
    }
    setScopeOpen(false);
    wait(true);
    try {
      await p.submit(value);
      clearInterviewDraft(p.session, p.request.id);
      p.saveDraft?.(null);
    } catch (e) {
      submittedWithFocus = false;
      wait(false);
      fail(formatError(e));
    }
  }
  function next() {
    if (pending() || !isAskUserQuestion) return;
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
  function requestChanges() {
    if (!feedback().trim() || pending()) return;
    void submit({
      kind: "plan_handoff_answer",
      decision: { refuse: { feedback: feedback() } },
    });
  }

  function keypress(e: KeyboardEvent) {
    if (
      e.defaultPrevented ||
      isImeEvent(e) ||
      document.querySelector(".overlay,.pin") ||
      rootEl?.closest("[hidden]")
    )
      return;

    // Explicit focus shortcut (Alt+Shift+I) brings focus into the waiting prompt
    // without stealing focus on arrival.
    if (
      e.altKey &&
      e.shiftKey &&
      !e.metaKey &&
      !e.ctrlKey &&
      e.code === "KeyI"
    ) {
      e.preventDefault();
      e.stopPropagation();
      if (collapsed()) {
        expandPrompt();
      } else {
        focusPromptTarget();
        setPromptFocused(true);
      }
      return;
    }

    if (collapsed()) return;
    if (rootEl?.contains(document.activeElement)) {
      if (e.key === "Tab") {
        cycleTab(e, rootEl);
        return;
      }
      if (
        e.key === "Enter" &&
        !e.altKey &&
        !e.shiftKey &&
        (isMacPlatform ? e.metaKey && !e.ctrlKey : e.ctrlKey && !e.metaKey) &&
        (e.target === answerTextarea ||
          (p.request.kind === "plan_handoff" && e.target === feedbackTextarea))
      ) {
        e.preventDefault();
        e.stopPropagation();
        if (e.repeat || inGracePeriod()) return;
        if (e.target === answerTextarea) next();
        else requestChanges();
        return;
      }
    }
    if (e.metaKey || e.ctrlKey || e.altKey) return;

    const targetEl = e.target instanceof Element ? e.target : null;
    if (
      targetEl?.closest(
        "aside.sidebar, .context-menu, .diff-comment-form, [data-rewind-confirm], .rewind-popover, [data-find-bar]",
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
      targetEl?.closest("textarea,input,[contenteditable=true],[contenteditable=''],[data-composer]"),
    );

    if (e.key === "Escape") {
      if (scopeOpen()) {
        e.preventDefault();
        closeScopeMenu(true);
        return;
      }
      if (document.querySelector(".foot-pop")) return;
      const activeEl =
        document.activeElement instanceof Element
          ? document.activeElement
          : null;
      if (isFocusInOverview(activeEl)) return;
      e.preventDefault();
      setCollapsed(true);
      return;
    }

    const activeEl = document.activeElement;
    const promptFocused = Boolean(
      rootEl && activeEl instanceof Node && rootEl.contains(activeEl),
    );
    if (!promptFocused) return;

    const graceTarget =
      targetEl ?? (activeEl instanceof Element ? activeEl : null);

    if (!list.length) {
      if (inEditable || scopeOpen() || pending()) return;
      if (inGracePeriod()) {
        if (shouldSuppressGraceActivation(e.key, graceTarget)) {
          e.preventDefault();
          e.stopPropagation();
        }
        return;
      }
      if (e.repeat) {
        if (e.key === "Enter") e.preventDefault();
        return;
      }

      if (e.key === "Enter") {
        if (targetEl?.closest("button, a, summary")) return;
        if (p.request.kind === "permission") {
          e.preventDefault();
          void submit({
            kind: "permission_answer",
            granted: true,
            persistence_target: hasPersistenceScopes() ? scope() || null : null,
          });
        } else if (p.request.kind === "confirmation") {
          e.preventDefault();
          void submit({ kind: "confirmation_answer", confirmed: true });
        } else if (p.request.kind === "capability") {
          e.preventDefault();
          void submit({ kind: "capability_answer", granted: true });
        } else if (p.request.kind === "goal_proposal") {
          e.preventDefault();
          void submit({ kind: "goal_proposal_answer", accepted: true });
        } else if (p.request.kind === "plan_handoff") {
          e.preventDefault();
          const primaryDecision = p.contextClearDisabled
            ? "implement_current_context"
            : "implement_new_context";
          void submit({
            kind: "plan_handoff_answer",
            decision: primaryDecision,
          });
        }
        return;
      }

      const lower = e.key.toLowerCase();
      if (lower === "d" || lower === "n") {
        if (p.request.kind === "permission" && lower === "d") {
          e.preventDefault();
          void submit({ kind: "permission_answer", granted: false });
        } else if (p.request.kind === "confirmation" && (lower === "n" || lower === "d")) {
          e.preventDefault();
          void submit({ kind: "confirmation_answer", confirmed: false });
        } else if (p.request.kind === "capability" && (lower === "n" || lower === "d")) {
          e.preventDefault();
          void submit({ kind: "capability_answer", granted: false });
        } else if (p.request.kind === "goal_proposal" && (lower === "d" || lower === "n")) {
          e.preventDefault();
          void submit({ kind: "goal_proposal_answer", accepted: false });
        } else if (p.request.kind === "plan_handoff" && lower === "d") {
          e.preventDefault();
          void submit({
            kind: "plan_handoff_answer",
            decision: "cancel",
          });
        }
      }
      return;
    }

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

    if (e.key === "ArrowLeft" || e.key === "ArrowRight") {
      if (inEditable) {
        const active = document.activeElement;
        if (active !== answerTextarea || answerTextarea.value.length > 0) {
          return;
        }
      }
      if (e.key === "ArrowLeft") {
        if (i() > 0 && !pending()) {
          e.preventDefault();
          step(i() - 1);
        }
        return;
      }
      if (i() < list.length && !pending()) {
        e.preventDefault();
        step(i() + 1);
      }
      return;
    }

    if (inEditable) return;

    if (inGracePeriod()) {
      if (shouldSuppressGraceActivation(e.key, graceTarget)) {
        e.preventDefault();
        e.stopPropagation();
      }
      return;
    }

    if (e.key === "Enter") {
      if (e.repeat) {
        e.preventDefault();
        return;
      }
      if (!targetEl?.closest("button, a, summary")) {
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
    if (collapsed() && scopeOpen()) closeScopeMenu(false);
  });

  createEffect(() => {
    if (!scopeOpen()) return;
    positionScopeMenu();
    const rafId = requestAnimationFrame(() => {
      if (!scopeOpen()) return;
      positionScopeMenu();
      scopeMenuEl
        ?.querySelector<HTMLElement>('[data-kbd-focus="true"]')
        ?.scrollIntoView({ block: "nearest" });
    });

    function onPointerDown(e: PointerEvent) {
      const target = e.target as Node | null;
      if (
        target &&
        (scopeMenuEl?.contains(target) || scopeToggleEl?.contains(target))
      ) {
        return;
      }
      closeScopeMenu(false);
    }

    function onKeyDown(e: KeyboardEvent) {
      if (isImeEvent(e)) return;
      if (e.key === "Tab") {
        closeScopeMenu(false);
        return;
      }
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        closeScopeMenu(true);
        return;
      }
      const targets = permissionScopeTargets();
      if (
        e.key === "ArrowDown" ||
        e.key === "ArrowUp" ||
        e.key === "Home" ||
        e.key === "End"
      ) {
        e.preventDefault();
        e.stopPropagation();
        const next = nextScopeOptionIndex(
          scopeActiveIdx(),
          targets.length,
          e.key,
        );
        if (next >= 0) {
          scopeHover.reset();
          setScopeActiveIdx(next);
          scopeMenuEl
            ?.querySelector<HTMLElement>(`[data-permission-scope-idx="${next}"]`)
            ?.scrollIntoView({ block: "nearest" });
        }
        return;
      }
      if (e.key === "Enter" || e.key === " ") {
        e.preventDefault();
        e.stopPropagation();
        const target = targets[scopeActiveIdx()];
        if (target !== undefined) {
          selectScopeTarget(target);
        }
      }
    }

    function onScroll(e: Event) {
      const target = e.target;
      if (target instanceof Node && scopeMenuEl?.contains(target)) return;
      closeScopeMenu(false);
    }

    function onWindowBlur() {
      closeScopeMenu(false);
    }

    const unregisterEscapeScope = registerInteractionScope({
      id: `interview-scope:${scopeUid}`,
      layer: "transient",
      isActive: () => scopeOpen(),
      onEscape: () => {
        closeScopeMenu(true);
        return true;
      },
    });

    document.addEventListener("pointerdown", onPointerDown, true);
    document.addEventListener("keydown", onKeyDown, true);
    window.addEventListener("scroll", onScroll, true);
    window.addEventListener("resize", positionScopeMenu);
    window.addEventListener("blur", onWindowBlur);
    onCleanup(() => {
      unregisterEscapeScope();
      cancelAnimationFrame(rafId);
      document.removeEventListener("pointerdown", onPointerDown, true);
      document.removeEventListener("keydown", onKeyDown, true);
      window.removeEventListener("scroll", onScroll, true);
      window.removeEventListener("resize", positionScopeMenu);
      window.removeEventListener("blur", onWindowBlur);
    });
  });

  onMount(() => {
    function onResize() {
      if (!collapsed()) {
        autoGrowTextarea(list.length ? answerTextarea : feedbackTextarea);
      }
    }
    window.addEventListener("keydown", keypress);
    window.addEventListener("resize", onResize);
    const chatEl = rootEl?.closest<HTMLElement>(".chat");
    const threadEl = chatEl?.querySelector<HTMLElement>(".thread");
    if (threadEl) {
      const distFromBottom =
        threadEl.scrollHeight - threadEl.scrollTop - threadEl.clientHeight;
      if (distFromBottom <= 80) {
        requestAnimationFrame(() => {
          threadEl.scrollTop = threadEl.scrollHeight;
        });
      }
    }
    // Focus the prompt only when focus is unowned or in an empty composer so
    // incoming requests never steal focus from a non-empty composer, controls,
    // tabs, tree rows, toolbar buttons, or other editors.
    const active = document.activeElement;
    const autoFocus = shouldAutoFocusInterview(active, {
      rootHidden: Boolean(rootEl?.closest("[hidden]")),
      hasBlockingOverlay: Boolean(document.querySelector(".overlay, .pin")),
    });
    if (rootEl && autoFocus) {
      focusPromptTarget();
      setPromptFocused(true);
    } else {
      setPromptFocused(
        Boolean(rootEl && active instanceof Node && rootEl.contains(active)),
      );
    }
    const label = headerLabel();
    queueMicrotask(() => {
      setLiveAnnouncement(
        autoFocus
          ? `${label} waiting for response.`
          : `${label} waiting for response. Click or press ${focusShortcut} to focus.`,
      );
    });
    function onChatMouseDown(e: MouseEvent) {
      if (collapsed() || !rootEl) return;
      if (e.button !== 0) return;
      const path = e.composedPath();
      if (scopeMenuEl && path.includes(scopeMenuEl)) return;
      if (path.includes(rootEl)) return;
      if (
        (e.target as Element | null)?.closest?.(
          ".overview-popover, .pin, .overlay, .foot, .compose-wrap, .permission-scope-popover",
        )
      )
        return;
      setCollapsed(true);
    }
    chatEl?.addEventListener("mousedown", onChatMouseDown);
    onCleanup(() => {
      window.removeEventListener("keydown", keypress);
      window.removeEventListener("resize", onResize);
      chatEl?.removeEventListener("mousedown", onChatMouseDown);
      flushPendingDraftWrites();
      const active = document.activeElement;
      const stillFocusedInPrompt = Boolean(
        rootEl && active instanceof Node && rootEl.contains(active),
      );
      const focusDroppedToBody =
        !active ||
        active === document.body ||
        active === document.documentElement;
      if (stillFocusedInPrompt || (submittedWithFocus && focusDroppedToBody)) {
        const targetChat = chatEl;
        requestAnimationFrame(() => {
          const curActive = document.activeElement;
          if (
            curActive &&
            curActive !== document.body &&
            curActive !== document.documentElement
          ) {
            return;
          }
          const comp =
            targetChat?.querySelector<HTMLElement>(
              "[data-composer], [data-composer-input], .compose-input",
            ) ??
            document.querySelector<HTMLElement>(
              "[data-composer], [data-composer-input], .compose-input",
            );
          if (!comp || comp.closest("[hidden]")) return;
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
          onClick={expandPrompt}
        >
          <span class="interview-collapsed-summary">{collapsedSummary()}</span>
          <button
            type="button"
            class="interview-expand-btn"
            data-interview-expand
            onClick={(e) => {
              e.stopPropagation();
              expandPrompt();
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
        tabIndex={0}
        onFocusIn={(e) => {
          setTextFocused(e.target instanceof HTMLTextAreaElement);
          if (
            e.target instanceof Element &&
            e.target.closest("[data-interview-focus-hint]")
          ) {
            return;
          }
          setPromptFocused(true);
        }}
        onFocusOut={(e) => {
          setTextFocused(false);
          const next = e.relatedTarget;
          if (
            next instanceof Node &&
            (rootEl?.contains(next) || scopeMenuEl?.contains(next))
          ) {
            return;
          }
          setPromptFocused(false);
        }}
      >
        <span
          class="sr-only"
          role="status"
          aria-live="polite"
          aria-atomic="true"
          data-interview-live-region
        >
          {liveAnnouncement()}
        </span>
        <div class="interview-header">
          <span class="interview-header-title">{headerLabel()}</span>
          <div style={{ display: "flex", "align-items": "center", gap: "6px" }}>
            <Show when={!promptFocused()}>
              <button
                type="button"
                class="interview-toggle-btn"
                data-interview-focus-hint
                title={`Focus prompt (${focusShortcut})`}
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => {
                  focusPromptTarget();
                  setPromptFocused(true);
                }}
              >
                <span>Focus prompt</span>
                <kbd class="interview-esc-hint" aria-hidden="true">
                  {focusShortcut}
                </kbd>
              </button>
            </Show>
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
        </div>
        <div class="interview-body scroll">
          <div class="interview-inner">
            <Show
              when={list.length}
              fallback={
                <>
                  <Show
                    when={
                      p.request.kind === "plan_handoff" &&
                      typeof data.plan_text === "string" &&
                      data.plan_text
                        ? data.plan_text
                        : ""
                    }
                    fallback={
                      <Show
                        when={
                          p.request.kind === "permission" &&
                          (permissionPromptSummary() ||
                            data.permission_tool_call ||
                            data.permission_candidate_rule)
                        }
                        fallback={
                          <Show
                            when={p.request.kind === "unknown"}
                            fallback={
                              <pre data-origin="Request details">
                                {promptText()}
                              </pre>
                            }
                          >
                            <div
                              class="interview-unknown"
                              data-unknown-interrogative
                            >
                              <Show when={unknownRequestSummary()}>
                                {(summary) => (
                                  <p class="interview-prompt-text">
                                    {summary()}
                                  </p>
                                )}
                              </Show>
                              <details
                                class="interview-unknown-payload"
                                data-unknown-payload-details
                              >
                                <summary>Raw request payload</summary>
                                <pre data-origin="Request details">
                                  {JSON.stringify(unknownRawPayload(), null, 2)}
                                </pre>
                              </details>
                            </div>
                          </Show>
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
                        <span>No</span>
                        <kbd class="interview-kbd-hint" aria-hidden="true">
                          N
                        </kbd>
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
                        <span>Yes</span>
                        <kbd class="cta-kbd" aria-hidden="true">
                          ⏎
                        </kbd>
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
                        <span>Deny</span>
                        <kbd class="interview-kbd-hint" aria-hidden="true">
                          D
                        </kbd>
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
                            <span>Allow</span>
                            <kbd class="cta-kbd" aria-hidden="true">
                              ⏎
                            </kbd>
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
                            <span>
                              {scope()
                                ? `Allow · ${permissionScopeInfo(scope()).label}`
                                : "Allow"}
                            </span>
                            <kbd class="cta-kbd" aria-hidden="true">
                              ⏎
                            </kbd>
                          </button>
                          <button
                            type="button"
                            class="primary permission-split-caret"
                            ref={scopeToggleEl}
                            data-permission-scope-toggle
                            aria-label="Permission scope"
                            aria-haspopup="listbox"
                            aria-expanded={scopeOpen()}
                            aria-controls={
                              scopeOpen() ? scopeListboxId : undefined
                            }
                            aria-activedescendant={
                              scopeOpen()
                                ? scopeOptionId(scopeActiveIdx())
                                : undefined
                            }
                            disabled={pending()}
                            onClick={() => {
                              if (scopeOpen()) closeScopeMenu(false);
                              else openScopeMenu();
                            }}
                            onKeyDown={(e) => {
                              if (scopeOpen()) return;
                              if (e.key === "ArrowDown" || e.key === "ArrowUp") {
                                e.preventDefault();
                                e.stopPropagation();
                                openScopeMenu();
                              }
                            }}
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
                                id={scopeListboxId}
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
                                  {(target, idx) => {
                                    const info = permissionScopeInfo(target);
                                    const selected = () => scope() === target;
                                    const isKbdActive = () =>
                                      idx() === scopeActiveIdx();
                                    return (
                                      <button
                                        type="button"
                                        id={scopeOptionId(idx())}
                                        role="option"
                                        tabIndex={-1}
                                        class="pop-item permission-scope-option"
                                        classList={{
                                          chosen: selected(),
                                          "kbd-active": isKbdActive(),
                                        }}
                                        aria-selected={selected()}
                                        data-permission-scope={target || "once"}
                                        data-permission-scope-idx={idx()}
                                        data-kbd-focus={
                                          isKbdActive() ? "true" : undefined
                                        }
                                        onMouseMove={(e) =>
                                          scopeHover.onMove(e, () =>
                                            setScopeActiveIdx(idx()),
                                          )
                                        }
                                        onClick={() =>
                                          selectScopeTarget(target)
                                        }
                                      >
                                        <span class="permission-scope-option-body">
                                          <span class="permission-scope-option-label">
                                            {info.label}
                                          </span>
                                          <small class="permission-scope-option-desc">
                                            {info.desc}
                                          </small>
                                        </span>
                                        <Show when={selected()}>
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
                        <span>Decline</span>
                        <kbd class="interview-kbd-hint" aria-hidden="true">
                          D
                        </kbd>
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
                        <span>Accept goal</span>
                        <kbd class="cta-kbd" aria-hidden="true">
                          ⏎
                        </kbd>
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
                              <Show when={o.description}>
                                {(d) => (
                                  <small
                                    class="option-meta option-description"
                                    data-option-description
                                  >
                                    <InlineMarkdown text={d()} />
                                  </small>
                                )}
                              </Show>
                              <Show when={o.justification}>
                                {(j) => (
                                  <small
                                    class="option-justification"
                                    data-option-justification
                                  >
                                    <InlineMarkdown text={j()} />
                                  </small>
                                )}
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
            </Show>
            <Show when={!list.length && p.request.kind !== "plan_handoff"}>
              <Show when={error()}>
                <div class="error" role="alert">
                  {error()}
                </div>
              </Show>
              <Show when={draftSaveFailure()}>
                {(failure) => (
                  <div
                    class="row stashed-draft-bar"
                    data-interview-draft-save-error
                    role="alert"
                  >
                    <span class="fill truncate">
                      Draft not saved: {failure().error}
                    </span>
                    <button
                      type="button"
                      data-retry-interview-draft-save
                      onClick={() => {
                        void retryDraftWrite(
                          "interview_drafts",
                          interviewDraftStoreKey(p.session, p.request.id),
                        );
                      }}
                    >
                      Retry save
                    </button>
                  </div>
                )}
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
            </Show>
          </div>
        </div>
        <Show when={list.length > 0}>
          <div
            class="interview-question-footer"
            data-interview-question-footer
          >
            <div class="interview-inner">
              <Show when={error()}>
                <div class="error" role="alert">
                  {error()}
                </div>
              </Show>
              <Show when={draftSaveFailure()}>
                {(failure) => (
                  <div
                    class="row stashed-draft-bar"
                    data-interview-draft-save-error
                    role="alert"
                  >
                    <span class="fill truncate">
                      Draft not saved: {failure().error}
                    </span>
                    <button
                      type="button"
                      data-retry-interview-draft-save
                      onClick={() => {
                        void retryDraftWrite(
                          "interview_drafts",
                          interviewDraftStoreKey(p.session, p.request.id),
                        );
                      }}
                    >
                      Retry save
                    </button>
                  </div>
                )}
              </Show>
              <div class="row interview-question-footer-row">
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
                  class="btn-ghost interview-cancel-btn"
                  disabled={pending()}
                  onClick={() => submit({ kind: "cancel" })}
                >
                  Cancel request
                </button>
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
                    {textFocused() ? advanceShortcut : "⏎"}
                  </kbd>
                </button>
              </div>
            </div>
          </div>
        </Show>
        <Show when={!list.length && p.request.kind === "plan_handoff"}>
          <div class="interview-plan-footer" data-interview-plan-footer>
            <div class="interview-inner">
              <textarea
                ref={feedbackTextarea}
                rows={2}
                aria-label="Feedback on the plan"
                placeholder="Feedback on the plan…"
                value={feedback()}
                onInput={(e) => edit(e.currentTarget.value)}
              />
              <Show when={error()}>
                <div class="error" role="alert">
                  {error()}
                </div>
              </Show>
              <Show when={draftSaveFailure()}>
                {(failure) => (
                  <div
                    class="row stashed-draft-bar"
                    data-interview-draft-save-error
                    role="alert"
                  >
                    <span class="fill truncate">
                      Draft not saved: {failure().error}
                    </span>
                    <button
                      type="button"
                      data-retry-interview-draft-save
                      onClick={() => {
                        void retryDraftWrite(
                          "interview_drafts",
                          interviewDraftStoreKey(p.session, p.request.id),
                        );
                      }}
                    >
                      Retry save
                    </button>
                  </div>
                )}
              </Show>
              <div class="row interview-actions interview-actions-wrap">
                <button
                  type="button"
                  class="btn-outline"
                  disabled={!feedback().trim() || pending()}
                  onClick={requestChanges}
                >
                  {data.action_labels?.refuse || "Request changes"}
                  <Show when={textFocused()}>
                    <kbd class="cta-kbd" aria-hidden="true">
                      {advanceShortcut}
                    </kbd>
                  </Show>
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
                        <span>{planLabel(decision)}</span>
                        <Show when={isPrimary && !textFocused()}>
                          <kbd class="cta-kbd" aria-hidden="true">
                            ⏎
                          </kbd>
                        </Show>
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
                  <span>{data.action_labels?.cancel || "Cancel handoff"}</span>
                  <kbd class="interview-kbd-hint" aria-hidden="true">
                    D
                  </kbd>
                </button>
              </div>
            </div>
          </div>
        </Show>
      </div>
    </Show>
  );
}
