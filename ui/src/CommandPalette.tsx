import {
  batch,
  createEffect,
  createMemo,
  createSignal,
  For,
  onCleanup,
  onMount,
  Show,
  untrack,
} from "solid-js";
import { Search, X } from "lucide-solid";
import type { HistoricalSessionEntry } from "./bridge-contract";
import {
  executeCommand,
  listCommands,
  pretty,
  type CommandContext,
} from "./keys";
import type { Session } from "./model";

export type PaletteSectionId = "sessions" | "actions" | "files" | "text";

export interface PaletteBadge {
  readonly label: string;
  readonly tone?: "neutral" | "gold" | "warn" | "err" | "active";
}

export interface PaletteExtraAction {
  readonly id: string;
  readonly title: string;
  readonly category: string;
  readonly keywords?: string;
  readonly shortcut?: string;
  readonly onSelect: () => void;
}

export interface PaletteItem {
  readonly id: string;
  readonly section: PaletteSectionId;
  readonly title: string;
  readonly subtitle?: string;
  readonly badges?: readonly PaletteBadge[];
  readonly shortcut?: string;
  readonly score: number;
  readonly commandId?: string;
  readonly sessionId?: string;
  readonly onSelect: () => void;
}

export interface PaletteSection {
  readonly id: PaletteSectionId;
  readonly title: string;
  readonly items: readonly PaletteItem[];
}

export interface CommandPaletteProps {
  readonly sessions: readonly Session[];
  readonly currentSessionId?: string;
  readonly hasSession: boolean;
  readonly extraActions?: readonly PaletteExtraAction[];
  readonly fetchHistory?: (query: string) => Promise<HistoricalSessionEntry[]>;
  readonly onSelectSession: (sessionId: string) => void;
  readonly onResumeHistory?: (entry: HistoricalSessionEntry) => void;
  readonly onClose: (restoreFocus: boolean) => void;
}

interface SearchField {
  readonly text: string;
  readonly weight?: number;
}

const WORD_BOUNDARY = /[\s/._:-]/;

function scoreTokenInString(token: string, rawTarget: string): number | null {
  const target = rawTarget.toLowerCase();
  if (!target) return null;
  if (target === token) return 1000;
  if (target.startsWith(token)) {
    return 820 - Math.min(80, target.length - token.length);
  }

  const subIdx = target.indexOf(token);
  if (subIdx >= 0) {
    const atBoundary = subIdx === 0 || WORD_BOUNDARY.test(target[subIdx - 1]!);
    return (atBoundary ? 680 : 520) - Math.min(120, subIdx * 2);
  }

  // Ordered subsequence match with bonuses for consecutive chars and word starts.
  let pos = 0;
  let score = 200;
  let prevIdx = -2;
  for (let i = 0; i < token.length; i += 1) {
    const ch = token[i]!;
    const idx = target.indexOf(ch, pos);
    if (idx < 0) return null;
    if (idx === prevIdx + 1) {
      score += 28;
    } else if (idx === 0 || WORD_BOUNDARY.test(target[idx - 1]!)) {
      score += 22;
    } else {
      score -= Math.min(12, idx - pos);
    }
    if (i === 0) score -= Math.min(40, idx);
    prevIdx = idx;
    pos = idx + 1;
  }
  return Math.max(10, score);
}

/**
 * Fast fuzzy scorer for palette items.
 * Returns null when any whitespace-separated token fails to match,
 * or a positive rank where exact/prefix matches outscore fuzzy subsequences.
 */
export function fuzzyScore(
  query: string,
  fields: readonly SearchField[],
): number | null {
  const trimmed = query.trim().toLowerCase();
  if (!trimmed) return 0;

  const tokens = trimmed.split(/\s+/).filter(Boolean);

  let total = 0;
  for (const token of tokens) {
    let best = -1;
    for (const field of fields) {
      if (!field.text) continue;
      const raw = scoreTokenInString(token, field.text);
      if (raw !== null) {
        const weighted = Math.round(raw * (field.weight ?? 1));
        if (weighted > best) best = weighted;
      }
    }
    if (best < 0) return null;
    total += best;
  }
  return total;
}

