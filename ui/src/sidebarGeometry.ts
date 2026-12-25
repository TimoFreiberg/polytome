export type ContainerScrollMetrics = {
  scrollTop: number;
  scrollLeft: number;
  clientHeight: number;
  scrollHeight: number;
  overflowX: string;
  overflowY: string;
  top: number;
  bottom: number;
  height: number;
};

export type SidebarRowGeometry = {
  index: number;
  sessionId: string;
  top: number;
  bottom: number;
  sampleX: number;
  sampleY: number;
  hitSessionId: string | null;
  hitTag: string | null;
  hitClass: string | null;
  matches: boolean;
};

export type SidebarGeometrySnapshot = {
  timestamp: string;
  userAgent: string;
  devicePixelRatio: number;
  windowScrollX: number;
  windowScrollY: number;
  visualViewport: {
    offsetTop: number;
    offsetLeft: number;
    height: number;
    scale: number;
  } | null;
  documentElement: ContainerScrollMetrics | null;
  body: ContainerScrollMetrics | null;
  shell: ContainerScrollMetrics | null;
  sidebar: ContainerScrollMetrics | null;
  sidebarScroll: ContainerScrollMetrics | null;
  sidebarHead: ContainerScrollMetrics | null;
  sidebarFooter: ContainerScrollMetrics | null;
  thread: ContainerScrollMetrics | null;
  composer: ContainerScrollMetrics | null;
  totalRows: number;
  visibleRows: SidebarRowGeometry[];
  hitMismatches: SidebarRowGeometry[];
};

declare global {
  interface Window {
    __ptSidebarDiagnostics?: () => SidebarGeometrySnapshot;
  }
}

function round1(n: number): number {
  return Math.round(n * 10) / 10;
}

function readContainerMetrics(
  el: Element | null | undefined,
): ContainerScrollMetrics | null {
  if (!el) return null;
  const r = el.getBoundingClientRect();
  const cs = window.getComputedStyle(el);
  const htmlEl = el as HTMLElement;
  return {
    scrollTop: round1(htmlEl.scrollTop),
    scrollLeft: round1(htmlEl.scrollLeft),
    clientHeight: htmlEl.clientHeight,
    scrollHeight: htmlEl.scrollHeight,
    overflowX: cs.overflowX,
    overflowY: cs.overflowY,
    top: round1(r.top),
    bottom: round1(r.bottom),
    height: round1(r.height),
  };
}

/**
 * Reveal a sidebar row inside `aside.sidebar > .scroll` without using
 * `Element.scrollIntoView()`, which walks and can programmatically scroll
 * ancestor containers. Returns true when `scrollTop` was adjusted.
 */
export function revealRowInSidebar(row: HTMLElement | null | undefined): boolean {
  if (!row || !row.isConnected) return false;
  const scroller = row.closest<HTMLElement>("aside.sidebar > .scroll");
  if (!scroller) return false;
  const scrollerRect = scroller.getBoundingClientRect();
  const rowRect = row.getBoundingClientRect();
  if (scrollerRect.height <= 0 || rowRect.height <= 0) return false;

  const maxScrollTop = Math.max(0, scroller.scrollHeight - scroller.clientHeight);
  let nextScrollTop: number | null = null;
  if (rowRect.top < scrollerRect.top) {
    nextScrollTop = scroller.scrollTop + (rowRect.top - scrollerRect.top);
  } else if (rowRect.bottom > scrollerRect.bottom) {
    nextScrollTop = scroller.scrollTop + (rowRect.bottom - scrollerRect.bottom);
  }
  if (nextScrollTop === null) return false;
  const clamped = Math.max(0, Math.min(maxScrollTop, nextScrollTop));
  if (Math.abs(clamped - scroller.scrollTop) < 0.5) return false;
  scroller.scrollTop = clamped;
  return true;
}

