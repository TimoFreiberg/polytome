// Touch gestures for the phone PWA: swipe-right back navigation and
// swipe-left row actions. Pointer Events work for touch (iOS 13+) and mouse,
// which keeps the gestures testable in desktop browsers.

export const EDGE_PX = 16;
export const SLOP_PX = 10;
export const ROW_ACTION_PX = 96;

const NO_SWIPE_SELECTOR =
  "input, textarea, select, iframe, [contenteditable=''], [contenteditable='true'], [data-no-swipe-back]";

export function isHorizontallyScrollable(el: Element): boolean {
  if (!(el instanceof HTMLElement)) return false;
  if (el.scrollWidth <= el.clientWidth + 1) return false;
  const overflowX = getComputedStyle(el).overflowX;
  return overflowX === "auto" || overflowX === "scroll";
}

/**
 * Back swipes never start inside text inputs, frames, or horizontally
 * scrollable content (code, tables, diff hunks) unless the finger starts in
 * the screen-edge zone, where content never begins.
 */
export function shouldIgnoreBackSwipeStart(
  target: EventTarget | null,
  clientX: number,
  root?: Element,
  edge = EDGE_PX,
): boolean {
  if (!(target instanceof Element)) return true;
  if (target.closest(NO_SWIPE_SELECTOR)) return true;
  if (clientX <= edge) return false;
  for (let el: Element | null = target; el && el !== root; el = el.parentElement) {
    if (el.hasAttribute("data-hscroll") || isHorizontallyScrollable(el)) return true;
  }
  return false;
}

export type DragAxis = "pending" | "horizontal" | "vertical";

export function classifyDrag(dx: number, dy: number, slop = SLOP_PX): DragAxis {
  if (Math.abs(dx) < slop && Math.abs(dy) < slop) return "pending";
  return Math.abs(dx) > Math.abs(dy) * 1.2 ? "horizontal" : "vertical";
}

export function shouldCompleteBack(dx: number, velocity: number, width: number): boolean {
  return dx > width * 0.33 || (dx > 40 && velocity > 0.45);
}

export function rowSwipeSettle(offset: number): "open" | "closed" {
  return offset < -ROW_ACTION_PX / 2 + 4 ? "open" : "closed";
}

export function clampRowOffset(base: number, dx: number): number {
  return Math.max(-ROW_ACTION_PX - 12, Math.min(0, base + dx));
}

export interface BackSwipeOptions {
  enabled: () => boolean;
  onProgress: (dx: number | null) => void;
  onBack: () => void;
}

/** Attach swipe-right-to-go-back to a screen element. Returns a disposer. */
export function attachBackSwipe(el: HTMLElement, opts: BackSwipeOptions): () => void {
  let start: { id: number; x: number; y: number; t: number } | null = null;
  let axis: DragAxis = "pending";
  let lastX = 0;
  let lastT = 0;
  let velocity = 0;

  const reset = () => {
    start = null;
    axis = "pending";
    opts.onProgress(null);
  };
  const down = (e: PointerEvent) => {
    if (!opts.enabled() || !e.isPrimary || start) return;
    if (e.pointerType === "mouse" && e.button !== 0) return;
    if (shouldIgnoreBackSwipeStart(e.target, e.clientX, el)) return;
    start = { id: e.pointerId, x: e.clientX, y: e.clientY, t: e.timeStamp };
    axis = "pending";
    // Edge starts capture immediately so moves over frames still reach us.
    if (e.clientX <= EDGE_PX && !(e.target as Element).closest("button, a, [role='button']")) {
      try {
        el.setPointerCapture(e.pointerId);
      } catch {
        // Capture is best-effort.
      }
    }
    lastX = e.clientX;
    lastT = e.timeStamp;
    velocity = 0;
  };
  const move = (e: PointerEvent) => {
    if (!start || e.pointerId !== start.id) return;
    const dx = e.clientX - start.x;
    const dy = e.clientY - start.y;
    if (axis === "pending") {
      axis = classifyDrag(dx, dy);
      if (axis === "vertical" || (axis === "horizontal" && dx < 0)) {
        start = null;
        axis = "pending";
        return;
      }
      if (axis === "horizontal") {
        try {
          el.setPointerCapture(e.pointerId);
        } catch {
          // Capture is best-effort.
        }
      }
    }
    if (axis !== "horizontal") return;
    const dt = Math.max(1, e.timeStamp - lastT);
    velocity = (e.clientX - lastX) / dt;
    lastX = e.clientX;
    lastT = e.timeStamp;
    opts.onProgress(Math.max(0, dx));
    e.preventDefault();
  };
  const up = (e: PointerEvent) => {
    if (!start || e.pointerId !== start.id) return;
    const dx = e.clientX - start.x;
    const engaged = axis === "horizontal";
    reset();
    if (engaged) {
      suppressNextClick(el);
      if (e.type === "pointerup" && shouldCompleteBack(dx, velocity, el.clientWidth || 390)) opts.onBack();
    }
  };
  el.addEventListener("pointerdown", down);
  el.addEventListener("pointermove", move);
  el.addEventListener("pointerup", up);
  el.addEventListener("pointercancel", up);
  return () => {
    el.removeEventListener("pointerdown", down);
    el.removeEventListener("pointermove", move);
    el.removeEventListener("pointerup", up);
    el.removeEventListener("pointercancel", up);
  };
}

