import {
  createEffect,
  createMemo,
  createSignal,
  createUniqueId,
  For,
  type JSX,
  onCleanup,
  onMount,
  Show,
} from "solid-js";
import { Portal } from "solid-js/web";
import { Check, ChevronDown, X, Zap } from "lucide-solid";
import type {
  BridgeRequest,
  CatalogModelEntry,
  ContextUsageGauge,
  SessionViewSnapshot,
  WarmCacheStatus,
} from "./bridge-contract";
import { binding, isImeEvent, pretty } from "./keys";
import { hasOpenModal, MODAL_OPENED_EVENT } from "./Modal";
import { createPointerHoverGuard } from "./pointerHover";
import { shortcutTitle } from "./Tooltip";
import { formatError } from "./formatError";

export type SessionPopupKind =
  | ""
  | "facet"
  | "model"
  | "permissions"
  | "goal"
  | "context";

const FACET_CONTEXT_WARNING =
  "Sending a prompt after changing the facet resets conversation context.";

const PERMISSION_MODES = [
  { id: "standard", label: "Standard", desc: "Prompt for each permission" },
  { id: "bypass", label: "Bypass", desc: "Auto-approve all permissions" },
  {
    id: "bypass_plus",
    label: "Bypass+",
    desc: "Auto-approve except deny rules",
  },
  {
    id: "autonomous",
    label: "Autonomous",
    desc: "Classifier-driven auto-approval",
  },
] as const;

function permissionLabel(mode: string): string {
  if (!mode || mode === "unknown") return "Unknown";
  return PERMISSION_MODES.find((m) => m.id === mode)?.label ?? mode;
}

function shortEffortLabel(level: string): string {
  const lower = level.toLowerCase();
  switch (lower) {
    case "none":
    case "off":
      return "Off";
    case "minimal":
    case "min":
      return "Min";
    case "low":
      return "Low";
    case "medium":
    case "med":
      return "Med";
    case "high":
      return "High";
    case "max":
      return "Max";
    case "xhigh":
      return "XHigh";
    default:
      return level.charAt(0).toUpperCase() + level.slice(1);
  }
}

function modelDefaultEffort(m: CatalogModelEntry): string | null {
  const efforts = m.reasoning_efforts ?? [];
  if (!efforts.length) return null;
  if (m.default_reasoning && efforts.includes(m.default_reasoning)) {
    return m.default_reasoning;
  }
  return null;
}

function EffortSignalBars(p: { filled: number; total: number }) {
  const bars = () => Math.min(4, Math.max(2, p.total));
  return (
    <svg
      class="effort-signal-bars"
      viewBox="0 0 14 11"
      width="14"
      height="11"
      aria-hidden="true"
    >
      <For each={Array.from({ length: bars() }, (_, i) => i)}>
        {(i) => {
          const h = 3 + Math.round(((i + 1) / bars()) * 7);
          const x = i * 3.5;
          const active = i < p.filled;
          return (
            <rect
              x={x}
              y={11 - h}
              width="2.2"
              height={h}
              rx="0.8"
              fill="currentColor"
              opacity={active ? "0.85" : "0.24"}
            />
          );
        }}
      </For>
    </svg>
  );
}

function fmtTokens(n: number): string {
  return Math.max(0, Math.round(n)).toLocaleString("en-US");
}

function computeUsageMetrics(u?: ContextUsageGauge | null) {
  if (!u) return null;
  const budget = u.effective_limit_tokens || u.limit_tokens || 0;
  const overhead =
    typeof u.fixed_overhead_tokens === "number"
      ? u.fixed_overhead_tokens
      : null;
  const totalUsed =
    overhead !== null && !u.usage_includes_fixed_overhead
      ? u.used_tokens + overhead
      : u.used_tokens;
  const pctUsed =
    budget > 0 ? Math.min(100, Math.round((100 * totalUsed) / budget)) : 0;
  const pctLeft = Math.max(0, 100 - pctUsed);
  const clampedOverhead =
    overhead !== null ? Math.min(overhead, totalUsed) : null;
  const conversation =
    clampedOverhead !== null ? Math.max(0, totalUsed - clampedOverhead) : null;
  const reserve =
    u.effective_limit_tokens && u.effective_limit_tokens < u.limit_tokens
      ? u.limit_tokens - u.effective_limit_tokens
      : null;
  return {
    budget,
    totalUsed,
    pctUsed,
    pctLeft,
    overhead: clampedOverhead,
    conversation,
    reserve,
    physicalLimit: u.limit_tokens,
    source: u.source,
  };
}

