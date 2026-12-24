import {
  createContext,
  createUniqueId,
  onCleanup,
  onMount,
  useContext,
  type JSX,
} from "solid-js";
import { Portal } from "solid-js/web";
import { isRecordingShortcut } from "./keys";

export const MODAL_OPENED_EVENT = "pt-modal-opened";

const ModalContext = createContext<string | null>(null);

export function useModalId(): string | null {
  return useContext(ModalContext);
}

const POPOVER_MENU_SELECTOR = "[data-pt-select-menu], .context-menu";

const FOCUSABLE_SELECTOR = [
  "a[href]",
  "area[href]",
  "button:not([disabled])",
  "input:not([disabled]):not([type='hidden'])",
  "select:not([disabled])",
  "textarea:not([disabled])",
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

function findSafeFallbackFocus(
  customFallback?: () => HTMLElement | null | undefined,
): HTMLElement | null {
  const custom = customFallback?.();
  if (custom && isElementFocusable(custom)) return custom;
  const candidates = [
    '.compose [contenteditable="true"]',
    "main button:not([disabled])",
    "main [tabindex]:not([tabindex='-1'])",
    "button:not([disabled])",
  ];
  for (const selector of candidates) {
    const el = document.querySelector<HTMLElement>(selector);
    if (el && isElementFocusable(el)) return el;
  }
  return document.body instanceof HTMLElement ? document.body : null;
}

interface ModalLayer {
  id: symbol;
  modalId: string;
  getRoot: () => HTMLElement | undefined;
  onClose: () => void;
  onKeyDown?: (e: KeyboardEvent) => void;
}

const modalStack: ModalLayer[] = [];

export function hasOpenModal(): boolean {
  return modalStack.length > 0;
}

function topModal(): ModalLayer | undefined {
  return modalStack.length > 0 ? modalStack[modalStack.length - 1] : undefined;
}

export function getTopModalId(): string | null {
  return topModal()?.modalId ?? null;
}

interface OwnedPopover {
  id: symbol;
  modalId: string;
  close: () => void;
  getAnchor?: () => HTMLElement | null | undefined;
}

const ownedPopovers: OwnedPopover[] = [];

export function registerModalPopover(
  modalId: string,
  popover: {
    close: () => void;
    getAnchor?: () => HTMLElement | null | undefined;
  },
): () => void {
  const id = Symbol("modal-popover");
  ownedPopovers.push({ id, modalId, ...popover });
  return () => {
    const idx = ownedPopovers.findIndex((entry) => entry.id === id);
    if (idx >= 0) ownedPopovers.splice(idx, 1);
  };
}

function isPopoverOwnedByModal(el: Element, modalId: string): boolean {
  const menu = el.closest(POPOVER_MENU_SELECTOR);
  return menu?.getAttribute("data-pt-owner-modal-id") === modalId;
}

function hasOpenPopoverOwnedByModal(modalId: string): boolean {
  if (ownedPopovers.some((entry) => entry.modalId === modalId)) {
    return true;
  }
  const menus = document.querySelectorAll(POPOVER_MENU_SELECTOR);
  for (const menu of menus) {
    if (menu.getAttribute("data-pt-owner-modal-id") === modalId) {
      return true;
    }
  }
  return false;
}

function dismissPopoversOwnedByModal(modalId: string): HTMLElement | null {
  const matching = ownedPopovers.filter((entry) => entry.modalId === modalId);
  let anchor: HTMLElement | null = null;
  for (let i = matching.length - 1; i >= 0; i -= 1) {
    const entry = matching[i]!;
    if (!anchor) {
      const candidate = entry.getAnchor?.() ?? null;
      if (candidate) anchor = candidate;
    }
    entry.close();
  }
  return anchor;
}

function focusIntoModal(
  root: HTMLElement,
  preferred?: HTMLElement | null,
  fromEnd = false,
) {
  if (preferred && root.contains(preferred) && isElementFocusable(preferred)) {
    preferred.focus({ preventScroll: true });
    return;
  }
  const tabbables = getTabbableElements(root);
  if (tabbables.length > 0) {
    const target = fromEnd ? tabbables[tabbables.length - 1] : tabbables[0];
    target.focus({ preventScroll: true });
    return;
  }
  root.focus({ preventScroll: true });
}

function handleGlobalModalKeyDown(e: KeyboardEvent) {
  const top = topModal();
  if (!top) return;
  const root = top.getRoot();
  if (!root || !root.isConnected) return;

  const isPlainTab =
    e.key === "Tab" &&
    !e.ctrlKey &&
    !e.metaKey &&
    !e.altKey &&
    !isRecordingShortcut();

  // Let an open floating select/context-menu popover owned by the topmost modal handle
  // Escape and menu navigation keys first, but keep plain Tab cycling under modal control
  // so focus wraps cleanly at dialog boundaries while closing the popover.
  let hadOwnedPopover = false;
  let closedPopoverAnchor: HTMLElement | null = null;
  if (hasOpenPopoverOwnedByModal(top.modalId)) {
    if (!isPlainTab) {
      return;
    }
    hadOwnedPopover = true;
    closedPopoverAnchor = dismissPopoversOwnedByModal(top.modalId);
  }

  if (e.key === "Escape") {
    if (e.isComposing || e.keyCode === 229) return;
    e.preventDefault();
    e.stopPropagation();
    e.stopImmediatePropagation();
    top.onClose();
    return;
  }

  if (!hadOwnedPopover) {
    top.onKeyDown?.(e);
    if (e.defaultPrevented) {
      e.stopPropagation();
      e.stopImmediatePropagation();
      return;
    }
  }

  if (isPlainTab) {
    const tabbables = getTabbableElements(root);
    if (tabbables.length === 0) {
      e.preventDefault();
      e.stopPropagation();
      e.stopImmediatePropagation();
      root.focus({ preventScroll: true });
      return;
    }
    const active = document.activeElement as HTMLElement | null;
    let currentIdx = active ? tabbables.indexOf(active) : -1;
    if (currentIdx < 0 && closedPopoverAnchor) {
      currentIdx = tabbables.indexOf(closedPopoverAnchor);
    }
    const isBoundaryWrap =
      (e.shiftKey && currentIdx === 0) ||
      (!e.shiftKey && currentIdx === tabbables.length - 1);
    if (!hadOwnedPopover && currentIdx >= 0 && !isBoundaryWrap) {
      // Let the browser handle interior Tab so scrollable modal bodies keep
      // newly focused controls scrolled into view.
      return;
    }
    e.preventDefault();
    e.stopPropagation();
    e.stopImmediatePropagation();
    const target =
      currentIdx < 0
        ? e.shiftKey
          ? tabbables[tabbables.length - 1]
          : tabbables[0]
        : tabbables[
            e.shiftKey
              ? (currentIdx - 1 + tabbables.length) % tabbables.length
              : (currentIdx + 1) % tabbables.length
          ];
    target.focus({ preventScroll: true });
    target.scrollIntoView?.({ block: "nearest" });
    return;
  }

  // If the event target is outside the active modal, block it completely so
  // underlying global shortcuts or controls cannot activate behind the modal.
  const targetNode = e.target instanceof Node ? e.target : null;
  if (!targetNode || !root.contains(targetNode)) {
    e.preventDefault();
    e.stopPropagation();
    e.stopImmediatePropagation();
    focusIntoModal(root);
  }
}

function handleGlobalModalFocusIn(e: FocusEvent) {
  const top = topModal();
  if (!top) return;
  const root = top.getRoot();
  if (!root || !root.isConnected) return;
  const target = e.target instanceof Node ? e.target : null;
  if (target && root.contains(target)) return;
  if (
    target instanceof Element &&
    isPopoverOwnedByModal(target, top.modalId)
  ) {
    return;
  }
  focusIntoModal(root);
}

if (typeof window !== "undefined") {
  window.addEventListener("keydown", handleGlobalModalKeyDown, true);
  document.addEventListener("focusin", handleGlobalModalFocusIn, true);
}

export interface ModalProps {
  onClose: () => void;
  ariaLabel?: string;
  ariaLabelledBy?: string;
  ariaDescribedBy?: string;
  backdropClass?: string;
  dialogClass?: string;
  mount?: HTMLElement;
  dialogRef?: (el: HTMLDivElement) => void;
  onDialogMouseDown?: JSX.EventHandler<HTMLDivElement, MouseEvent>;
  skipRestore?: () => boolean;
  backdropDataAttr?: string;
  closeOnBackdropClick?: boolean;
  initialFocus?: () => HTMLElement | null | undefined;
  restoreFocus?: () => HTMLElement | null | undefined;
  fallbackFocus?: () => HTMLElement | null | undefined;
  onKeyDown?: (e: KeyboardEvent) => void;
  children: JSX.Element;
}

export function Modal(p: ModalProps) {
  let backdropEl: HTMLDivElement | undefined;
  let dialogEl: HTMLDivElement | undefined;
  const layerId = Symbol("modal");
  const modalId = createUniqueId();

  const getFocusRoot = () => (p.dialogClass ? dialogEl : backdropEl);

  onMount(() => {
    const explicitOpener = p.restoreFocus?.() ?? null;
    const activeEl =
      document.activeElement instanceof HTMLElement &&
      document.activeElement !== document.body
        ? document.activeElement
        : null;
    const prevFocus = explicitOpener ?? activeEl;

    const selection = window.getSelection();
    const range = prevFocus?.isContentEditable && selection?.rangeCount &&
      prevFocus.contains(selection.anchorNode) && prevFocus.contains(selection.focusNode)
      ? selection.getRangeAt(0).cloneRange() : null;

    const layer: ModalLayer = {
      id: layerId,
      modalId,
      getRoot: getFocusRoot,
      onClose: () => p.onClose(),
      onKeyDown: (e) => p.onKeyDown?.(e),
    };
    modalStack.push(layer);
    window.dispatchEvent(new CustomEvent(MODAL_OPENED_EVENT));

    queueMicrotask(() => {
      if (topModal()?.id !== layerId) return;
      const root = getFocusRoot();
      if (!root) return;
      focusIntoModal(root, p.initialFocus?.() ?? null);
    });

    const stopBubbleKeyDown = (e: KeyboardEvent) => {
      // Isolate keydown events originating inside the modal from bubbling to
      // document/window shortcut handlers (Shell, Composer, etc.).
      e.stopPropagation();
    };
    const rootAtMount = getFocusRoot();
    rootAtMount?.addEventListener("keydown", stopBubbleKeyDown);

    onCleanup(() => {
      rootAtMount?.removeEventListener("keydown", stopBubbleKeyDown);
      const idx = modalStack.findIndex((entry) => entry.id === layerId);
      if (idx >= 0) modalStack.splice(idx, 1);

      const nextTop = topModal();
      if (nextTop) {
        const nextRoot = nextTop.getRoot();
        if (nextRoot && nextRoot.isConnected) {
          queueMicrotask(() => {
            if (topModal()?.id === nextTop.id && nextRoot.isConnected) {
              focusIntoModal(nextRoot);
            }
          });
        }
        return;
      }

      if (p.skipRestore?.()) return;
      const restoreTo =
        prevFocus && isElementFocusable(prevFocus) ? prevFocus : null;
      if (restoreTo) {
        restoreTo.focus({ preventScroll: true });
        if (range && restoreTo.contains(range.commonAncestorContainer)) {
          selection?.removeAllRanges();
          selection?.addRange(range);
        }
      } else {
        const fallback = findSafeFallbackFocus(p.fallbackFocus);
        fallback?.focus({ preventScroll: true });
      }
      queueMicrotask(() => {
        if (hasOpenModal()) return;
        const active = document.activeElement;
        const stranded =
          !active ||
          active === document.body ||
          active === document.documentElement ||
          (restoreTo !== null && !restoreTo.isConnected && active === restoreTo);
        if (stranded) {
          const fallback = findSafeFallbackFocus(p.fallbackFocus);
          fallback?.focus({ preventScroll: true });
        }
      });
    });
  });

  const handleBackdropClick = (e: MouseEvent) => {
    if (p.closeOnBackdropClick === false) return;
    if (e.target === e.currentTarget) {
      p.onClose();
    }
  };

  const stopBubbleKeyDown = (e: KeyboardEvent) => {
    // Isolate keydown events originating inside the modal from bubbling to
    // window/document shortcut handlers (Shell, Composer, etc.).
    e.stopPropagation();
  };

  const portalMount = () =>
    p.mount ?? document.querySelector<HTMLElement>(".shell") ?? document.body;

  if (p.dialogClass) {
    return (
      <Portal mount={portalMount()}>
        <div
          ref={backdropEl}
          class={p.backdropClass}
          data-modal-backdrop=""
          onClick={handleBackdropClick}
          onKeyDown={stopBubbleKeyDown}
        >
          <div
            ref={(el) => {
              dialogEl = el;
              p.dialogRef?.(el);
            }}
            onMouseDown={p.onDialogMouseDown}
            class={p.dialogClass}
            data-pt-modal-id={modalId}
            role="dialog"
            aria-modal="true"
            aria-label={p.ariaLabel}
            aria-labelledby={p.ariaLabelledBy}
            aria-describedby={p.ariaDescribedBy}
            tabIndex={-1}
          >
            <ModalContext.Provider value={modalId}>
              {p.children}
            </ModalContext.Provider>
          </div>
        </div>
      </Portal>
    );
  }

  return (
    <Portal mount={portalMount()}>
      <div
        ref={(el) => {
          backdropEl = el;
          if (p.backdropDataAttr) {
            el.setAttribute(p.backdropDataAttr, "");
          }
        }}
        class={p.backdropClass}
        data-modal-backdrop=""
        data-pt-modal-id={modalId}
        role="dialog"
        aria-modal="true"
        aria-label={p.ariaLabel}
        aria-labelledby={p.ariaLabelledBy}
        aria-describedby={p.ariaDescribedBy}
        tabIndex={-1}
        onClick={handleBackdropClick}
        onKeyDown={stopBubbleKeyDown}
      >
        <ModalContext.Provider value={modalId}>
          {p.children}
        </ModalContext.Provider>
      </div>
    </Portal>
  );
}
