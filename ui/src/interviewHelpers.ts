export const KEYBOARD_GRACE_MS = 280;

export function isFocusUnowned(
  active: Element | null,
  doc: { body: Element | null; documentElement: Element | null } | null =
    typeof document !== "undefined" ? document : null,
): boolean {
  if (!active) return true;
  if (doc && (active === doc.body || active === doc.documentElement)) {
    return true;
  }
  return false;
}

export function isFocusInEmptyComposer(active: Element | null): boolean {
  if (!active || typeof active.closest !== "function") return false;
  const composer = active.closest("[data-composer]");
  if (!composer) return false;
  if (
    typeof composer.getAttribute === "function" &&
    composer.getAttribute("data-composer-has-draft") === "true"
  ) {
    return false;
  }
  const wrap =
    typeof composer.closest === "function"
      ? composer.closest(".compose-wrap")
      : null;
  if (
    wrap &&
    ((typeof wrap.getAttribute === "function" &&
      wrap.getAttribute("data-composer-has-draft") === "true") ||
      (typeof wrap.querySelector === "function" &&
        wrap.querySelector(
          "[data-composer-image], [data-composer-image-pending]",
        )))
  ) {
    return false;
  }
  if (
    typeof composer.querySelector === "function" &&
    composer.querySelector(
      ".chip, [data-composer-code-block], [data-paste-chip]",
    )
  ) {
    return false;
  }
  const text = (composer.textContent ?? "").replace(/\u200b/g, "").trim();
  return text.length === 0;
}

export function shouldAutoFocusInterview(
  active: Element | null,
  opts?: {
    rootHidden?: boolean;
    hasBlockingOverlay?: boolean;
    doc?: { body: Element | null; documentElement: Element | null } | null;
  },
): boolean {
  if (opts?.rootHidden || opts?.hasBlockingOverlay) return false;
  return isFocusUnowned(active, opts?.doc) || isFocusInEmptyComposer(active);
}

export function isFocusInOverview(active: Element | null): boolean {
  if (!active || typeof active.closest !== "function") return false;
  return Boolean(
    active.closest(
      ".overview-popover, [data-overview-popover], [data-overview-trigger]",
    ),
  );
}

export function nextScopeOptionIndex(
  current: number,
  count: number,
  key: "ArrowDown" | "ArrowUp" | "Home" | "End",
): number {
  if (count <= 0) return -1;
  if (key === "Home") return 0;
  if (key === "End") return count - 1;
  const safeCurrent = current >= 0 && current < count ? current : 0;
  return key === "ArrowDown"
    ? (safeCurrent + 1) % count
    : (safeCurrent - 1 + count) % count;
}

const RAW_INTERNAL_KIND_TITLES = new Set([
  "permission",
  "confirmation",
  "capability",
  "goal_proposal",
  "goal proposal",
  "plan_handoff",
  "plan handoff",
  "clarification",
  "ask_user_question",
  "ask user question",
  "unknown",
]);

export function interviewPromptTitle(
  kind: string,
  opts?: {
    title?: unknown;
    command?: unknown;
    toolName?: unknown;
    interrogativeType?: unknown;
  },
): string {
  const rawTitle =
    typeof opts?.title === "string" ? opts.title.trim() : "";
  if (rawTitle && !RAW_INTERNAL_KIND_TITLES.has(rawTitle.toLowerCase())) {
    return rawTitle;
  }
  switch (kind) {
    case "permission": {
      const toolName =
        typeof opts?.toolName === "string" ? opts.toolName.trim() : "";
      const hasCommand =
        typeof opts?.command === "string"
          ? opts.command.trim().length > 0
          : Boolean(opts?.command);
      if (
        hasCommand ||
        /^(bash|sh|shell|shell_exec|exec|run_command|terminal|command)$/i.test(
          toolName,
        )
      ) {
        return "Allow this command?";
      }
      return "Allow this action?";
    }
    case "confirmation":
      return "Confirm action";
    case "capability":
      return "Grant capability?";
    case "goal_proposal":
      return "Accept proposed goal?";
    case "plan_handoff":
      return "Approve plan";
    case "clarification":
      return "Clarification needed";
    case "unknown": {
      const wireType =
        typeof opts?.interrogativeType === "string"
          ? opts.interrogativeType.trim()
          : "";
      return wireType
        ? `Unsupported request: ${wireType}`
        : "Unsupported request";
    }
    default: {
      const spaced = kind.replaceAll("_", " ").trim();
      return spaced
        ? spaced[0].toUpperCase() + spaced.slice(1)
        : "Action required";
    }
  }
}

export function interviewPlanLabel(
  decision: "implement_new_context" | "implement_current_context",
  actionLabels?: {
    implement_new_context?: unknown;
    implement_current_context?: unknown;
  },
): string {
  const raw = actionLabels?.[decision];
  const custom = typeof raw === "string" ? raw.trim() : "";
  if (custom) return custom;
  return decision === "implement_new_context"
    ? "Implement in new context"
    : "Implement in current context";
}