function sessionBadges(
  session: Session,
  currentSessionId: string | undefined,
): PaletteBadge[] {
  const badges: PaletteBadge[] = [];
  if (session.id === currentSessionId) {
    badges.push({ label: "Current", tone: "active" });
  }
  if (session.error) {
    badges.push({ label: "Failed", tone: "err" });
  } else if (session.waiting) {
    badges.push({ label: "Waiting", tone: "gold" });
  } else if (session.running || session.busy) {
    badges.push({ label: "Running", tone: "neutral" });
  } else if (session.unread) {
    badges.push({ label: "Unread", tone: "gold" });
  } else if (session.isDraft) {
    badges.push({ label: "Draft", tone: "neutral" });
  }
  const hostId = session.hostId || (session.id.includes(":") ? session.id.split(":")[0] : "local");
  if (hostId !== "local" && session.host) {
    badges.push({ label: session.host, tone: "warn" });
  }
  return badges;
}

export function CommandPalette(props: CommandPaletteProps) {
  const [query, setQuery] = createSignal("");
  const [activeItemId, setActiveItemId] = createSignal<string | null>(null);
  const [historyRows, setHistoryRows] = createSignal<HistoricalSessionEntry[]>(
    [],
  );
  const [historyError, setHistoryError] = createSignal<string | null>(null);

  let dialogEl: HTMLDivElement | undefined;
  let inputEl: HTMLInputElement | undefined;
  let listEl: HTMLDivElement | undefined;
  let historySeq = 0;
  let historyTimer: number | undefined;
  let scrollRaf: number | undefined;
  let lastPointerX: number | null = null;
  let lastPointerY: number | null = null;
  let keyboardNavigating = false;

  const fetchHistoryFor = (q: string) => {
    const fetcher = props.fetchHistory;
    if (!fetcher) return;
    const seq = ++historySeq;
    setHistoryError(null);
    void fetcher(q)
      .then((rows) => {
        if (seq !== historySeq) return;
        setHistoryRows(rows);
        setHistoryError(null);
      })
      .catch((err: unknown) => {
        if (seq !== historySeq) return;
        setHistoryRows([]);
        const message =
          err instanceof Error
            ? err.message
            : typeof err === "string"
              ? err
              : String(err);
        setHistoryError(message || "Unknown error");
      });
  };

  const handlePointerMove = (e: MouseEvent) => {
    const samePos = lastPointerX === e.clientX && lastPointerY === e.clientY;
    if (samePos) return;
    const hadPrevious = lastPointerX !== null && lastPointerY !== null;
    lastPointerX = e.clientX;
    lastPointerY = e.clientY;
    if (keyboardNavigating && !hadPrevious) {
      return;
    }
    keyboardNavigating = false;
    const target = e.target as Element | null;
    const optionEl = target?.closest?.<HTMLElement>("[data-palette-item]");
    if (!optionEl || !dialogEl?.contains(optionEl)) return;
    const itemId = optionEl.getAttribute("data-palette-item");
    if (!itemId) return;
    setActiveItemId(itemId);
    if (document.activeElement?.closest('[role="option"]')) {
      inputEl?.focus();
    }
  };

  onMount(() => {
    lastPointerX = null;
    lastPointerY = null;
    keyboardNavigating = false;
    window.addEventListener("mousemove", handlePointerMove, { passive: true });
    inputEl?.focus();
    fetchHistoryFor("");
  });

  onCleanup(() => {
    window.removeEventListener("mousemove", handlePointerMove);
    if (historyTimer !== undefined) window.clearTimeout(historyTimer);
    if (scrollRaf !== undefined) window.cancelAnimationFrame(scrollRaf);
    historySeq += 1;
  });

  const handleInput = (value: string) => {
    batch(() => {
      setActiveItemId(null);
      setQuery(value);
    });
    if (props.fetchHistory) {
      setHistoryError(null);
      if (historyTimer !== undefined) window.clearTimeout(historyTimer);
      historyTimer = window.setTimeout(() => fetchHistoryFor(value), 90);
    }
  };

  const sections = createMemo<readonly PaletteSection[]>(() => {
    const q = query();
    const out: PaletteSection[] = [];

    // 1. Sessions (live + historical)
    const liveOrdered = [...props.sessions].sort(
      (a, b) =>
        Number(!!b.waiting) - Number(!!a.waiting) ||
        (a.warmUntil || Infinity) - (b.warmUntil || Infinity),
    );
    const liveIds = new Set(liveOrdered.map((s) => s.id));

    const sessionItems: PaletteItem[] = [];
    for (const s of liveOrdered) {
      const score = fuzzyScore(q, [
        { text: s.title, weight: 1.0 },
        { text: s.project, weight: 0.85 },
        { text: s.host, weight: 0.65 },
        { text: s.sessionId ?? s.id, weight: 0.6 },
      ]);
      if (score === null) continue;
      sessionItems.push({
        id: `session:${s.id}`,
        section: "sessions",
        title: s.title,
        subtitle: s.project,
        badges: sessionBadges(s, props.currentSessionId),
        score,
        sessionId: s.id,
        onSelect: () => {
          props.onSelectSession(s.id);
        },
      });
    }

    if (props.onResumeHistory) {
      const historical = historyRows().filter(
        (entry) =>
          !entry.is_live && !liveIds.has(`${entry.host_id}:${entry.session_id}`),
      );
      const maxHistory = q.trim() ? 12 : 6;
      let added = 0;
      for (const entry of historical) {
        if (added >= maxHistory) break;
        const score = fuzzyScore(q, [
          { text: entry.title, weight: 0.95 },
          { text: entry.project_name, weight: 0.8 },
          { text: entry.session_id, weight: 0.55 },
        ]);
        if (score === null) continue;
        added += 1;
        sessionItems.push({
          id: `history:${entry.host_id}:${entry.session_id}`,
          section: "sessions",
          title: entry.title,
          subtitle: entry.project_name,
          badges: [{ label: "Stopped", tone: "neutral" }],
          score,
          sessionId: `${entry.host_id}:${entry.session_id}`,
          onSelect: () => {
            props.onResumeHistory?.(entry);
          },
        });
      }
    }

    if (q.trim()) {
      sessionItems.sort((a, b) => b.score - a.score);
    }
    if (sessionItems.length > 0) {
      out.push({ id: "sessions", title: "Sessions", items: sessionItems });
    }

    // 2. Actions (fed directly from A2 command registry + optional shell extras)
    const execCtx: CommandContext = {
      hasSession: props.hasSession,
      inEditable: false,
      modalOpen: false,
    };
    const actionItems: PaletteItem[] = [];
    for (const cmd of listCommands(execCtx)) {
      if (cmd.id === "search") continue;
      if (!cmd.handler) continue;
      const shortcut = cmd.keys[0] ? pretty(cmd.keys[0]) : undefined;
      const score = fuzzyScore(q, [
        { text: cmd.title, weight: 1.0 },
        { text: cmd.category, weight: 0.7 },
        { text: cmd.id, weight: 0.65 },
      ]);
      if (score === null) continue;
      actionItems.push({
        id: `action:${cmd.id}`,
        section: "actions",
        title: cmd.title,
        subtitle: cmd.category,
        shortcut,
        score,
        commandId: cmd.id,
        onSelect: () => {
          props.onClose(false);
          executeCommand(cmd.id, execCtx);
        },
      });
    }

    for (const extra of props.extraActions ?? []) {
      const score = fuzzyScore(q, [
        { text: extra.title, weight: 1.0 },
        { text: extra.keywords ?? "", weight: 0.9 },
        { text: extra.category, weight: 0.7 },
        { text: extra.id, weight: 0.65 },
      ]);
      if (score === null) continue;
      actionItems.push({
        id: `action:${extra.id}`,
        section: "actions",
        title: extra.title,
        subtitle: extra.category,
        shortcut: extra.shortcut,
        score,
        commandId: extra.id,
        onSelect: () => {
          props.onClose(false);
          extra.onSelect();
        },
      });
    }

    if (q.trim()) {
      actionItems.sort((a, b) => b.score - a.score);
    }
    if (actionItems.length > 0) {
      out.push({ id: "actions", title: "Actions", items: actionItems });
    }

    return out;
  });

  const flatItems = createMemo<readonly PaletteItem[]>(() =>
    sections().flatMap((section) => section.items),
  );

  const indexById = createMemo(() => {
    const map = new Map<string, number>();
    flatItems().forEach((item, idx) => map.set(item.id, idx));
    return map;
  });

  const activeIndex = createMemo(() => {
    const items = flatItems();
    if (items.length === 0) return -1;
    const id = activeItemId();
    if (id !== null) {
      const idx = indexById().get(id);
      if (idx !== undefined) return idx;
    }
    return 0;
  });

  const scrollActiveIntoView = (idx: number) => {
    if (!listEl) return;
    if (idx === 0) {
      listEl.scrollTop = 0;
    }
    const item = flatItems()[idx];
    if (!item) return;
    const el = listEl.querySelector<HTMLElement>(
      `[data-palette-item="${CSS.escape(item.id)}"]`,
    );
    el?.scrollIntoView({ block: "nearest" });
  };

  const scheduleScrollActiveIntoView = (idx: number) => {
    if (scrollRaf !== undefined) window.cancelAnimationFrame(scrollRaf);
    scrollRaf = window.requestAnimationFrame(() => {
      scrollRaf = undefined;
      scrollActiveIntoView(idx);
    });
  };

  createEffect(() => {
    query();
    const items = flatItems();
    const idx = untrack(activeIndex);
    if (items.length === 0 || idx < 0) {
      if (listEl) listEl.scrollTop = 0;
      return;
    }
    scheduleScrollActiveIntoView(Math.min(idx, items.length - 1));
  });

  const moveSelection = (delta: number) => {
    keyboardNavigating = true;
    inputEl?.focus();
    const items = flatItems();
    const total = items.length;
    if (total === 0) return;
    const current = activeIndex();
    const next = ((current < 0 ? 0 : current) + delta + total) % total;
    const nextItem = items[next];
    if (!nextItem) return;
    setActiveItemId(nextItem.id);
    scrollActiveIntoView(next);
  };

  const activeItem = () => {
    const idx = activeIndex();
    return idx >= 0 ? flatItems()[idx] : undefined;
  };

  const getTabbables = (): HTMLElement[] => {
    if (!dialogEl) return [];
    return Array.from(
      dialogEl.querySelectorAll<HTMLElement>(
        'input:not([disabled]), button:not([disabled]), [tabindex]:not([tabindex="-1"])',
      ),
    ).filter((el) => el.tabIndex >= 0 && !el.hasAttribute("disabled"));
  };

  const handleKeyDown = (e: KeyboardEvent) => {
    if (e.isComposing) return;
    if (e.key === "Tab" && !e.metaKey && !e.ctrlKey && !e.altKey) {
      e.preventDefault();
      e.stopPropagation();
      const tabbables = getTabbables();
      if (tabbables.length === 0) return;
      const active = document.activeElement as HTMLElement | null;
      const currentIdx = active ? tabbables.indexOf(active) : -1;
      const nextIdx =
        currentIdx < 0
          ? e.shiftKey
            ? tabbables.length - 1
            : 0
          : (currentIdx + (e.shiftKey ? -1 : 1) + tabbables.length) %
            tabbables.length;
      tabbables[nextIdx]?.focus();
      return;
    }
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      props.onClose(true);
      return;
    }
    if (
      e.key === "ArrowDown" ||
      (e.ctrlKey && !e.metaKey && !e.altKey && !e.shiftKey && e.key === "n")
    ) {
      e.preventDefault();
      e.stopPropagation();
      moveSelection(1);
      return;
    }
    if (
      e.key === "ArrowUp" ||
      (e.ctrlKey && !e.metaKey && !e.altKey && !e.shiftKey && e.key === "p")
    ) {
      e.preventDefault();
      e.stopPropagation();
      moveSelection(-1);
      return;
    }
    if (e.key === "Enter" && !e.metaKey && !e.ctrlKey && !e.altKey) {
      const targetEl = e.target as HTMLElement | null;
      const isInputOrOption =
        e.target === inputEl || Boolean(targetEl?.closest?.('[role="option"]'));
      if (!isInputOrOption) return;
      const target = activeItem();
      if (!target) return;
      e.preventDefault();
      e.stopPropagation();
      target.onSelect();
    }
  };

  return (
    <div
      class="overlay palette-overlay"
      onClick={() => props.onClose(true)}
    >
      <div
        ref={dialogEl}
        class="modal palette"
        role="dialog"
        aria-label="Search sessions"
        data-command-palette
        onMouseDown={(e) => {
          const target = e.target as HTMLElement | null;
          if (
            target === inputEl ||
            target?.closest('[data-palette-close], button[aria-label="Close"]')
          ) {
            return;
          }
          e.preventDefault();
          inputEl?.focus();
        }}
        onClick={(e) => e.stopPropagation()}
        onKeyDown={handleKeyDown}
      >
        <div class="palette-head">
          <span class="sr-only">Search sessions</span>
          <Search class="palette-search-icon" aria-hidden="true" />
          <input
            ref={inputEl}
            class="palette-input"
            data-modal-primary
            data-palette-input
            type="text"
            aria-label="Search"
            placeholder="Search sessions & actions…"
            value={query()}
            onInput={(e) => handleInput(e.currentTarget.value)}
          />
          <button
            type="button"
            class="palette-close"
            title="Close"
            aria-label="Close"
            onClick={() => props.onClose(true)}
          >
            <X />
          </button>
        </div>

        <Show when={historyError()}>
          {(err) => (
            <div
              class="palette-history-error"
              role="status"
              data-palette-history-error
            >
              History unavailable: {err()}
            </div>
          )}
        </Show>

        <div
          ref={listEl}
          id="palette-listbox"
          class="palette-body"
          role="listbox"
          aria-label="Command palette results"
        >
          <Show
            when={sections().length > 0}
            fallback={
              <p class="palette-empty muted">No matching sessions or actions</p>
            }
          >
            <For each={sections()}>
              {(section) => (
                <div
                  class="palette-section"
                  data-palette-section={section.id}
                >
                  <div class="palette-section-head" role="presentation">
                    {section.title}
                  </div>
                  <For each={section.items}>
                    {(item) => {
                      const idx = () => indexById().get(item.id) ?? -1;
                      const selected = () => idx() >= 0 && idx() === activeIndex();
                      return (
                        <button
                          type="button"
                          tabIndex={-1}
                          id={`palette-opt-${item.id}`}
                          class="result palette-item"
                          role="option"
                          aria-selected={selected()}
                          data-kbd-focus={selected() ? "true" : undefined}
                          data-palette-item={item.id}
                          data-palette-kind={item.section}
                          data-command-id={item.commandId}
                          data-session-id={item.sessionId}
                          classList={{ chosen: selected() }}
                          onFocus={() => {
                            setActiveItemId(item.id);
                          }}
                          onClick={() => item.onSelect()}
                        >
                          <span class="palette-item-main">
                            <span class="palette-item-title truncate">
                              {item.title}
                            </span>
                            <Show when={item.subtitle}>
                              <span class="palette-item-sub truncate">
                                {item.subtitle}
                              </span>
                            </Show>
                          </span>
                          <span class="palette-item-meta">
                            <For each={item.badges ?? []}>
                              {(badge) => (
                                <span
                                  class="palette-badge"
                                  data-tone={badge.tone ?? "neutral"}
                                >
                                  {badge.label}
                                </span>
                              )}
                            </For>
                            <Show when={item.shortcut}>
                              <kbd class="palette-kbd">{item.shortcut}</kbd>
                            </Show>
                          </span>
                        </button>
                      );
                    }}
                  </For>
                </div>
              )}
            </For>
          </Show>
        </div>

        <div class="palette-foot">
          <span>
            <kbd>↑</kbd>
            <kbd>↓</kbd> navigate
          </span>
          <span>
            <kbd>↵</kbd> run
          </span>
          <span>
            <kbd>⎋</kbd> close
          </span>
        </div>
      </div>
    </div>
  );
}
