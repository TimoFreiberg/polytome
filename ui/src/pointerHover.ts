/**
 * Guard against synthetic/stationary pointer hover activating menu rows when a
 * popup opens under a resting cursor or when keyboard navigation scrolls rows
 * underneath a stationary cursor.
 *
 * Usage:
 * - Create one guard per menu/popup with `createPointerHoverGuard()`.
 * - Call `guard.reset()` when the menu opens, filters, or changes the active
 *   row via keyboard navigation.
 * - Handle `onMouseMove={(e) => guard.onMove(e, () => setActiveIdx(idx))}`
 *   instead of `onMouseEnter` so the active row only updates after genuine
 *   pointer movement to new coordinates.
 */

export interface PointerPoint {
  clientX: number;
  clientY: number;
}

export interface PointerHoverGuard {
  /**
   * Snapshot the current pointer coordinates and ignore hover events at those
   * coordinates until the pointer genuinely moves.
   */
  reset(anchor?: PointerPoint): void;
  /**
   * Returns `true` only when `ev` represents real pointer movement since the
   * last `reset()` (or last accepted movement).
   */
  shouldActivate(ev: PointerPoint): boolean;
  /**
   * Invoke `activate()` only when `shouldActivate(ev)` returns `true`.
   */
  onMove(ev: PointerPoint, activate: () => void): boolean;
}

let globalPoint: { x: number; y: number } | null = null;
let globalMoveSeq = 0;
let globalTrackerInstalled = false;

// Some popup rows use native :hover alongside keyboard highlighting.
function pauseMenuHover(): void {
  if (typeof document !== "undefined") {
    document.documentElement.toggleAttribute("data-menu-hover-paused", true);
  }
}

function recordGlobalPointer(ev: MouseEvent): void {
  if (
    globalPoint &&
    globalPoint.x === ev.clientX &&
    globalPoint.y === ev.clientY
  ) {
    return;
  }
  if (ev.type === "mousemove" || ev.type === "pointermove") {
    document.documentElement.removeAttribute("data-menu-hover-paused");
  }
  globalPoint = { x: ev.clientX, y: ev.clientY };
  globalMoveSeq += 1;
}

function ensureGlobalPointerTracker(): void {
  if (globalTrackerInstalled || typeof window === "undefined") return;
  globalTrackerInstalled = true;
  window.addEventListener("keydown", pauseMenuHover, true);
  window.addEventListener("pointerdown", pauseMenuHover, true);
  window.addEventListener("pointermove", recordGlobalPointer, {
    capture: true,
    passive: true,
  });
  window.addEventListener("mousemove", recordGlobalPointer, {
    capture: true,
    passive: true,
  });
  window.addEventListener("pointerdown", recordGlobalPointer, {
    capture: true,
    passive: true,
  });
  window.addEventListener("mousedown", recordGlobalPointer, {
    capture: true,
    passive: true,
  });
}

ensureGlobalPointerTracker();

export function createPointerHoverGuard(): PointerHoverGuard {
  ensureGlobalPointerTracker();
  let anchorX: number | null = globalPoint?.x ?? null;
  let anchorY: number | null = globalPoint?.y ?? null;
  let anchorSeq = globalMoveSeq;

  const reset = (anchor?: PointerPoint): void => {
    ensureGlobalPointerTracker();
    pauseMenuHover();
    if (anchor) {
      anchorX = anchor.clientX;
      anchorY = anchor.clientY;
    } else {
      anchorX = globalPoint?.x ?? null;
      anchorY = globalPoint?.y ?? null;
    }
    anchorSeq = globalMoveSeq;
  };

  const shouldActivate = (ev: PointerPoint): boolean => {
    const sameAnchor =
      anchorX !== null &&
      anchorY !== null &&
      ev.clientX === anchorX &&
      ev.clientY === anchorY &&
      globalMoveSeq === anchorSeq;
    if (sameAnchor) {
      return false;
    }
    anchorX = ev.clientX;
    anchorY = ev.clientY;
    anchorSeq = globalMoveSeq;
    return true;
  };

  const onMove = (ev: PointerPoint, activate: () => void): boolean => {
    if (!shouldActivate(ev)) return false;
    activate();
    return true;
  };

  return { reset, shouldActivate, onMove };
}

export function resetGlobalPointerForTests(): void {
  document.documentElement.removeAttribute("data-menu-hover-paused");
  globalPoint = null;
  globalMoveSeq = 0;
}
