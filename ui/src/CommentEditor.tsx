import { createEffect, createUniqueId, onCleanup, onMount } from "solid-js";
import { registerInteractionScope } from "./interactionScope";
import { isImeEvent } from "./keys";

const DEFAULT_MAX_HEIGHT_PX = 180;

export interface CommentEditorProps {
  value: string;
  onInput: (value: string) => void;
  onSubmit: () => void;
  onCancel?: () => void;
  placeholder?: string;
  ariaLabel?: string;
  class?: string;
  rows?: number;
  maxHeight?: number;
  autoFocus?: boolean;
  focusToken?: number;
  onAutoFocused?: (token: number) => void;
  ref?: (el: HTMLTextAreaElement) => void;
  dataReviewTrayEditInput?: boolean;
  dataDiffCommentInput?: boolean;
}

function syncEditorHeight(el: HTMLTextAreaElement, maxHeight: number) {
  el.style.height = "auto";
  const cs = getComputedStyle(el);
  const borderY =
    cs.boxSizing === "border-box"
      ? (parseFloat(cs.borderTopWidth) || 0) +
        (parseFloat(cs.borderBottomWidth) || 0)
      : 0;
  const contentHeight = el.scrollHeight + borderY;
  const next = Math.min(contentHeight, maxHeight);
  el.style.height = `${next}px`;
  el.style.overflowY = contentHeight > maxHeight ? "auto" : "hidden";
}

export function CommentEditor(p: CommentEditorProps) {
  let textareaEl: HTMLTextAreaElement | undefined;
  let lastFocusedToken = 0;
  const uid = createUniqueId();

  const disposeEscapeScope = registerInteractionScope({
    id: `comment-editor:${uid}`,
    layer: "editor",
    isActive: (ev) => {
      if (!p.onCancel || !textareaEl || !textareaEl.isConnected) return false;
      return document.activeElement === textareaEl || ev.target === textareaEl;
    },
    onEscape: () => {
      if (!p.onCancel) return false;
      p.onCancel();
      return true;
    },
  });
  onCleanup(disposeEscapeScope);

  const maxHeight = () => p.maxHeight ?? DEFAULT_MAX_HEIGHT_PX;

  const resize = () => {
    if (!textareaEl) return;
    syncEditorHeight(textareaEl, maxHeight());
  };

  const focusToEnd = () => {
    if (!textareaEl || !textareaEl.isConnected) return;
    textareaEl.focus({ preventScroll: true });
    const len = textareaEl.value.length;
    textareaEl.setSelectionRange(len, len);
  };

  onMount(() => {
    resize();
    queueMicrotask(() => {
      if (!textareaEl || !textareaEl.isConnected) return;
      resize();
      if (p.autoFocus && p.focusToken === undefined) {
        focusToEnd();
      }
    });
  });

  createEffect(() => {
    const token = p.focusToken ?? 0;
    if (token <= 0 || token === lastFocusedToken) return;
    lastFocusedToken = token;
    queueMicrotask(() => {
      if (!textareaEl || !textareaEl.isConnected) return;
      resize();
      focusToEnd();
      p.onAutoFocused?.(token);
    });
  });

  createEffect(() => {
    void p.value;
    void maxHeight();
    if (!textareaEl) return;
    resize();
  });

  return (
    <textarea
      ref={(el) => {
        textareaEl = el;
        p.ref?.(el);
      }}
      class={p.class ? `comment-editor ${p.class}` : "comment-editor"}
      rows={p.rows ?? 1}
      data-comment-editor=""
      data-diff-comment-input={p.dataDiffCommentInput ? "" : undefined}
      data-review-tray-edit-input={p.dataReviewTrayEditInput ? "" : undefined}
      aria-label={p.ariaLabel}
      placeholder={p.placeholder}
      value={p.value}
      onInput={(ev) => {
        p.onInput(ev.currentTarget.value);
        syncEditorHeight(ev.currentTarget, maxHeight());
      }}
      onKeyDown={(ev) => {
        if (ev.defaultPrevented || isImeEvent(ev)) return;
        if (ev.key === "Enter" && !ev.shiftKey && !ev.repeat) {
          ev.preventDefault();
          ev.stopPropagation();
          p.onSubmit();
        }
      }}
    />
  );
}