export function collectSidebarDiagnostics(): SidebarGeometrySnapshot {
  const sidebarScroll = document.querySelector("aside.sidebar > .scroll");
  const scrollRect = sidebarScroll?.getBoundingClientRect();
  const rows = Array.from(
    document.querySelectorAll<HTMLElement>("aside.sidebar .session.row"),
  );
  const visibleRows: SidebarRowGeometry[] = [];
  const hitMismatches: SidebarRowGeometry[] = [];

  for (let i = 0; i < rows.length; i += 1) {
    const row = rows[i]!;
    const r = row.getBoundingClientRect();
    if (
      !scrollRect ||
      r.bottom <= scrollRect.top + 4 ||
      r.top >= scrollRect.bottom - 4
    ) {
      continue;
    }
    const sampleX = Math.round(r.left + Math.min(80, Math.max(8, r.width / 2)));
    const sampleY = Math.round(
      Math.max(
        scrollRect.top + 4,
        Math.min(scrollRect.bottom - 4, (r.top + r.bottom) / 2),
      ),
    );
    const hit =
      typeof document.elementFromPoint === "function"
        ? document.elementFromPoint(sampleX, sampleY)
        : null;
    const hitRow = hit?.closest<HTMLElement>(".session.row") ?? null;
    const sessionId = row.dataset.sessionId ?? "";
    const hitSessionId = hitRow?.dataset.sessionId ?? null;
    const entry: SidebarRowGeometry = {
      index: i,
      sessionId,
      top: round1(r.top),
      bottom: round1(r.bottom),
      sampleX,
      sampleY,
      hitSessionId,
      hitTag: hit?.tagName ?? null,
      hitClass:
        typeof (hit as HTMLElement | null)?.className === "string"
          ? (hit as HTMLElement).className
          : null,
      matches: hitSessionId === sessionId,
    };
    visibleRows.push(entry);
    if (!entry.matches) {
      hitMismatches.push(entry);
    }
  }

  const vv = window.visualViewport;
  return {
    timestamp: new Date().toISOString(),
    userAgent: navigator.userAgent,
    devicePixelRatio: window.devicePixelRatio || 1,
    windowScrollX: round1(window.scrollX),
    windowScrollY: round1(window.scrollY),
    visualViewport: vv
      ? {
          offsetTop: round1(vv.offsetTop),
          offsetLeft: round1(vv.offsetLeft),
          height: round1(vv.height),
          scale: vv.scale,
        }
      : null,
    documentElement: readContainerMetrics(document.scrollingElement),
    body: readContainerMetrics(document.body),
    shell: readContainerMetrics(document.querySelector(".shell")),
    sidebar: readContainerMetrics(document.querySelector("aside.sidebar")),
    sidebarScroll: readContainerMetrics(sidebarScroll),
    sidebarHead: readContainerMetrics(document.querySelector(".sidebar-head")),
    sidebarFooter: readContainerMetrics(
      document.querySelector(".sidebar-footer"),
    ),
    thread: readContainerMetrics(document.querySelector(".thread")),
    composer: readContainerMetrics(document.querySelector("[data-composer]")),
    totalRows: rows.length,
    visibleRows,
    hitMismatches,
  };
}

function isDebugGeometryEnabled(): boolean {
  try {
    return new URLSearchParams(window.location.search).has(
      "debug-sidebar-geometry",
    );
  } catch {
    return false;
  }
}

export function installSidebarGeometryDiagnostics(): () => void {
  if (typeof window === "undefined") return () => {};
  window.__ptSidebarDiagnostics = collectSidebarDiagnostics;

  let onPointerDown: ((e: PointerEvent) => void) | null = null;
  if (isDebugGeometryEnabled()) {
    onPointerDown = (e: PointerEvent) => {
      const scroller = document.querySelector<HTMLElement>(
        "aside.sidebar > .scroll",
      );
      if (!scroller) return;
      const r = scroller.getBoundingClientRect();
      if (
        e.clientX < r.left ||
        e.clientX > r.right ||
        e.clientY < r.top ||
        e.clientY > r.bottom
      ) {
        return;
      }
      const snap = collectSidebarDiagnostics();
      const rows = Array.from(
        document.querySelectorAll<HTMLElement>("aside.sidebar .session.row"),
      );
      const expectedRow =
        rows.find((row) => {
          const rr = row.getBoundingClientRect();
          return (
            e.clientX >= rr.left &&
            e.clientX <= rr.right &&
            e.clientY >= rr.top &&
            e.clientY <= rr.bottom
          );
        }) ?? null;
      const targetRow =
        e.target instanceof Element
          ? e.target.closest<HTMLElement>(".session.row")
          : null;
      const hasElementFromPoint =
        typeof document.elementFromPoint === "function";
      const hitEl = hasElementFromPoint
        ? document.elementFromPoint(e.clientX, e.clientY)
        : null;
      const hitRow = hitEl?.closest<HTMLElement>(".session.row") ?? null;
      const expectedSessionId = expectedRow?.dataset.sessionId ?? null;
      const targetSessionId = targetRow?.dataset.sessionId ?? null;
      const hitSessionId = hitRow?.dataset.sessionId ?? null;
      const pointerMismatch =
        targetRow !== expectedRow ||
        (hasElementFromPoint && hitRow !== expectedRow);
      const ancestorScrolled =
        snap.windowScrollY !== 0 ||
        (snap.documentElement?.scrollTop ?? 0) !== 0 ||
        (snap.body?.scrollTop ?? 0) !== 0 ||
        (snap.shell?.scrollTop ?? 0) !== 0 ||
        (snap.sidebar?.scrollTop ?? 0) !== 0;
      if (snap.hitMismatches.length > 0 || ancestorScrolled || pointerMismatch) {
        console.warn("[pt-sidebar-geometry] divergence detected", {
          pointer: { x: e.clientX, y: e.clientY },
          expectedSessionId,
          targetSessionId,
          hitSessionId,
          pointerMismatch,
          ancestorScrolled,
          snapshot: snap,
        });
      }
    };
    window.addEventListener("pointerdown", onPointerDown, {
      capture: true,
      passive: true,
    });
  }

  return () => {
    if (window.__ptSidebarDiagnostics === collectSidebarDiagnostics) {
      delete window.__ptSidebarDiagnostics;
    }
    if (onPointerDown) {
      window.removeEventListener("pointerdown", onPointerDown, true);
    }
  };
}
