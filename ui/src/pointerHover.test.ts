import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createPointerHoverGuard,
  resetGlobalPointerForTests,
} from "./pointerHover";

function dispatchWindowMouse(
  type: "mousemove" | "mousedown",
  clientX: number,
  clientY: number,
): void {
  window.dispatchEvent(
    new MouseEvent(type, { clientX, clientY, bubbles: true }),
  );
}

describe("pointerHover", () => {
  beforeEach(() => {
    resetGlobalPointerForTests();
  });

  afterEach(() => {
    resetGlobalPointerForTests();
  });

  it("ignores stationary pointer events when a menu opens under a resting cursor", () => {
    dispatchWindowMouse("mousemove", 240, 320);

    const guard = createPointerHoverGuard();
    guard.reset();

    const activate = vi.fn();
    expect(guard.onMove({ clientX: 240, clientY: 320 }, activate)).toBe(false);
    expect(activate).not.toHaveBeenCalled();

    // Real pointer movement to different coordinates activates hover.
    expect(guard.onMove({ clientX: 241, clientY: 320 }, activate)).toBe(true);
    expect(activate).toHaveBeenCalledTimes(1);
  });

  it("suppresses hover after keyboard navigation until the pointer moves again", () => {
    dispatchWindowMouse("mousemove", 120, 180);

    const guard = createPointerHoverGuard();
    guard.reset();

    const activate = vi.fn();
    // Move pointer to highlight a row.
    dispatchWindowMouse("mousemove", 120, 210);
    expect(guard.onMove({ clientX: 120, clientY: 210 }, activate)).toBe(true);
    expect(activate).toHaveBeenCalledTimes(1);

    // Keyboard ArrowDown resets the guard at the resting pointer position.
    guard.reset();

    // Synthetic hover at the same coordinates (e.g. list scrolled under cursor)
    // is ignored.
    expect(guard.onMove({ clientX: 120, clientY: 210 }, activate)).toBe(false);
    expect(activate).toHaveBeenCalledTimes(1);

    // Moving the pointer to new coordinates re-enables hover activation.
    dispatchWindowMouse("mousemove", 120, 215);
    expect(guard.onMove({ clientX: 120, clientY: 215 }, activate)).toBe(true);
    expect(activate).toHaveBeenCalledTimes(2);
  });

  it("re-enables hover if pointer moves away and returns to the same pixel", () => {
    dispatchWindowMouse("mousemove", 100, 100);
    const guard = createPointerHoverGuard();
    guard.reset();

    expect(guard.shouldActivate({ clientX: 100, clientY: 100 })).toBe(false);

    // Pointer moves elsewhere on the window and comes back to (100, 100).
    dispatchWindowMouse("mousemove", 400, 400);
    dispatchWindowMouse("mousemove", 100, 100);

    expect(guard.shouldActivate({ clientX: 100, clientY: 100 })).toBe(true);
  });

  it("anchors to mousedown coordinates when a menu is opened by clicking", () => {
    dispatchWindowMouse("mousedown", 80, 50);

    const guard = createPointerHoverGuard();
    guard.reset();

    expect(guard.shouldActivate({ clientX: 80, clientY: 50 })).toBe(false);
    expect(guard.shouldActivate({ clientX: 80, clientY: 54 })).toBe(true);
  });

  it("activates on first real mousemove if no prior pointer position was recorded", () => {
    const guard = createPointerHoverGuard();
    guard.reset();

    expect(guard.shouldActivate({ clientX: 150, clientY: 220 })).toBe(true);
    // Repeated event at the same coordinates is ignored.
    expect(guard.shouldActivate({ clientX: 150, clientY: 220 })).toBe(false);
  });

  it("supports an explicit anchor point on reset", () => {
    const guard = createPointerHoverGuard();
    guard.reset({ clientX: 300, clientY: 400 });

    expect(guard.shouldActivate({ clientX: 300, clientY: 400 })).toBe(false);
    expect(guard.shouldActivate({ clientX: 300, clientY: 401 })).toBe(true);
  });

  it("resumes native popup hover only when pointer coordinates change", () => {
    const root = document.documentElement;
    dispatchWindowMouse("mousemove", 100, 50);
    createPointerHoverGuard().reset();
    dispatchWindowMouse("mousemove", 100, 50);
    expect(root.hasAttribute("data-menu-hover-paused")).toBe(true);
    dispatchWindowMouse("mousemove", 101, 50);
    expect(root.hasAttribute("data-menu-hover-paused")).toBe(false);
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown" }));
    expect(root.hasAttribute("data-menu-hover-paused")).toBe(true);
  });
});
