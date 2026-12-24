import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  dispatchScopedEscape,
  registerInteractionScope,
  resetInteractionScopesForTests,
  type InteractionLayer,
} from "./interactionScope";

function makeEscapeEvent(init: KeyboardEventInit & { keyCode?: number } = {}): KeyboardEvent {
  const ev = new KeyboardEvent("keydown", {
    key: "Escape",
    bubbles: true,
    cancelable: true,
    ...init,
  });
  if (init.keyCode !== undefined) {
    Object.defineProperty(ev, "keyCode", { value: init.keyCode });
  }
  return ev;
}

describe("interactionScope", () => {
  beforeEach(() => {
    resetInteractionScopesForTests();
  });

  afterEach(() => {
    resetInteractionScopesForTests();
  });

  it("dispatches Escape strictly by layer precedence (modal > transient > editor > pane > workspace > app)", () => {
    const order: InteractionLayer[] = [
      "app",
      "workspace",
      "pane",
      "editor",
      "transient",
      "modal",
    ];
    const active: Record<InteractionLayer, boolean> = {
      modal: true,
      transient: true,
      editor: true,
      pane: true,
      workspace: true,
      app: true,
    };
    const calls: InteractionLayer[] = [];

    // Register in reverse priority order to prove priority beats registration order.
    for (const layer of order) {
      registerInteractionScope({
        id: `scope-${layer}`,
        layer,
        isActive: () => active[layer],
        onEscape: () => {
          calls.push(layer);
          active[layer] = false;
          return true;
        },
      });
    }

    const expected: InteractionLayer[] = [
      "modal",
      "transient",
      "editor",
      "pane",
      "workspace",
      "app",
    ];

    for (const expectedLayer of expected) {
      const ev = makeEscapeEvent();
      expect(dispatchScopedEscape(ev)).toBe(true);
      expect(ev.defaultPrevented).toBe(true);
      expect(calls[calls.length - 1]).toBe(expectedLayer);
    }

    expect(calls).toEqual(expected);
    expect(dispatchScopedEscape(makeEscapeEvent())).toBe(false);
  });

  it("dispatches LIFO within the same layer", () => {
    const calls: string[] = [];
    let firstActive = true;
    let secondActive = true;

    registerInteractionScope({
      id: "pane-1",
      layer: "pane",
      isActive: () => firstActive,
      onEscape: () => {
        calls.push("pane-1");
        firstActive = false;
        return true;
      },
    });
    registerInteractionScope({
      id: "pane-2",
      layer: "pane",
      isActive: () => secondActive,
      onEscape: () => {
        calls.push("pane-2");
        secondActive = false;
        return true;
      },
    });

    expect(dispatchScopedEscape(makeEscapeEvent())).toBe(true);
    expect(dispatchScopedEscape(makeEscapeEvent())).toBe(true);
    expect(calls).toEqual(["pane-2", "pane-1"]);
  });

  it("skips scopes whose isActive returns false or whose onEscape does not return true", () => {
    const skipped = vi.fn(() => true);
    const declined = vi.fn(() => false);
    const handled = vi.fn(() => true);

    registerInteractionScope({
      id: "inactive-modal",
      layer: "modal",
      isActive: () => false,
      onEscape: skipped,
    });
    registerInteractionScope({
      id: "declining-transient",
      layer: "transient",
      isActive: () => true,
      onEscape: declined,
    });
    registerInteractionScope({
      id: "active-pane",
      layer: "pane",
      isActive: () => true,
      onEscape: handled,
    });

    expect(dispatchScopedEscape(makeEscapeEvent())).toBe(true);
    expect(skipped).not.toHaveBeenCalled();
    expect(declined).toHaveBeenCalledTimes(1);
    expect(handled).toHaveBeenCalledTimes(1);
  });

  it("ignores IME events, non-Escape keys, and already prevented events", () => {
    const onEscape = vi.fn(() => true);
    registerInteractionScope({
      id: "pane-1",
      layer: "pane",
      isActive: () => true,
      onEscape,
    });

    expect(dispatchScopedEscape(makeEscapeEvent({ isComposing: true }))).toBe(false);
    expect(dispatchScopedEscape(makeEscapeEvent({ keyCode: 229 }))).toBe(false);
    expect(dispatchScopedEscape(makeEscapeEvent({ key: "Enter" }))).toBe(false);

    const prevented = makeEscapeEvent();
    prevented.preventDefault();
    expect(dispatchScopedEscape(prevented)).toBe(false);

    expect(onEscape).not.toHaveBeenCalled();
  });

  it("removes scope on cleanup and handles window capture keydown bridge", () => {
    const onEscape = vi.fn(() => true);
    const dispose = registerInteractionScope({
      id: "transient-1",
      layer: "transient",
      isActive: () => true,
      onEscape,
    });

    const ev1 = makeEscapeEvent();
    window.dispatchEvent(ev1);
    expect(ev1.defaultPrevented).toBe(true);
    expect(onEscape).toHaveBeenCalledTimes(1);

    dispose();
    dispose(); // idempotent

    const ev2 = makeEscapeEvent();
    window.dispatchEvent(ev2);
    expect(ev2.defaultPrevented).toBe(false);
    expect(onEscape).toHaveBeenCalledTimes(1);
  });
});
