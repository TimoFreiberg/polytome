import { For, Show, createEffect, createMemo, createSignal, onCleanup, type JSX } from "solid-js";
import { Portal } from "solid-js/web";
import { isImeEvent } from "./keys";
import {
  getTabbableElements,
  getTopModalId,
  isElementFocusable,
  registerModalPopover,
  useModalId,
} from "./Modal";

export type ContextMenuItem =
  | {
      kind?: "item";
      id?: string;
      label: string;
      icon?: () => JSX.Element;
      shortcut?: string;
      danger?: boolean;
      disabled?: boolean;
      title?: string;
      attrs?: Record<string, string | undefined>;
      onSelect: () => void;
    }
  | {
      kind: "separator";
    };

export interface ContextMenuProps {
  x: number;
  y: number;
  items: readonly ContextMenuItem[];
  onClose: () => void;
  invoker?: HTMLElement | null;
  ariaLabel?: string;
  mount?: Element | null;
  ownerModalId?: string | null;
  class?: string;
  attrs?: Record<string, string | undefined>;
}

const VIEWPORT_MARGIN = 8;
const TYPEAHEAD_RESET_MS = 500;

export function ContextMenu(p: ContextMenuProps) {
  let menuEl: HTMLDivElement | undefined;
  const [pos, setPos] = createSignal({ x: p.x, y: p.y });
  const modalId = useModalId();
  const capturedInvoker =
    document.activeElement instanceof HTMLElement &&
    document.activeElement !== document.body &&
    document.activeElement !== document.documentElement
      ? document.activeElement
      : null;

  function resolveInvoker(): HTMLElement | null {
    const candidates = [p.invoker ?? null, capturedInvoker];
    for (const candidate of candidates) {
      if (!candidate || !candidate.isConnected) continue;
      if (menuEl && menuEl.contains(candidate)) continue;
      if (isElementFocusable(candidate)) return candidate;
    }
    return null;
  }

  function moveFocusFromInvoker(invoker: HTMLElement | null, backwards: boolean) {
    const root = document.body;
    if (!(root instanceof HTMLElement)) return;
    const tabbables = getTabbableElements(root).filter(
      (el) => !menuEl || !menuEl.contains(el),
    );
    if (tabbables.length === 0) {
      if (invoker && isElementFocusable(invoker)) {
        invoker.focus({ preventScroll: true });
      }
      return;
    }
    if (invoker) {
      const idx = tabbables.indexOf(invoker);
      if (idx >= 0) {
        const nextIdx = backwards
          ? (idx - 1 + tabbables.length) % tabbables.length
          : (idx + 1) % tabbables.length;
        tabbables[nextIdx]?.focus({ preventScroll: true });
        return;
      }
      if (backwards) {
        for (let i = tabbables.length - 1; i >= 0; i -= 1) {
          const candidate = tabbables[i]!;
          if (
            invoker.compareDocumentPosition(candidate) &
            Node.DOCUMENT_POSITION_PRECEDING
          ) {
            candidate.focus({ preventScroll: true });
            return;
          }
        }
        tabbables[tabbables.length - 1]?.focus({ preventScroll: true });
        return;
      }
      for (let i = 0; i < tabbables.length; i += 1) {
        const candidate = tabbables[i]!;
        if (
          invoker.compareDocumentPosition(candidate) &
          Node.DOCUMENT_POSITION_FOLLOWING
        ) {
          candidate.focus({ preventScroll: true });
          return;
        }
      }
      tabbables[0]?.focus({ preventScroll: true });
      return;
    }
    const fallback = backwards ? tabbables[tabbables.length - 1] : tabbables[0];
    fallback?.focus({ preventScroll: true });
  }

  const ownerModalId = () =>
    p.ownerModalId !== undefined
      ? p.ownerModalId
      : (modalId ??
        resolveInvoker()
          ?.closest("[data-pt-modal-id]")
          ?.getAttribute("data-pt-modal-id") ??
        null);

  const normalizedItems = createMemo(() => {
    const out: ContextMenuItem[] = [];
    for (const item of p.items) {
      if (item.kind === "separator") {
        if (out.length === 0 || out[out.length - 1]?.kind === "separator") {
          continue;
        }
        out.push(item);
      } else {
        out.push(item);
      }
    }
    while (out.length > 0 && out[out.length - 1]?.kind === "separator") {
      out.pop();
    }
    return out;
  });

  const hasAnyIcon = createMemo(() =>
    normalizedItems().some((item) => item.kind !== "separator" && !!item.icon),
  );

  function clampPosition(rawX: number, rawY: number) {
    if (!menuEl) {
      setPos({ x: rawX, y: rawY });
      return;
    }
    const rect = menuEl.getBoundingClientRect();
    const maxX = Math.max(VIEWPORT_MARGIN, window.innerWidth - rect.width - VIEWPORT_MARGIN);
    const maxY = Math.max(VIEWPORT_MARGIN, window.innerHeight - rect.height - VIEWPORT_MARGIN);
    const nextX = Math.max(VIEWPORT_MARGIN, Math.min(rawX, maxX));
    const nextY = Math.max(VIEWPORT_MARGIN, Math.min(rawY, maxY));
    setPos((prev) => (prev.x === nextX && prev.y === nextY ? prev : { x: nextX, y: nextY }));
  }

  function getEnabledItems(): HTMLButtonElement[] {
    if (!menuEl) return [];
    return Array.from(
      menuEl.querySelectorAll<HTMLButtonElement>('[role="menuitem"]:not([disabled])'),
    );
  }

  function getItemLabel(el: HTMLButtonElement): string {
    const labelEl = el.querySelector<HTMLElement>(".context-menu-label");
    return (labelEl?.textContent ?? el.textContent ?? "").trim().toLowerCase();
  }

  createEffect(() => {
    const rawX = p.x;
    const rawY = p.y;
    let typeaheadBuffer = "";
    let typeaheadTimer: number | undefined;

    function resetTypeahead() {
      typeaheadBuffer = "";
      if (typeaheadTimer !== undefined) {
        window.clearTimeout(typeaheadTimer);
        typeaheadTimer = undefined;
      }
    }

    function findTypeaheadMatch(
      items: HTMLButtonElement[],
      prefix: string,
      startIdx: number,
    ): HTMLButtonElement | null {
      for (let i = 0; i < items.length; i += 1) {
        const candidate = items[(startIdx + i) % items.length]!;
        if (getItemLabel(candidate).startsWith(prefix)) {
          return candidate;
        }
      }
      return null;
    }

    setPos({ x: rawX, y: rawY });
    clampPosition(rawX, rawY);
    const rafId = requestAnimationFrame(() => {
      clampPosition(rawX, rawY);
      const first = getEnabledItems()[0];
      if (first) {
        first.focus({ preventScroll: true });
        first.scrollIntoView({ block: "nearest" });
      }
    });

    const onPointerDown = (ev: PointerEvent) => {
      if (menuEl && ev.target instanceof Node && menuEl.contains(ev.target)) {
        return;
      }
      p.onClose();
    };

    const onKeyDown = (ev: KeyboardEvent) => {
      if (ev.defaultPrevented || isImeEvent(ev)) {
        return;
      }
      if (getTopModalId() !== ownerModalId()) {
        return;
      }
      if (ev.key === "Escape") {
        resetTypeahead();
        ev.preventDefault();
        ev.stopPropagation();
        const invoker = resolveInvoker();
        p.onClose();
        if (invoker && invoker.isConnected) {
          invoker.focus({ preventScroll: true });
        }
        return;
      }
      if (ev.key === "Tab") {
        resetTypeahead();
        ev.preventDefault();
        ev.stopPropagation();
        const invoker = resolveInvoker();
        p.onClose();
        moveFocusFromInvoker(invoker, ev.shiftKey);
        return;
      }
      if (
        ev.key === "ArrowDown" ||
        ev.key === "ArrowUp" ||
        ev.key === "Home" ||
        ev.key === "End"
      ) {
        resetTypeahead();
        const items = getEnabledItems();
        if (items.length === 0) return;
        ev.preventDefault();
        ev.stopPropagation();
        const curIdx = items.indexOf(document.activeElement as HTMLButtonElement);
        let nextIdx: number;
        if (ev.key === "Home") {
          nextIdx = 0;
        } else if (ev.key === "End") {
          nextIdx = items.length - 1;
        } else if (ev.key === "ArrowDown") {
          nextIdx = curIdx < 0 ? 0 : (curIdx + 1) % items.length;
        } else {
          nextIdx = curIdx < 0 ? items.length - 1 : (curIdx - 1 + items.length) % items.length;
        }
        const nextItem = items[nextIdx];
        if (nextItem) {
          nextItem.focus({ preventScroll: true });
          nextItem.scrollIntoView({ block: "nearest" });
        }
        return;
      }
      if (
        ev.key.length === 1 &&
        !ev.ctrlKey &&
        !ev.metaKey &&
        !ev.altKey
      ) {
        if (ev.key === " " && typeaheadBuffer.length === 0) {
          return;
        }
        const items = getEnabledItems();
        if (items.length === 0) return;
        ev.preventDefault();
        ev.stopPropagation();
        const ch = ev.key.toLowerCase();
        typeaheadBuffer += ch;
        if (typeaheadTimer !== undefined) {
          window.clearTimeout(typeaheadTimer);
        }
        typeaheadTimer = window.setTimeout(() => {
          typeaheadBuffer = "";
          typeaheadTimer = undefined;
        }, TYPEAHEAD_RESET_MS);

        const curIdx = items.indexOf(document.activeElement as HTMLButtonElement);
        let match: HTMLButtonElement | null = null;
        if (typeaheadBuffer.length === 1) {
          const startIdx = curIdx < 0 ? 0 : (curIdx + 1) % items.length;
          match = findTypeaheadMatch(items, typeaheadBuffer, startIdx);
        } else {
          const startIdx = curIdx < 0 ? 0 : curIdx;
          match = findTypeaheadMatch(items, typeaheadBuffer, startIdx);
          if (!match && [...typeaheadBuffer].every((c) => c === ch)) {
            typeaheadBuffer = ch;
            const nextStart = curIdx < 0 ? 0 : (curIdx + 1) % items.length;
            match = findTypeaheadMatch(items, ch, nextStart);
          }
        }
        if (match) {
          match.focus({ preventScroll: true });
          match.scrollIntoView({ block: "nearest" });
        }
      }
    };

    const onScroll = (ev: Event) => {
      if (menuEl && ev.target instanceof Node && menuEl.contains(ev.target)) {
        return;
      }
      p.onClose();
    };

    const onResize = () => clampPosition(rawX, rawY);
    const onBlur = () => p.onClose();

    const ownerId = ownerModalId();
    const unregisterPopover = ownerId
      ? registerModalPopover(ownerId, {
          close: () => p.onClose(),
          getAnchor: () => resolveInvoker(),
        })
      : undefined;

    document.addEventListener("pointerdown", onPointerDown, true);
    document.addEventListener("keydown", onKeyDown, true);
    window.addEventListener("scroll", onScroll, true);
    window.addEventListener("resize", onResize);
    window.addEventListener("blur", onBlur);

    onCleanup(() => {
      resetTypeahead();
      unregisterPopover?.();
      cancelAnimationFrame(rafId);
      document.removeEventListener("pointerdown", onPointerDown, true);
      document.removeEventListener("keydown", onKeyDown, true);
      window.removeEventListener("scroll", onScroll, true);
      window.removeEventListener("resize", onResize);
      window.removeEventListener("blur", onBlur);
    });
  });

  const mountTarget = () =>
    p.mount ?? document.querySelector(".shell") ?? document.body;

  return (
    <Portal mount={mountTarget()}>
      <div
        ref={menuEl}
        class={p.class ? `context-menu ${p.class}` : "context-menu"}
        role="menu"
        aria-label={p.ariaLabel}
        data-pt-owner-modal-id={ownerModalId() ?? undefined}
        {...(p.attrs ?? {})}
        style={{
          left: `${pos().x}px`,
          top: `${pos().y}px`,
        }}
      >
        <For each={normalizedItems()}>
          {(item) =>
            item.kind === "separator" ? (
              <div class="context-menu-sep" role="separator" />
            ) : (
              <button
                type="button"
                role="menuitem"
                class="context-menu-item"
                classList={{ danger: !!item.danger }}
                disabled={item.disabled}
                title={item.title}
                {...(item.attrs ?? {})}
                onClick={() => {
                  if (item.disabled) return;
                  p.onClose();
                  item.onSelect();
                }}
              >
                <Show when={hasAnyIcon()}>
                  <span class="context-menu-icon" aria-hidden="true">
                    {item.icon?.()}
                  </span>
                </Show>
                <span class="context-menu-label fill truncate">
                  {item.label}
                </span>
                <Show when={item.shortcut}>
                  <kbd class="context-menu-shortcut">{item.shortcut}</kbd>
                </Show>
              </button>
            )
          }
        </For>
      </div>
    </Portal>
  );
}
