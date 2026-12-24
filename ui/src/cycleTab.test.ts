import { afterEach, describe, expect, it, vi } from "vitest";
import { cycleTab, getTabbableElements } from "./cycleTab";

function stubClientRects(root: HTMLElement) {
  for (const el of root.querySelectorAll<HTMLElement>("*")) {
    el.getClientRects = () =>
      [{ width: 10, height: 10 }] as unknown as DOMRectList;
  }
}

describe("cycleTab and getTabbableElements", () => {
  afterEach(() => {
    document.body.innerHTML = "";
  });

  it("includes only the first tabbable <summary> child of <details>", () => {
    document.body.innerHTML = `
      <div id="root">
        <button id="before" type="button">Before</button>
        <details>
          <summary id="first-summary">Raw request payload</summary>
          <summary id="second-summary">Not a disclosure summary</summary>
        </details>
        <details>
          <summary id="skipped-summary" tabindex="-1">Skipped</summary>
        </details>
        <summary id="orphan-summary">Orphan</summary>
        <button id="after" type="button">After</button>
      </div>
    `;
    const root = document.getElementById("root")!;
    stubClientRects(root);

    const tabbables = getTabbableElements(root).map((el) => el.id);
    expect(tabbables).toEqual(["before", "first-summary", "after"]);

    const before = document.getElementById("before")!;
    const firstSummary = document.getElementById("first-summary")!;
    const after = document.getElementById("after")!;

    before.focus();
    const tab1 = new KeyboardEvent("keydown", { key: "Tab", cancelable: true });
    expect(cycleTab(tab1, root)).toBe(true);
    expect(tab1.defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(firstSummary);

    const tab2 = new KeyboardEvent("keydown", { key: "Tab", cancelable: true });
    expect(cycleTab(tab2, root)).toBe(true);
    expect(document.activeElement).toBe(after);

    const shiftTab = new KeyboardEvent("keydown", {
      key: "Tab",
      shiftKey: true,
      cancelable: true,
    });
    expect(cycleTab(shiftTab, root)).toBe(true);
    expect(document.activeElement).toBe(firstSummary);
  });

  it("ignores Ctrl+Tab, Ctrl+Shift+Tab, Meta+Tab, and Alt+Tab so workspace shortcuts propagate", () => {
    document.body.innerHTML = `
      <div id="root">
        <button id="cancel" type="button">Cancel</button>
        <button id="confirm" type="button">Rewind</button>
      </div>
    `;
    const root = document.getElementById("root")!;
    stubClientRects(root);

    const cancel = document.getElementById("cancel")!;
    cancel.focus();

    const modifiedTabs: KeyboardEventInit[] = [
      { key: "Tab", ctrlKey: true },
      { key: "Tab", ctrlKey: true, shiftKey: true },
      { key: "Tab", metaKey: true },
      { key: "Tab", altKey: true },
    ];

    for (const init of modifiedTabs) {
      const ev = new KeyboardEvent("keydown", {
        ...init,
        bubbles: true,
        cancelable: true,
      });
      const stopSpy = vi.spyOn(ev, "stopPropagation");
      expect(cycleTab(ev, root)).toBe(false);
      expect(ev.defaultPrevented).toBe(false);
      expect(stopSpy).not.toHaveBeenCalled();
      expect(document.activeElement).toBe(cancel);
    }
  });
});
