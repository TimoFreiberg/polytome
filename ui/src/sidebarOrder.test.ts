import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, describe, expect, test, vi } from "vitest";
import type { Session } from "./model";
import {
  mergeVisiblePinOrder,
  movePin,
  movePinStep,
  orderProjects,
  orderSessions,
  prependStarredPin,
  projectGroup,
  startPinDrag,
} from "./sidebarOrder";

const row = (id: string, attrs: Partial<Session>): Session => ({
  id,
  title: id,
  project: "proj",
  host: "local",
  running: true,
  attachments: [],
  ...attrs,
});
const ids = (rows: Session[], pins: string[] = []) =>
  orderSessions(rows, pins).map((s) => s.id);

test("prompt time precedes start and activity, ties use session ID", () => {
  expect(
    ids([
      row("b", { lastUserPromptAtMs: 1, startedAtMs: 10, lastActiveAtMs: 20 }),
      row("c", { startedAtMs: 2, lastActiveAtMs: 15 }),
      row("a", { lastUserPromptAtMs: 1 }),
      row("d", { lastActiveAtMs: 3 }),
    ]),
  ).toEqual(["d", "c", "a", "b"]);
});

test("new stars by recency, saved stars, newest drafts, then ordinary sessions", () => {
  expect(
    ids(
      [
        row("normal", { lastUserPromptAtMs: 100 }),
        row("old", { isDraft: true, createdAtMs: 5 }),
        row("new", { isDraft: true, createdAtMs: 6 }),
        ...["a", "b", "c", "d"].map((id, i) =>
          row(id, { starred: true, lastUserPromptAtMs: i }),
        ),
      ],
      ["b", "a"],
    ),
  ).toEqual(["d", "c", "b", "a", "new", "old", "normal"]);
});

test("project pins preserve colons in paths and reject incomplete hosts", () => {
  expect(projectGroup("local:/a:b")).toBe("local\0/a:b");
  expect(projectGroup("ssh:mini:/a:b")).toBe("ssh:mini\0/a:b");
  expect(projectGroup("ssh:mini")).toBeUndefined();
  expect(projectGroup("ssh::/a")).toBeUndefined();
});

test("empty pins precede case-insensitive names with path and host tie breaks", () => {
  const names = new Map([
    ["local\0/z", "Beta"],
    ["ssh:b\0/a", "alpha"],
    ["local\0/b", "Alpha"],
    ["local\0/a", "alpha"],
  ]);
  expect(orderProjects(names, ["ssh:x:/z", "local:/c"])).toEqual([
    "ssh:x\0/z",
    "local\0/c",
    "local\0/a",
    "ssh:b\0/a",
    "local\0/b",
    "local\0/z",
  ]);
});

test("pin movement is limited to the supplied section", () => {
  expect(movePin(["a", "b", "c"], "a", "c")).toEqual(["b", "c", "a"]);
  expect(movePin(["a", "b"], "b", "c")).toBeUndefined();
});

test("step movement moves one slot and respects section boundaries", () => {
  expect(movePinStep(["a", "b", "c"], "b", -1)).toEqual(["b", "a", "c"]);
  expect(movePinStep(["a", "b", "c"], "b", 1)).toEqual(["a", "c", "b"]);
  expect(movePinStep(["a", "b", "c"], "a", -1)).toBeUndefined();
  expect(movePinStep(["a", "b", "c"], "c", 1)).toBeUndefined();
  expect(movePinStep(["a"], "a", 1)).toBeUndefined();
  expect(movePinStep(["a", "b"], "z", 1)).toBeUndefined();
});

test("starring a session while another star is snoozed preserves full starred order", () => {
  const projectRows = [
    row("A", { starred: true, lastUserPromptAtMs: 1 }),
    row("B", { starred: true, lastUserPromptAtMs: 2 }), // snoozed in presentation
    row("C", { starred: true, lastUserPromptAtMs: 3 }),
    row("D", { starred: false, lastUserPromptAtMs: 4 }),
  ];
  expect(prependStarredPin(projectRows, ["A", "B", "C", "other"], "D")).toEqual([
    "D",
    "A",
    "B",
    "C",
  ]);
  // Also deduplicates if the session is already flagged starred in state.
  projectRows[3] = row("D", { starred: true, lastUserPromptAtMs: 4 });
  expect(prependStarredPin(projectRows, ["A", "B", "C", "other"], "D")).toEqual([
    "D",
    "A",
    "B",
    "C",
  ]);
});

