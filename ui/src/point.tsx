import { createSignal, onMount, onCleanup, Show } from "solid-js";
import { Check } from "lucide-solid";
import {
  executeCommand,
  isEditableEditingKey,
  isEditableTarget,
  isRecordingShortcut,
  keyAction,
  registerCommandHandlers,
  type CommandContext,
} from "./keys";
import type { Live } from "./live";
export type Reference = {
  title: string;
  text: string;
  note: string;
  pane: string;
  anchor?: string;
  turn?: string;
  subpath?: number[];
  inActivity?: boolean;
  selector?: string;
  uid: string;
};
export function serialize(r: Reference) {
  return (
    "[" +
    r.title +
    (r.selector ? " · " + r.selector : "") +
    "]\n" +
    r.text
      .split("\n")
      .map((l) => "> " + l)
      .join("\n") +
    (r.note ? "\n" + r.note : "") +
    "\n"
  );
}
type Hit = {
  r: Reference;
  x: number;
  y: number;
  editing: boolean;
  placeX: "left" | "right";
  placeY: "above" | "below";
};
export function Point(p: { client: Live; insert: (r: Reference) => void }) {
  const [enabled, enable] = createSignal(false),
    [hit, set] = createSignal<Hit>(),
    [note, edit] = createSignal("");
  let hovered: HTMLElement | undefined,
    ta: HTMLTextAreaElement | undefined,
    actionBtn: HTMLButtonElement | undefined,
    pendingSelectTimer: number | undefined;
  function cancelPendingSelect() {
    if (pendingSelectTimer !== undefined) {
      window.clearTimeout(pendingSelectTimer);
      pendingSelectTimer = undefined;
    }
  }
  function mode(on: boolean) {
    enable(on);
    document.body.classList.toggle("pointing", on);
    hovered?.classList.remove("target");
    document
      .querySelectorAll<HTMLIFrameElement>("iframe[data-nonce]")
      .forEach((f) =>
        f.contentWindow?.postMessage(
          { kind: "pt_point_mode", enabled: on, frame_nonce: f.dataset.nonce },
          "*",
        ),
      );
  }
  function element(t: EventTarget | null, allowInteractive = false) {
    if (!(t instanceof HTMLElement || t instanceof SVGElement)) return;
    if (allowInteractive) {
      if (t.closest(".pin,[data-point]")) return;
      return (
        t.closest<HTMLElement>(
          'button,a,[role="button"],[role="option"],[role="radio"],summary,.foot-pill,.pop-item,[data-origin],.markdown p,.markdown li,pre,td,h1,h2,h3,.bar,.session,.right-sidebar,.sidebar,.thread,.modal,.foot-pop',
        ) ?? (t instanceof HTMLElement ? t : t.parentElement) ?? undefined
      );
    }
    if (
      t.closest(
        ".pin,.compose,.overlay,[data-point],[data-ui-control],[data-find-bar],[data-jump-latest],input,textarea,[contenteditable]",
      )
    )
      return;
    return (
      t.closest<HTMLElement>(
        "[data-origin],.markdown p,.markdown li,pre,td,h1,h2,h3",
      ) ??
      (p.client.boot.dev_ui_feedback_enabled
        ? t.closest<HTMLElement>(
            "button,.bar,.session,.right-sidebar,.sidebar,.thread",
          )
        : null)
    );
  }
  function computeSubpath(
    root: HTMLElement | null | undefined,
    target: HTMLElement,
  ): number[] | undefined {
    if (!root || root === target || !root.contains(target)) return undefined;
    const path: number[] = [];
    let cur: HTMLElement | null = target;
    while (cur && cur !== root) {
      const parentEl: HTMLElement | null = cur.parentElement;
      if (!parentEl) return undefined;
      const idx = Array.prototype.indexOf.call(parentEl.children, cur);
      if (idx < 0) return undefined;
      path.push(idx);
      cur = parentEl;
    }
    path.reverse();
    return path.length ? path : undefined;
  }
  function inspect(el: HTMLElement, text?: string): Reference {
    const parent = el.closest<HTMLElement>("[data-origin]"),
      pane = el.closest<HTMLElement>("[data-pane]")?.dataset.pane || "chat";
    const ui = !parent && p.client.boot.dev_ui_feedback_enabled;
    const rect = el.getBoundingClientRect();
    return {
      uid: crypto.randomUUID(),
      title: parent?.dataset.origin || el.title || el.tagName.toLowerCase(),
      text: text || el.innerText || el.title,
      pane,
      turn: el.closest<HTMLElement>("[data-turn]")?.dataset.turn,
      anchor: parent?.dataset.origin,
      subpath: computeSubpath(parent, el),
      inActivity: !!el.closest(".activity"),
      selector: ui
        ? [
            el.dataset.ptSource,
            el.tagName.toLowerCase() +
              "." +
              [...el.classList].filter((x) => x !== "target").join("."),
            [rect.x, rect.y, rect.width, rect.height].map(Math.round).join(","),
          ]
            .filter(Boolean)
            .join(" · ")
        : undefined,
      note: "",
    };
  }
  function pop(r: Reference, x: number, y: number, editing: boolean) {
    if (editing && r.pane && r.pane !== "chat") {
      window.dispatchEvent(
        new CustomEvent("pt-pin-tab", {
          detail: { pane_id: r.pane },
        }),
      );
    }
    edit("");
    set({
      r,
      x: Math.max(8, Math.min(x, innerWidth - (editing ? 340 : 110))),
      y: Math.max(8, Math.min(y + 10, innerHeight - (editing ? 245 : 56))),
      editing,
      placeX: "left",
      placeY: "above",
    });
    if (editing) requestAnimationFrame(() => ta?.focus({ preventScroll: true }));
  }
  function openEditor(e: MouseEvent) {
    const h = hit();
    if (!h || h.editing) return;
    if (h.r.pane && h.r.pane !== "chat") {
      window.dispatchEvent(
        new CustomEvent("pt-pin-tab", {
          detail: { pane_id: h.r.pane },
        }),
      );
    }
    const btnRect = actionBtn?.getBoundingClientRect();
    const btnSize = 32;
    const half = btnSize / 2;
    let targetLeft = h.x;
    let targetTop = h.y;
    if (btnRect) {
      const centerX = btnRect.left + btnRect.width / 2;
      const centerY = btnRect.top + btnRect.height / 2;
      const cx =
        e.detail > 0 && btnRect.width > btnSize
          ? Math.max(
              btnRect.left + half,
              Math.min(e.clientX, btnRect.right - half),
            )
          : centerX;
      targetLeft = Math.max(8, Math.min(cx - half, innerWidth - btnSize - 8));
      targetTop = Math.max(
        8,
        Math.min(centerY - half, innerHeight - btnSize - 8),
      );
    }
    const cardW = Math.min(320, innerWidth - 16);
    const cardH = 190;
    const placeX: "left" | "right" =
      targetLeft + btnSize - 8 >= cardW ? "left" : "right";
    const placeY: "above" | "below" =
      targetTop + btnSize - 8 >= cardH ? "above" : "below";
    edit("");
    set({
      ...h,
      x: targetLeft,
      y: targetTop,
      editing: true,
      placeX,
      placeY,
    });
    if (actionBtn) {
      const nextRect = actionBtn.getBoundingClientRect();
      const dx = targetLeft - nextRect.left;
      const dy = targetTop - nextRect.top;
      if (Math.abs(dx) > 0.01 || Math.abs(dy) > 0.01) {
        set((cur) => (cur ? { ...cur, x: cur.x + dx, y: cur.y + dy } : cur));
      }
    }
    ta?.focus({ preventScroll: true });
    requestAnimationFrame(() => ta?.focus({ preventScroll: true }));
  }
  function add() {
    const h = hit();
    if (!h) return;
    cancelPendingSelect();
    p.insert({ ...h.r, note: note() });
    set();
    mode(false);
  }
  function hover(e: PointerEvent) {
    if (!enabled() || hit()) return;
    hovered?.classList.remove("target");
    hovered = element(e.target, true) ?? undefined;
    hovered?.classList.add("target");
  }
  function blockPointerWhilePointing(e: Event) {
    if (!enabled() && !hit()?.editing) return;
    if ((e.target as Element | null)?.closest(".pin,[data-point]")) return;
    e.preventDefault();
    e.stopImmediatePropagation();
  }
  function click(e: MouseEvent) {
    if ((e.target as Element | null)?.closest(".pin,[data-point]")) return;
    if (hit()?.editing) {
      e.stopImmediatePropagation();
      e.preventDefault();
      ta?.focus();
      return;
    }
    if (enabled()) {
      e.preventDefault();
      e.stopImmediatePropagation();
      const el = element(e.target, true);
      if (!el) return;
      pop(inspect(el), e.clientX, e.clientY, true);
    }
  }
  function dismissOnOutsideMouseDown(e: MouseEvent) {
    const h = hit();
    if (!h || h.editing || enabled()) return;
    if ((e.target as Element | null)?.closest(".pin,[data-point]")) return;
    cancelPendingSelect();
    set();
  }
  function handleSelectionChange() {
    const h = hit();
    if (!h || h.editing) return;
    const sel = getSelection();
    if (!sel || sel.isCollapsed || !sel.toString().trim()) {
      cancelPendingSelect();
      set();
    }
  }
  function select(e: MouseEvent) {
    if (enabled() || hit()?.editing) return;
    if ((e.target as Element | null)?.closest(".pin")) return;
    cancelPendingSelect();
    const target = e.target;
    const clientX = e.clientX;
    const clientY = e.clientY;
    pendingSelectTimer = window.setTimeout(() => {
      pendingSelectTimer = undefined;
      if (enabled() || hit()?.editing) return;
      const sel = getSelection();
      if (!sel || sel.isCollapsed || !sel.rangeCount) return;
      const text = sel.toString();
      if (!text.trim()) return;
      const el = element(target);
      if (!el || !el.closest(".pane")) return;
      pop(inspect(el, text), clientX, clientY, false);
    }, 0);
  }
  function referSelection(): boolean {
    if (!hit()) {
      const sel = getSelection(),
        el = element(sel?.anchorNode?.parentElement || null);
      if (el && sel?.toString())
        pop(inspect(el, sel.toString()), 20, 20, false);
    }
    if (hit()) {
      add();
      return true;
    }
    return false;
  }
  function commandContext(e: KeyboardEvent): CommandContext {
    return {
      hasSession: true,
      inEditable: isEditableTarget(e.target),
      modalOpen: !!document.querySelector(".modal"),
      event: e,
    };
  }
  function key(e: KeyboardEvent) {
    if (isRecordingShortcut()) return;
    const a = keyAction(e);
    const isDedicatedPointHotkey =
      (e.metaKey || e.ctrlKey) &&
      e.altKey &&
      e.shiftKey &&
      e.code === "KeyP";
    if (e.key === "Escape" && (hit() || enabled())) {
      set();
      mode(false);
      e.preventDefault();
      e.stopImmediatePropagation();
      return;
    }
    if (isEditableEditingKey(e)) return;
    if (a === "annotate" || isDedicatedPointHotkey) {
      if (executeCommand("annotate", commandContext(e))) {
        e.preventDefault();
        e.stopImmediatePropagation();
      } else if (isDedicatedPointHotkey) {
        e.preventDefault();
        e.stopImmediatePropagation();
        mode(!enabled());
      }
      return;
    }
    if (a === "refer") {
      if (executeCommand("refer", commandContext(e))) {
        e.preventDefault();
        e.stopImmediatePropagation();
      }
    }
  }
  function msg(e: MessageEvent) {
    if (!enabled() || e.data?.kind !== "pt_sandbox_point" || hit()) return;
    const frame = Array.from(
      document.querySelectorAll<HTMLIFrameElement>("iframe[data-nonce]"),
    ).find(
      (f) =>
        f.contentWindow === e.source &&
        f.dataset.nonce &&
        f.dataset.nonce === e.data.frame_nonce,
    );
    if (!frame) return;
    const b = frame.getBoundingClientRect(),
      data = e.data;
    pop(
      {
        ...inspect(frame),
        title: frame.title,
        text: String(data.text_quote ?? "").slice(0, 20000),
        selector: String(data.selector ?? data.tag).slice(0, 500),
      },
      b.x + (Number(data.rect?.x) || 0),
      b.y + (Number(data.rect?.y) || 0),
      true,
    );
  }
  const toggle = () => mode(!enabled());
  onMount(() => {
    const disposeRefer = registerCommandHandlers({
      refer: () => referSelection(),
    });
    window.addEventListener("keydown", key, true);
    window.addEventListener("message", msg);
    window.addEventListener("pointerdown", blockPointerWhilePointing, true);
    window.addEventListener("mousedown", blockPointerWhilePointing, true);
    window.addEventListener("mousedown", dismissOnOutsideMouseDown, true);
    window.addEventListener("click", click, true);
    window.addEventListener("pointerover", hover);
    window.addEventListener("mouseup", select);
    document.addEventListener("selectionchange", handleSelectionChange);
    window.addEventListener("pt-point", toggle);
    onCleanup(() => {
      cancelPendingSelect();
      disposeRefer();
      mode(false);
      window.removeEventListener("keydown", key, true);
      window.removeEventListener("message", msg);
      window.removeEventListener("pointerdown", blockPointerWhilePointing, true);
      window.removeEventListener("mousedown", blockPointerWhilePointing, true);
      window.removeEventListener("mousedown", dismissOnOutsideMouseDown, true);
      window.removeEventListener("click", click, true);
      window.removeEventListener("pointerover", hover);
      window.removeEventListener("mouseup", select);
      document.removeEventListener("selectionchange", handleSelectionChange);
      window.removeEventListener("pt-point", toggle);
    });
  });
  return (
    <Show when={hit()}>
      {(h) => (
        <div
          class="pin"
          classList={{ "pin-editing": h().editing }}
          data-place-x={h().placeX}
          data-place-y={h().placeY}
          style={{ left: h().x + "px", top: h().y + "px" }}
        >
          <Show when={h().editing}>
            <div class="pin-body">
              <div class="truncate">{h().r.title}</div>
              <textarea
                aria-label="Reference comment"
                ref={ta}
                placeholder="Add a comment…"
                value={note()}
                onInput={(e) => edit(e.currentTarget.value)}
                onKeyDown={(e) => {
                  if (
                    e.key === "Enter" &&
                    !e.shiftKey &&
                    !e.isComposing &&
                    !e.repeat
                  ) {
                    e.preventDefault();
                    add();
                  }
                }}
              />
            </div>
          </Show>
          <div class="row pin-actions">
            <Show when={h().editing}>
              <button
                onClick={() => {
                  mode(false);
                  set();
                }}
              >
                Cancel
              </button>
              <span class="fill" />
            </Show>
            <button
              ref={actionBtn}
              class={h().editing ? "primary pin-submit" : "pin-comment"}
              aria-label={h().editing ? "Add to draft" : "Comment"}
              title={h().editing ? "Add to draft" : "Comment"}
              onPointerDown={(e) => e.preventDefault()}
              onMouseDown={(e) => e.preventDefault()}
              onClick={(e) => {
                if (h().editing) {
                  add();
                } else {
                  openEditor(e);
                }
              }}
            >
              <Show when={h().editing} fallback="Comment">
                <Check />
              </Show>
            </button>
          </div>
        </div>
      )}
    </Show>
  );
}
