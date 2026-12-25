import { createEffect, createSignal, onCleanup, onMount, Show } from "solid-js";
import { Portal } from "solid-js/web";

export const TOOLTIP_OPEN_DELAY_MS = 300;
export const TOOLTIP_SKIP_DELAY_MS = 300;
export const TOOLTIP_CLOSE_DELAY_MS = 150;
const VIEWPORT_MARGIN = 8;
const ANCHOR_GAP = 8;

const TOOLTIP_TARGET_SELECTOR =
  "[data-tooltip], [title], [data-pt-title-stash]";
const EXCLUDED_ANCESTOR_SELECTOR =
  ".chip, [data-tooltip-ignore], [data-pt-tooltip], [data-summary-tooltip], .summary-tooltip";

const MODIFIER_GLYPH_RE = /[⌘⇧⌥⌃]/;
const MODIFIER_WORD_CHORD_RE =
  /^(?:Cmd|Ctrl|Control|Alt|Opt|Option|Shift|Meta)(?:\+(?:Cmd|Ctrl|Control|Alt|Opt|Option|Shift|Meta))*\+\S+$/i;
const STANDALONE_KEY_RE =
  /^(?:Esc|Escape|Enter|Return|Tab|Space|Backspace|Delete|Del|Home|End|PageUp|PageDown|Left arrow|Right arrow|Up arrow|Down arrow|F(?:[1-9]|1[0-2])|[a-zA-Z])$/i;

export interface ParsedTooltip {
  label: string;
  shortcut?: string;
}

interface ActiveTooltip {
  target: HTMLElement;
  label: string;
  shortcut?: string;
}

interface TooltipHostController {
  showForElement: (target: HTMLElement) => void;
  toggleForElement: (target: HTMLElement) => void;
}

const activeTooltipHosts = new Set<TooltipHostController>();

export function showTooltipForElement(target: HTMLElement): void {
  for (const host of activeTooltipHosts) {
    host.showForElement(target);
  }
}

export function toggleTooltipForElement(target: HTMLElement): void {
  for (const host of activeTooltipHosts) {
    host.toggleForElement(target);
  }
}

function isShortcutChord(candidate: string): boolean {
  const s = candidate.trim();
  if (!s || s.length > 24) return false;
  if (MODIFIER_GLYPH_RE.test(s)) return true;
  if (MODIFIER_WORD_CHORD_RE.test(s)) return true;
  if (STANDALONE_KEY_RE.test(s)) return true;
  return false;
}

export function shortcutTitle(label: string, chord?: string | null): string {
  const trimmed = chord?.trim();
  return trimmed ? `${label} (${trimmed})` : label;
}

export function parseTooltipContent(
  raw: string,
  explicitShortcut?: string,
): ParsedTooltip | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;

  const explicit = explicitShortcut?.trim();
  if (explicit) {
    return { label: trimmed, shortcut: explicit };
  }

  // Match trailing " · <chord>"
  const dotMatch = trimmed.match(/^(.*\S)\s+·\s+([^·]+)$/);
  if (dotMatch) {
    const [, head, chord] = dotMatch;
    if (isShortcutChord(chord)) {
      return { label: head.trim(), shortcut: chord.trim() };
    }
  }

  // Match trailing " (<chord>)"
  const parenMatch = trimmed.match(/^(.*\S)\s+\(([^()]+)\)$/);
  if (parenMatch) {
    const [, head, chord] = parenMatch;
    if (isShortcutChord(chord)) {
      return { label: head.trim(), shortcut: chord.trim() };
    }
  }

  return { label: trimmed };
}

function findTooltipTarget(node: EventTarget | null): HTMLElement | null {
  if (!(node instanceof Element)) return null;
  if (node.closest(EXCLUDED_ANCESTOR_SELECTOR)) return null;
  const target = node.closest<HTMLElement>(TOOLTIP_TARGET_SELECTOR);
  if (!target) return null;
  if (
    target.closest(".session") &&
    !target.matches(".session-pin, .session-unsnooze, .archive")
  ) {
    return null;
  }
  return target;
}

function findTooltipToggle(node: EventTarget | null): HTMLElement | null {
  if (!(node instanceof Element)) return null;
  return node.closest<HTMLElement>("[data-tooltip-toggle]");
}

