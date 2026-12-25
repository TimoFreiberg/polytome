export interface DomSelectionSnapshot {
  anchorNode: Node | null;
  anchorOffset: number;
  focusNode: Node | null;
  focusOffset: number;
  text: string;
}

export function snapshotDomSelection(
  sel: Selection | null = typeof getSelection === "function"
    ? getSelection()
    : null,
): DomSelectionSnapshot | null {
  if (!sel || sel.isCollapsed || !sel.rangeCount) return null;
  const text = sel.toString();
  if (!text.trim()) return null;
  return {
    anchorNode: sel.anchorNode,
    anchorOffset: sel.anchorOffset,
    focusNode: sel.focusNode,
    focusOffset: sel.focusOffset,
    text,
  };
}

export function domSelectionsEqual(
  a: DomSelectionSnapshot | null,
  b: DomSelectionSnapshot | null,
): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return (
    a.anchorNode === b.anchorNode &&
    a.anchorOffset === b.anchorOffset &&
    a.focusNode === b.focusNode &&
    a.focusOffset === b.focusOffset &&
    a.text === b.text
  );
}

export function clampPointToRect(
  x: number,
  y: number,
  rect:
    | Pick<DOMRect, "left" | "right" | "top" | "bottom" | "width" | "height">
    | null
    | undefined,
): { x: number; y: number } {
  if (!rect || (rect.width === 0 && rect.height === 0)) {
    return { x, y };
  }
  return {
    x: Math.max(rect.left, Math.min(x, rect.right)),
    y: Math.max(rect.top, Math.min(y, rect.bottom)),
  };
}

export function resolvePointElement(
  t: EventTarget | null,
  allowInteractive = false,
): HTMLElement | undefined {
  if (!(t instanceof HTMLElement || t instanceof SVGElement)) return;
  if (
    t.closest(
      ".pin,.compose,.overlay,[data-ui-control],[data-find-bar],[data-jump-latest],input,textarea",
    )
  )
    return;
  const ce = t.closest<HTMLElement>("[contenteditable]");
  if (ce) {
    const annotated = t.closest<HTMLElement>("[data-origin]");
    if (annotated && ce.contains(annotated) && annotated !== ce) {
      return annotated;
    }
    return;
  }
  if (allowInteractive) {
    return (
      t.closest<HTMLElement>(
        "summary,[data-origin],.markdown p,.markdown li,pre,td,h1,h2,h3",
      ) ?? undefined
    );
  }
  return (
    t.closest<HTMLElement>(
      "[data-origin],.markdown p,.markdown li,pre,td,h1,h2,h3",
    ) ?? undefined
  );
}

export function resolveSelectionElement(sel: Selection): HTMLElement | null {
  if (sel.rangeCount === 0) return null;
  const anchorEl =
    sel.anchorNode instanceof Element
      ? sel.anchorNode
      : sel.anchorNode?.parentElement ?? null;
  if (anchorEl?.closest("[data-terminal-pane]")) return null;
  const range = sel.getRangeAt(0);
  const candidates: Array<Node | null | undefined> = [
    sel.focusNode,
    sel.anchorNode,
    range.startContainer,
    range.endContainer,
    range.commonAncestorContainer,
  ];
  for (const node of candidates) {
    if (!node) continue;
    const candidateEl = node instanceof Element ? node : node.parentElement;
    if (!candidateEl || candidateEl.closest("[data-terminal-pane]")) continue;
    const el = resolvePointElement(candidateEl);
    if (el && el.closest(".pane") && !el.closest("[data-terminal-pane]")) {
      return el;
    }
  }
  return null;
}