export function suppressNextClick(el: HTMLElement) {
  const stop = (ev: Event) => {
    ev.preventDefault();
    ev.stopPropagation();
  };
  el.addEventListener("click", stop, { capture: true, once: true });
  setTimeout(() => el.removeEventListener("click", stop, true), 80);
}

export interface RowSwipeOptions {
  isOpen: () => boolean;
  onDrag: (offset: number | null) => void;
  onSettle: (state: "open" | "closed") => void;
}

/** Swipe left on a session row to reveal its Archive action. */
export function attachRowSwipe(el: HTMLElement, opts: RowSwipeOptions): () => void {
  let start: { id: number; x: number; y: number; base: number } | null = null;
  let axis: DragAxis = "pending";
  const down = (e: PointerEvent) => {
    if (!e.isPrimary || (e.pointerType === "mouse" && e.button !== 0)) return;
    start = { id: e.pointerId, x: e.clientX, y: e.clientY, base: opts.isOpen() ? -ROW_ACTION_PX : 0 };
    axis = "pending";
  };
  const move = (e: PointerEvent) => {
    if (!start || e.pointerId !== start.id) return;
    const dx = e.clientX - start.x;
    const dy = e.clientY - start.y;
    if (axis === "pending") {
      axis = classifyDrag(dx, dy);
      if (axis === "vertical") {
        start = null;
        return;
      }
      if (axis === "horizontal") {
        try {
          el.setPointerCapture(e.pointerId);
        } catch {
          // Capture is best-effort.
        }
      }
    }
    if (axis !== "horizontal") return;
    opts.onDrag(clampRowOffset(start.base, dx));
    e.preventDefault();
  };
  const up = (e: PointerEvent) => {
    if (!start || e.pointerId !== start.id) return;
    const engaged = axis === "horizontal";
    const offset = clampRowOffset(start.base, e.clientX - start.x);
    start = null;
    axis = "pending";
    opts.onDrag(null);
    if (!engaged) return;
    suppressNextClick(el);
    opts.onSettle(e.type === "pointerup" ? rowSwipeSettle(offset) : opts.isOpen() ? "open" : "closed");
  };
  el.addEventListener("pointerdown", down);
  el.addEventListener("pointermove", move);
  el.addEventListener("pointerup", up);
  el.addEventListener("pointercancel", up);
  return () => {
    el.removeEventListener("pointerdown", down);
    el.removeEventListener("pointermove", move);
    el.removeEventListener("pointerup", up);
    el.removeEventListener("pointercancel", up);
  };
}
