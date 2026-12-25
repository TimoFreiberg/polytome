import {
  Index,
  Show,
  createComputed,
  createEffect,
  createMemo,
  createSignal,
  onCleanup,
  type JSX,
} from "solid-js";
import { Portal } from "solid-js/web";
import { isImeEvent } from "./keys";
import {
  getTabbableElements,
  getTopModalId,
  isElementFocusable,
  registerModalPopover,
  useModalId,
} from "./Modal";

export type ContextMenuPlacement =
  | "bottom-start"
  | "bottom-end"
  | "top-start"
  | "top-end";

export interface ContextMenuInlineAction {
  id?: string;
  label: string;
  title?: string;
  ariaLabel?: string;
  active?: boolean;
  disabled?: boolean;
  attrs?: Record<string, string | undefined>;
  onSelect: () => void;
}

export type ContextMenuItem =
  | {
      kind?: "item";
      id?: string;
      role?: "menuitem" | "menuitemradio" | "menuitemcheckbox";
      checked?: boolean;
      label: string;
      labelClass?: string;
      itemClass?: string;
      icon?: () => JSX.Element;
      trailing?: () => JSX.Element;
      shortcut?: string;
      danger?: boolean;
      disabled?: boolean;
      title?: string;
      attrs?: Record<string, string | undefined>;
      onSelect: () => void;
    }
  | {
      kind: "inline-group";
      id?: string;
      label: string;
      icon?: () => JSX.Element;
      attrs?: Record<string, string | undefined>;
      actions: readonly ContextMenuInlineAction[];
    }
  | {
      kind: "separator";
    };

