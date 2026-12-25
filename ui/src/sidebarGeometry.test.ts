import { afterEach, describe, expect, test, vi } from "vitest";
import {
  collectSidebarDiagnostics,
  installSidebarGeometryDiagnostics,
  revealRowInSidebar,
} from "./sidebarGeometry";

function mockRect(
  el: HTMLElement,
  rect: { top: number; bottom: number; left?: number; width?: number },
) {
  const left = rect.left ?? 0;
  const width = rect.width ?? 220;
  const height = rect.bottom - rect.top;
  vi.spyOn(el, "getBoundingClientRect").mockReturnValue({
    x: left,
    y: rect.top,
    top: rect.top,
    bottom: rect.bottom,
    left,
    right: left + width,
    width,
    height,
    toJSON: () => ({}),
  } as DOMRect);
}

describe("sidebarGeometry", () => {
  afterEach(() => {
    document.body.innerHTML = "";
    delete window.__ptSidebarDiagnostics;
    window.history.replaceState({}, "", "/");
    vi.restoreAllMocks();
  });

  test("revealRowInSidebar adjusts only aside.sidebar > .scroll when row is offscreen", () => {
    const shell = document.createElement("div");
    shell.className = "shell";
    const sidebar = document.createElement("aside");
    sidebar.className = "sidebar";
    const scroller = document.createElement("div");
    scroller.className = "fill scroll";
    const rowAbove = document.createElement("div");
    rowAbove.className = "session row";
    rowAbove.dataset.sessionId = "local:s-1";
    const rowVisible = document.createElement("div");
    rowVisible.className = "session row";
    rowVisible.dataset.sessionId = "local:s-2";
    const rowBelow = document.createElement("div");
    rowBelow.className = "session row";
    rowBelow.dataset.sessionId = "local:s-3";

    scroller.append(rowAbove, rowVisible, rowBelow);
    sidebar.append(scroller);
    shell.append(sidebar);
    document.body.append(shell);

    Object.defineProperty(scroller, "clientHeight", { value: 200 });
    Object.defineProperty(scroller, "scrollHeight", { value: 600 });
    scroller.scrollTop = 100;
    sidebar.scrollTop = 0;
    shell.scrollTop = 0;

    mockRect(scroller, { top: 100, bottom: 300 });
    mockRect(rowAbove, { top: 60, bottom: 92 });
    mockRect(rowVisible, { top: 150, bottom: 182 });
    mockRect(rowBelow, { top: 320, bottom: 352 });

    // Visible row is a no-op
    expect(revealRowInSidebar(rowVisible)).toBe(false);
    expect(scroller.scrollTop).toBe(100);

    // Offscreen row above scrolls up
    expect(revealRowInSidebar(rowAbove)).toBe(true);
    expect(scroller.scrollTop).toBe(60);

    // Offscreen row below scrolls down
    expect(revealRowInSidebar(rowBelow)).toBe(true);
    expect(scroller.scrollTop).toBe(112);

    // Ancestor containers are untouched
    expect(sidebar.scrollTop).toBe(0);
    expect(shell.scrollTop).toBe(0);
  });

  test("collectSidebarDiagnostics reports container metrics and hit mismatches", () => {
    const shell = document.createElement("div");
    shell.className = "shell";
    const sidebar = document.createElement("aside");
    sidebar.className = "sidebar";
    const scroller = document.createElement("div");
    scroller.className = "fill scroll";
    const row1 = document.createElement("div");
    row1.className = "session row";
    row1.dataset.sessionId = "local:s-1";
    const row2 = document.createElement("div");
    row2.className = "session row";
    row2.dataset.sessionId = "local:s-2";

    scroller.append(row1, row2);
    sidebar.append(scroller);
    shell.append(sidebar);
    document.body.append(shell);

    mockRect(scroller, { top: 100, bottom: 300 });
    mockRect(row1, { top: 110, bottom: 142 });
    mockRect(row2, { top: 146, bottom: 178 });

    // Simulate hit-testing landing one row above on row2
    document.elementFromPoint = vi.fn((_x: number, y: number) => {
      if (y < 145) return row1;
      return row1; // mismatch for row2
    });

    const snap = collectSidebarDiagnostics();
    expect(snap.totalRows).toBe(2);
    expect(snap.visibleRows).toHaveLength(2);
    expect(snap.hitMismatches).toHaveLength(1);
    expect(snap.hitMismatches[0]?.sessionId).toBe("local:s-2");
    expect(snap.hitMismatches[0]?.hitSessionId).toBe("local:s-1");
  });

  test("installSidebarGeometryDiagnostics registers and cleans up window helper", () => {
    const dispose = installSidebarGeometryDiagnostics();
    expect(typeof window.__ptSidebarDiagnostics).toBe("function");
    const snap = window.__ptSidebarDiagnostics!();
    expect(snap.totalRows).toBe(0);
    dispose();
    expect(window.__ptSidebarDiagnostics).toBeUndefined();
  });

  test("installSidebarGeometryDiagnostics warns when pointer coordinates disagree with event target or elementFromPoint", () => {
    const shell = document.createElement("div");
    shell.className = "shell";
    const sidebar = document.createElement("aside");
    sidebar.className = "sidebar";
    const scroller = document.createElement("div");
    scroller.className = "fill scroll";
    const rowA = document.createElement("div");
    rowA.className = "session row";
    rowA.dataset.sessionId = "local:s-a";
    const rowB = document.createElement("div");
    rowB.className = "session row";
    rowB.dataset.sessionId = "local:s-b";

    scroller.append(rowA, rowB);
    sidebar.append(scroller);
    shell.append(sidebar);
    document.body.append(shell);

    mockRect(scroller, { top: 100, bottom: 300 });
    mockRect(rowA, { top: 110, bottom: 142 });
    mockRect(rowB, { top: 142, bottom: 174 });

    // Row center samples match their own rows (no hitMismatches), and all scroll offsets are 0.
    // Near the bottom edge of rowA (y = 140), elementFromPoint is shifted onto rowB.
    document.elementFromPoint = vi.fn((_x: number, y: number) => {
      if (y === 126) return rowA;
      if (y === 158) return rowB;
      if (y === 140) return rowB;
      return rowA;
    });

    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    window.history.replaceState({}, "", "/?debug-sidebar-geometry");
    const dispose = installSidebarGeometryDiagnostics();

    try {
      // 1. Clean click inside rowA where both target and elementFromPoint agree -> no warning.
      rowA.dispatchEvent(
        new MouseEvent("pointerdown", {
          bubbles: true,
          clientX: 40,
          clientY: 126,
        }),
      );
      expect(warnSpy).not.toHaveBeenCalled();

      // 2. Click inside rowA's rect where e.target is rowB (even if elementFromPoint returns rowA) -> warns.
      rowB.dispatchEvent(
        new MouseEvent("pointerdown", {
          bubbles: true,
          clientX: 40,
          clientY: 126,
        }),
      );
      expect(warnSpy).toHaveBeenCalledTimes(1);
      expect(warnSpy).toHaveBeenLastCalledWith(
        "[pt-sidebar-geometry] divergence detected",
        expect.objectContaining({
          expectedSessionId: "local:s-a",
          targetSessionId: "local:s-b",
          hitSessionId: "local:s-a",
          pointerMismatch: true,
          ancestorScrolled: false,
          snapshot: expect.objectContaining({ hitMismatches: [] }),
        }),
      );

      // 3. Click near rowA's edge (y = 140) where e.target is rowA but elementFromPoint reports rowB -> warns.
      rowA.dispatchEvent(
        new MouseEvent("pointerdown", {
          bubbles: true,
          clientX: 40,
          clientY: 140,
        }),
      );
      expect(warnSpy).toHaveBeenCalledTimes(2);
      expect(warnSpy).toHaveBeenLastCalledWith(
        "[pt-sidebar-geometry] divergence detected",
        expect.objectContaining({
          expectedSessionId: "local:s-a",
          targetSessionId: "local:s-a",
          hitSessionId: "local:s-b",
          pointerMismatch: true,
          ancestorScrolled: false,
          snapshot: expect.objectContaining({ hitMismatches: [] }),
        }),
      );
    } finally {
      dispose();
    }
  });

  test("installSidebarGeometryDiagnostics uses half-open bounds on shared row edges", () => {
    const shell = document.createElement("div");
    shell.className = "shell";
    const sidebar = document.createElement("aside");
    sidebar.className = "sidebar";
    const scroller = document.createElement("div");
    scroller.className = "fill scroll";
    const rowA = document.createElement("div");
    rowA.className = "session row";
    rowA.dataset.sessionId = "local:s-a";
    const rowB = document.createElement("div");
    rowB.className = "session row";
    rowB.dataset.sessionId = "local:s-b";

    scroller.append(rowA, rowB);
    sidebar.append(scroller);
    shell.append(sidebar);
    document.body.append(shell);

    mockRect(scroller, { top: 100, bottom: 300 });
    mockRect(rowA, { top: 110, bottom: 142 });
    mockRect(rowB, { top: 142, bottom: 174 });

    let sharedEdgeHit: HTMLElement = rowB;
    document.elementFromPoint = vi.fn((_x: number, y: number) => {
      if (y === 126) return rowA;
      if (y === 158) return rowB;
      if (y === 142) return sharedEdgeHit;
      return null;
    });

    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    window.history.replaceState({}, "", "/?debug-sidebar-geometry");
    const dispose = installSidebarGeometryDiagnostics();

    try {
      // Shared edge y = 142 belongs to rowB (half-open [top, bottom)): hitting rowB produces no warning.
      sharedEdgeHit = rowB;
      rowB.dispatchEvent(
        new MouseEvent("pointerdown", {
          bubbles: true,
          clientX: 40,
          clientY: 142,
        }),
      );
      expect(warnSpy).not.toHaveBeenCalled();

      // Shared edge y = 142 hitting rowA triggers a mismatch warning against expected rowB.
      sharedEdgeHit = rowA;
      rowA.dispatchEvent(
        new MouseEvent("pointerdown", {
          bubbles: true,
          clientX: 40,
          clientY: 142,
        }),
      );
      expect(warnSpy).toHaveBeenCalledTimes(1);
      expect(warnSpy).toHaveBeenLastCalledWith(
        "[pt-sidebar-geometry] divergence detected",
        expect.objectContaining({
          expectedSessionId: "local:s-b",
          targetSessionId: "local:s-a",
          hitSessionId: "local:s-a",
          pointerMismatch: true,
          ancestorScrolled: false,
          snapshot: expect.objectContaining({ hitMismatches: [] }),
        }),
      );
    } finally {
      dispose();
    }
  });
});
