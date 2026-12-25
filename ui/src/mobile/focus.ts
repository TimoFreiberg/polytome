const FOCUSABLE_SELECTOR = [
  "a[href]",
  "button:not([disabled])",
  "input:not([disabled]):not([type='hidden'])",
  "select:not([disabled])",
  "textarea:not([disabled])",
  "[tabindex]:not([tabindex='-1'])",
].join(",");

export function focusableElements(container: HTMLElement): HTMLElement[] {
  return Array.from(container.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)).filter(
    (el) =>
      !el.hidden &&
      el.getAttribute("aria-hidden") !== "true" &&
      !el.closest("[hidden], [inert], [aria-hidden='true']"),
  );
}

export function trapSheetKeydown(
  e: KeyboardEvent,
  container: HTMLElement,
  onClose: () => void,
): void {
  if (e.defaultPrevented || e.ctrlKey || e.metaKey || e.altKey) return;
  if (e.key === "Escape") {
    e.preventDefault();
    e.stopPropagation();
    onClose();
    return;
  }
  if (e.key !== "Tab") return;
  const focusables = focusableElements(container);
  e.preventDefault();
  if (focusables.length === 0) {
    container.focus({ preventScroll: true });
    return;
  }
  const active = document.activeElement as HTMLElement | null;
  const idx = active ? focusables.indexOf(active) : -1;
  if (idx === -1) {
    (e.shiftKey ? focusables[focusables.length - 1] : focusables[0]).focus({ preventScroll: true });
    return;
  }
  const nextIdx = e.shiftKey
    ? (idx - 1 + focusables.length) % focusables.length
    : (idx + 1) % focusables.length;
  focusables[nextIdx].focus({ preventScroll: true });
}