function ContextRingSvg(p: { pctUsed: number }) {
  const r = 5.5;
  const circ = 2 * Math.PI * r;
  const dash = () => (Math.min(100, Math.max(0, p.pctUsed)) / 100) * circ;
  return (
    <svg
      class="ctx-ring"
      viewBox="0 0 16 16"
      width="14"
      height="14"
      aria-hidden="true"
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

export function SessionFooter(p: {
  view: SessionViewSnapshot;
  call: (req: BridgeRequest) => Promise<unknown>;
  warmCache?: () => WarmCacheStatus | undefined;
  embedded?: boolean;
  leading?: JSX.Element;
  trailing?: JSX.Element;
}) {
  const key = () => p.view.session_key;
  const popupId = createUniqueId();
  const isDraft = () => key().startsWith("new:");
  const h = () => p.view.header;
  const c = () => p.view.catalog;
  const [cacheNow, setCacheNow] = createSignal(Date.now());
  createEffect(() => {
    const wc = p.warmCache?.();
    if (wc?.state !== "warm") return;
    setCacheNow(Date.now());
    const t = window.setInterval(() => setCacheNow(Date.now()), 1000);
    onCleanup(() => clearInterval(t));
  });
  const cacheInfo = createMemo(() => {
    if (isDraft()) return null;
    const wc = p.warmCache?.();
    if (!wc) return null;
    if (wc.state === "warm") {
      const left = Math.ceil((wc.expires_at_ms - cacheNow()) / 1000);
      if (left > 0) {
        const label =
          left > 599
            ? `${Math.ceil(left / 60)}m`
            : `${Math.floor(left / 60)}:${String(left % 60).padStart(2, "0")}`;
        let exact = "";
        try {
          exact = new Date(wc.expires_at_ms).toLocaleString(undefined, {
            dateStyle: "medium",
            timeStyle: "medium",
          });
        } catch {
          exact = new Date(wc.expires_at_ms).toISOString();
        }
        return {
          state: "warm" as const,
          label,
          title: `Prompt cache warm · expires ${exact}${wc.model ? ` (${wc.model})` : ""}`,
        };
      }
      return {
        state: "cold" as const,
        label: "Cold",
        title: "Prompt cache expired (cold)",
      };
    }
    if (!wc.pause_reason) return null;
    return {
      state: "cold" as const,
      label: "Cold",
      title: `Prompt cache cold (${wc.pause_reason})`,
    };
  });

  let rootEl!: HTMLDivElement,
    goalArea: HTMLTextAreaElement | undefined,
    modelFilterEl: HTMLInputElement | undefined,
    modelPopEl: HTMLDivElement | undefined,
    compactInputEl: HTMLInputElement | undefined;

  const [popup, setPopup] = createSignal<SessionPopupKind>("");
  const [popupSeq, setPopupSeq] = createSignal(0);
  const [busy, setBusy] = createSignal<string | null>(null);
  const [busySeq, setBusySeq] = createSignal<number | null>(null);
  const [err, setErr] = createSignal<string | null>(null);
  const [modelQuery, setModelQuery] = createSignal("");
  const [activeModelIdx, setActiveModelIdx] = createSignal(0);
  const [activeEffortIdx, setActiveEffortIdx] = createSignal<number | null>(
    null,
  );
  const [hoveredFacet, setHoveredFacet] = createSignal<{
    name: string;
    description: string;
    top: number;
    left: number;
  } | null>(null);
  const [facetHelpOpen, setFacetHelpOpen] = createSignal(false);
  const modelHover = createPointerHoverGuard();
  const [kbdIdx, setKbdIdx] = createSignal(0);
  const [goalDraft, setGoalDraft] = createSignal("");
  let instructionRevision = 0;
  const [instr, setInstr] = createSignal("");
  const [armedCompact, setArmedCompact] = createSignal(false);
  const [armedClear, setArmedClear] = createSignal(false);

  let compactTimer: number | undefined,
    clearTimer: number | undefined,
    popupInstanceSeq = 0;
  let widePopEl: HTMLDivElement | undefined;
  const [widePopPos, setWidePopPos] = createSignal<{
    left: number;
    bottom: number;
    maxHeight: number;
  }>({ left: 8, bottom: 56, maxHeight: 440 });

  function isWidePopup(kind: SessionPopupKind): boolean {
    return kind === "model" || kind === "goal";
  }

  function getActivePopEl(): HTMLElement | null {
    if (isWidePopup(popup()) && widePopEl?.isConnected) return widePopEl;
    return rootEl?.querySelector<HTMLElement>(".foot-pop") ?? null;
  }

  function updateWidePopPos(kind = popup()) {
    if (!isWidePopup(kind) || !rootEl) return;
    const anchor = rootEl.getBoundingClientRect();
    const pad = 8;
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const measuredW = widePopEl?.isConnected
      ? widePopEl.getBoundingClientRect().width
      : 0;
    const width =
      measuredW > 0 ? measuredW : Math.min(440, Math.max(220, vw - pad * 2));
    const rawLeft = anchor.left;
    const left = Math.round(
      Math.max(pad, Math.min(rawLeft, vw - width - pad)),
    );
    const bottom = Math.round(Math.max(pad, vh - anchor.top + 6));
    const maxHeight = Math.round(
      Math.max(160, Math.min(440, anchor.top - 14, Math.floor(vh * 0.68))),
    );
    setWidePopPos({ left, bottom, maxHeight });
  }

  createEffect(() => {
    const kind = popup();
    if (!isWidePopup(kind)) {
      widePopEl = undefined;
      return;
    }
    updateWidePopPos(kind);
    const rafId = requestAnimationFrame(() => updateWidePopPos(kind));
    const onReflow = () => updateWidePopPos(kind);
    window.addEventListener("resize", onReflow);
    window.addEventListener("scroll", onReflow, true);
    onCleanup(() => {
      cancelAnimationFrame(rafId);
      window.removeEventListener("resize", onReflow);
      window.removeEventListener("scroll", onReflow, true);
    });
  });

  function widePopMount(): Element {
    return (
      rootEl?.closest(".shell") ??
      document.querySelector(".shell") ??
      document.body
    );
  }

  function focusComposer() {
    requestAnimationFrame(() => {
      if (popup()) return;
      document.querySelector<HTMLElement>("[data-composer]")?.focus();
    });
  }

  function getPopupControls(container: HTMLElement, selector?: string) {
    const query =
      selector ??
      "button:not([disabled]), input:not([disabled]), textarea:not([disabled]), summary";
    return Array.from(container.querySelectorAll<HTMLElement>(query)).filter(
      (el) => el.offsetParent !== null,
    );
  }

  function applyKbdHighlight(
    container: HTMLElement,
    items: HTMLElement[],
    index: number,
  ) {
    container
      .querySelectorAll("[data-kbd-focus]")
      .forEach((n) => n.removeAttribute("data-kbd-focus"));
    const target = items[index];
    if (!target) return;
    target.setAttribute("data-kbd-focus", "true");
    target.scrollIntoView({ block: "nearest" });
    if (
      document.activeElement instanceof HTMLElement &&
      document.activeElement !== target &&
      document.activeElement !== document.body
    ) {
      document.activeElement.blur();
    }
    target.focus();
  }

  function cyclePopupFocus(
    container: HTMLElement,
    delta: 1 | -1,
    selector?: string,
  ) {
    const items = getPopupControls(container, selector);
    if (!items.length) return;
    let cur = items.findIndex((el) => el.hasAttribute("data-kbd-focus"));
    if (cur < 0) cur = items.indexOf(document.activeElement as HTMLElement);
    if (cur < 0) cur = items.findIndex((el) => el.classList.contains("chosen"));
    const next =
      cur < 0
        ? delta > 0
          ? 0
          : items.length - 1
        : (cur + delta + items.length) % items.length;
    setKbdIdx(next);
    applyKbdHighlight(container, items, next);
  }

  function disarmContext() {
    clearTimeout(compactTimer);
    clearTimeout(clearTimer);
    setArmedCompact(false);
    setArmedClear(false);
  }

  createEffect(() => {
    if (popup() !== "facet") {
      setHoveredFacet(null);
      setFacetHelpOpen(false);
    }
    if (popup() === "permissions" && isDraft()) {
      setPopup("");
    }
  });

  function showFacetDesc(
    name: string,
    description: string | undefined,
    rowEl: HTMLElement,
  ) {
    if (!description) {
      setHoveredFacet(null);
      return;
    }
    const popRect = rowEl.closest(".foot-pop")?.getBoundingClientRect();
    const rowRect = rowEl.getBoundingClientRect();
    const cardW = 240;
    const gap = 8;
    const vw = window.innerWidth;
    let left: number;
    if (popRect && popRect.right + gap + cardW <= vw - 8) {
      left = Math.round(popRect.right + gap);
    } else if (popRect && popRect.left - gap - cardW >= 8) {
      left = Math.round(popRect.left - gap - cardW);
    } else {
      left = Math.round(Math.max(8, vw - cardW - 8));
    }
    const top = Math.round(
      Math.max(8, Math.min(rowRect.top, window.innerHeight - 80)),
    );
    setHoveredFacet({ name, description, top, left });
  }

  function focusPopupInitial(next: SessionPopupKind) {
    if (hasOpenModal()) return;
    const popEl = getActivePopEl();
    if (!popEl) return;
    if (isDraft() && next === "context") {
      popEl.focus();
      return;
    }
    if (next === "goal") {
      goalArea?.focus();
      return;
    }
    if (next === "model") {
      if (modelFilterEl) {
        modelFilterEl.focus();
      } else {
        const items = getPopupControls(
          popEl,
          ".model-row-main:not([disabled])",
        );
        applyKbdHighlight(popEl, items, activeModelIdx());
      }
      return;
    }
    if (next === "facet" || next === "permissions") {
      const items = getPopupControls(popEl, ".pop-item:not([disabled])");
      if (items.length === 0 && next === "facet") {
        const helpItems = getPopupControls(
          popEl,
          "[data-facet-help]:not([disabled])",
        );
        if (helpItems.length > 0) {
          applyKbdHighlight(popEl, helpItems, 0);
          return;
        }
      }
      const idx = Math.max(
        0,
        items.findIndex((el) => el.classList.contains("chosen")),
      );
      setKbdIdx(idx);
      applyKbdHighlight(popEl, items, idx);
      return;
    }
    if (next === "context") {
      compactInputEl?.focus();
      return;
    }
  }

  function openPopup(next: SessionPopupKind, returnFocusToComposer = false) {
    if (next === "permissions" && isDraft()) return;
    popupInstanceSeq += 1;
    setPopupSeq(popupInstanceSeq);
    disarmContext();
    setHoveredFacet(null);
    setFacetHelpOpen(false);
    setErr(null);
    if (!next) {
      setPopup("");
      if (returnFocusToComposer) focusComposer();
      return;
    }
    if (next === "goal") {
      setGoalDraft(h().current_goal?.text ?? "");
    } else if (next === "model") {
      setModelQuery("");
      const idx = c().models.findIndex((m) => isModelActive(m));
      setActiveModelIdx(Math.max(0, idx));
      setActiveEffortIdx(null);
      modelHover.reset();
    }
    setPopup(next);
    const seq = popupInstanceSeq;
    queueMicrotask(() => {
      if (popupInstanceSeq !== seq) return;
      focusPopupInitial(next);
    });
    requestAnimationFrame(() => {
      if (popupInstanceSeq !== seq) return;
      const popEl = getActivePopEl();
      if (
        popEl &&
        !popEl.contains(document.activeElement) &&
        !popEl.querySelector("[data-kbd-focus]")
      ) {
        focusPopupInitial(next);
      }
    });
  }

  function togglePopup(kind: SessionPopupKind, viaKeyboard = false) {
    if (popup() === kind) {
      openPopup("", viaKeyboard);
    } else {
      openPopup(kind);
    }
  }

  onMount(() => {
    const onOutside = (e: PointerEvent) => {
      if (!popup()) return;
      if (e.target instanceof Element && e.target.closest(".pin")) return;
      if (
        e.target instanceof Node &&
        (rootEl?.contains(e.target) || widePopEl?.contains(e.target))
      ) {
        return;
      }
      openPopup("");
    };
    const ownsEvent = (popEl: HTMLElement, e: KeyboardEvent): boolean => {
      if (hasOpenModal()) return false;
      const targetEl = e.target instanceof Element ? e.target : null;
      const activeEl =
        document.activeElement instanceof Element
          ? document.activeElement
          : null;
      for (const node of [targetEl, activeEl]) {
        if (!node) continue;
        const foreign = node.closest(
          '[role="dialog"], [aria-modal="true"], [data-modal-backdrop], .context-menu, [data-pt-select-menu]',
        );
        if (foreign && foreign !== popEl && !popEl.contains(foreign)) {
          return false;
        }
      }
      if (
        (targetEl && (popEl.contains(targetEl) || rootEl?.contains(targetEl))) ||
        (activeEl && (popEl.contains(activeEl) || rootEl?.contains(activeEl)))
      ) {
        return true;
      }
      const focusOnDocument =
        !activeEl ||
        activeEl === document.body ||
        activeEl === document.documentElement;
      const targetOnDocument =
        !targetEl ||
        targetEl === document.body ||
        targetEl === document.documentElement;
      if (focusOnDocument && targetOnDocument) {
        if (e.key === "Escape") return true;
        if (popEl.querySelector("[data-kbd-focus]")) return true;
      }
      return false;
    };
    const onModalOpened = () => {
      if (popup()) openPopup("");
    };
    const onKey = (e: KeyboardEvent) => {
      const kind = popup();
      if (!kind || hasOpenModal() || isImeEvent(e) || e.defaultPrevented) return;
      if (e.target instanceof Element && e.target.closest(".pin")) return;
      const popEl = getActivePopEl();
      if (!popEl || !ownsEvent(popEl, e)) return;
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        openPopup("", true);
        return;
      }
      // Allow global Meta/Ctrl app shortcuts (e.g. toggling another popup) through,
      // except Cmd/Ctrl+Enter inside Goal textarea.
      if ((e.metaKey || e.ctrlKey) && kind !== "goal") return;

      if (kind === "facet" || kind === "permissions") {
        if (e.key === "ArrowDown" || e.key === "ArrowUp") {
          e.preventDefault();
          e.stopPropagation();
          cyclePopupFocus(
            popEl,
            e.key === "ArrowDown" ? 1 : -1,
            ".pop-item:not([disabled])",
          );
          return;
        }
        if (e.key === "Tab") {
          const tabSelector =
            kind === "facet"
              ? "button:not([disabled])"
              : ".pop-item:not([disabled])";
          const items = getPopupControls(popEl, tabSelector);
          if (items.length === 0) {
            const trigger = rootEl?.querySelector<HTMLElement>(
              `[data-popup-trigger="${kind}"]`,
            );
            openPopup("");
            trigger?.focus({ preventScroll: true });
            return;
          }
          e.preventDefault();
          e.stopPropagation();
          cyclePopupFocus(popEl, e.shiftKey ? -1 : 1, tabSelector);
          return;
        }
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          e.stopPropagation();
          if (
            document.activeElement instanceof HTMLButtonElement &&
            popEl.contains(document.activeElement) &&
            document.activeElement.hasAttribute("data-facet-help")
          ) {
            document.activeElement.click();
            return;
          }
          const items = getPopupControls(
            popEl,
            ".pop-item:not([disabled])",
          ) as HTMLButtonElement[];
          const kbdBtn =
            popEl.querySelector<HTMLButtonElement>(
              ".pop-item[data-kbd-focus]:not([disabled])",
            ) ??
            items[kbdIdx()] ??
            (document.activeElement instanceof HTMLButtonElement &&
            popEl.contains(document.activeElement) &&
            document.activeElement.classList.contains("pop-item")
              ? document.activeElement
              : (popEl.querySelector<HTMLButtonElement>(
                  ".pop-item.chosen:not([disabled])",
                ) ?? items[0]));
          kbdBtn?.click();
          return;
        }
      }

      if (kind === "model") {
        const list = filteredModels();
        if (e.key === "ArrowDown" || e.key === "ArrowUp") {
          if (!list.length) return;
          e.preventDefault();
          e.stopPropagation();
          const inFilter = document.activeElement === modelFilterEl;
          const clampedCur = Math.max(
            0,
            Math.min(list.length - 1, activeModelIdx()),
          );
          const next =
            inFilter && e.key === "ArrowDown"
              ? clampedCur
              : (clampedCur + (e.key === "ArrowDown" ? 1 : -1) + list.length) %
                list.length;
          modelHover.reset();
          if (next !== activeModelIdx()) {
            setActiveModelIdx(next);
            setActiveEffortIdx(null);
          }
          const row = popEl.querySelector<HTMLElement>(
            `[data-model-idx="${next}"]`,
          );
          row?.scrollIntoView({ block: "nearest" });
          row?.querySelector<HTMLButtonElement>(".model-row-main")?.focus();
          return;
        }
        if (
          (e.key === "ArrowRight" || e.key === "ArrowLeft") &&
          !e.altKey &&
          !e.metaKey &&
          !e.ctrlKey
        ) {
          const inFilter = document.activeElement === modelFilterEl;
          if (!inFilter || modelQuery().length === 0) {
            const target = list[activeModelIdx()];
            const efforts = target?.reasoning_efforts ?? [];
            if (target && efforts.length > 0) {
              e.preventDefault();
              e.stopPropagation();
              const delta = e.key === "ArrowRight" ? 1 : -1;
              const prevIdx = activeEffortIdx();
              let nextIdx: number;
              if (prevIdx !== null) {
                nextIdx = Math.max(
                  0,
                  Math.min(efforts.length - 1, prevIdx + delta),
                );
              } else {
                const activeEff = isModelActive(target)
                  ? resolvedEffort()
                  : modelDefaultEffort(target);
                const matchedIdx = activeEff ? efforts.indexOf(activeEff) : -1;
                nextIdx =
                  matchedIdx >= 0
                    ? Math.max(
                        0,
                        Math.min(efforts.length - 1, matchedIdx + delta),
                      )
                    : delta > 0
                      ? 0
                      : efforts.length - 1;
              }
              setActiveEffortIdx(nextIdx);
              return;
            }
          }
        }
        if (e.key === "Enter") {
          if (
            document.activeElement instanceof HTMLButtonElement &&
            popEl.contains(document.activeElement) &&
            !document.activeElement.classList.contains("model-row-main")
          ) {
            e.preventDefault();
            e.stopPropagation();
            document.activeElement.click();
            return;
          }
          const rowIdx = activeModelIdx();
          const target = list[rowIdx];
          if (!target || off()) return;
          e.preventDefault();
          e.stopPropagation();
          activateModelRow(target, rowIdx);
          return;
        }
        if (e.key === "Tab") {
          e.preventDefault();
          e.stopPropagation();
          if (document.activeElement === modelFilterEl) {
            const rowBtn = popEl.querySelector<HTMLButtonElement>(
              `[data-model-idx="${activeModelIdx()}"] .model-row-main:not([disabled])`,
            );
            if (rowBtn) {
              rowBtn.scrollIntoView({ block: "nearest" });
              rowBtn.focus();
            }
          } else {
            modelFilterEl?.focus();
          }
          return;
        }
      }
    };
    const onOpenEvent = (ev: Event) => {
      const detail = (
        ev as CustomEvent<{
          session_key?: string;
          kind?: SessionPopupKind;
          toggle?: boolean;
        }>
      ).detail;
      if (detail?.session_key && detail.session_key !== key()) return;
      if (!detail?.kind) return;
      if (detail.toggle) togglePopup(detail.kind, true);
      else openPopup(detail.kind);
    };
    window.addEventListener("pointerdown", onOutside);
    window.addEventListener("keydown", onKey, true);
    window.addEventListener("pt-session-popup", onOpenEvent);
    window.addEventListener(MODAL_OPENED_EVENT, onModalOpened);
    onCleanup(() => {
      disarmContext();
      window.removeEventListener("pointerdown", onOutside);
      window.removeEventListener("keydown", onKey, true);
      window.removeEventListener("pt-session-popup", onOpenEvent);
      window.removeEventListener(MODAL_OPENED_EVENT, onModalOpened);
    });
  });

  const off = () => busy() !== null && busySeq() === popupSeq();

  const run = async (
    id: string,
    req: BridgeRequest,
    closeOnSuccess = false,
    onSuccess?: () => void,
  ) => {
    if (off()) return;
    const seqAtStart = popupInstanceSeq;
    setBusy(id);
    setBusySeq(seqAtStart);
    setErr(null);
    try {
      await p.call(req);
      onSuccess?.();
      if (popupInstanceSeq !== seqAtStart) return;
      if (closeOnSuccess) {
        openPopup("", true);
      }
    } catch (e) {
      if (popupInstanceSeq !== seqAtStart) return;
      setErr(formatError(e));
    } finally {
      if (busySeq() === seqAtStart) {
        setBusy(null);
        setBusySeq(null);
      }
    }
  };
  const resolvedFacet = createMemo(() => (h().active_facet || "").trim());
  const resolvedModel = createMemo(() => (h().active_model || "").trim());
  const isModelActive = (m: CatalogModelEntry) => {
    const cur = resolvedModel();
    if (!cur) return false;
    return (
      m.locator === cur ||
      m.locator.split("/").at(-1) === cur ||
      m.locator.toLowerCase() === cur.toLowerCase() ||
      (!!m.family && m.family.toLowerCase() === cur.toLowerCase())
    );
  };
  const resolvedModelEntry = createMemo(() =>
    c().models.find((m) => isModelActive(m)),
  );
  const resolvedEffort = createMemo(() => {
    const explicit = h().reasoning_effort;
    if (explicit) return explicit;
    const entry = resolvedModelEntry();
    return entry ? modelDefaultEffort(entry) : null;
  });
  const selectModel = (m: CatalogModelEntry) => {
    void run(
      "model",
      {
        type: "set_model",
        session_key: key(),
        model: m.locator,
        reasoning_effort: modelDefaultEffort(m),
      },
      true,
    );
  };
  const selectModelEffort = (m: CatalogModelEntry, level: string) => {
    void run(
      "effort",
      {
        type: "set_model",
        session_key: key(),
        model: m.locator,
        reasoning_effort: level,
      },
      true,
    );
  };
  const activateModelRow = (m: CatalogModelEntry, rowIdx: number) => {
    if (off()) return;
    const effIdx = activeModelIdx() === rowIdx ? activeEffortIdx() : null;
    const steppedEffort =
      effIdx !== null ? m.reasoning_efforts?.[effIdx] : undefined;
    if (steppedEffort) {
      selectModelEffort(m, steppedEffort);
    } else {
      selectModel(m);
    }
  };
  let syncingHoverFocus = false;
  const syncHoverFocus = (rowEl: HTMLElement) => {
    const active = document.activeElement;
    if (
      active instanceof HTMLButtonElement &&
      modelPopEl?.contains(active) &&
      active.classList.contains("model-row-main")
    ) {
      const rowBtn = rowEl.querySelector<HTMLButtonElement>(".model-row-main");
      if (rowBtn && rowBtn !== active) {
        syncingHoverFocus = true;
        try {
          rowBtn.focus({ preventScroll: true });
        } finally {
          syncingHoverFocus = false;
        }
      }
    }
  };
  const filteredModels = createMemo(() => {
    const q = modelQuery().trim().toLowerCase();
    if (!q) return c().models;
    return c().models.filter((m) =>
      `${m.locator} ${m.provider ?? ""} ${m.family ?? ""}`
        .toLowerCase()
        .includes(q),
    );
  });
  createEffect(() => {
    const list = filteredModels();
    const cur = activeModelIdx();
    if (cur >= list.length) {
      setActiveModelIdx(Math.max(0, list.length - 1));
      setActiveEffortIdx(null);
    }
  });
  const usageMetrics = createMemo(() => computeUsageMetrics(h().context_usage));

  const goalReq = (
    action: "pause" | "resume" | "clear" | { kind: "set"; text: string },
  ): BridgeRequest => ({
    type: "goal_control",
    session_key: key(),
    action: typeof action === "string" ? { kind: action } : action,
  });

  const submitGoal = () => {
    const text = goalDraft().trim();
    if (!text || off()) return;
    void run("goal-set", goalReq({ kind: "set", text }), true);
  };

  const onCompactClick = () => {
    if (off() || isDraft()) return;
    if (armedCompact()) {
      disarmContext();
      const submittedRevision = instructionRevision;
      void run(
        "compact",
        {
          type: "compact_context",
          session_key: key(),
          instructions: instr().trim() || null,
        },
        true,
        () => {
          if (instructionRevision === submittedRevision) setInstr("");
        },
      );
    } else {
      clearTimeout(clearTimer);
      setArmedClear(false);
      setArmedCompact(true);
      compactTimer = window.setTimeout(() => setArmedCompact(false), 3000);
    }
  };

  const onClearClick = () => {
    if (off() || isDraft() || c().context_clear_disabled) return;
    if (armedClear()) {
      disarmContext();
      void run("clear", { type: "clear_context", session_key: key() }, true);
    } else {
      clearTimeout(compactTimer);
      setArmedCompact(false);
      setArmedClear(true);
      clearTimer = window.setTimeout(() => setArmedClear(false), 3000);
    }
  };

  return (
    <div
      class="foot row"
      classList={{ "compose-bar": !!p.embedded }}
      ref={rootEl}
    >
      <Show when={popup() === "facet"}>
        <div
          class="foot-pop left"
          role="dialog"
          aria-label="Switch facet"
          aria-describedby={`${popupId}-facet-warning`}
          data-session-popup="facet"
          id={`${popupId}-facet`}
        >
          <div class="pop-head row">
            <span class="fill">Facet</span>
            <button
              type="button"
              class="pop-help-btn"
              classList={{ active: facetHelpOpen() }}
              data-facet-help
              aria-label="Facet context reset info"
              aria-expanded={facetHelpOpen()}
              aria-controls={`${popupId}-facet-warning`}
              title={FACET_CONTEXT_WARNING}
              onClick={() => setFacetHelpOpen((v) => !v)}
            >
              ?
            </button>
          </div>
          <div
            id={`${popupId}-facet-warning`}
            class={facetHelpOpen() ? "pop-help-banner" : "sr-only"}
            data-facet-help-text
          >
            {FACET_CONTEXT_WARNING}
          </div>
          <Show when={isDraft() && !resolvedFacet() && c().facets.length > 0}>
            <div class="muted pop-inherit-note" data-draft-inherit-note="facet">
              Inherits project settings until selected.
            </div>
          </Show>
          <For
            each={c().facets}
            fallback={
              <div class="muted">
                {isDraft()
                  ? "Start a session in this project to load available facets."
                  : "No facets reported."}
              </div>
            }
          >
            {(f, idx) => {
              const descId = () =>
                f.description ? `${popupId}-facet-desc-${idx()}` : undefined;
              return (
                <>
                  <button
                    type="button"
                    class="pop-item"
                    classList={{ chosen: f.name === resolvedFacet() }}
                    data-facet-item={f.name}
                    aria-describedby={descId()}
                    disabled={off()}
                    onMouseEnter={(e) =>
                      showFacetDesc(f.name, f.description, e.currentTarget)
                    }
                    onMouseLeave={() =>
                      setHoveredFacet((cur) =>
                        cur?.name === f.name ? null : cur,
                      )
                    }
                    onFocus={(e) =>
                      showFacetDesc(f.name, f.description, e.currentTarget)
                    }
                    onBlur={() =>
                      setHoveredFacet((cur) =>
                        cur?.name === f.name ? null : cur,
                      )
                    }
                    onClick={() => {
                      if (!isDraft() && f.name === resolvedFacet()) {
                        openPopup("", true);
                        return;
                      }
                      void run(
                        "facet",
                        {
                          type: "set_facet",
                          session_key: key(),
                          facet: f.name,
                        },
                        true,
                      );
                    }}
                  >
                    <span class="fill truncate">{f.name}</span>
                    <Show when={f.name === resolvedFacet()}>
                      <Check />
                    </Show>
                  </button>
                  <Show when={f.description}>
                    {(desc) => (
                      <span class="sr-only" id={descId()}>
                        {desc()}
                      </span>
                    )}
                  </Show>
                </>
              );
            }}
          </For>
          <Show when={err()}>{(m) => <div class="error">{m()}</div>}</Show>
        </div>
        <Show when={hoveredFacet()}>
          {(info) => (
            <Portal mount={widePopMount()}>
              <div
                class="facet-desc-card"
                aria-hidden="true"
                data-facet-desc-card={info().name}
                style={{
                  top: `${info().top}px`,
                  left: `${info().left}px`,
                }}
              >
                <div class="facet-desc-name">{info().name}</div>
                <div class="facet-desc-body">{info().description}</div>
              </div>
            </Portal>
          )}
        </Show>
      </Show>

      <Show when={popup() === "model"}>
        <Portal mount={widePopMount()}>
          <div
            ref={(el) => {
              modelPopEl = el;
              widePopEl = el;
            }}
            class="foot-pop left wide fixed"
            role="dialog"
            aria-label="Switch model"
            data-session-popup="model"
            id={`${popupId}-model`}
            style={{
              left: `${widePopPos().left}px`,
              bottom: `${widePopPos().bottom}px`,
              "max-height": `${widePopPos().maxHeight}px`,
            }}
          >
            <div class="pop-head row">
              <span class="fill">Model</span>
              <button
                type="button"
                title="Close"
                aria-label="Close"
                onClick={() => openPopup("", true)}
              >
                <X />
              </button>
            </div>
            <input
              ref={modelFilterEl}
              type="text"
              aria-label="Filter models"
              placeholder="Filter models…"
              value={modelQuery()}
              onInput={(e) => {
                setModelQuery(e.currentTarget.value);
                modelHover.reset();
                setActiveModelIdx(0);
                setActiveEffortIdx(null);
              }}
            />
            <Show when={isDraft() && !resolvedModel() && c().models.length > 0}>
              <div
                class="muted pop-inherit-note"
                data-draft-inherit-note="model"
              >
                Inherits project settings until selected.
              </div>
            </Show>
            <div class="pop-list scroll">
              <For
                each={filteredModels()}
                fallback={
                  <div class="muted">
                    {isDraft() && !modelQuery().trim()
                      ? "Start a session in this project to load available models."
                      : "No matching models."}
                  </div>
                }
              >
                {(m, idx) => {
                  const isActive = () => isModelActive(m);
                  const isTargeted = () => idx() === activeModelIdx();
                  const efforts = () => m.reasoning_efforts ?? [];
                  const hasEfforts = () => efforts().length > 0;
                  const defaultEff = () => modelDefaultEffort(m);
                  const showSegmented = () =>
                    hasEfforts() && (isActive() || isTargeted());
                  const hintBarCount = () => {
                    const list = efforts();
                    const def = defaultEff();
                    if (def) {
                      const pos = list.indexOf(def);
                      if (pos >= 0) return pos + 1;
                    }
                    return Math.max(1, Math.ceil(list.length / 2));
                  };
                  const activateRow = () => {
                    if (activeModelIdx() !== idx()) {
                      setActiveModelIdx(idx());
                      setActiveEffortIdx(null);
                    }
                  };
                  return (
                    <div
                      class="pop-item model-row"
                      data-model-idx={idx()}
                      data-model-locator={m.locator}
                      classList={{
                        chosen: isActive(),
                        "kbd-active": isTargeted(),
                      }}
                      onMouseMove={(e) => {
                        if (activeEffortIdx() !== null) return;
                        const rowEl = e.currentTarget;
                        modelHover.onMove(e, () => {
                          activateRow();
                          syncHoverFocus(rowEl);
                        });
                      }}
                    >
                      <button
                        type="button"
                        class="model-row-main fill truncate"
                        disabled={off()}
                        onFocus={() => {
                          if (!syncingHoverFocus) modelHover.reset();
                          activateRow();
                        }}
                        onClick={() => activateModelRow(m, idx())}
                      >
                        <Show when={isActive()}>
                          <Check class="model-row-check" />
                        </Show>
                        <span class="truncate">{m.locator}</span>
                      </button>
                      <div class="model-row-right">
                        <Show
                          when={hasEfforts()}
                          fallback={
                            <Show when={m.provider}>
                              <small class="muted model-row-provider">
                                {m.provider}
                              </small>
                            </Show>
                          }
                        >
                          <Show
                            when={showSegmented()}
                            fallback={
                              <span
                                class="model-effort-hint muted"
                                data-effort-hint
                              >
                                <EffortSignalBars
                                  filled={hintBarCount()}
                                  total={efforts().length}
                                />
                                <Show when={defaultEff()}>
                                  {(eff) => (
                                    <span>{shortEffortLabel(eff())}</span>
                                  )}
                                </Show>
                              </span>
                            }
                          >
                            <div
                              class="model-effort-strip"
                              data-effort-strip
                              data-effort-model={m.locator}
                              role="radiogroup"
                              aria-label={`Thinking effort for ${m.locator}`}
                            >
                              <For each={efforts()}>
                                {(level, oidx) => {
                                  const isPreviewing = () =>
                                    isTargeted() && activeEffortIdx() !== null;
                                  const isKbdSeg = () =>
                                    isPreviewing() &&
                                    activeEffortIdx() === oidx();
                                  const isCurrent = () =>
                                    isActive() && resolvedEffort() === level;
                                  const isChosen = () =>
                                    isPreviewing() ? isKbdSeg() : isCurrent();
                                  const isDefaultHint = () =>
                                    !isPreviewing() &&
                                    !isActive() &&
                                    defaultEff() === level;
                                  return (
                                    <button
                                      type="button"
                                      class="effort-seg"
                                      tabIndex={-1}
                                      role="radio"
                                      aria-checked={isChosen()}
                                      aria-label={level}
                                      title={level}
                                      data-effort-idx={oidx()}
                                      data-effort-option={level}
                                      classList={{
                                        chosen: isChosen(),
                                        "default-hint": isDefaultHint(),
                                        "kbd-seg": isKbdSeg(),
                                      }}
                                      disabled={off()}
                                      onClick={(e) => {
                                        e.stopPropagation();
                                        selectModelEffort(m, level);
                                      }}
                                    >
                                      {shortEffortLabel(level)}
                                    </button>
                                  );
                                }}
                              </For>
                            </div>
                          </Show>
                        </Show>
                      </div>
                    </div>
                  );
                }}
              </For>
            </div>
            <Show when={err()}>{(m) => <div class="error">{m()}</div>}</Show>
          </div>
        </Portal>
      </Show>

      <Show when={popup() === "permissions" && !isDraft()}>
        <div
          class="foot-pop left"
          role="dialog"
          aria-label="Permission mode"
          data-session-popup="permissions"
          id={`${popupId}-permissions`}
          tabIndex={-1}
        >
          <div class="pop-head row">
            <span class="fill">Permission mode</span>
          </div>
          <For each={PERMISSION_MODES}>
            {(opt) => (
              <button
                type="button"
                class="pop-item"
                classList={{ chosen: h().permission_monitor === opt.id }}
                disabled={off()}
                onClick={() => {
                  if (h().permission_monitor === opt.id) {
                    openPopup("", true);
                    return;
                  }
                  void run(
                    "monitor",
                    {
                      type: "set_permission_monitor",
                      session_key: key(),
                      mode: opt.id,
                    },
                    true,
                  );
                }}
              >
                <div class="fill">
                  <div>{opt.label}</div>
                  <small class="muted">{opt.desc}</small>
                </div>
                <Show when={h().permission_monitor === opt.id}>
                  <Check />
                </Show>
              </button>
            )}
          </For>
          <Show when={err()}>{(m) => <div class="error">{m()}</div>}</Show>
        </div>
      </Show>

      <Show when={popup() === "goal"}>
        <Portal mount={widePopMount()}>
          <div
            ref={(el) => {
              widePopEl = el;
            }}
            class="foot-pop left wide fixed"
            role="dialog"
            aria-label="Session goal"
            data-session-popup="goal"
            style={{
              left: `${widePopPos().left}px`,
              bottom: `${widePopPos().bottom}px`,
              "max-height": `${widePopPos().maxHeight}px`,
            }}
          >
            <div class="pop-head row">
              <span class="fill">Session goal</span>
              <Show when={h().current_goal}>
                {(g) => (
                  <small class="muted">
                    {g().lifecycle}
                    {g().continuations_used !== undefined
                      ? ` · ${g().continuations_used}/${g().continuations_max ?? "?"}`
                      : ""}
                    {g().queued_control ? ` · queued ${g().queued_control}` : ""}
                  </small>
                )}
              </Show>
              <button
                type="button"
                title="Close"
                aria-label="Close"
                onClick={() => openPopup("", true)}
              >
                <X />
              </button>
            </div>
          <textarea
            ref={goalArea}
            rows={5}
            aria-label="Goal description"
            placeholder="Set a goal…"
            value={goalDraft()}
            onInput={(e) => setGoalDraft(e.currentTarget.value)}
            onKeyDown={(e) => {
              if (isImeEvent(e)) return;
              if (
                e.key === "Enter" &&
                (e.metaKey || e.ctrlKey) &&
                !e.shiftKey &&
                !e.altKey
              ) {
                e.preventDefault();
                submitGoal();
              }
            }}
          />
          <div class="row">
            <Show when={h().current_goal}>
              {(g) => (
                <>
                  <Show
                    when={g().lifecycle === "paused"}
                    fallback={
                      <button
                        type="button"
                        disabled={off()}
                        onClick={() =>
                          void run("goal-pause", goalReq("pause"), true)
                        }
                      >
                        Pause
                      </button>
                    }
                  >
                    <button
                      type="button"
                      disabled={off()}
                      onClick={() =>
                        void run("goal-resume", goalReq("resume"), true)
                      }
                    >
                      Resume
                    </button>
                  </Show>
                  <button
                    type="button"
                    class="danger"
                    disabled={off()}
                    onClick={() => {
                      setGoalDraft("");
                      void run("goal-clear", goalReq("clear"), true);
                    }}
                  >
                    Clear goal
                  </button>
                </>
              )}
            </Show>
            <span class="fill" />
            <button
              type="button"
              class="primary"
              disabled={off() || !goalDraft().trim()}
              onClick={submitGoal}
            >
              {h().current_goal ? "Update goal" : "Set goal"}
            </button>
          </div>
          <Show when={err()}>{(m) => <div class="error">{m()}</div>}</Show>
          </div>
        </Portal>
      </Show>

      <Show when={popup() === "context"}>
        <div
          class="foot-pop right"
          role="dialog"
          aria-label="Context window"
          data-session-popup="context"
          id={`${popupId}-context`}
          aria-describedby={isDraft() ? `${popupId}-context-note` : undefined}
          tabIndex={-1}
        >
          <div class="pop-head row">
            <span class="fill">Context window</span>
            <Show when={usageMetrics()}>
              {(m) => (
                <small class="muted">
                  {m().source === "provider" ? "telemetry" : m().source}
                </small>
              )}
            </Show>
          </div>
          <Show
            when={usageMetrics()}
            fallback={<div class="muted">No context telemetry yet.</div>}
          >
            {(m) => (
              <>
                <div class="ctx-numbers">
                  {fmtTokens(m().totalUsed)} / {fmtTokens(m().budget)} tokens
                </div>
                <div
                  class="ctx-bar"
                  classList={{
                    warn: m().pctUsed >= 80 && m().pctUsed < 90,
                    danger: m().pctUsed >= 90,
                  }}
                >
                  <div
                    class="ctx-bar-fill"
                    style={{ width: `${m().pctUsed}%` }}
                  />
                </div>
                <div class="muted">
                  {m().pctUsed}% of window · {m().pctLeft}% left
                </div>
                <Show when={m().overhead !== null && m().conversation !== null}>
                  <div class="ctx-breakdown">
                    <div class="row">
                      <span class="fill muted">System &amp; tools</span>
                      <span>{fmtTokens(m().overhead!)}</span>
                    </div>
                    <div class="row">
                      <span class="fill muted">Conversation</span>
                      <span>{fmtTokens(m().conversation!)}</span>
                    </div>
                    <Show when={m().reserve !== null}>
                      <div class="row">
                        <span class="fill muted">Output reserve</span>
                        <span>{fmtTokens(m().reserve!)}</span>
                      </div>
                    </Show>
                  </div>
                </Show>
              </>
            )}
          </Show>
          <div class="ctx-actions">
            <Show when={isDraft()}>
              <div class="muted" id={`${popupId}-context-note`}>
                Send the first message to compact or clear context.
              </div>
            </Show>
            <input
              ref={compactInputEl}
              type="text"
              aria-label="Compact instructions"
              placeholder="Compact instructions…"
              value={instr()}
              disabled={isDraft()}
              onInput={(e) => {
                instructionRevision++;
                setInstr(e.currentTarget.value);
              }}
            />
            <div class="row">
              <button
                type="button"
                class="fill"
                classList={{
                  primary: !armedCompact(),
                  danger: armedCompact(),
                }}
                data-compact-btn
                disabled={off() || isDraft()}
                onClick={onCompactClick}
              >
                {armedCompact() ? "Confirm compact" : "Compact"}
              </button>
              <button
                type="button"
                class="fill danger"
                data-clear-context-btn
                disabled={off() || isDraft() || c().context_clear_disabled}
                onClick={onClearClick}
              >
                {armedClear() ? "Confirm clear" : "Clear context"}
              </button>
            </div>
          </div>
          <Show when={err()}>{(m) => <div class="error">{m()}</div>}</Show>
        </div>
      </Show>

      <div class="compose-bar-left row">
        {p.leading}
        <button
          type="button"
          class="foot-pill compose-facet-pill"
          classList={{
            chosen: popup() === "facet",
            gold: resolvedFacet() === "plan",
            muted: !resolvedFacet(),
          }}
          data-popup-trigger="facet"
          aria-haspopup="dialog"
          aria-expanded={popup() === "facet"}
          aria-controls={`${popupId}-facet`}
          aria-label={
            resolvedFacet()
              ? `Facet: ${resolvedFacet()}`
              : isDraft()
                ? "Facet: inherits project settings"
                : "Facet"
          }
          title={shortcutTitle("Switch facet", pretty(binding("facetMenu")))}
          onClick={() => togglePopup("facet")}
        >
          {resolvedFacet() || "Facet"}
        </button>

        <button
          type="button"
          class="foot-pill compose-model-btn truncate"
          classList={{
            chosen: popup() === "model",
            muted: !resolvedModel(),
          }}
          data-popup-trigger="model"
          aria-haspopup="dialog"
          aria-expanded={popup() === "model"}
          aria-controls={`${popupId}-model`}
          aria-label={
            resolvedModel()
              ? `Model: ${resolvedModel()}${resolvedEffort() ? ", " + resolvedEffort() : ""}`
              : isDraft()
                ? "Model: inherits project settings"
                : "Model"
          }
          title={shortcutTitle(
            "Switch model & effort",
            pretty(binding("modelMenu")),
          )}
          onClick={() => togglePopup("model")}
        >
          <span class="compose-model-name truncate">
            {resolvedModel() || "Model"}
          </span>
          <Show when={resolvedEffort()}>
            <span class="compose-model-effort">{resolvedEffort()}</span>
          </Show>
          <ChevronDown class="compose-model-chevron" />
        </button>

        <Show when={!isDraft()}>
          <button
            type="button"
            class="foot-pill"
            classList={{
              chosen: popup() === "permissions",
              gold:
                h().permission_monitor !== "standard" &&
                h().permission_monitor !== "unknown",
            }}
            data-popup-trigger="permissions"
            aria-haspopup="dialog"
            aria-expanded={popup() === "permissions"}
            aria-controls={`${popupId}-permissions`}
            aria-label={`Permission mode: ${permissionLabel(h().permission_monitor)}`}
            title="Switch permission mode"
            onClick={() => togglePopup("permissions")}
          >
            {permissionLabel(h().permission_monitor)}
          </button>
        </Show>
      </div>

      <div class="compose-bar-right row">
        <Show when={cacheInfo()}>
          {(ci) => (
            <span
              class="cache-pill"
              classList={{
                gold: ci().state === "warm",
                muted: ci().state !== "warm",
              }}
              data-cache-status={ci().state}
              title={ci().title}
            >
              <Zap />
              <span class="compose-bar-label">{ci().label}</span>
            </span>
          )}
        </Show>

        <button
          type="button"
          class="foot-pill compose-context-pill"
          classList={{
            chosen: popup() === "context",
            gold:
              (usageMetrics()?.pctUsed ?? 0) >= 80 &&
              (usageMetrics()?.pctUsed ?? 0) < 90,
            error: (usageMetrics()?.pctUsed ?? 0) >= 90,
          }}
          data-popup-trigger="context"
          aria-haspopup="dialog"
          aria-expanded={popup() === "context"}
          aria-controls={`${popupId}-context`}
          title="Context window usage & compaction"
          aria-label={
            usageMetrics()
              ? `Context window, ${usageMetrics()!.pctLeft}% left`
              : "Context window"
          }
          onClick={() => togglePopup("context")}
        >
          <ContextRingSvg pctUsed={usageMetrics()?.pctUsed ?? 0} />
          <span class="compose-bar-label">
            {usageMetrics() ? `${usageMetrics()!.pctLeft}% left` : "Context"}
          </span>
        </button>

        {p.trailing}
      </div>
    </div>
  );
}