export interface ContextMenuProps {
  x?: number;
  y?: number;
  anchor?: HTMLElement | null;
  placement?: ContextMenuPlacement;
  gap?: number;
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
const DEFAULT_ANCHOR_GAP = 4;
const TYPEAHEAD_RESET_MS = 500;

export function ContextMenu(p: ContextMenuProps) {
  let menuEl: HTMLDivElement | undefined;
  const [pos, setPos] = createSignal<{
    x: number;
    y: number;
    maxHeight?: number;
  }>({ x: p.x ?? VIEWPORT_MARGIN, y: p.y ?? VIEWPORT_MARGIN });
  const modalId = useModalId();
  const capturedInvoker =
    document.activeElement instanceof HTMLElement &&
    document.activeElement !== document.body &&
    document.activeElement !== document.documentElement
      ? document.activeElement
      : null;

  function resolveInvoker(): HTMLElement | null {
    const candidates = [p.invoker ?? null, p.anchor ?? null, capturedInvoker];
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
    normalizedItems().some(
      (item) =>
        item.kind !== "separator" &&
        (!!item.icon ||
          (item.kind !== "inline-group" && item.role === "menuitemradio")),
    ),
  );

  function computeAnchoredPosition(anchor: HTMLElement): {
    x: number;
    y: number;
    maxHeight: number;
  } {
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const gap = p.gap ?? DEFAULT_ANCHOR_GAP;
    const placement = p.placement ?? "bottom-start";
    const rect = anchor.getBoundingClientRect();
    const measuredW = menuEl ? Math.ceil(menuEl.getBoundingClientRect().width) : 0;
    const menuW = Math.min(
      measuredW > 0 ? measuredW : 200,
      Math.max(120, vw - VIEWPORT_MARGIN * 2),
    );
    const measuredH = menuEl ? Math.ceil(menuEl.scrollHeight) : 0;
    const naturalH = measuredH > 0 ? measuredH : 260;
    const maxViewportH = Math.max(80, vh - VIEWPORT_MARGIN * 2);

    const alignEnd = placement.endsWith("-end");
    const rawX = alignEnd ? Math.round(rect.right - menuW) : Math.round(rect.left);
    const x = Math.max(
      VIEWPORT_MARGIN,
      Math.min(rawX, vw - menuW - VIEWPORT_MARGIN),
    );

    const spaceBelow = Math.floor(vh - (rect.bottom + gap) - VIEWPORT_MARGIN);
    const spaceAbove = Math.floor(rect.top - gap - VIEWPORT_MARGIN);
    const preferTop = placement.startsWith("top-");

    let y: number;
    let maxHeight: number;
    if (preferTop) {
      if (naturalH <= spaceAbove) {
        y = Math.max(VIEWPORT_MARGIN, Math.round(rect.top - gap - naturalH));
        maxHeight = Math.max(80, spaceAbove);
      } else if (naturalH <= spaceBelow) {
        y = Math.round(rect.bottom + gap);
        maxHeight = Math.max(80, spaceBelow);
      } else if (spaceAbove >= spaceBelow && spaceAbove >= 100) {
        maxHeight = Math.max(80, spaceAbove);
        y = Math.max(
          VIEWPORT_MARGIN,
          Math.round(rect.top - gap - Math.min(naturalH, maxHeight)),
        );
      } else if (spaceBelow > spaceAbove && spaceBelow >= 100) {
        y = Math.max(VIEWPORT_MARGIN, Math.round(rect.bottom + gap));
        maxHeight = Math.max(80, Math.floor(vh - y - VIEWPORT_MARGIN));
      } else {
        maxHeight = maxViewportH;
        y = Math.max(
          VIEWPORT_MARGIN,
          Math.min(
            Math.round(rect.top - gap - Math.min(naturalH, maxHeight)),
            vh - VIEWPORT_MARGIN - Math.min(naturalH, maxHeight),
          ),
        );
      }
    } else if (naturalH <= spaceBelow) {
      y = Math.round(rect.bottom + gap);
      maxHeight = Math.max(80, spaceBelow);
    } else if (naturalH <= spaceAbove) {
      y = Math.max(VIEWPORT_MARGIN, Math.round(rect.top - gap - naturalH));
      maxHeight = Math.max(80, spaceAbove);
    } else if (spaceBelow >= spaceAbove && spaceBelow >= 100) {
      y = Math.max(VIEWPORT_MARGIN, Math.round(rect.bottom + gap));
      maxHeight = Math.max(80, Math.floor(vh - y - VIEWPORT_MARGIN));
    } else if (spaceAbove > spaceBelow && spaceAbove >= 100) {
      maxHeight = Math.max(80, spaceAbove);
      y = Math.max(
        VIEWPORT_MARGIN,
        Math.round(rect.top - gap - Math.min(naturalH, maxHeight)),
      );
    } else {
      maxHeight = maxViewportH;
      y = Math.max(
        VIEWPORT_MARGIN,
        Math.min(
          Math.round(rect.bottom + gap),
          vh - VIEWPORT_MARGIN - Math.min(naturalH, maxHeight),
        ),
      );
    }
    return { x, y, maxHeight: Math.min(maxHeight, maxViewportH) };
  }

  function updatePosition() {
    if (p.anchor && p.anchor.isConnected) {
      const next = computeAnchoredPosition(p.anchor);
      setPos((prev) =>
        prev.x === next.x &&
        prev.y === next.y &&
        prev.maxHeight === next.maxHeight
          ? prev
          : next,
      );
      return;
    }
    const rawX = p.x ?? VIEWPORT_MARGIN;
    const rawY = p.y ?? VIEWPORT_MARGIN;
    if (!menuEl) {
      setPos({ x: rawX, y: rawY });
      return;
    }
    const rect = menuEl.getBoundingClientRect();
    const maxX = Math.max(VIEWPORT_MARGIN, window.innerWidth - rect.width - VIEWPORT_MARGIN);
    const maxY = Math.max(VIEWPORT_MARGIN, window.innerHeight - rect.height - VIEWPORT_MARGIN);
    const nextX = Math.max(VIEWPORT_MARGIN, Math.min(rawX, maxX));
    const nextY = Math.max(VIEWPORT_MARGIN, Math.min(rawY, maxY));
    setPos((prev) =>
      prev.x === nextX && prev.y === nextY && prev.maxHeight === undefined
        ? prev
        : { x: nextX, y: nextY },
    );
  }

  function scrollItemIntoView(el: HTMLButtonElement) {
    if (!menuEl) return;
    const row = el.closest<HTMLElement>("[data-menu-inline-group]") ?? el;
    const itemTop = row.offsetTop;
    const itemBottom = itemTop + row.offsetHeight;
    if (itemTop < menuEl.scrollTop) {
      menuEl.scrollTop = itemTop;
    } else if (itemBottom > menuEl.scrollTop + menuEl.clientHeight) {
      menuEl.scrollTop = itemBottom - menuEl.clientHeight;
    }
  }

  function getEnabledItems(): HTMLButtonElement[] {
    if (!menuEl) return [];
    return Array.from(
      menuEl.querySelectorAll<HTMLButtonElement>(
        '[role="menuitem"]:not([disabled]), [role="menuitemradio"]:not([disabled])',
      ),
    );
  }

  function getItemLabel(el: HTMLButtonElement): string {
    const labelEl = el.querySelector<HTMLElement>(".context-menu-label");
    return (
      labelEl?.textContent ??
      el.getAttribute("aria-label") ??
      el.textContent ??
      ""
    )
      .trim()
      .toLowerCase();
  }

  function getMenuItemId(
    item: Exclude<ContextMenuItem, { kind: "separator" } | { kind: "inline-group" }>,
  ): string {
    return item.id ?? item.attrs?.["data-menu-item-id"] ?? item.label;
  }

  let pendingFocusItemId: string | null = null;
  let pendingFocusHadMenuFocus = false;

  createComputed(() => {
    void normalizedItems();
    const active = document.activeElement;
    if (menuEl && active instanceof HTMLElement && menuEl.contains(active)) {
      pendingFocusHadMenuFocus = true;
      pendingFocusItemId = active.getAttribute("data-menu-item-id");
    } else {
      pendingFocusHadMenuFocus = false;
      pendingFocusItemId = null;
    }
  });

  createEffect(() => {
    void normalizedItems();
    const hadFocus = pendingFocusHadMenuFocus;
    const targetId = pendingFocusItemId;
    pendingFocusHadMenuFocus = false;
    pendingFocusItemId = null;
    if (!hadFocus || !menuEl) return;
    const enabled = getEnabledItems();
    if (enabled.length === 0) return;
    const match = targetId
      ? enabled.find((el) => el.getAttribute("data-menu-item-id") === targetId)
      : undefined;
    const next =
      match ??
      (document.activeElement instanceof HTMLButtonElement &&
      menuEl.contains(document.activeElement) &&
      !document.activeElement.disabled
        ? document.activeElement
        : enabled[0]);
    if (next && document.activeElement !== next) {
      next.focus({ preventScroll: true });
      scrollItemIntoView(next);
    }
  });

  createEffect(() => {
    void p.x;
    void p.y;
    void p.anchor;
    void p.placement;
    void p.gap;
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

    let scrollListening = false;
    updatePosition();
    const rafId = requestAnimationFrame(() => {
      updatePosition();
      const items = getEnabledItems();
      const initial =
        items.find(
          (el) =>
            el.getAttribute("role") === "menuitemradio" &&
            el.getAttribute("aria-checked") === "true",
        ) ?? items[0];
      if (initial) {
        initial.focus({ preventScroll: true });
        scrollItemIntoView(initial);
      }
      window.addEventListener("scroll", onScroll, true);
      scrollListening = true;
    });

    const onPointerDown = (ev: PointerEvent) => {
      if (menuEl && ev.target instanceof Node && menuEl.contains(ev.target)) {
        return;
      }
      if (
        p.anchor &&
        ev.target instanceof Node &&
        p.anchor.contains(ev.target)
      ) {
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
      if (ev.key === "ArrowLeft" || ev.key === "ArrowRight") {
        const active = document.activeElement;
        if (
          active instanceof HTMLButtonElement &&
          menuEl?.contains(active)
        ) {
          const groupEl = active.closest<HTMLElement>("[data-menu-inline-group]");
          if (groupEl) {
            const groupItems = Array.from(
              groupEl.querySelectorAll<HTMLButtonElement>(
                '[role="menuitem"]:not([disabled])',
              ),
            );
            if (groupItems.length > 1) {
              resetTypeahead();
              ev.preventDefault();
              ev.stopPropagation();
              const curIdx = groupItems.indexOf(active);
              const nextIdx =
                ev.key === "ArrowRight"
                  ? (curIdx + 1) % groupItems.length
                  : (curIdx - 1 + groupItems.length) % groupItems.length;
              const nextItem = groupItems[nextIdx];
              if (nextItem) {
                nextItem.focus({ preventScroll: true });
                scrollItemIntoView(nextItem);
              }
            }
          }
        }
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
          scrollItemIntoView(nextItem);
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
          scrollItemIntoView(match);
        }
      }
    };

    const onScroll = (ev: Event) => {
      if (menuEl && ev.target instanceof Node && menuEl.contains(ev.target)) {
        return;
      }
      p.onClose();
    };

    const onResize = () => updatePosition();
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
    window.addEventListener("resize", onResize);
    window.addEventListener("blur", onBlur);

    onCleanup(() => {
      resetTypeahead();
      unregisterPopover?.();
      cancelAnimationFrame(rafId);
      document.removeEventListener("pointerdown", onPointerDown, true);
      document.removeEventListener("keydown", onKeyDown, true);
      if (scrollListening) {
        window.removeEventListener("scroll", onScroll, true);
      }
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
          ...(pos().maxHeight !== undefined
            ? { "max-height": `${pos().maxHeight}px` }
            : {}),
        }}
      >
        <Index each={normalizedItems()}>
          {(item) => (
            <Show
              when={item().kind !== "separator"}
              fallback={<div class="context-menu-sep" role="separator" />}
            >
              <Show
                when={item().kind === "inline-group"}
                fallback={(() => {
                  const actionItem = () =>
                    item() as Exclude<
                      ContextMenuItem,
                      { kind: "separator" } | { kind: "inline-group" }
                    >;
                  return (
                    <button
                      type="button"
                      role={actionItem().role ?? "menuitem"}
                      aria-checked={
                        actionItem().role === "menuitemradio" ||
                        actionItem().role === "menuitemcheckbox"
                          ? !!actionItem().checked
                          : undefined
                      }
                      class={
                        actionItem().itemClass
                          ? `context-menu-item ${actionItem().itemClass}`
                          : "context-menu-item"
                      }
                      classList={{
                        danger: !!actionItem().danger,
                        active:
                          (actionItem().role === "menuitemradio" ||
                            actionItem().role === "menuitemcheckbox") &&
                          !!actionItem().checked,
                      }}
                      disabled={actionItem().disabled}
                      title={actionItem().title}
                      data-menu-item-id={getMenuItemId(actionItem())}
                      {...(actionItem().attrs ?? {})}
                      onClick={(ev) => {
                        const current = actionItem();
                        if (current.disabled) return;
                        const wasKeyboard = ev.detail === 0;
                        const invoker = wasKeyboard ? resolveInvoker() : null;
                        p.onClose();
                        current.onSelect();
                        if (
                          wasKeyboard &&
                          invoker &&
                          invoker.isConnected &&
                          (!document.activeElement ||
                            document.activeElement === document.body ||
                            document.activeElement === document.documentElement)
                        ) {
                          invoker.focus({ preventScroll: true });
                        }
                      }}
                    >
                      <Show when={hasAnyIcon()}>
                        <span class="context-menu-icon" aria-hidden="true">
                          {actionItem().icon?.()}
                        </span>
                      </Show>
                      <span
                        class={
                          actionItem().labelClass
                            ? `context-menu-label fill truncate ${actionItem().labelClass}`
                            : "context-menu-label fill truncate"
                        }
                      >
                        {actionItem().label}
                      </span>
                      <Show when={actionItem().trailing}>
                        <span class="context-menu-trailing">
                          {actionItem().trailing?.()}
                        </span>
                      </Show>
                      <Show when={actionItem().shortcut}>
                        <kbd class="context-menu-shortcut">
                          {actionItem().shortcut}
                        </kbd>
                      </Show>
                    </button>
                  );
                })()}
              >
                {(() => {
                  const groupItem = () =>
                    item() as Extract<ContextMenuItem, { kind: "inline-group" }>;
                  return (
                    <div
                      class="context-menu-inline-row"
                      role="group"
                      aria-label={groupItem().label}
                      data-menu-inline-group=""
                      {...(groupItem().attrs ?? {})}
                    >
                      <Show when={hasAnyIcon()}>
                        <span class="context-menu-icon" aria-hidden="true">
                          {groupItem().icon?.()}
                        </span>
                      </Show>
                      <span class="context-menu-inline-label">
                        {groupItem().label}
                      </span>
                      <div class="context-menu-inline-actions">
                        <Index each={groupItem().actions}>
                          {(act) => (
                            <button
                              type="button"
                              role="menuitem"
                              class="context-menu-inline-btn"
                              classList={{ active: !!act().active }}
                              data-active={act().active ? "true" : undefined}
                              aria-label={act().ariaLabel ?? act().label}
                              title={act().title}
                              disabled={act().disabled}
                              data-menu-item-id={
                                act().id ??
                                `${groupItem().id ?? groupItem().label}:${act().label}`
                              }
                              {...(act().attrs ?? {})}
                              onClick={(ev) => {
                                const current = act();
                                if (current.disabled) return;
                                const wasKeyboard = ev.detail === 0;
                                const invoker = wasKeyboard
                                  ? resolveInvoker()
                                  : null;
                                p.onClose();
                                current.onSelect();
                                if (
                                  wasKeyboard &&
                                  invoker &&
                                  invoker.isConnected &&
                                  (!document.activeElement ||
                                    document.activeElement === document.body ||
                                    document.activeElement ===
                                      document.documentElement)
                                ) {
                                  invoker.focus({ preventScroll: true });
                                }
                              }}
                            >
                              {act().label}
                            </button>
                          )}
                        </Index>
                      </div>
                    </div>
                  );
                })()}
              </Show>
            </Show>
          )}
        </Index>
      </div>
    </Portal>
  );
}
