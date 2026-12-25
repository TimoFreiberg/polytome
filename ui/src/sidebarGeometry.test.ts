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
});