function readTooltipContent(target: HTMLElement): ParsedTooltip | null {
  const dataTooltip = target.getAttribute("data-tooltip");
  let raw: string;
  if (dataTooltip !== null) {
    raw = dataTooltip;
  } else if (target.hasAttribute("data-pt-title-stash")) {
    const liveTitle = target.getAttribute("title");
    raw =
      liveTitle && liveTitle.trim().length > 0
        ? liveTitle
        : (target.getAttribute("data-pt-title-stash") ?? "");
  } else {
    raw = target.getAttribute("title") ?? "";
  }
  const explicitShortcut =
    target.getAttribute("data-tooltip-shortcut") ?? undefined;
  return parseTooltipContent(raw, explicitShortcut);
}

function parseAriaTokens(raw: string | null): string[] {
  if (!raw) return [];
  return raw.trim().split(/\s+/).filter(Boolean);
}

function attachDescribedBy(el: HTMLElement, id: string) {
  const tokens = parseAriaTokens(el.getAttribute("aria-describedby"));
  if (!tokens.includes(id)) {
    tokens.push(id);
    el.setAttribute("aria-describedby", tokens.join(" "));
  }
}

function detachDescribedBy(el: HTMLElement, id: string) {
  const raw = el.getAttribute("aria-describedby");
  if (raw === null) return;
  const tokens = parseAriaTokens(raw).filter((t) => t !== id);
  if (tokens.length > 0) {
    el.setAttribute("aria-describedby", tokens.join(" "));
  } else {
    el.removeAttribute("aria-describedby");
  }
}

let nextTooltipHostId = 0;

function computePosition(
  anchor: DOMRect,
  box: DOMRect,
): { left: number; top: number; placement: "top" | "bottom" } {
  const vw = window.innerWidth;
  const vh = window.innerHeight;

  const rawLeft = anchor.left + anchor.width / 2 - box.width / 2;
  const maxLeft = Math.max(VIEWPORT_MARGIN, vw - box.width - VIEWPORT_MARGIN);
  const left = Math.floor(Math.min(Math.max(VIEWPORT_MARGIN, rawLeft), maxLeft));

  const topAbove = anchor.top - box.height - ANCHOR_GAP;
  const topBelow = anchor.bottom + ANCHOR_GAP;
  let placement: "top" | "bottom" = "top";
  let rawTop = topAbove;

  if (topAbove < VIEWPORT_MARGIN) {
    const spaceAbove = anchor.top - VIEWPORT_MARGIN;
    const spaceBelow = vh - anchor.bottom - VIEWPORT_MARGIN;
    if (spaceBelow >= box.height + ANCHOR_GAP || spaceBelow >= spaceAbove) {
      placement = "bottom";
      rawTop = topBelow;
    }
  }

  const maxTop = Math.max(VIEWPORT_MARGIN, vh - box.height - VIEWPORT_MARGIN);
  const top = Math.floor(Math.min(Math.max(VIEWPORT_MARGIN, rawTop), maxTop));

  return { left, top, placement };
}

