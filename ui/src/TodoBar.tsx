import { For, Show, createMemo, createSignal } from "solid-js";
import {
  AlertCircle,
  AlertTriangle,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Circle,
  LoaderCircle,
  PauseCircle,
  XCircle,
} from "lucide-solid";
import type { TodoEntry } from "./bridge-contract";

export type NormalizedTodoStatus =
  | "completed"
  | "in_progress"
  | "pending"
  | "blocked"
  | "failed"
  | "cancelled"
  | "unknown";

export function normalizeTodoStatus(raw: string): NormalizedTodoStatus {
  const s = (raw || "").toLowerCase().trim();
  if (s === "done" || s === "completed" || s === "complete") return "completed";
  if (s === "in_progress" || s === "in-progress" || s === "running" || s === "active") return "in_progress";
  if (s === "pending" || s === "todo" || s === "queued" || s === "open") return "pending";
  if (s === "blocked") return "blocked";
  if (s === "failed") return "failed";
  if (s === "cancelled" || s === "canceled") return "cancelled";
  return "unknown";
}

const STATUS_LABELS: Record<NormalizedTodoStatus, string> = {
  completed: "Completed",
  in_progress: "In progress",
  pending: "Pending",
  blocked: "Blocked",
  failed: "Failed",
  cancelled: "Cancelled",
  unknown: "Unknown status",
};

function TodoProgressRing(p: { pct: number; complete: boolean }) {
  const r = 5.5;
  const circ = 2 * Math.PI * r;
  const dash = () => (Math.min(100, Math.max(0, p.pct)) / 100) * circ;
  return (
    <svg
      class="todo-progress-ring"
      classList={{ "is-complete": p.complete }}
      viewBox="0 0 16 16"
      width="14"
      height="14"
      aria-hidden="true"
      data-todo-progress-ring
    >
      <circle
        cx="8"
        cy="8"
        r={r}
        fill="none"
        stroke="currentColor"
        stroke-opacity="0.24"
        stroke-width="2"
      />
      <circle
        class="todo-progress-ring-fill"
        cx="8"
        cy="8"
        r={r}
        fill="none"
        stroke="currentColor"
        stroke-width="2"
        stroke-linecap="round"
        stroke-dasharray={`${dash()} ${circ}`}
        transform="rotate(-90 8 8)"
      />
    </svg>
  );
}

export function TodoBar(p: { todos: TodoEntry[]; turnInFlight?: boolean }) {
  const [expanded, setExpanded] = createSignal(false);
  const items = createMemo(() =>
    (p.todos ?? []).map((entry) => ({
      id: entry.id,
      title: (entry.title || entry.id || "").trim(),
      status: normalizeTodoStatus(entry.status),
      rawStatus: (entry.status ?? "").trim() || "(empty)",
    })),
  );
  const completedCount = createMemo(() => items().filter((t) => t.status === "completed").length);
  const totalCount = () => items().length;
  const activeStep = createMemo(() => items().find((t) => t.status === "in_progress"));
  const progressPct = createMemo(() => (totalCount() ? Math.round((completedCount() / totalCount()) * 100) : 0));

  return (
    <Show when={totalCount() > 0}>
      <div class="todo-bar" data-todo-bar data-todo-expanded={expanded() ? "true" : "false"}>
        <button
          type="button"
          class="todo-bar-toggle"
          data-todo-bar-toggle
          aria-expanded={expanded()}
          onClick={() => setExpanded((prev) => !prev)}
        >
          <TodoProgressRing
            pct={progressPct()}
            complete={completedCount() === totalCount()}
          />
          <span class="todo-bar-count mono" data-todo-bar-count>
            {completedCount()}/{totalCount()} steps
          </span>
          <Show when={!expanded() && activeStep()}>
            {(step) => (
              <span
                class="todo-bar-active truncate"
                classList={{ "is-shimmer": !!p.turnInFlight }}
                data-todo-bar-active
              >
                {step().title}
              </span>
            )}
          </Show>
          <span class="fill" />
          <Show when={expanded()} fallback={<ChevronRight class="todo-bar-chevron" />}>
            <ChevronDown class="todo-bar-chevron" />
          </Show>
        </button>
        <Show when={expanded()}>
          <ul class="todo-bar-list" data-todo-bar-list>
            <For each={items()}>
              {(item) => (
                <li class={`todo-bar-item is-${item.status}`} data-todo-item={item.id} data-todo-status={item.status}>
                  <span
                    class={`todo-item-icon todo-status-${item.status}`}
                    title={
                      item.status === "unknown"
                        ? `Unknown status: ${item.rawStatus}`
                        : STATUS_LABELS[item.status]
                    }
                    aria-label={
                      item.status === "unknown"
                        ? `Unknown status: ${item.rawStatus}`
                        : STATUS_LABELS[item.status]
                    }
                  >
                    <Show when={item.status === "completed"}><CheckCircle2 /></Show>
                    <Show when={item.status === "in_progress"}>
                      <LoaderCircle class={p.turnInFlight ? "spin" : undefined} />
                    </Show>
                    <Show when={item.status === "pending"}><Circle /></Show>
                    <Show when={item.status === "blocked"}><PauseCircle /></Show>
                    <Show when={item.status === "failed"}><AlertCircle /></Show>
                    <Show when={item.status === "cancelled"}><XCircle /></Show>
                    <Show when={item.status === "unknown"}><AlertTriangle /></Show>
                  </span>
                  <span class="todo-item-title">{item.title}</span>
                  <Show when={item.status === "unknown"}>
                    <span
                      class="todo-status-unknown-badge mono"
                      data-todo-unknown-status={item.rawStatus}
                    >
                      {item.rawStatus}
                    </span>
                  </Show>
                </li>
              )}
            </For>
          </ul>
        </Show>
      </div>
    </Show>
  );
}
