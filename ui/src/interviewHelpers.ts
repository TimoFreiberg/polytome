export const KEYBOARD_GRACE_MS = 280;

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
]);

export function interviewPromptTitle(
  kind: string,
  opts?: {
    title?: string;
    command?: string;
    toolName?: string;
  },
): string {
  const rawTitle = opts?.title?.trim();
  if (rawTitle && !RAW_INTERNAL_KIND_TITLES.has(rawTitle.toLowerCase())) {
    return rawTitle;
  }
  switch (kind) {
    case "permission": {
      const toolName = opts?.toolName?.trim() || "";
      if (
        opts?.command ||
        /^(bash|sh|shell|exec|run_command|terminal|command)$/i.test(toolName)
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
    implement_new_context?: string;
    implement_current_context?: string;
  },
): string {
  const custom = actionLabels?.[decision]?.trim();
  if (custom) return custom;
  return decision === "implement_new_context"
    ? "Implement in new context"
    : "Implement in current context";
}
