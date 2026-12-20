import { createEffect, createSignal, onCleanup, onMount, Show } from "solid-js";
import { Portal } from "solid-js/web";

export const TOOLTIP_OPEN_DELAY_MS = 150;
export const TOOLTIP_SKIP_DELAY_MS = 300;
const VIEWPORT_MARGIN = 8;
const ANCHOR_GAP = 8;

const TOOLTIP_TARGET_SELECTOR =
  "[data-tooltip], [title], [data-pt-title-stash]";
const EXCLUDED_ANCESTOR_SELECTOR =
  ".session, .chip, [data-tooltip-ignore], [data-pt-tooltip], [data-summary-tooltip], .summary-tooltip";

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

function isShortcutChord(candidate: string): boolean {
  const s = candidate.trim();
  if (!s || s.length > 24) return false;
  if (MODIFIER_GLYPH_RE.test(s)) return true;
  if (MODIFIER_WORD_CHORD_RE.test(s)) return true;
  if (STANDALONE_KEY_RE.test(s)) return true;
  return false;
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
  const target = node.closest<HTMLElement>(TOOLTIP_TARGET_SELECTOR);
  if (!target) return null;
  if (target.closest(EXCLUDED_ANCESTOR_SELECTOR)) return null;
  return target;
}

function readTooltipContent(target: HTMLElement): ParsedTooltip | null {
  const raw =
    target.getAttribute("data-tooltip") ??
    target.getAttribute("data-pt-title-stash") ??
    target.getAttribute("title") ??
    "";
  const explicitShortcut =
    target.getAttribute("data-tooltip-shortcut") ?? undefined;
  return parseTooltipContent(raw, explicitShortcut);
}

function computePosition(
  anchor: DOMRect,
  box: DOMRect,
): { left: number; top: number; placement: "top" | "bottom" } {
  const vw = window.innerWidth;
  const vh = window.innerHeight;

  const rawLeft = anchor.left + anchor.width / 2 - box.width / 2;
  const maxLeft = Math.max(VIEWPORT_MARGIN, vw - box.width - VIEWPORT_MARGIN);
  const left = Math.round(Math.min(Math.max(VIEWPORT_MARGIN, rawLeft), maxLeft));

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
  const top = Math.round(Math.min(Math.max(VIEWPORT_MARGIN, rawTop), maxTop));

  return { left, top, placement };
}

export function TooltipHost(props: {
  mount?: () => HTMLElement | undefined;
}) {
  const [tip, setTip] = createSignal<ActiveTooltip | null>(null);

  let tooltipEl: HTMLDivElement | undefined;
  let pendingTarget: HTMLElement | null = null;
  let activeTarget: HTMLElement | null = null;
  let stashedTarget: HTMLElement | null = null;
  let openTimer: number | undefined;
  let lastClosedAt = 0;

  function clearOpenTimer() {
    if (openTimer !== undefined) {
      window.clearTimeout(openTimer);
      openTimer = undefined;
    }
  }

  function restoreTitle(el?: HTMLElement | null) {
    const target = el ?? stashedTarget;
    if (!target) return;
    if (target.hasAttribute("data-pt-title-stash")) {
      const stashed = target.getAttribute("data-pt-title-stash") ?? "";
      target.removeAttribute("data-pt-title-stash");
      if (!target.hasAttribute("title")) {
        target.setAttribute("title", stashed);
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
        el.setAttribute("data-pt-title-stash", t);
        el.removeAttribute("title");
        stashedTarget = el;
      }
    } else if (el.hasAttribute("data-pt-title-stash")) {
      stashedTarget = el;
    }
  }

  function showNow(target: HTMLElement, content: ParsedTooltip) {
    activeTarget = target;
    setTip({
      target,
      label: content.label,
      shortcut: content.shortcut,
    });
  }

  function dismiss(keepWarm: boolean) {
    clearOpenTimer();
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

    const content = readTooltipContent(target);
    if (!content) {
      dismiss(activeTarget !== null);
      return;
    }

    const wasActive = activeTarget !== null;
    if (wasActive) {
      lastClosedAt = Date.now();
      restoreTitle(activeTarget);
      activeTarget = null;
    }
    if (pendingTarget) {
      clearOpenTimer();
      restoreTitle(pendingTarget);
      pendingTarget = null;
    }

    stashTitle(target);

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
      if (pendingTarget !== target || !target.isConnected) {
        if (pendingTarget === target) pendingTarget = null;
        restoreTitle(target);
        return;
      }
      pendingTarget = null;
      const fresh = readTooltipContent(target);
      if (!fresh) {
        restoreTitle(target);
        return;
      }
      showNow(target, fresh);
    }, TOOLTIP_OPEN_DELAY_MS);
  }

  function onPointerOver(e: PointerEvent) {
    if (e.pointerType === "touch") return;
    const candidate = findTooltipTarget(e.target);
    if (!candidate) {
      if (activeTarget || pendingTarget) {
        dismiss(activeTarget !== null);
      }
      return;
    }
    scheduleFor(candidate);
  }

  function onPointerOut(e: PointerEvent) {
    if (e.pointerType === "touch") return;
    const current = activeTarget ?? pendingTarget;
    if (!current) return;
    if (!(e.target instanceof Node) || !current.contains(e.target)) return;
    if (e.relatedTarget instanceof Node && current.contains(e.relatedTarget)) {
      return;
    }
    dismiss(activeTarget === current);
  }

  function onFocusIn(e: FocusEvent) {
    const candidate = findTooltipTarget(e.target);
    if (!candidate) return;
    let focusVisible = false;
    try {
      focusVisible = candidate.matches(":focus-visible");
    } catch {
      focusVisible = false;
    }
    if (!focusVisible) return;
    scheduleFor(candidate);
  }

  function onFocusOut(e: FocusEvent) {
    const current = activeTarget ?? pendingTarget;
    if (!current) return;
    if (!(e.target instanceof Node) || !current.contains(e.target)) return;
    if (e.relatedTarget instanceof Node && current.contains(e.relatedTarget)) {
      return;
    }
    dismiss(false);
  }

  function onKeyDown(e: KeyboardEvent) {
    if (e.key === "Escape") {
      dismiss(false);
    }
  }

  function onDismissImmediate() {
    if (activeTarget || pendingTarget || stashedTarget || tip()) {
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
      requestAnimationFrame(() => {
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
    document.addEventListener("pointerover", onPointerOver, true);
    document.addEventListener("pointerout", onPointerOut, true);
    document.addEventListener("pointerdown", onDismissImmediate, true);
    document.addEventListener("click", onDismissImmediate, true);
    document.addEventListener("focusin", onFocusIn, true);
    document.addEventListener("focusout", onFocusOut, true);
    document.addEventListener("keydown", onKeyDown, true);
    window.addEventListener("scroll", onDismissImmediate, true);
    window.addEventListener("blur", onDismissImmediate);
    window.addEventListener("resize", onDismissImmediate);

    onCleanup(() => {
      document.removeEventListener("pointerover", onPointerOver, true);
      document.removeEventListener("pointerout", onPointerOut, true);
      document.removeEventListener("pointerdown", onDismissImmediate, true);
      document.removeEventListener("click", onDismissImmediate, true);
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
