const FOCUSABLE_SELECTOR = [
  "a[href]",
  "area[href]",
  "button:not([disabled])",
  "input:not([disabled]):not([type='hidden'])",
  "select:not([disabled])",
  "textarea:not([disabled])",
  "details > summary:first-of-type:not([tabindex='-1'])",
  "iframe",
  "object",
  "embed",
  "[contenteditable]:not([contenteditable='false'])",
  "[tabindex]:not([tabindex='-1'])",
].join(",");

function isElementVisible(el: HTMLElement): boolean {
  if (!el.isConnected) return false;
  if (el.hidden) return false;
  if (el.closest("[hidden], [inert]")) return false;
  const style = window.getComputedStyle(el);
  if (style.display === "none" || style.visibility === "hidden") return false;
  return true;
}

export function isElementFocusable(el: HTMLElement): boolean {
  if (!isElementVisible(el)) return false;
  if (
    (el instanceof HTMLButtonElement ||
      el instanceof HTMLInputElement ||
      el instanceof HTMLSelectElement ||
      el instanceof HTMLTextAreaElement) &&
    el.disabled
  ) {
    return false;
  }
  return el.matches(FOCUSABLE_SELECTOR) || el.tabIndex >= 0;
}

export function getTabbableElements(root: HTMLElement): HTMLElement[] {
  return Array.from(root.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)).filter(
    (el) => el.tabIndex >= 0 && isElementFocusable(el),
  );
}

// WebKit may skip buttons entirely during native Tab navigation.
export function cycleTab(event: KeyboardEvent, root: HTMLElement): boolean {
  if (event.key !== "Tab" || event.ctrlKey || event.metaKey || event.altKey) {
    return false;
  }
  event.preventDefault();
  event.stopPropagation();
  const items = getTabbableElements(root).filter(
    (el) => el.getClientRects().length,
  );
  if (!items.length) return true;
  const current = items.findIndex((el) => el === document.activeElement);
  const next = event.shiftKey
    ? current <= 0
      ? items.length - 1
      : current - 1
    : (current + 1) % items.length;
  const target = items[next]!;
  target.focus({ preventScroll: true });
  target.scrollIntoView?.({ block: "nearest" });
  return true;
}