test("reordering visible stars keeps snoozed stars in their relative slots", () => {
  // B is snoozed, so visible stars are [A, C]
  const dragged = movePin(["A", "C"], "C", "A")!;
  expect(mergeVisiblePinOrder(["A", "B", "C"], dragged)).toEqual([
    "C",
    "B",
    "A",
  ]);

  const stepped = movePinStep(["A", "C"], "C", -1)!;
  expect(mergeVisiblePinOrder(["A", "B", "C"], stepped)).toEqual([
    "C",
    "B",
    "A",
  ]);

  // With 4 stars [A, B(snoozed), C, D], dragging D above A keeps B at index 1.
  const draggedFour = movePin(["A", "C", "D"], "D", "A")!;
  expect(mergeVisiblePinOrder(["A", "B", "C", "D"], draggedFour)).toEqual([
    "D",
    "B",
    "A",
    "C",
  ]);
});

describe("startPinDrag cleanup", () => {
  const originalElementFromPoint = document.elementFromPoint;

  afterEach(() => {
    document.body.innerHTML = "";
    Object.defineProperty(document, "elementFromPoint", {
      configurable: true,
      value: originalElementFromPoint,
    });
    vi.restoreAllMocks();
  });

  function setupPinDom() {
    const firstRow = document.createElement("div");
    firstRow.setAttribute("data-session-id", "a");
    const source = document.createElement("button");
    firstRow.appendChild(source);

    const secondRow = document.createElement("div");
    secondRow.setAttribute("data-session-id", "b");
    const targetBtn = document.createElement("button");
    secondRow.appendChild(targetBtn);

    document.body.append(firstRow, secondRow);

    let capturedPointerId: number | null = null;
    const setPointerCapture = vi.fn((pid: number) => {
      capturedPointerId = pid;
    });
    const hasPointerCapture = vi.fn(
      (pid: number) => capturedPointerId === pid,
    );
    const releasePointerCapture = vi.fn((pid: number) => {
      if (capturedPointerId === pid) capturedPointerId = null;
    });
    Object.assign(source, {
      setPointerCapture,
      hasPointerCapture,
      releasePointerCapture,
    });

    Object.defineProperty(document, "elementFromPoint", {
      configurable: true,
      value: vi.fn(() => targetBtn),
    });

    return {
      source,
      secondRow,
      setPointerCapture,
      releasePointerCapture,
    };
  }

  function makePointerEvent(
    type: string,
    init: {
      button?: number;
      isPrimary?: boolean;
      pointerId?: number;
      clientX?: number;
      clientY?: number;
    } = {},
  ): PointerEvent {
    const ev = new Event(type, { bubbles: true, cancelable: true });
    Object.defineProperties(ev, {
      button: { value: init.button ?? 0 },
      isPrimary: { value: init.isPrimary ?? true },
      pointerId: { value: init.pointerId ?? 7 },
      clientX: { value: init.clientX ?? 0 },
      clientY: { value: init.clientY ?? 0 },
    });
    return ev as PointerEvent;
  }

  function beginActiveDrag(
    source: HTMLElement,
    save: (ids: string[]) => void,
    pointerId = 7,
  ) {
    const down = makePointerEvent("pointerdown", {
      button: 0,
      isPrimary: true,
      pointerId,
      clientX: 10,
      clientY: 10,
    }) as PointerEvent & { currentTarget: HTMLElement };
    Object.defineProperty(down, "currentTarget", { value: source });

    const dispose = startPinDrag(down, ["a", "b"], "a", "data-session-id", save);
    window.dispatchEvent(
      makePointerEvent("pointermove", { pointerId, clientX: 10, clientY: 30 }),
    );
    return dispose;
  }

  test("cleans up window listeners, pointer capture, and data-pin-drop on window blur", () => {
    const { source, secondRow, setPointerCapture, releasePointerCapture } =
      setupPinDom();
    const save = vi.fn();
    const addSpy = vi.spyOn(window, "addEventListener");
    const removeSpy = vi.spyOn(window, "removeEventListener");

    beginActiveDrag(source, save);
    expect(setPointerCapture).toHaveBeenCalledWith(7);
    expect(secondRow.getAttribute("data-pin-drop")).toBe("after");

    window.dispatchEvent(new Event("blur"));

    expect(secondRow.hasAttribute("data-pin-drop")).toBe(false);
    expect(releasePointerCapture).toHaveBeenCalledWith(7);
    expect(save).not.toHaveBeenCalled();

    const addedTypes = addSpy.mock.calls.map(([t]) => t);
    const removedTypes = removeSpy.mock.calls.map(([t]) => t);
    for (const type of ["pointermove", "pointerup", "pointercancel", "blur"]) {
      expect(addedTypes).toContain(type);
      expect(removedTypes).toContain(type);
    }

    // Subsequent pointer events must not resurrect drop markers or save.
    window.dispatchEvent(
      makePointerEvent("pointermove", { pointerId: 7, clientX: 10, clientY: 50 }),
    );
    window.dispatchEvent(
      makePointerEvent("pointerup", { pointerId: 7, clientX: 10, clientY: 50 }),
    );
    expect(secondRow.hasAttribute("data-pin-drop")).toBe(false);
    expect(save).not.toHaveBeenCalled();
  });

  test("cleans up listeners and data-pin-drop on lostpointercapture", () => {
    const { source, secondRow } = setupPinDom();
    const save = vi.fn();
    const removeSpy = vi.spyOn(window, "removeEventListener");

    beginActiveDrag(source, save);
    expect(secondRow.getAttribute("data-pin-drop")).toBe("after");

    // Unrelated pointerId should be ignored.
    source.dispatchEvent(
      makePointerEvent("lostpointercapture", { pointerId: 99 }),
    );
    expect(secondRow.getAttribute("data-pin-drop")).toBe("after");

    // Matching pointerId cleans up.
    source.dispatchEvent(
      makePointerEvent("lostpointercapture", { pointerId: 7 }),
    );
    expect(secondRow.hasAttribute("data-pin-drop")).toBe(false);
    expect(save).not.toHaveBeenCalled();
    for (const type of ["pointermove", "pointerup", "pointercancel", "blur"]) {
      expect(removeSpy.mock.calls.map(([t]) => t)).toContain(type);
    }

    window.dispatchEvent(
      makePointerEvent("pointerup", { pointerId: 7, clientX: 10, clientY: 50 }),
    );
    expect(save).not.toHaveBeenCalled();
  });

  test("cleans up listeners, capture, and data-pin-drop on explicit dispose/unmount", () => {
    const { source, secondRow, releasePointerCapture } = setupPinDom();
    const save = vi.fn();
    const removeSpy = vi.spyOn(window, "removeEventListener");

    const dispose = beginActiveDrag(source, save);
    expect(dispose).toBeTypeOf("function");
    expect(secondRow.getAttribute("data-pin-drop")).toBe("after");

    dispose?.();
    // Idempotent second call should not throw or double-release.
    dispose?.();

    expect(secondRow.hasAttribute("data-pin-drop")).toBe(false);
    expect(releasePointerCapture).toHaveBeenCalledTimes(1);
    expect(save).not.toHaveBeenCalled();
    for (const type of ["pointermove", "pointerup", "pointercancel", "blur"]) {
      expect(removeSpy.mock.calls.map(([t]) => t)).toContain(type);
    }

    window.dispatchEvent(
      makePointerEvent("pointermove", { pointerId: 7, clientX: 10, clientY: 50 }),
    );
    window.dispatchEvent(
      makePointerEvent("pointerup", { pointerId: 7, clientX: 10, clientY: 50 }),
    );
    expect(secondRow.hasAttribute("data-pin-drop")).toBe(false);
    expect(save).not.toHaveBeenCalled();
  });

  test("completes reorder on pointerup and cleans up", () => {
    const { source, secondRow } = setupPinDom();
    const save = vi.fn();

    beginActiveDrag(source, save);
    expect(secondRow.getAttribute("data-pin-drop")).toBe("after");

    window.dispatchEvent(
      makePointerEvent("pointerup", { pointerId: 7, clientX: 10, clientY: 30 }),
    );
    expect(secondRow.hasAttribute("data-pin-drop")).toBe(false);
    expect(save).toHaveBeenCalledWith(["b", "a"]);
  });
});

test("body, .shell, and .sidebar use overflow: clip so they never become scroll containers", () => {
  const css = readFileSync(resolve(__dirname, "style.css"), "utf8");
  for (const [label, pattern] of [
    ["body", /^body\s*\{([^}]*)\}/m],
    [".shell", /^\.shell\s*\{([^}]*)\}/m],
    [".sidebar", /^\.sidebar\s*\{([^}]*)\}/m],
  ] as const) {
    const match = css.match(pattern);
    expect(match, `${label} rule should exist`).not.toBeNull();
    const block = match![1]!;
    expect(block, `${label} should use overflow: clip`).toMatch(
      /\boverflow:\s*clip\s*;/,
    );
    expect(block, `${label} must not use overflow-x: hidden`).not.toMatch(
      /\boverflow-x:\s*hidden\s*;/,
    );
  }
});