export function TooltipHost(props: {
  mount?: () => HTMLElement | undefined;
}) {
  const tooltipId = `pt-tooltip-${++nextTooltipHostId}`;
  const [tip, setTip] = createSignal<ActiveTooltip | null>(null);

  let tooltipEl: HTMLDivElement | undefined;
  let pendingTarget: HTMLElement | null = null;
  let activeTarget: HTMLElement | null = null;
  let pinnedTarget: HTMLElement | null = null;
  let stashedTarget: HTMLElement | null = null;
  let describedTarget: HTMLElement | null = null;
  let observedTarget: HTMLElement | null = null;
  let openTimer: number | undefined;
  let closeTimer: number | undefined;
  let positionRaf: number | undefined;
  let lastClosedAt = 0;
  let pointerInTooltip = false;
  let pointerDownInTooltip = false;
  let selectingInTooltip = false;

  let targetAttrObserver: MutationObserver | null = null;
  let disconnectObserver: MutationObserver | null = null;

  function clearOpenTimer() {
    if (openTimer !== undefined) {
      window.clearTimeout(openTimer);
      openTimer = undefined;
    }
  }

  function clearCloseTimer() {
    if (closeTimer !== undefined) {
      window.clearTimeout(closeTimer);
      closeTimer = undefined;
    }
  }

  function hasSelectionInsideTooltip(): boolean {
    if (!tooltipEl || !tooltipEl.isConnected) return false;
    const sel =
      typeof window.getSelection === "function" ? window.getSelection() : null;
    if (!sel || sel.isCollapsed || sel.toString().length === 0) return false;
    const anchorIn =
      sel.anchorNode !== null && tooltipEl.contains(sel.anchorNode);
    const focusIn = sel.focusNode !== null && tooltipEl.contains(sel.focusNode);
    return anchorIn || focusIn;
  }

  function isTooltipSelectionProtected(): boolean {
    return (
      activeTarget !== null &&
      (selectingInTooltip || hasSelectionInsideTooltip())
    );
  }

  function scheduleClose(keepWarm: boolean) {
    clearCloseTimer();
    closeTimer = window.setTimeout(() => {
      closeTimer = undefined;
      if (pointerInTooltip || isTooltipSelectionProtected()) return;
      dismiss(keepWarm);
    }, TOOLTIP_CLOSE_DELAY_MS);
  }

  function clearPositionRaf() {
    if (positionRaf !== undefined) {
      window.cancelAnimationFrame(positionRaf);
      positionRaf = undefined;
    }
  }

  function clearDescribedBy(el?: HTMLElement | null) {
    const target = el ?? describedTarget;
    if (!target) return;
    detachDescribedBy(target, tooltipId);
    if (target === describedTarget) {
      describedTarget = null;
    }
  }

  function applyDescribedBy(el: HTMLElement) {
    if (describedTarget && describedTarget !== el) {
      detachDescribedBy(describedTarget, tooltipId);
    }
    attachDescribedBy(el, tooltipId);
    describedTarget = el;
  }

  function stopObservingTarget() {
    if (targetAttrObserver) {
      const pendingRecords = targetAttrObserver.takeRecords();
      if (
        observedTarget &&
        pendingRecords.some((r) => r.attributeName === "title") &&
        (!observedTarget.hasAttribute("title") ||
          (observedTarget.getAttribute("title") ?? "").trim().length === 0)
      ) {
        observedTarget.removeAttribute("data-pt-title-stash");
        if (stashedTarget === observedTarget) {
          stashedTarget = null;
        }
      }
      targetAttrObserver.disconnect();
      targetAttrObserver = null;
    }
    if (disconnectObserver) {
      disconnectObserver.takeRecords();
      disconnectObserver.disconnect();
      disconnectObserver = null;
    }
    observedTarget = null;
  }

  function suppressNativeTitle(el: HTMLElement, value: string) {
    el.setAttribute("data-pt-title-stash", value);
    if (el.getAttribute("title") !== "") {
      el.setAttribute("title", "");
    }
    if (observedTarget === el && targetAttrObserver) {
      targetAttrObserver.takeRecords();
    }
    stashedTarget = el;
  }

  function restoreTitle(el?: HTMLElement | null) {
    const target = el ?? stashedTarget;
    if (!target) return;
    if (target.hasAttribute("data-pt-title-stash")) {
      const stashed = target.getAttribute("data-pt-title-stash") ?? "";
      target.removeAttribute("data-pt-title-stash");
      if (target.getAttribute("title") === "") {
        target.setAttribute("title", stashed);
        if (observedTarget === target && targetAttrObserver) {
          targetAttrObserver.takeRecords();
        }
      }
    }
    if (target === stashedTarget) {
      stashedTarget = null;
    }
  }

  function stashTitle(el: HTMLElement) {
    if (stashedTarget && stashedTarget !== el) {
      restoreTitle(stashedTarget);
    }
    if (el.hasAttribute("title") && !el.hasAttribute("data-pt-title-stash")) {
      const t = el.getAttribute("title");
      if (t !== null) {
        suppressNativeTitle(el, t);
      }
    } else if (el.hasAttribute("data-pt-title-stash")) {
      stashedTarget = el;
    }
  }

  function handleObservedAttrMutations(
    target: HTMLElement,
    records: MutationRecord[],
  ) {
    if (target !== observedTarget || records.length === 0) return;

    let titleMutated = false;
    let tooltipAttrMutated = false;
    for (const r of records) {
      if (r.attributeName === "title") titleMutated = true;
      if (
        r.attributeName === "data-tooltip" ||
        r.attributeName === "data-tooltip-shortcut"
      ) {
        tooltipAttrMutated = true;
      }
    }

    if (titleMutated) {
      const hasAuthorTitle = target.hasAttribute("title");
      const authorTitle = target.getAttribute("title");
      if (
        hasAuthorTitle &&
        authorTitle !== null &&
        authorTitle.trim().length > 0
      ) {
        suppressNativeTitle(target, authorTitle);
      } else {
        target.removeAttribute("data-pt-title-stash");
        if (stashedTarget === target) {
          stashedTarget = null;
        }
        if (!target.hasAttribute("data-tooltip")) {
          dismiss(false);
          return;
        }
      }
    }

    if (!target.isConnected) {
      dismiss(false);
      return;
    }

    if (!titleMutated && !tooltipAttrMutated) return;

    const next = readTooltipContent(target);
    if (!next) {
      dismiss(false);
      return;
    }

    if (activeTarget === target) {
      setTip({
        target,
        label: next.label,
        shortcut: next.shortcut,
      });
    }
  }

  function startObservingTarget(target: HTMLElement) {
    stopObservingTarget();
    observedTarget = target;

    targetAttrObserver = new MutationObserver((records) => {
      handleObservedAttrMutations(target, records);
    });
    targetAttrObserver.observe(target, {
      attributes: true,
      attributeFilter: ["title", "data-tooltip", "data-tooltip-shortcut"],
    });

    const root = target.getRootNode();
    const observeRoot =
      root instanceof Document ? (root.documentElement ?? root) : root;
    disconnectObserver = new MutationObserver(() => {
      if (observedTarget === target && !target.isConnected) {
        dismiss(false);
      }
    });
    disconnectObserver.observe(observeRoot, {
      childList: true,
      subtree: true,
    });
  }

  function showNow(target: HTMLElement, content: ParsedTooltip) {
    activeTarget = target;
    applyDescribedBy(target);
    setTip({
      target,
      label: content.label,
      shortcut: content.shortcut,
    });
  }

  function dismiss(keepWarm: boolean) {
    clearOpenTimer();
    clearCloseTimer();
    clearPositionRaf();
    stopObservingTarget();
    clearDescribedBy();
    pointerInTooltip = false;
    pointerDownInTooltip = false;
    selectingInTooltip = false;
    pinnedTarget = null;
    if (activeTarget) {
      lastClosedAt = keepWarm ? Date.now() : 0;
      restoreTitle(activeTarget);
      activeTarget = null;
    } else if (!keepWarm) {
      lastClosedAt = 0;
    }
    if (pendingTarget) {
      restoreTitle(pendingTarget);
      pendingTarget = null;
    }
    restoreTitle(stashedTarget);
    setTip(null);
  }

  function scheduleFor(target: HTMLElement) {
    if (target === activeTarget || target === pendingTarget) return;
    if (!target.isConnected) {
      dismiss(false);
      return;
    }

    const content = readTooltipContent(target);
    if (!content) {
      dismiss(activeTarget !== null);
      return;
    }

    const wasActive = activeTarget !== null;
    clearOpenTimer();
    clearPositionRaf();
    stopObservingTarget();
    clearDescribedBy();
    pinnedTarget = null;
    if (wasActive) {
      lastClosedAt = Date.now();
      restoreTitle(activeTarget);
      activeTarget = null;
    }
    if (pendingTarget) {
      restoreTitle(pendingTarget);
      pendingTarget = null;
    }
    restoreTitle(stashedTarget);

    stashTitle(target);
    startObservingTarget(target);

    const warm =
      wasActive ||
      (lastClosedAt > 0 && Date.now() - lastClosedAt <= TOOLTIP_SKIP_DELAY_MS);
    if (warm) {
      showNow(target, content);
      return;
    }

    pendingTarget = target;
    openTimer = window.setTimeout(() => {
      openTimer = undefined;
      if (targetAttrObserver && observedTarget === target) {
        handleObservedAttrMutations(target, targetAttrObserver.takeRecords());
      }
      if (pendingTarget !== target) return;
      if (!target.isConnected) {
        dismiss(false);
        return;
      }
      pendingTarget = null;
      const fresh = readTooltipContent(target);
      if (!fresh) {
        dismiss(false);
        return;
      }
      showNow(target, fresh);
    }, TOOLTIP_OPEN_DELAY_MS);
  }

  function openImmediate(target: HTMLElement, pin: boolean) {
    if (!target.isConnected) {
      dismiss(false);
      return;
    }
    const content = readTooltipContent(target);
    if (!content) {
      dismiss(false);
      return;
    }
    clearOpenTimer();
    clearCloseTimer();
    clearPositionRaf();
    if (activeTarget && activeTarget !== target) {
      stopObservingTarget();
      clearDescribedBy();
      restoreTitle(activeTarget);
      activeTarget = null;
    }
    if (pendingTarget && pendingTarget !== target) {
      restoreTitle(pendingTarget);
      pendingTarget = null;
    } else if (pendingTarget === target) {
      pendingTarget = null;
    }
    if (stashedTarget && stashedTarget !== target) {
      restoreTitle(stashedTarget);
    }
    stashTitle(target);
    if (observedTarget !== target) {
      startObservingTarget(target);
    }
    pinnedTarget = pin ? target : null;
    showNow(target, content);
  }

  function toggleForElement(target: HTMLElement) {
    if (activeTarget === target && pinnedTarget === target) {
      dismiss(false);
      return;
    }
    openImmediate(target, true);
  }

  function onPointerOver(e: PointerEvent) {
    if (e.pointerType === "touch") return;
    if (tooltipEl && e.target instanceof Node && tooltipEl.contains(e.target)) {
      pointerInTooltip = true;
      clearCloseTimer();
      return;
    }
    pointerInTooltip = false;
    if (isTooltipSelectionProtected()) {
      clearCloseTimer();
      return;
    }
    const candidate = findTooltipTarget(e.target);
    if (!candidate) {
      if (pendingTarget) {
        dismiss(false);
      } else if (activeTarget && pinnedTarget !== activeTarget) {
        if (closeTimer === undefined) {
          scheduleClose(true);
        }
      }
      return;
    }
    if (candidate === activeTarget) {
      clearCloseTimer();
      return;
    }
    if (pinnedTarget && activeTarget === pinnedTarget) {
      clearCloseTimer();
      return;
    }
    clearCloseTimer();
    scheduleFor(candidate);
  }

  function onPointerOut(e: PointerEvent) {
    if (e.pointerType === "touch") return;
    const targetNode = e.target instanceof Node ? e.target : null;
    const relatedNode = e.relatedTarget instanceof Node ? e.relatedTarget : null;
    if (!targetNode) return;

    if (tooltipEl && tooltipEl.contains(targetNode)) {
      if (relatedNode && tooltipEl.contains(relatedNode)) {
        return;
      }
      pointerInTooltip = false;
      if (relatedNode && activeTarget && activeTarget.contains(relatedNode)) {
        clearCloseTimer();
        return;
      }
      if (
        activeTarget &&
        pinnedTarget !== activeTarget &&
        !isTooltipSelectionProtected()
      ) {
        scheduleClose(true);
      }
      return;
    }

    const current = activeTarget ?? pendingTarget;
    if (!current) return;
    if (!current.contains(targetNode)) return;
    if (relatedNode && current.contains(relatedNode)) {
      return;
    }
    if (relatedNode && tooltipEl && tooltipEl.contains(relatedNode)) {
      pointerInTooltip = true;
      clearCloseTimer();
      return;
    }
    if (activeTarget === current) {
      if (pinnedTarget !== current && !isTooltipSelectionProtected()) {
        scheduleClose(true);
      }
    } else {
      dismiss(false);
    }
  }

  function onPointerDown(e: PointerEvent) {
    if (tooltipEl && e.target instanceof Node && tooltipEl.contains(e.target)) {
      pointerDownInTooltip = true;
      selectingInTooltip = true;
      clearCloseTimer();
      return;
    }
    pointerDownInTooltip = false;
    selectingInTooltip = false;
    const toggle = findTooltipToggle(e.target);
    if (toggle && (toggle === activeTarget || toggle === pendingTarget)) {
      return;
    }
    onDismissImmediate();
  }

  function onPointerUp() {
    selectingInTooltip = false;
  }

  function onPointerCancel() {
    selectingInTooltip = false;
    pointerDownInTooltip = false;
  }

  function onClick(e: MouseEvent) {
    const startedInTooltip = pointerDownInTooltip;
    pointerDownInTooltip = false;
    if (tooltipEl && e.target instanceof Node && tooltipEl.contains(e.target)) {
      clearCloseTimer();
      return;
    }
    if (startedInTooltip && hasSelectionInsideTooltip()) {
      return;
    }
    const toggle = findTooltipToggle(e.target);
    if (toggle && (toggle === activeTarget || toggle === pendingTarget)) {
      return;
    }
    onDismissImmediate();
  }

  function onFocusIn(e: FocusEvent) {
    if (tooltipEl && e.target instanceof Node && tooltipEl.contains(e.target)) {
      return;
    }
    const candidate = findTooltipTarget(e.target);
    if (!candidate) {
      if (activeTarget || pendingTarget) {
        dismiss(false);
      }
      return;
    }
    let focusVisible = false;
    try {
      focusVisible = candidate.matches(":focus-visible");
    } catch {
      focusVisible = false;
    }
    if (!focusVisible) {
      if (
        (activeTarget && candidate !== activeTarget) ||
        (pendingTarget && candidate !== pendingTarget)
      ) {
        dismiss(false);
      }
      return;
    }
    scheduleFor(candidate);
  }

  function onFocusOut(e: FocusEvent) {
    const current = activeTarget ?? pendingTarget;
    if (!current) return;
    if (!(e.target instanceof Node) || !current.contains(e.target)) return;
    if (e.relatedTarget instanceof Node && current.contains(e.relatedTarget)) {
      return;
    }
    if (
      e.relatedTarget instanceof Node &&
      tooltipEl &&
      tooltipEl.contains(e.relatedTarget)
    ) {
      return;
    }
    if (
      e.relatedTarget === null &&
      activeTarget === current &&
      isTooltipSelectionProtected()
    ) {
      return;
    }
    dismiss(false);
  }

  function onKeyDown(e: KeyboardEvent) {
    if (e.key === "Escape") {
      onDismissImmediate();
    }
  }

  function onDismissImmediate() {
    if (
      activeTarget ||
      pendingTarget ||
      stashedTarget ||
      describedTarget ||
      observedTarget ||
      tip()
    ) {
      dismiss(false);
    }
  }

  function positionCurrent(current: ActiveTooltip) {
    if (!tooltipEl || !tooltipEl.isConnected || !current.target.isConnected) {
      return;
    }
    const anchor = current.target.getBoundingClientRect();
    if (anchor.width === 0 && anchor.height === 0) {
      dismiss(false);
      return;
    }
    const box = tooltipEl.getBoundingClientRect();
    if (box.width === 0 && box.height === 0) {
      clearPositionRaf();
      positionRaf = requestAnimationFrame(() => {
        positionRaf = undefined;
        if (tip() === current) positionCurrent(current);
      });
      return;
    }
    const { left, top, placement } = computePosition(anchor, box);
    tooltipEl.style.left = `${left}px`;
    tooltipEl.style.top = `${top}px`;
    tooltipEl.dataset.placement = placement;
    tooltipEl.style.visibility = "visible";
  }

  createEffect(() => {
    const current = tip();
    if (!current) {
      tooltipEl = undefined;
      return;
    }
    positionCurrent(current);
  });

  onMount(() => {
    const controller: TooltipHostController = {
      showForElement: (target) => openImmediate(target, true),
      toggleForElement,
    };
    activeTooltipHosts.add(controller);
    document.addEventListener("pointerover", onPointerOver, true);
    document.addEventListener("pointerout", onPointerOut, true);
    document.addEventListener("pointerdown", onPointerDown, true);
    window.addEventListener("pointerup", onPointerUp, true);
    window.addEventListener("pointercancel", onPointerCancel, true);
    document.addEventListener("click", onClick, true);
    document.addEventListener("focusin", onFocusIn, true);
    document.addEventListener("focusout", onFocusOut, true);
    document.addEventListener("keydown", onKeyDown, true);
    window.addEventListener("scroll", onDismissImmediate, true);
    window.addEventListener("blur", onDismissImmediate);
    window.addEventListener("resize", onDismissImmediate);

    onCleanup(() => {
      activeTooltipHosts.delete(controller);
      document.removeEventListener("pointerover", onPointerOver, true);
      document.removeEventListener("pointerout", onPointerOut, true);
      document.removeEventListener("pointerdown", onPointerDown, true);
      window.removeEventListener("pointerup", onPointerUp, true);
      window.removeEventListener("pointercancel", onPointerCancel, true);
      document.removeEventListener("click", onClick, true);
      document.removeEventListener("focusin", onFocusIn, true);
      document.removeEventListener("focusout", onFocusOut, true);
      document.removeEventListener("keydown", onKeyDown, true);
      window.removeEventListener("scroll", onDismissImmediate, true);
      window.removeEventListener("blur", onDismissImmediate);
      window.removeEventListener("resize", onDismissImmediate);
      dismiss(false);
    });
  });

  return (
    <Show when={tip()}>
      {(current) => (
        <Portal mount={props.mount?.()}>
          <div
            id={tooltipId}
            ref={(el) => {
              tooltipEl = el;
            }}
            class="pt-tooltip"
            data-pt-tooltip=""
            role="tooltip"
            style={{ visibility: "hidden", left: "0px", top: "0px" }}
          >
            <span class="pt-tooltip-label">{current().label}</span>
            <Show when={current().shortcut}>
              {(shortcut) => <kbd class="pt-tooltip-kbd">{shortcut()}</kbd>}
            </Show>
          </div>
        </Portal>
      )}
    </Show>
  );
}
