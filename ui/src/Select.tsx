import { For, Show, createEffect, createMemo, createSignal, createUniqueId, onCleanup } from "solid-js";
import { Portal } from "solid-js/web";
import { Check, ChevronDown } from "lucide-solid";
import { registerInteractionScope } from "./interactionScope";
import { getTopModalId, registerModalPopover, useModalId } from "./Modal";
import { createPointerHoverGuard } from "./pointerHover";

export interface SelectOption<T extends string = string> {
  value: T;
  label: string;
  description?: string;
  disabled?: boolean;
  separatorBefore?: boolean;
}

export interface SelectProps<T extends string = string> {
  value: T;
  options: readonly SelectOption<T>[];
  onChange: (value: T) => void;
  onOpen?: () => void;
  ariaLabel?: string;
  placeholder?: string;
  disabled?: boolean;
  class?: string;
  menuClass?: string;
  size?: "sm" | "md";
  attrs?: Record<string, string | undefined>;
  mount?: Element | null;
}

const VIEWPORT_MARGIN = 8;
const MENU_GAP = 4;

export function Select<T extends string = string>(p: SelectProps<T>) {
  let triggerEl: HTMLButtonElement | undefined;
  let menuEl: HTMLDivElement | undefined;
  const uid = createUniqueId();
  const listboxId = `pt-select-listbox-${uid}`;
  const optionId = (idx: number) => `pt-select-opt-${uid}-${idx}`;
  const modalId = useModalId();
  const ownerModalId = () =>
    modalId ??
    triggerEl?.closest("[data-pt-modal-id]")?.getAttribute("data-pt-modal-id") ??
    null;

  const [open, setOpen] = createSignal(false);
  const [activeIdx, setActiveIdx] = createSignal(0);
  const pointerHover = createPointerHoverGuard();
  const [menuPos, setMenuPos] = createSignal({
    left: 0,
    top: 0,
    minWidth: 140,
    maxHeight: 280,
  });

  const selectedOption = createMemo(() =>
    p.options.find((opt) => opt.value === p.value),
  );

  function computePosition() {
    if (!triggerEl) return;
    const rect = triggerEl.getBoundingClientRect();
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const minWidth = Math.max(Math.round(rect.width), 148);
    const measuredW = menuEl ? Math.ceil(menuEl.getBoundingClientRect().width) : minWidth;
    const width = Math.min(Math.max(minWidth, measuredW), vw - VIEWPORT_MARGIN * 2);
    const measuredH = menuEl ? Math.ceil(menuEl.scrollHeight) : 220;
    const spaceBelow = Math.floor(vh - rect.bottom - MENU_GAP - VIEWPORT_MARGIN);
    const spaceAbove = Math.floor(rect.top - MENU_GAP - VIEWPORT_MARGIN);

    let top: number;
    let maxHeight: number;
    if (measuredH <= spaceBelow || spaceBelow >= spaceAbove) {
      top = Math.round(rect.bottom + MENU_GAP);
      maxHeight = Math.max(80, Math.min(320, spaceBelow));
    } else {
      maxHeight = Math.max(80, Math.min(320, spaceAbove));
      const h = Math.min(measuredH, maxHeight);
      top = Math.max(VIEWPORT_MARGIN, Math.round(rect.top - MENU_GAP - h));
    }

    const left = Math.max(
      VIEWPORT_MARGIN,
      Math.min(Math.round(rect.left), vw - width - VIEWPORT_MARGIN),
    );

    setMenuPos({ left, top, minWidth, maxHeight });
  }

  function firstEnabledIndex(from = 0, dir: 1 | -1 = 1): number {
    const opts = p.options;
    if (opts.length === 0) return -1;
    for (let i = 0; i < opts.length; i += 1) {
      const idx = (from + i * dir + opts.length) % opts.length;
      if (!opts[idx]?.disabled) return idx;
    }
    return -1;
  }

  function openMenu() {
    if (p.disabled) return;
    p.onOpen?.();
    const selIdx = p.options.findIndex((o) => o.value === p.value && !o.disabled);
    pointerHover.reset();
    setActiveIdx(selIdx >= 0 ? selIdx : Math.max(0, firstEnabledIndex(0, 1)));
    computePosition();
    setOpen(true);
  }

  function closeMenu(restoreFocus = false) {
    const active = document.activeElement;
    const shouldRestore =
      restoreFocus &&
      (!active ||
        active === document.body ||
        active === document.documentElement ||
        active === triggerEl ||
        (active instanceof Node && !!menuEl?.contains(active)));
    setOpen(false);
    if (shouldRestore) {
      requestAnimationFrame(() => triggerEl?.focus({ preventScroll: true }));
    }
  }

  function selectOption(opt: SelectOption<T>) {
    if (opt.disabled) return;
    closeMenu(true);
    p.onChange(opt.value);
  }

  createEffect(() => {
    if (!open()) return;
    computePosition();
    const rafId = requestAnimationFrame(() => {
      computePosition();
      const target = menuEl?.querySelector<HTMLElement>('[data-kbd-focus="true"]');
      target?.scrollIntoView({ block: "nearest" });
    });

    const onPointerDown = (ev: PointerEvent) => {
      const target = ev.target as Node | null;
      if (target && (menuEl?.contains(target) || triggerEl?.contains(target))) {
        return;
      }
      closeMenu(false);
    };

    const TYPEAHEAD_RESET_MS = 500;
    let typeaheadBuf = "";
    let typeaheadTimer: ReturnType<typeof setTimeout> | undefined;
    const clearTypeahead = () => {
      typeaheadBuf = "";
      if (typeaheadTimer !== undefined) {
        clearTimeout(typeaheadTimer);
        typeaheadTimer = undefined;
      }
    };

    const findTypeaheadMatch = (query: string, startFrom: number): number => {
      const opts = p.options;
      if (opts.length === 0) return -1;
      for (let i = 0; i < opts.length; i += 1) {
        const idx = (startFrom + i) % opts.length;
        const opt = opts[idx];
        if (!opt || opt.disabled) continue;
        if (opt.label.trim().toLowerCase().startsWith(query)) {
          return idx;
        }
      }
      return -1;
    };

    const onKeyDown = (ev: KeyboardEvent) => {
      if (getTopModalId() !== ownerModalId()) {
        return;
      }
      if (ev.key === "Tab") {
        closeMenu(false);
        return;
      }
      if (ev.key === "ArrowDown" || ev.key === "ArrowUp") {
        clearTypeahead();
        ev.preventDefault();
        ev.stopPropagation();
        const dir: 1 | -1 = ev.key === "ArrowDown" ? 1 : -1;
        const next = firstEnabledIndex(activeIdx() + dir, dir);
        if (next >= 0) {
          pointerHover.reset();
          setActiveIdx(next);
          menuEl
            ?.querySelector<HTMLElement>(`[data-select-idx="${next}"]`)
            ?.scrollIntoView({ block: "nearest" });
        }
        return;
      }
      if (ev.key === "Home" || ev.key === "End") {
        clearTypeahead();
        ev.preventDefault();
        ev.stopPropagation();
        const next =
          ev.key === "Home"
            ? firstEnabledIndex(0, 1)
            : firstEnabledIndex(p.options.length - 1, -1);
        if (next >= 0) {
          pointerHover.reset();
          setActiveIdx(next);
          menuEl
            ?.querySelector<HTMLElement>(`[data-select-idx="${next}"]`)
            ?.scrollIntoView({ block: "nearest" });
        }
        return;
      }
      if (ev.key === "Enter" || (ev.key === " " && typeaheadBuf === "")) {
        clearTypeahead();
        ev.preventDefault();
        ev.stopPropagation();
        const opt = p.options[activeIdx()];
        if (opt && !opt.disabled) selectOption(opt);
        return;
      }
      if (
        ev.key.length === 1 &&
        !ev.ctrlKey &&
        !ev.metaKey &&
        !ev.altKey
      ) {
        const ch = ev.key.toLowerCase();
        if (typeaheadTimer !== undefined) clearTimeout(typeaheadTimer);
        typeaheadTimer = setTimeout(() => {
          typeaheadBuf = "";
          typeaheadTimer = undefined;
        }, TYPEAHEAD_RESET_MS);
        const nextBuf = typeaheadBuf + ch;
        typeaheadBuf = nextBuf;

        let match = -1;
        if (nextBuf.length === 1) {
          match = findTypeaheadMatch(
            nextBuf,
            (activeIdx() + 1) % Math.max(1, p.options.length),
          );
        } else {
          match = findTypeaheadMatch(nextBuf, Math.max(0, activeIdx()));
          if (match < 0 && [...nextBuf].every((c) => c === ch)) {
            typeaheadBuf = ch;
            match = findTypeaheadMatch(
              ch,
              (activeIdx() + 1) % Math.max(1, p.options.length),
            );
          }
        }
        if (match >= 0) {
          ev.preventDefault();
          ev.stopPropagation();
          pointerHover.reset();
          setActiveIdx(match);
          menuEl
            ?.querySelector<HTMLElement>(`[data-select-idx="${match}"]`)
            ?.scrollIntoView({ block: "nearest" });
        }
      }
    };

    const onScroll = (ev: Event) => {
      if (menuEl && ev.target instanceof Node && menuEl.contains(ev.target)) {
        return;
      }
      closeMenu(false);
    };

    const onResize = () => computePosition();
    const onWindowBlur = () => closeMenu(false);

    const ownerId = ownerModalId();
    const unregisterPopover = ownerId
      ? registerModalPopover(ownerId, {
          close: () => closeMenu(false),
          getAnchor: () => triggerEl,
        })
      : undefined;

    const unregisterEscapeScope = registerInteractionScope({
      id: `select:${uid}`,
      layer: "transient",
      isActive: () => open() && getTopModalId() === ownerModalId(),
      onEscape: () => {
        closeMenu(true);
        return true;
      },
    });

    document.addEventListener("pointerdown", onPointerDown, true);
    document.addEventListener("keydown", onKeyDown, true);
    window.addEventListener("scroll", onScroll, true);
    window.addEventListener("resize", onResize);
    window.addEventListener("blur", onWindowBlur);

    onCleanup(() => {
      clearTypeahead();
      unregisterEscapeScope();
      unregisterPopover?.();
      cancelAnimationFrame(rafId);
      document.removeEventListener("pointerdown", onPointerDown, true);
      document.removeEventListener("keydown", onKeyDown, true);
      window.removeEventListener("scroll", onScroll, true);
      window.removeEventListener("resize", onResize);
      window.removeEventListener("blur", onWindowBlur);
    });
  });

  const mountTarget = () =>
    p.mount ?? document.querySelector(".shell") ?? document.body;

  return (
    <>
      <button
        ref={triggerEl}
        type="button"
        role="combobox"
        class={
          p.class
            ? `pt-select-trigger ${p.size === "sm" ? "sm" : ""} ${p.class}`
            : `pt-select-trigger ${p.size === "sm" ? "sm" : ""}`
        }
        classList={{ open: open() }}
        aria-haspopup="listbox"
        aria-expanded={open()}
        aria-controls={open() ? listboxId : undefined}
        aria-activedescendant={(() => {
          if (!open()) return undefined;
          const opt = p.options[activeIdx()];
          return opt && !opt.disabled ? optionId(activeIdx()) : undefined;
        })()}
        aria-label={p.ariaLabel}
        data-value={p.value}
        disabled={p.disabled}
        {...(p.attrs ?? {})}
        onClick={() => {
          if (open()) closeMenu(false);
          else openMenu();
        }}
        onKeyDown={(e) => {
          if (open()) return;
          if (e.key === "ArrowDown" || e.key === "ArrowUp") {
            e.preventDefault();
            e.stopPropagation();
            openMenu();
          }
        }}
      >
        <span class="pt-select-label fill truncate">
          {selectedOption()?.label ?? p.placeholder ?? p.value}
        </span>
        <ChevronDown class="pt-select-chev" aria-hidden="true" />
      </button>
      <Show when={open()}>
        <Portal mount={mountTarget()}>
          <div
            ref={menuEl}
            id={listboxId}
            class={p.menuClass ? `pt-select-menu scroll ${p.menuClass}` : "pt-select-menu scroll"}
            role="listbox"
            aria-label={p.ariaLabel}
            data-pt-select-menu
            data-pt-owner-modal-id={ownerModalId() ?? undefined}
            style={{
              left: `${menuPos().left}px`,
              top: `${menuPos().top}px`,
              "min-width": `${menuPos().minWidth}px`,
              "max-height": `${menuPos().maxHeight}px`,
            }}
          >
            <For each={p.options}>
              {(opt, i) => {
                const isSelected = () => opt.value === p.value;
                const isActive = () => i() === activeIdx();
                return (
                  <>
                    <Show when={opt.separatorBefore && i() > 0}>
                      <div class="pt-select-sep" role="separator" />
                    </Show>
                    <button
                      type="button"
                      id={optionId(i())}
                      role="option"
                      tabIndex={-1}
                      class="pop-item pt-select-option"
                      classList={{
                        chosen: isSelected(),
                        "kbd-active": isActive(),
                      }}
                      aria-selected={isSelected()}
                      disabled={opt.disabled}
                      data-select-idx={i()}
                      data-select-value={opt.value}
                      data-kbd-focus={isActive() ? "true" : undefined}
                      onMouseMove={(e) => {
                        if (opt.disabled) return;
                        pointerHover.onMove(e, () => setActiveIdx(i()));
                      }}
                      onClick={() => selectOption(opt)}
                    >
                      <span class="pt-select-check" aria-hidden="true">
                        <Show when={isSelected()}>
                          <Check />
                        </Show>
                      </span>
                      <span class="pt-select-opt-body fill">
                        <span class="truncate">{opt.label}</span>
                        <Show when={opt.description}>
                          <small class="muted truncate">{opt.description}</small>
                        </Show>
                      </span>
                    </button>
                  </>
                );
              }}
            </For>
          </div>
        </Portal>
      </Show>
    </>
  );
}
