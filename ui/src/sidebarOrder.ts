import type { Session } from "./model";

export function projectGroup(pin: string): string | undefined {
  const match = /^(local|ssh:[^:]+):(.+)$/.exec(pin);
  return match && !pin.includes("\0") ? match[1] + "\0" + match[2] : undefined;
}

export function projectName(group: string) {
  const path = group.split("\0")[1];
  return path.split("/").filter(Boolean).at(-1) || path;
}

const compare = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

export function orderProjects(names: Map<string, string>, pins: string[]) {
  const pinned = new Set(
    pins.map(projectGroup).filter((g): g is string => !!g),
  );
  const others = [...names.keys()].filter((g) => !pinned.has(g));
  others.sort((a, b) => {
    const [ah, ap] = a.split("\0");
    const [bh, bp] = b.split("\0");
    return (
      (names.get(a) || projectName(a)).localeCompare(
        names.get(b) || projectName(b),
        undefined,
        { sensitivity: "accent" },
      ) ||
      compare(ap, bp) ||
      compare(ah, bh)
    );
  });
  return [...pinned, ...others];
}

function recency(s: Session) {
  return s.isDraft
    ? (s.createdAtMs ?? 0)
    : (s.lastUserPromptAtMs ?? s.startedAtMs ?? s.lastActiveAtMs ?? 0);
}

export function orderSessions(rows: Session[], pins: string[]) {
  const rank = new Map(pins.map((id, i) => [id, i]));
  return [...rows].sort((a, b) => {
    if (!!a.starred !== !!b.starred) return a.starred ? -1 : 1;
    if (a.starred) {
      const diff = (rank.get(a.id) ?? -1) - (rank.get(b.id) ?? -1);
      if (diff) return diff;
    } else if (!!a.isDraft !== !!b.isDraft) return a.isDraft ? -1 : 1;
    return recency(b) - recency(a) || compare(a.id, b.id);
  });
}

export function movePin(ids: string[], from: string, to: string) {
  const next = [...ids];
  const index = ids.indexOf(to);
  if (index < 0 || !ids.includes(from) || from === to) return;
  next.splice(ids.indexOf(from), 1);
  next.splice(index, 0, from);
  return next;
}

export function movePinStep(ids: string[], id: string, delta: -1 | 1) {
  const index = ids.indexOf(id);
  const target = ids[index + delta];
  return index >= 0 && target ? movePin(ids, id, target) : undefined;
}

export function mergeVisiblePinOrder(
  allIds: string[],
  nextVisibleIds: string[],
): string[] {
  const visible = new Set(nextVisibleIds);
  let cursor = 0;
  return allIds.map((id) => (visible.has(id) ? nextVisibleIds[cursor++]! : id));
}

export function orderStarredSessions(rows: Session[], pins: string[]) {
  return orderSessions(
    rows.filter((s) => s.starred),
    pins,
  ).map((s) => s.id);
}

export function prependStarredPin(
  allProjectRows: Session[],
  pins: string[],
  id: string,
): string[] {
  const existing = orderStarredSessions(allProjectRows, pins).filter(
    (sid) => sid !== id,
  );
  return [id, ...existing];
}

// Capture only after the threshold so ordinary clicks still select or collapse.
export function startPinDrag(
  down: PointerEvent & { currentTarget: HTMLElement },
  ids: string[],
  from: string,
  attribute: "data-session-id" | "data-project-group",
  save: (ids: string[]) => void,
): (() => void) | undefined {
  if (down.button !== 0 || !down.isPrimary || ids.length < 2) return;
  const source = down.currentTarget;
  let dragging = false;
  let ended = false;
  let target: HTMLElement | null = null;
  function cleanup() {
    if (ended) return;
    ended = true;
    window.removeEventListener("pointermove", move);
    window.removeEventListener("pointerup", onPointerEnd);
    window.removeEventListener("pointercancel", onPointerEnd);
    window.removeEventListener("blur", cleanup);
    source.removeEventListener("lostpointercapture", onLostCapture);
    target?.removeAttribute("data-pin-drop");
    target = null;
    if (dragging) {
      try {
        if (source.hasPointerCapture?.(down.pointerId)) {
          source.releasePointerCapture(down.pointerId);
        }
      } catch {
        // Ignore if element is detached or capture was already released.
      }
    }
  }
  function move(e: PointerEvent) {
    if (e.pointerId !== down.pointerId) return;
    if (e.isTrusted && e.buttons === 0) {
      cleanup();
      return;
    }
    if (!dragging) {
      if (Math.hypot(e.clientX - down.clientX, e.clientY - down.clientY) < 5)
        return;
      dragging = true;
      try {
        source.setPointerCapture?.(e.pointerId);
      } catch {
        // Synthetic or non-capturable pointer events may throw.
      }
    }
    target?.removeAttribute("data-pin-drop");
    target =
      document
        .elementFromPoint(e.clientX, e.clientY)
        ?.closest<HTMLElement>(`[${attribute}]`) ?? null;
    const id = target?.getAttribute(attribute);
    if (!id || !ids.includes(id) || id === from) target = null;
    else
      target?.setAttribute(
        "data-pin-drop",
        ids.indexOf(id) < ids.indexOf(from) ? "before" : "after",
      );
  }
  function onPointerEnd(e: PointerEvent) {
    if (e.pointerId !== down.pointerId) return;
    const wasDragging = dragging;
    const dropId = target?.getAttribute(attribute) ?? "";
    cleanup();
    if (!wasDragging || e.type !== "pointerup") return;
    const suppress = (click: MouseEvent) => {
      click.preventDefault();
      click.stopImmediatePropagation();
    };
    window.addEventListener("click", suppress, { capture: true, once: true });
    setTimeout(() => window.removeEventListener("click", suppress, true), 0);
    const next = movePin(ids, from, dropId);
    if (next) save(next);
  }
  function onLostCapture(e: Event) {
    if (
      "pointerId" in e &&
      typeof e.pointerId === "number" &&
      e.pointerId !== down.pointerId
    ) {
      return;
    }
    cleanup();
  }
  window.addEventListener("pointermove", move);
  window.addEventListener("pointerup", onPointerEnd);
  window.addEventListener("pointercancel", onPointerEnd);
  window.addEventListener("blur", cleanup);
  source.addEventListener("lostpointercapture", onLostCapture);
  return cleanup;
}
