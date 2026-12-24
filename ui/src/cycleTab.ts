import { getTabbableElements } from "./Modal";

// WebKit may skip buttons entirely during native Tab navigation.
export function cycleTab(event: KeyboardEvent, root: HTMLElement) {
  event.preventDefault();
  event.stopPropagation();
  const items = getTabbableElements(root).filter(
    (el) => el.getClientRects().length,
  );
  if (!items.length) return;
  const current = items.findIndex((el) => el === document.activeElement);
  const next = event.shiftKey
    ? current <= 0
      ? items.length - 1
      : current - 1
    : (current + 1) % items.length;
  const target = items[next]!;
  target.focus({ preventScroll: true });
  target.scrollIntoView({ block: "nearest" });
}
