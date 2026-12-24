import {
  createEffect,
  createMemo,
  createSignal,
  For,
  type JSX,
  onCleanup,
  onMount,
  Show,
} from "solid-js";
import { Portal } from "solid-js/web";
import {
  Check,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  SlidersHorizontal,
  X,
  Zap,
} from "lucide-solid";
import type {
  BridgeRequest,
  ContextUsageGauge,
  SessionViewSnapshot,
  WarmCacheStatus,
} from "./bridge-contract";
import type { ExportSessionResponse } from "./responses";
import { binding, isImeEvent, pretty } from "./keys";
import { hasOpenModal, MODAL_OPENED_EVENT } from "./Modal";
import { SwitchRow } from "./SwitchRow";
import { shortcutTitle } from "./Tooltip";

export type SessionPopupKind =
  | ""
  | "facet"
  | "model"
  | "permissions"
  | "goal"
  | "context"
  | "settings"
  | "advanced";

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

function mcpStatusTone(s: {
  enabled: boolean;
  state: string;
  oauth_required?: boolean;
}): "ok" | "warn" | "err" | "off" {
  if (!s.enabled) return "off";
  const st = (s.state || "").toLowerCase();
  if (st === "connected" || st === "ready" || st === "running") return "ok";
  if (
    st === "error" ||
    st === "failed" ||
    st === "disconnected" ||
    st === "crashed"
  ) {
    return "err";
  }
  if (
    s.oauth_required ||
    st === "connecting" ||
    st === "reconnecting" ||
    st === "starting" ||
    st === "auth_required" ||
    st === "oauth_required" ||
    st === "degraded"
  ) {
    return "warn";
  }
  return "off";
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
    return {
      state: "cold" as const,
      label: "Cold",
      title: "Prompt cache status: cold or unknown",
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
  const [out, setOut] = createSignal<string | null>(null);
  const [modelQuery, setModelQuery] = createSignal("");
  const [activeModelIdx, setActiveModelIdx] = createSignal(0);
  const [kbdIdx, setKbdIdx] = createSignal(0);
  const [goalDraft, setGoalDraft] = createSignal("");
  const [instr, setInstr] = createSignal("");
  const [armedCompact, setArmedCompact] = createSignal(false);
  const [armedClear, setArmedClear] = createSignal(false);
  const [title, setTitle] = createSignal(h().title);
  const [starredOverride, setStarredOverride] = createSignal<boolean | null>(
    null,
  );
  const [optKey, setOptKey] = createSignal("");
  const [optJson, setOptJson] = createSignal("null");
  const [vfsPath, setVfsPath] = createSignal("polytoken://themes");
  const [cbs, setCbs] = createSignal<Record<string, string>>({});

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
    return (
      kind === "model" ||
      kind === "goal" ||
      kind === "settings" ||
      kind === "advanced"
    );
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
      measuredW > 0 ? measuredW : Math.min(390, Math.max(220, vw - pad * 2));
    const alignRight = kind === "settings" || kind === "advanced";
    const rawLeft = alignRight ? anchor.right - width : anchor.left;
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

  function focusPopupInitial(next: SessionPopupKind) {
    if (hasOpenModal()) return;
    const popEl = getActivePopEl();
    if (!popEl) return;
    if (next === "goal") {
      goalArea?.focus();
      return;
    }
    if (next === "model") {
      if (modelFilterEl) {
        modelFilterEl.focus();
      } else {
        const items = getPopupControls(popEl, ".pop-item:not([disabled])");
        applyKbdHighlight(popEl, items, activeModelIdx());
      }
      return;
    }
    if (next === "facet" || next === "permissions") {
      const items = getPopupControls(popEl, ".pop-item:not([disabled])");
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
    if (next === "settings" || next === "advanced") {
      const items = getPopupControls(popEl);
      let idx = 0;
      if (next === "settings") {
        const mcpIdx = items.findIndex((el) =>
          el.hasAttribute("data-mcp-primary"),
        );
        if (mcpIdx >= 0) idx = mcpIdx;
      }
      setKbdIdx(idx);
      applyKbdHighlight(popEl, items, idx);
    }
  }

  function openPopup(next: SessionPopupKind, returnFocusToComposer = false) {
    popupInstanceSeq += 1;
    setPopupSeq(popupInstanceSeq);
    disarmContext();
    setErr(null);
    setOut(null);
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
    } else if (next === "settings") {
      setTitle(h().title);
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
    if (
      popup() === kind ||
      (kind === "settings" && popup() === "advanced")
    ) {
      openPopup("", viaKeyboard);
    } else {
      openPopup(kind);
    }
  }

  createEffect(() => {
    key();
    setTitle(h().title);
  });

  createEffect(() => {
    key();
    void h().starred;
    setStarredOverride(null);
  });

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
          e.preventDefault();
          e.stopPropagation();
          cyclePopupFocus(
            popEl,
            e.shiftKey ? -1 : 1,
            ".pop-item:not([disabled])",
          );
          return;
        }
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          e.stopPropagation();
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
            popEl.contains(document.activeElement)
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
        const effortButtons = Array.from(
          popEl.querySelectorAll<HTMLButtonElement>(
            "[data-effort-option]:not([disabled])",
          ),
        );
        const focusedEffortIdx =
          document.activeElement instanceof HTMLButtonElement
            ? effortButtons.indexOf(document.activeElement)
            : -1;
        if (e.key === "ArrowDown" || e.key === "ArrowUp") {
          const delta = e.key === "ArrowDown" ? 1 : -1;
          if (!list.length) return;
          e.preventDefault();
          e.stopPropagation();
          const next = (activeModelIdx() + delta + list.length) % list.length;
          setActiveModelIdx(next);
          const group = popEl.querySelector<HTMLElement>(
            `[data-model-group="${next}"]`,
          );
          const row = popEl.querySelector<HTMLElement>(
            `[data-model-idx="${next}"]`,
          );
          (group ?? row)?.scrollIntoView({ block: "nearest" });
          if (
            document.activeElement instanceof HTMLButtonElement &&
            (document.activeElement.classList.contains("pop-item") ||
              focusedEffortIdx >= 0)
          ) {
            row?.focus();
          }
          return;
        }
        if (
          (e.key === "ArrowRight" || e.key === "ArrowLeft") &&
          effortButtons.length > 0
        ) {
          if (focusedEffortIdx >= 0) {
            e.preventDefault();
            e.stopPropagation();
            const delta = e.key === "ArrowRight" ? 1 : -1;
            const next =
              (focusedEffortIdx + delta + effortButtons.length) %
              effortButtons.length;
            effortButtons[next]?.focus();
            return;
          }
          if (
            e.key === "ArrowRight" &&
            (e.altKey ||
              document.activeElement !== modelFilterEl ||
              modelQuery().length === 0)
          ) {
            const target = effortTargetModel();
            if (target) {
              e.preventDefault();
              e.stopPropagation();
              const levels: Array<string | null> = [
                null,
                ...(target.reasoning_efforts ?? []),
              ];
              const curIdx = isModelActive(target)
                ? Math.max(0, levels.indexOf(h().reasoning_effort ?? null))
                : 0;
              effortButtons[curIdx]?.focus();
              return;
            }
          }
        }
        if (e.key === "Enter") {
          if (
            document.activeElement instanceof HTMLButtonElement &&
            popEl.contains(document.activeElement)
          ) {
            e.preventDefault();
            e.stopPropagation();
            document.activeElement.click();
            return;
          }
          const target = list[activeModelIdx()];
          if (!target || off()) return;
          e.preventDefault();
          e.stopPropagation();
          selectModel(target);
          return;
        }
        if (e.key === "Tab") {
          e.preventDefault();
          e.stopPropagation();
          cyclePopupFocus(popEl, e.shiftKey ? -1 : 1);
          return;
        }
      }

      if (kind === "settings" || kind === "advanced") {
        const inTextEntry =
          (document.activeElement instanceof HTMLInputElement &&
            document.activeElement.type !== "checkbox") ||
          document.activeElement instanceof HTMLTextAreaElement;
        const kbdTarget =
          popEl.querySelector<HTMLElement>("[data-kbd-focus]") ??
          (document.activeElement instanceof HTMLElement &&
          popEl.contains(document.activeElement)
            ? document.activeElement
            : null);
        if (e.key === "Tab") {
          e.preventDefault();
          e.stopPropagation();
          cyclePopupFocus(popEl, e.shiftKey ? -1 : 1);
          return;
        }
        if (
          (e.key === "ArrowDown" || e.key === "ArrowUp") &&
          !(document.activeElement instanceof HTMLTextAreaElement)
        ) {
          e.preventDefault();
          e.stopPropagation();
          cyclePopupFocus(popEl, e.key === "ArrowDown" ? 1 : -1);
          return;
        }
        if (
          (e.key === "ArrowRight" || e.key === "ArrowLeft") &&
          !inTextEntry
        ) {
          e.preventDefault();
          e.stopPropagation();
          cyclePopupFocus(
            popEl,
            e.key === "ArrowRight" ? 1 : -1,
            "button:not([disabled])",
          );
          return;
        }
        if (
          !inTextEntry &&
          (e.key === "Enter" || e.key === " ") &&
          kbdTarget instanceof HTMLButtonElement
        ) {
          e.preventDefault();
          e.stopPropagation();
          kbdTarget.click();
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
  ) => {
    if (off()) return;
    const seqAtStart = popupInstanceSeq;
    setBusy(id);
    setBusySeq(seqAtStart);
    setErr(null);
    setOut(null);
    try {
      const res = await p.call(req);
      if (popupInstanceSeq !== seqAtStart) return;
      if (closeOnSuccess) {
        openPopup("", true);
      } else if (req.type === "export_session") {
        const exported = res as ExportSessionResponse;
        setOut(
          exported.format === "tar"
            ? `Exported session archive to ${exported.saved_path}`
            : `Exported HTML transcript to ${exported.saved_path}`,
        );
      } else {
        setOut(`${id}: ${res === undefined ? "ok" : JSON.stringify(res)}`);
      }
    } catch (e) {
      if (popupInstanceSeq !== seqAtStart) return;
      setErr(e instanceof Error ? e.message : String(e));
    } finally {
      if (busySeq() === seqAtStart) {
        setBusy(null);
        setBusySeq(null);
      }
    }
  };
  const isModelActive = (
    m: SessionViewSnapshot["catalog"]["models"][number],
  ) => {
    const cur = (h().active_model || "").trim();
    if (!cur) return false;
    return (
      m.locator === cur ||
      m.locator.split("/").at(-1) === cur ||
      m.locator.toLowerCase() === cur.toLowerCase() ||
      (!!m.family && m.family.toLowerCase() === cur.toLowerCase())
    );
  };
  const selectModel = (
    m: SessionViewSnapshot["catalog"]["models"][number],
  ) => {
    const curEffort = h().reasoning_effort ?? null;
    const keptEffort =
      curEffort && m.reasoning_efforts?.includes(curEffort) ? curEffort : null;
    void run(
      "model",
      {
        type: "set_model",
        session_key: key(),
        model: m.locator,
        reasoning_effort: keptEffort,
      },
      true,
    );
  };
  const selectModelEffort = (
    m: SessionViewSnapshot["catalog"]["models"][number],
    level: string | null,
  ) => {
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
  const filteredModels = createMemo(() => {
    const q = modelQuery().trim().toLowerCase();
    if (!q) return c().models;
    return c().models.filter((m) =>
      `${m.locator} ${m.provider ?? ""} ${m.family ?? ""}`
        .toLowerCase()
        .includes(q),
    );
  });
  const effortTargetModel = createMemo(() => {
    const m = filteredModels()[activeModelIdx()];
    return m && (m.reasoning_efforts?.length ?? 0) > 0 ? m : null;
  });
  const effortOptions = createMemo(() => {
    const m = effortTargetModel();
    if (!m?.reasoning_efforts?.length) return [];
    return [
      { value: null as string | null, label: "default" },
      ...m.reasoning_efforts.map((l) => ({ value: l, label: l })),
    ];
  });
  createEffect(() => {
    const list = filteredModels();
    const cur = activeModelIdx();
    if (cur >= list.length) {
      setActiveModelIdx(Math.max(0, list.length - 1));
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

  const mcpReq = (
    server_name: string,
    action:
      | "enable"
      | "disable"
      | "reconnect"
      | "disconnect"
      | "oauth_start"
      | "oauth_callback",
    callback_url?: string,
  ): BridgeRequest => ({
    type: "mcp_control",
    session_key: key(),
    server_name,
    action,
    ...(callback_url ? { callback_url } : {}),
  });

  const submitGoal = () => {
    const text = goalDraft().trim();
    if (!text || off()) return;
    void run("goal-set", goalReq({ kind: "set", text }), true);
  };

  const onCompactClick = () => {
    if (off()) return;
    if (armedCompact()) {
      disarmContext();
      void run(
        "compact",
        {
          type: "compact_context",
          session_key: key(),
          instructions: instr().trim() || null,
        },
        true,
      );
      setInstr("");
    } else {
      clearTimeout(clearTimer);
      setArmedClear(false);
      setArmedCompact(true);
      compactTimer = window.setTimeout(() => setArmedCompact(false), 3000);
    }
  };

  const onClearClick = () => {
    if (off() || c().context_clear_disabled) return;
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

  const saveOption = () => {
    const k = optKey().trim();
    if (!k) return;
    let value: unknown;
    try {
      value = JSON.parse(optJson());
    } catch (e) {
      setErr(`Invalid JSON: ${e instanceof Error ? e.message : String(e)}`);
      return;
    }
    void run(`option:${k}`, {
      type: "set_model_option",
      session_key: key(),
      key: k,
      value,
    });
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
          data-session-popup="facet"
        >
          <div class="pop-head row">
            <span class="fill">Facet</span>
            <small class="muted">Resets context on next prompt</small>
          </div>
          <Show when={isDraft() && c().facets.length > 0}>
            <button
              type="button"
              class="pop-item"
              classList={{ chosen: !h().active_facet }}
              disabled={off()}
              onClick={() => {
                if (!h().active_facet) {
                  openPopup("", true);
                  return;
                }
                void run(
                  "facet",
                  {
                    type: "set_facet",
                    session_key: key(),
                    facet: "",
                  },
                  true,
                );
              }}
            >
              <div class="fill truncate">
                <div>Project default</div>
                <small class="muted truncate">
                  Use the project&apos;s configured default facet
                </small>
              </div>
              <Show when={!h().active_facet}>
                <Check />
              </Show>
            </button>
          </Show>
          <For
            each={c().facets}
            fallback={
              <div class="muted">
                {isDraft()
                  ? "Project default — start a session in this project to load available facets."
                  : "No facets reported."}
              </div>
            }
          >
            {(f) => (
              <button
                type="button"
                class="pop-item"
                classList={{ chosen: f.name === h().active_facet }}
                disabled={off()}
                onClick={() => {
                  if (f.name === h().active_facet) {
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
                <div class="fill truncate">
                  <div>{f.name}</div>
                  <Show when={f.description}>
                    <small class="muted truncate">{f.description}</small>
                  </Show>
                </div>
                <Show when={f.name === h().active_facet}>
                  <Check />
                </Show>
              </button>
            )}
          </For>
          <Show when={err()}>{(m) => <div class="error">{m()}</div>}</Show>
        </div>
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
            style={{
              left: `${widePopPos().left}px`,
              bottom: `${widePopPos().bottom}px`,
              "max-height": `${widePopPos().maxHeight}px`,
            }}
          >
            <div class="pop-head row">
              <span class="fill">Model</span>
              <Show when={isDraft() && !!h().active_model}>
                <button
                  type="button"
                  disabled={off()}
                  onClick={() =>
                    void run(
                      "model",
                      {
                        type: "set_model",
                        session_key: key(),
                        model: "",
                        reasoning_effort: null,
                      },
                      true,
                    )
                  }
                >
                  Project default
                </button>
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
          <input
            ref={modelFilterEl}
            type="text"
            aria-label="Filter models"
            placeholder="Filter models…"
            value={modelQuery()}
            onInput={(e) => {
              setModelQuery(e.currentTarget.value);
              setActiveModelIdx(0);
            }}
          />
          <div class="pop-list scroll">
            <For
              each={filteredModels()}
              fallback={
                <div class="muted">
                  {isDraft() && !modelQuery().trim()
                    ? "Project default — start a session in this project to load available models."
                    : "No matching models."}
                </div>
              }
            >
              {(m, idx) => {
                const isActive = () => isModelActive(m);
                const isTargeted = () => idx() === activeModelIdx();
                const showEffort = () =>
                  isTargeted() && (m.reasoning_efforts?.length ?? 0) > 0;
                const activateRow = () => {
                  setActiveModelIdx(idx());
                };
                return (
                  <div class="model-row-group" data-model-group={idx()}>
                    <button
                      type="button"
                      class="pop-item"
                      data-model-idx={idx()}
                      classList={{
                        chosen: isActive(),
                        "kbd-active": isTargeted(),
                      }}
                      disabled={off()}
                      onFocus={activateRow}
                      onMouseEnter={activateRow}
                      onClick={() => selectModel(m)}
                    >
                      <span class="fill truncate">{m.locator}</span>
                      <Show when={m.provider && !isActive()}>
                        <small class="muted">{m.provider}</small>
                      </Show>
                      <Show when={isActive()}>
                        <Check />
                      </Show>
                    </button>
                    <Show when={showEffort()}>
                      <div
                        class="model-effort-section"
                        data-effort-section
                        data-effort-model={m.locator}
                        role="radiogroup"
                        aria-label="Thinking effort"
                      >
                        <div class="model-effort-head row">
                          <span class="model-effort-title">Thinking effort</span>
                        </div>
                        <div class="model-effort-pills">
                          <For each={effortOptions()}>
                            {(opt, oidx) => {
                              const isCurrent = () =>
                                isActive() &&
                                (opt.value === null
                                  ? !h().reasoning_effort
                                  : h().reasoning_effort === opt.value);
                              return (
                                <button
                                  type="button"
                                  class="effort-pill"
                                  role="radio"
                                  aria-checked={isCurrent()}
                                  data-effort-idx={oidx()}
                                  data-effort-option={opt.value ?? "default"}
                                  classList={{ chosen: isCurrent() }}
                                  disabled={off()}
                                  onClick={() => selectModelEffort(m, opt.value)}
                                >
                                  {opt.label}
                                </button>
                              );
                            }}
                          </For>
                        </div>
                      </div>
                    </Show>
                  </div>
                );
              }}
            </For>
          </div>
          <Show when={err()}>{(m) => <div class="error">{m()}</div>}</Show>
          </div>
        </Portal>
      </Show>

      <Show when={popup() === "permissions"}>
        <div
          class="foot-pop left"
          role="dialog"
          aria-label="Permission mode"
          data-session-popup="permissions"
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
              if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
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
            <input
              ref={compactInputEl}
              type="text"
              aria-label="Compact instructions"
              placeholder="Compact instructions…"
              value={instr()}
              onInput={(e) => setInstr(e.currentTarget.value)}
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
                disabled={off()}
                onClick={onCompactClick}
              >
                {armedCompact() ? "Confirm compact" : "Compact"}
              </button>
              <button
                type="button"
                class="fill danger"
                data-clear-context-btn
                disabled={off() || c().context_clear_disabled}
                onClick={onClearClick}
              >
                {armedClear() ? "Confirm clear" : "Clear context"}
              </button>
            </div>
          </div>
          <Show when={err()}>{(m) => <div class="error">{m()}</div>}</Show>
        </div>
      </Show>

      <Show when={popup() === "settings" || popup() === "advanced"}>
        <Portal mount={widePopMount()}>
          <div
            ref={(el) => {
              widePopEl = el;
            }}
            class="foot-pop right wide fixed scroll"
            role="dialog"
            aria-label="Session settings"
            data-settings-popover
            style={{
              left: `${widePopPos().left}px`,
              bottom: `${widePopPos().bottom}px`,
              "max-height": `${widePopPos().maxHeight}px`,
            }}
          >
            <Show
              when={popup() === "advanced"}
              fallback={
                <>
                  <div class="pop-head row">
                    <span class="fill">Session &amp; MCP</span>
                    <button
                      type="button"
                      onClick={() => openPopup("advanced")}
                    >
                      Advanced
                      <ChevronRight />
                    </button>
                    <button
                      type="button"
                      title="Close"
                      aria-label="Close"
                      onClick={() => openPopup("", true)}
                    >
                      <X />
                    </button>
                  </div>
                <div class="row">
                  <label class="fill">
                    <span class="sr-only">Title</span>
                    <input
                      type="text"
                      aria-label="Title"
                      placeholder="Session title"
                      value={title()}
                      onInput={(e) => setTitle(e.currentTarget.value)}
                      onKeyDown={(e) => {
                        if (isImeEvent(e)) return;
                        if (
                          e.key === "Enter" &&
                          !off() &&
                          title() !== h().title
                        ) {
                          e.preventDefault();
                          void run("title", {
                            type: "set_title",
                            session_key: key(),
                            title: title().trim() || null,
                          });
                        }
                      }}
                    />
                  </label>
                  <button
                    type="button"
                    disabled={off() || title() === h().title}
                    onClick={() =>
                      void run("title", {
                        type: "set_title",
                        session_key: key(),
                        title: title().trim() || null,
                      })
                    }
                  >
                    Set title
                  </button>
                  <button
                    type="button"
                    disabled={off()}
                    onClick={async () => {
                      if (off()) return;
                      const seqAtStart = popupInstanceSeq;
                      setBusy("star");
                      setBusySeq(seqAtStart);
                      setErr(null);
                      try {
                        const result = (await p.call({
                          type: "toggle_star",
                          session_key: key(),
                        })) as { starred?: boolean } | undefined;
                        if (popupInstanceSeq === seqAtStart) {
                          const nextStarred = !!result?.starred;
                          setStarredOverride(
                            h().starred === nextStarred ? null : nextStarred,
                          );
                        }
                      } catch (e) {
                        if (popupInstanceSeq === seqAtStart) {
                          setErr(e instanceof Error ? e.message : String(e));
                        }
                      } finally {
                        if (busySeq() === seqAtStart) {
                          setBusy(null);
                          setBusySeq(null);
                        }
                      }
                    }}
                  >
                    {(starredOverride() ?? h().starred) ? "Unpin" : "Pin"}
                  </button>
                </div>
                <div class="pop-section">MCP servers</div>
                <For
                  each={c().mcp_servers}
                  fallback={
                    <div class="muted">No MCP servers configured.</div>
                  }
                >
                  {(s) => (
                    <div class="mcp-item">
                      <div class="row">
                        <span
                          class="mcp-status-dot"
                          data-mcp-status={mcpStatusTone(s)}
                          aria-hidden="true"
                        />
                        <span class="fill truncate">
                          {s.name}{" "}
                          <small class="muted">
                            · {s.enabled ? s.state : "disabled"}
                            {s.tool_count !== undefined
                              ? ` · ${s.tool_count} ${s.tool_count === 1 ? "tool" : "tools"}`
                              : ""}
                          </small>
                        </span>
                        <button
                          type="button"
                          data-mcp-primary={s.name}
                          disabled={off()}
                          onClick={() =>
                            void run(
                              `mcp:${s.name}:${s.enabled ? "disable" : "enable"}`,
                              mcpReq(s.name, s.enabled ? "disable" : "enable"),
                            )
                          }
                        >
                          {s.enabled ? "Disable" : "Enable"}
                        </button>
                        <Show when={s.enabled}>
                          <button
                            type="button"
                            disabled={off()}
                            onClick={() =>
                              void run(
                                `mcp:${s.name}:reconnect`,
                                mcpReq(s.name, "reconnect"),
                              )
                            }
                          >
                            Reconnect
                          </button>
                        </Show>
                      </div>
                      <Show when={s.oauth_required}>
                        <div class="row">
                          <button
                            type="button"
                            disabled={off()}
                            onClick={() =>
                              void run(
                                `mcp:${s.name}:oauth`,
                                mcpReq(s.name, "oauth_start"),
                              )
                            }
                          >
                            Start OAuth
                          </button>
                          <input
                            class="fill"
                            type="text"
                            aria-label="OAuth callback URL"
                            placeholder="callback URL"
                            value={cbs()[s.name] ?? ""}
                            onInput={(e) =>
                              setCbs({
                                ...cbs(),
                                [s.name]: e.currentTarget.value,
                              })
                            }
                          />
                          <button
                            type="button"
                            disabled={
                              off() || (cbs()[s.name] ?? "").trim() === ""
                            }
                            onClick={() =>
                              void run(
                                `mcp:${s.name}:callback`,
                                mcpReq(
                                  s.name,
                                  "oauth_callback",
                                  (cbs()[s.name] ?? "").trim(),
                                ),
                              )
                            }
                          >
                            Complete OAuth
                          </button>
                        </div>
                      </Show>
                    </div>
                  )}
                </For>
                <details data-session-info-disclosure>
                  <summary>Session info</summary>
                  <div class="row">
                    <button
                      type="button"
                      onClick={() =>
                        void run("tools", {
                          type: "get_effective_tools",
                          session_key: key(),
                        })
                      }
                    >
                      Effective tools
                    </button>
                    <button
                      type="button"
                      onClick={() =>
                        void run("lsp", {
                          type: "lsp_status",
                          session_key: key(),
                        })
                      }
                    >
                      Language servers
                    </button>
                  </div>
                  <div class="pop-section">VFS</div>
                  <div class="row">
                    <input
                      class="fill"
                      aria-label="VFS path"
                      value={vfsPath()}
                      onInput={(e) => setVfsPath(e.currentTarget.value)}
                    />
                    <button
                      type="button"
                      disabled={off()}
                      onClick={() =>
                        void run("vfs", {
                          type: "read_vfs",
                          session_key: key(),
                          path: vfsPath().trim(),
                        })
                      }
                    >
                      Inspect VFS
                    </button>
                  </div>
                  <div class="pop-section">Model options</div>
                  <pre class="muted">
                    {JSON.stringify(h().model_options, null, 2)}
                  </pre>
                  <div class="pop-section">Plugins</div>
                  <pre class="muted">
                    {JSON.stringify(c().plugins, null, 2)}
                  </pre>
                </details>
              </>
            }
          >
            <div class="pop-head row">
              <button type="button" onClick={() => openPopup("settings")}>
                <ChevronLeft />
                Back
              </button>
              <span class="fill">Advanced</span>
              <button
                type="button"
                title="Close"
                aria-label="Close"
                onClick={() => openPopup("", true)}
              >
                <X />
              </button>
            </div>
            <SwitchRow
              checked={
                h().notification_autodrain_known !== false &&
                h().notification_autodrain
              }
              disabled={off()}
              label={
                h().notification_autodrain_known === false
                  ? "Notification autodrain (unknown)"
                  : "Notification autodrain"
              }
              attrs={{ "data-autodrain-switch": "" }}
              onChange={(enabled) =>
                void run("autodrain", {
                  type: "set_autodrain",
                  session_key: key(),
                  enabled,
                })
              }
            />
            <div class="row">
              <button
                type="button"
                data-reload-daemon
                disabled={off()}
                onClick={() => {
                  openPopup("", true);
                  void p
                    .call({
                      type: "reload_daemon",
                      session_key: key(),
                    })
                    .catch(() => {
                      // pt-core surfaces reload failures through header.reload_status.
                    });
                }}
              >
                Reload daemon
              </button>
              <button
                type="button"
                disabled={off()}
                onClick={() =>
                  void run("reset-shell", {
                    type: "reset_shell",
                    session_key: key(),
                  })
                }
              >
                Reset shell
              </button>
            </div>
            <p class="muted pop-note" data-reload-scope-note>
              Config reload updates daemon config and plugins. It does not
              rotate live credentials or shell-only changes without restarting.
            </p>
            <details>
              <summary>Model options</summary>
              <div class="row">
                <input
                  class="fill"
                  type="text"
                  aria-label="Option key"
                  placeholder="Option key"
                  value={optKey()}
                  onInput={(e) => setOptKey(e.currentTarget.value)}
                />
                <button
                  type="button"
                  class="primary"
                  disabled={off() || optKey().trim() === ""}
                  onClick={saveOption}
                >
                  Set option
                </button>
              </div>
              <textarea
                rows={2}
                aria-label="Option JSON value"
                value={optJson()}
                onInput={(e) => setOptJson(e.currentTarget.value)}
              />
            </details>
            <div class="pop-section">Export</div>
            <div class="row">
              <button
                type="button"
                data-export-session="html"
                disabled={off()}
                onClick={() =>
                  void run("export-html", {
                    type: "export_session",
                    session_key: key(),
                    format: "html",
                  })
                }
              >
                Export HTML
              </button>
              <button
                type="button"
                data-export-session="tar"
                disabled={off()}
                onClick={() =>
                  void run("export-tar", {
                    type: "export_session",
                    session_key: key(),
                    format: "tar",
                  })
                }
              >
                Export tar
              </button>
            </div>
          </Show>
          <Show when={err()}>{(m) => <div class="error">{m()}</div>}</Show>
          <Show when={out()}>{(m) => <pre class="muted">{m()}</pre>}</Show>
          </div>
        </Portal>
      </Show>

      <div class="compose-bar-left row">
        {p.leading}
        <button
          type="button"
          class="foot-pill compose-facet-pill"
          classList={{
            chosen: popup() === "facet",
            gold: h().active_facet === "plan",
            muted: isDraft() && !h().active_facet,
          }}
          data-popup-trigger="facet"
          title={shortcutTitle("Switch facet", pretty(binding("facetMenu")))}
          onClick={() => togglePopup("facet")}
        >
          {h().active_facet || "Project default"}
        </button>

        <button
          type="button"
          class="foot-pill compose-model-btn truncate"
          classList={{
            chosen: popup() === "model",
            muted: isDraft() && !h().active_model,
          }}
          data-popup-trigger="model"
          title={shortcutTitle(
            "Switch model & effort",
            pretty(binding("modelMenu")),
          )}
          onClick={() => togglePopup("model")}
        >
          <span class="compose-model-name truncate">
            {h().active_model || "Project default"}
          </span>
          <Show when={h().reasoning_effort}>
            <span class="compose-model-effort">{h().reasoning_effort}</span>
          </Show>
          <ChevronDown class="compose-model-chevron" />
        </button>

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
          title="Switch permission mode"
          onClick={() => togglePopup("permissions")}
        >
          {permissionLabel(h().permission_monitor)}
        </button>
      </div>

      <div class="compose-bar-right row">
        <button
          type="button"
          class="foot-pill compose-settings-pill"
          classList={{
            chosen: popup() === "settings" || popup() === "advanced",
          }}
          data-popup-trigger="settings"
          title={shortcutTitle(
            "Open Session settings",
            pretty(binding("mcpMenu")),
          )}
          aria-label="Session settings"
          onClick={() => togglePopup("settings")}
        >
          <SlidersHorizontal />
          <Show when={c().mcp_servers.length > 0}>
            <span class="compose-bar-label">MCP</span>
          </Show>
        </button>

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
