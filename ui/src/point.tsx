import { createSignal, onMount, onCleanup, Show } from "solid-js";
import { Portal } from "solid-js/web";
import { Check } from "lucide-solid";
import { hasOpenModal } from "./Modal";
import { shortcutTitle } from "./Tooltip";
import {
  executeCommand,
  isEditableEditingKey,
  isEditableTarget,
  isImeEvent,
  isRecordingShortcut,
  keyAction,
  registerCommandHandlers,
  type CommandContext,
} from "./keys";
import { CommentEditor } from "./CommentEditor";
import {
  buildPointCommentDraftKey,
  clearCommentDraft,
  getCommentDraft,
  recordCommentDraftEdit,
} from "./drafts";
import type { Live } from "./live";
import {
  addReference,
  buildDiffReferenceLabels,
  buildTerminalReferenceTitle,
  type DiffAnchor,
  type NewReferenceInput,
  type ReferenceSourceKind,
} from "./references";
import { applySandboxReference } from "./sandboxReference";
import {
  captureTerminalSelection,
  consumeStashedTerminalSelection,
  type TerminalSelectionSnapshot,
} from "./TerminalPane";
import {
  clampPointToRect,
  domSelectionsEqual,
  resolvePointElement as element,
  resolveSelectionElement,
  snapshotDomSelection,
  type DomSelectionSnapshot,
} from "./pointSelection";

function terminalSelectionsEqual(
  a: TerminalSelectionSnapshot | null,
  b: TerminalSelectionSnapshot | null,
): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return (
    a.sessionKey === b.sessionKey &&
    a.terminalId === b.terminalId &&
    a.text === b.text
  );
}

type Hit = {
  r: NewReferenceInput;
  x: number;
  y: number;
  editing: boolean;
  placeX: "left" | "right";
  placeY: "above" | "below";
};
export function Point(p: { client: Live; sessionKey: string }) {
  const [enabled, enable] = createSignal(false),
    [hit, set] = createSignal<Hit>(),
    [note, edit] = createSignal("");
  let hovered: HTMLElement | undefined,
    ta: HTMLTextAreaElement | undefined,
    actionBtn: HTMLButtonElement | undefined,
    pendingSelectTimer: number | undefined,
    stashedDomSelection: NewReferenceInput | null = null,
    pointerDown = false,
    pointerDownInTerminal = false,
    selectionChangedDuringPointer = false,
    terminalSelectionChangedDuringPointer = false,
    lastPointerX = 0,
    lastPointerY = 0,
    domSelectionAtPointerDown: DomSelectionSnapshot | null = null,
    terminalSelectionAtPointerDown: TerminalSelectionSnapshot | null = null;
  function resetPointerSelectionState() {
    pointerDown = false;
    pointerDownInTerminal = false;
    selectionChangedDuringPointer = false;
    terminalSelectionChangedDuringPointer = false;
    domSelectionAtPointerDown = null;
    terminalSelectionAtPointerDown = null;
  }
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
    window.dispatchEvent(new Event("pt-frame-mode"));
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
  function inferNonDiffSource(
    el: HTMLElement,
    pane: string,
  ): Exclude<ReferenceSourceKind, "diff" | "terminal"> {
    if (
      pane.startsWith("file:") ||
      el.closest("[data-code-editor], .cm-editor")
    )
      return "file";
    if (el.tagName === "IFRAME") return "artifact";
    return "transcript";
  }
  function buildTerminalReferenceInput(
    snap: TerminalSelectionSnapshot,
  ): NewReferenceInput {
    return {
      uid: crypto.randomUUID(),
      source: "terminal",
      title: buildTerminalReferenceTitle({
        label: snap.label,
        cwd: snap.cwd,
      }),
      text: snap.text,
      pane: "terminal",
      anchor: snap.cwd || snap.label,
      terminal: {
        sessionKey: snap.sessionKey,
        terminalId: snap.terminalId,
        cwd: snap.cwd,
        label: snap.label,
      },
      note: "",
    };
  }
  function parseDiffLineNum(raw: string | undefined): number | null {
    if (!raw) return null;
    const n = Number.parseInt(raw, 10);
    return Number.isFinite(n) ? n : null;
  }
  function parseDiffSide(
    raw: string | undefined,
  ): "old" | "new" | "ctx" | null {
    if (raw === "old" || raw === "new" || raw === "ctx") return raw;
    return null;
  }
  function rowMatchesEffectiveSide(
    row: HTMLElement,
    effectiveSide: "old" | "new" | "ctx",
  ): boolean {
    const rowSide = parseDiffSide(row.dataset.diffSide);
    if (!rowSide) return false;
    if (effectiveSide === "old") return rowSide !== "new";
    if (effectiveSide === "new") return rowSide !== "old";
    return rowSide === "ctx";
  }
  function diffRowText(row: HTMLElement): string {
    const textEl = row.querySelector<HTMLElement>(".diff-text");
    return (textEl?.textContent ?? "").replace(/\r?\n$/, "");
  }
  function buildDiffReferenceFromDom(
    el: HTMLElement,
    pane: string,
    selectedText?: string,
    sel?: Selection | null,
  ): NewReferenceInput | null {
    const viewer = el.closest<HTMLElement>("[data-diff-viewer]");
    const fileEl = el.closest<HTMLElement>("[data-diff-file]");
    if (!viewer || !fileEl) return null;
    const filePath = fileEl.dataset.diffFile;
    if (!filePath) return null;

    const revLabel = viewer.dataset.diffRevLabel || "@";
    const workspace = viewer.dataset.diffLoadedWorkspace || null;
    const resolvedFromCommit = viewer.dataset.diffFromCommit || null;
    const resolvedToCommit = viewer.dataset.diffToCommit || null;

    const rowSelector = ".diff-line[data-diff-side], .diff-split-cell[data-diff-side]";
    let rawRows: HTMLElement[] = [];
    if (sel && !sel.isCollapsed && sel.rangeCount > 0) {
      const range = sel.getRangeAt(0);
      const allRows = Array.from(fileEl.querySelectorAll<HTMLElement>(rowSelector));
      rawRows = allRows.filter((row) => {
        try {
          return range.intersectsNode(row);
        } catch {
          return false;
        }
      });
    }
    if (rawRows.length === 0) {
      const direct =
        el.closest<HTMLElement>(rowSelector) ??
        el.querySelector<HTMLElement>(rowSelector);
      if (direct) rawRows = [direct];
    }

    let effectiveSide: "old" | "new" | "ctx" = "ctx";
    let matchedRows: HTMLElement[] = [];
    if (rawRows.length > 0) {
      const firstIsSplit = rawRows[0]!.classList.contains("diff-split-cell");
      const rawSides = rawRows
        .map((r) => parseDiffSide(r.dataset.diffSide))
        .filter((s): s is "old" | "new" | "ctx" => s !== null);
      if (firstIsSplit) {
        effectiveSide = rawSides[0] === "old" ? "old" : "new";
      } else if (rawSides.length === 1) {
        effectiveSide = rawSides[0]!;
      } else if (rawSides.every((s) => s === "old")) {
        effectiveSide = "old";
      } else if (rawSides.some((s) => s === "new")) {
        effectiveSide = "new";
      } else if (rawSides.some((s) => s === "old")) {
        effectiveSide = "old";
      } else {
        effectiveSide = "ctx";
      }
      matchedRows = rawRows.filter((r) =>
        rowMatchesEffectiveSide(r, effectiveSide),
      );
      if (matchedRows.length === 0) matchedRows = [rawRows[0]!];
    }

    const firstRow = matchedRows[0];
    const lastRow = matchedRows[matchedRows.length - 1];
    const startLine = firstRow ? parseDiffLineNum(firstRow.dataset.diffLine) : null;
    const endLine = lastRow ? parseDiffLineNum(lastRow.dataset.diffLine) : startLine;

    let beforeText: string | undefined;
    let afterText: string | undefined;
    if (firstRow && lastRow) {
      const block = firstRow.closest<HTMLElement>(".diff-lines-block");
      if (block) {
        const blockRows = Array.from(
          block.querySelectorAll<HTMLElement>(rowSelector),
        );
        const firstIdx = blockRows.indexOf(firstRow);
        const lastIdx = blockRows.indexOf(lastRow);
        if (firstIdx > 0) {
          for (let i = firstIdx - 1; i >= 0; i -= 1) {
            if (rowMatchesEffectiveSide(blockRows[i]!, effectiveSide)) {
              beforeText = diffRowText(blockRows[i]!);
              break;
            }
          }
        }
        if (lastIdx >= 0 && lastIdx + 1 < blockRows.length) {
          for (let i = lastIdx + 1; i < blockRows.length; i += 1) {
            if (rowMatchesEffectiveSide(blockRows[i]!, effectiveSide)) {
              afterText = diffRowText(blockRows[i]!);
              break;
            }
          }
        }
      }
    }

    const lineQuote =
      matchedRows.length > 0
        ? matchedRows.map(diffRowText).join("\n")
        : (selectedText || el.innerText || el.title || "").trim();
    const diff: DiffAnchor = {
      filePath,
      side: effectiveSide,
      startLine,
      endLine,
      revLabel,
      workspace,
      resolvedFromCommit,
      resolvedToCommit,
      quote: lineQuote,
      beforeText,
      afterText,
    };
    const { origin, shortLabel } = buildDiffReferenceLabels(diff);
    const spansMultipleRows = rawRows.length > 1;
    return {
      uid: crypto.randomUUID(),
      source: "diff",
      title: shortLabel,
      text:
        spansMultipleRows || !selectedText?.trim()
          ? lineQuote
          : selectedText,
      pane,
      anchor: origin,
      diff,
      note: "",
    };
  }
  function inspect(
    el: HTMLElement,
    text?: string,
    sel?: Selection | null,
  ): NewReferenceInput {
    const parent = el.closest<HTMLElement>("[data-origin]"),
      pane = el.closest<HTMLElement>("[data-pane]")?.dataset.pane || "chat";
    if (el.closest("[data-diff-viewer]")) {
      const diffRef = buildDiffReferenceFromDom(el, pane, text, sel);
      if (diffRef) return diffRef;
    }
    return {
      uid: crypto.randomUUID(),
      source: inferNonDiffSource(el, pane),
      title: parent?.dataset.origin || el.title || el.tagName.toLowerCase(),
      text: text || el.innerText || el.title,
      pane,
      turn: el.closest<HTMLElement>("[data-turn]")?.dataset.turn,
      anchor: parent?.dataset.origin,
      subpath: computeSubpath(parent, el),
      inActivity: !!el.closest(".activity"),
      note: "",
    };
  }
  function pointCommentDraftKey(r: NewReferenceInput): string {
    return buildPointCommentDraftKey(p.sessionKey, r);
  }
  function pop(r: NewReferenceInput, x: number, y: number, editing: boolean) {
    if (editing && r.pane && r.pane !== "chat") {
      window.dispatchEvent(
        new CustomEvent("pt-pin-tab", {
          detail: { pane_id: r.pane },
        }),
      );
    }
    edit(editing ? getCommentDraft(pointCommentDraftKey(r)) || r.note || "" : "");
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
  function openEditor(e?: MouseEvent) {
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
      const hasPointer = Boolean(e && e.detail > 0);
      const cx = hasPointer ? e!.clientX : btnRect.left + btnRect.width / 2;
      const cy = hasPointer ? e!.clientY : btnRect.top + btnRect.height / 2;
      targetLeft = Math.max(8, Math.min(cx - half, innerWidth - btnSize - 8));
      targetTop = Math.max(8, Math.min(cy - half, innerHeight - btnSize - 8));
    }
    const cardW = Math.min(320, innerWidth - 16);
    const cardH = 190;
    const placeX: "left" | "right" =
      targetLeft + btnSize - 8 >= cardW ? "left" : "right";
    const placeY: "above" | "below" =
      targetTop + btnSize - 8 >= cardH ? "above" : "below";
    edit(getCommentDraft(pointCommentDraftKey(h.r)) || h.r.note || "");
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
    clearCommentDraft(pointCommentDraftKey(h.r));
    addReference(p.sessionKey, { ...h.r, note: note() });
    set();
    mode(false);
  }
  function hover(e: PointerEvent) {
    if (!enabled() || hit()) return;
    hovered?.classList.remove("target");
    hovered = element(e.target, true) ?? undefined;
    hovered?.classList.add("target");
  }
  function isExemptPointTarget(target: EventTarget | null): boolean {
    return Boolean(
      (target as Element | null)?.closest(
        ".pin, .palette-overlay, .palette, [data-command-palette]",
      ),
    );
  }
  function blockPointerWhilePointing(e: Event) {
    const h = hit();
    const editingWithNote = Boolean(h?.editing && note().trim());
    if (!enabled() && !editingWithNote) return;
    if (isExemptPointTarget(e.target)) return;
    e.preventDefault();
    e.stopImmediatePropagation();
  }
  function click(e: MouseEvent) {
    if (isExemptPointTarget(e.target)) return;
    if (hit()?.editing) {
      if (!note().trim()) return;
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
  function dismissOnOutsidePointerDown(e: Event) {
    const h = hit();
    if (!h) return;
    if (isExemptPointTarget(e.target)) return;
    if (h.editing) {
      if (note().trim()) return;
      cancelPendingSelect();
      set();
      mode(false);
      return;
    }
    if (enabled()) return;
    cancelPendingSelect();
    set();
  }
  function handlePointerMouseDown(e: MouseEvent) {
    const targetEl = e.target instanceof Element ? e.target : null;
    if (targetEl?.closest(".pin")) return;
    pointerDown = true;
    pointerDownInTerminal = Boolean(targetEl?.closest("[data-terminal-pane]"));
    selectionChangedDuringPointer = false;
    terminalSelectionChangedDuringPointer = false;
    lastPointerX = e.clientX;
    lastPointerY = e.clientY;
    domSelectionAtPointerDown = snapshotDomSelection();
    terminalSelectionAtPointerDown = captureTerminalSelection(p.sessionKey);
  }
  function handleSelectionChange() {
    if (pointerDown) {
      selectionChangedDuringPointer = true;
    }
    const h = hit();
    if (!h || h.editing) return;
    if (h.r.source === "terminal") {
      if (!captureTerminalSelection(p.sessionKey)) {
        cancelPendingSelect();
        set();
      }
      return;
    }
    const sel = getSelection();
    if (!sel || sel.isCollapsed || !sel.toString().trim()) {
      cancelPendingSelect();
      set();
    }
  }
  function finalizeSelectionGesture(
    target: EventTarget | null,
    clientX: number,
    clientY: number,
  ) {
    const wasInTerminal = pointerDownInTerminal;
    const didSelectionChange = selectionChangedDuringPointer;
    const didTerminalChange = terminalSelectionChangedDuringPointer;
    const prevDomSelection = domSelectionAtPointerDown;
    const prevTerminalSelection = terminalSelectionAtPointerDown;
    resetPointerSelectionState();

    const targetEl = target instanceof Element ? target : null;
    if (enabled() || hit()?.editing) return;
    if (targetEl?.closest(".pin")) return;
    cancelPendingSelect();
    pendingSelectTimer = window.setTimeout(() => {
      pendingSelectTimer = undefined;
      if (enabled() || hit()?.editing) return;
      const terminalSnap = captureTerminalSelection(p.sessionKey);
      const isTerminalGesture =
        wasInTerminal ||
        Boolean(
          didTerminalChange &&
            terminalSnap &&
            !terminalSelectionsEqual(terminalSnap, prevTerminalSelection),
        );
      if (isTerminalGesture) {
        if (!terminalSnap) return;
        const termPane =
          Array.from(
            document.querySelectorAll<HTMLElement>("[data-terminal-pane]"),
          ).find((el) => el.dataset.terminalSessionKey === p.sessionKey) ??
          document.querySelector<HTMLElement>("[data-terminal-pane]");
        const pos = clampPointToRect(
          clientX,
          clientY,
          termPane?.getBoundingClientRect(),
        );
        pop(buildTerminalReferenceInput(terminalSnap), pos.x, pos.y, false);
        return;
      }
      const sel = getSelection();
      const settled = snapshotDomSelection(sel);
      if (!sel || !settled) return;
      if (
        !didSelectionChange &&
        domSelectionsEqual(settled, prevDomSelection)
      ) {
        return;
      }
      const el = resolveSelectionElement(sel);
      if (!el) return;
      const rect =
        sel.rangeCount > 0 ? sel.getRangeAt(0).getBoundingClientRect() : null;
      const pos = clampPointToRect(clientX, clientY, rect);
      pop(inspect(el, settled.text, sel), pos.x, pos.y, false);
    }, 0);
  }
  function select(e: MouseEvent) {
    finalizeSelectionGesture(e.target, e.clientX, e.clientY);
  }
  function handlePointerMoveFallback(e: PointerEvent) {
    if (!pointerDown) return;
    lastPointerX = e.clientX;
    lastPointerY = e.clientY;
    if (e.buttons === 0) {
      finalizeSelectionGesture(e.target, e.clientX, e.clientY);
    }
  }
  function handleWindowBlur() {
    if (pointerDown && selectionChangedDuringPointer) {
      finalizeSelectionGesture(null, lastPointerX, lastPointerY);
      return;
    }
    resetPointerSelectionState();
  }
  function captureNonTerminalDomSelection(): NewReferenceInput | null {
    const sel = getSelection();
    if (!sel || sel.isCollapsed || !sel.rangeCount) return null;
    const text = sel.toString();
    if (!text.trim()) return null;
    const el = resolveSelectionElement(sel);
    if (!el) return null;
    return inspect(el, text, sel);
  }
  function captureFocusedTerminalSelection(): TerminalSelectionSnapshot | null {
    const activeTerminalPane =
      document.activeElement instanceof Element
        ? document.activeElement.closest<HTMLElement>("[data-terminal-pane]")
        : null;
    if (activeTerminalPane?.dataset.terminalSessionKey !== p.sessionKey) {
      return null;
    }
    return captureTerminalSelection(p.sessionKey);
  }
  function handlePaletteOpen(e: Event) {
    const detail = (e as CustomEvent<{ sessionKey?: string }>).detail;
    if (detail?.sessionKey && detail.sessionKey !== p.sessionKey) {
      stashedDomSelection = null;
      return;
    }
    const h = hit();
    if (h?.editing) {
      stashedDomSelection = { ...h.r, note: note() };
      return;
    }
    const domSel = captureNonTerminalDomSelection();
    if (domSel) {
      stashedDomSelection = domSel;
      return;
    }
    stashedDomSelection = h && h.r.source !== "terminal" ? h.r : null;
  }
  function handlePaletteClose() {
    stashedDomSelection = null;
  }
  function handleTerminalSelectionChange(e: Event) {
    const detail = (
      e as CustomEvent<{ sessionKey?: string; hasSelection?: boolean }>
    ).detail;
    if (detail?.sessionKey && detail.sessionKey !== p.sessionKey) return;
    if (pointerDown) {
      selectionChangedDuringPointer = true;
      terminalSelectionChangedDuringPointer = true;
    }
    if (detail?.hasSelection) return;
    const h = hit();
    if (!h || h.editing || h.r.source !== "terminal") return;
    cancelPendingSelect();
    set();
  }
  function referSelection(): boolean {
    const stashedDom = stashedDomSelection;
    stashedDomSelection = null;
    const stashedTerminal = consumeStashedTerminalSelection(p.sessionKey);
    const currentHit = hit();
    if (currentHit?.editing) {
      add();
      return true;
    }
    const liveDom = captureNonTerminalDomSelection();
    if (liveDom) {
      cancelPendingSelect();
      addReference(p.sessionKey, liveDom);
      set();
      mode(false);
      return true;
    }
    if (stashedDom) {
      cancelPendingSelect();
      addReference(p.sessionKey, stashedDom);
      set();
      mode(false);
      return true;
    }
    if (stashedTerminal) {
      cancelPendingSelect();
      addReference(p.sessionKey, buildTerminalReferenceInput(stashedTerminal));
      set();
      mode(false);
      return true;
    }
    if (!currentHit || currentHit.r.source === "terminal") {
      const liveTerminal = captureFocusedTerminalSelection();
      if (!liveTerminal) return false;
      cancelPendingSelect();
      addReference(p.sessionKey, buildTerminalReferenceInput(liveTerminal));
      set();
      mode(false);
      return true;
    }
    add();
    return true;
  }
  function commandContext(e: KeyboardEvent): CommandContext {
    return {
      hasSession: true,
      inEditable: isEditableTarget(e.target),
      modalOpen: !!document.querySelector(".modal") || hasOpenModal(),
      event: e,
    };
  }
  function isTerminalOrModalTarget(node: EventTarget | null): boolean {
    return (
      node instanceof Element &&
      Boolean(
        node.closest(
          '.xterm, [data-terminal-pane], .terminal-pane, [role="dialog"], [role="alertdialog"], .modal, .palette, [data-command-palette]',
        ),
      )
    );
  }
  function key(e: KeyboardEvent) {
    if (isRecordingShortcut() || hasOpenModal() || isImeEvent(e)) return;
    const a = keyAction(e);
    const isDedicatedPointHotkey =
      (e.metaKey || e.ctrlKey) &&
      e.altKey &&
      e.shiftKey &&
      e.code === "KeyP";
    if (e.key === "Escape" && (hit() || enabled())) {
      const h = hit();
      if (h?.editing) clearCommentDraft(pointCommentDraftKey(h.r));
      set();
      mode(false);
      e.preventDefault();
      e.stopImmediatePropagation();
      return;
    }
    if (isEditableEditingKey(e)) return;
    const currentHit = hit();
    if (
      currentHit &&
      !currentHit.editing &&
      !e.defaultPrevented &&
      !e.repeat &&
      !e.metaKey &&
      !e.ctrlKey &&
      !e.altKey &&
      !e.shiftKey &&
      e.key.toLowerCase() === "c" &&
      !isEditableTarget(e.target) &&
      !isEditableTarget(document.activeElement) &&
      !isTerminalOrModalTarget(e.target) &&
      !isTerminalOrModalTarget(document.activeElement) &&
      !document.querySelector(".modal")
    ) {
      e.preventDefault();
      e.stopImmediatePropagation();
      openEditor();
      return;
    }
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
  function msg(e: Event) {
    const { frame, data, sessionKey } = (e as CustomEvent).detail;
    if (data?.kind === "pt_sandbox_reference") {
      applySandboxReference({
        activeSessionKey: p.sessionKey,
        pointingEnabled: enabled(),
        eventSessionKey: sessionKey,
        frame,
        data,
        inspectFrame: inspect,
      });
      return;
    }
    const pointing = data.kind === "pt_sandbox_point";
    if (hit() || pointing !== enabled()) return;
    const b = frame.getBoundingClientRect();
    const base = inspect(frame);
    pop(
      {
        uid: base.uid,
        pane: base.pane,
        turn: base.turn,
        anchor: base.anchor,
        subpath: base.subpath,
        inActivity: base.inActivity,
        note: "",
        source: "artifact",
        title: frame.title,
        text: String(data.text_quote ?? "").slice(0, 20000),
        selector: String(data.selector ?? data.tag).slice(0, 500),
      },
      b.x + (Number(data.rect?.x) || 0),
      b.y + (Number(data.rect?.y) || 0),
      pointing,
    );
  }
  const toggle = () => mode(!enabled());
  onMount(() => {
    const disposeRefer = registerCommandHandlers({
      refer: () => referSelection(),
    });
    window.addEventListener("keydown", key, true);
    window.addEventListener("pt-frame-reference", msg);
    window.addEventListener("pointerdown", dismissOnOutsidePointerDown, true);
    window.addEventListener("pointerdown", blockPointerWhilePointing, true);
    window.addEventListener("mousedown", blockPointerWhilePointing, true);
    window.addEventListener("mousedown", dismissOnOutsidePointerDown, true);
    window.addEventListener("mousedown", handlePointerMouseDown, true);
    window.addEventListener("click", click, true);
    window.addEventListener("pointerover", hover);
    window.addEventListener("pointermove", handlePointerMoveFallback);
    window.addEventListener("mouseup", select);
    window.addEventListener("blur", handleWindowBlur);
    document.addEventListener("selectionchange", handleSelectionChange);
    window.addEventListener(
      "pt-terminal-selection-change",
      handleTerminalSelectionChange,
    );
    window.addEventListener("pt-palette-open", handlePaletteOpen);
    window.addEventListener("pt-palette-close", handlePaletteClose);
    window.addEventListener("pt-point", toggle);
    onCleanup(() => {
      cancelPendingSelect();
      resetPointerSelectionState();
      stashedDomSelection = null;
      disposeRefer();
      mode(false);
      window.removeEventListener("keydown", key, true);
      window.removeEventListener("pt-frame-reference", msg);
      window.removeEventListener("pointerdown", dismissOnOutsidePointerDown, true);
      window.removeEventListener("pointerdown", blockPointerWhilePointing, true);
      window.removeEventListener("mousedown", blockPointerWhilePointing, true);
      window.removeEventListener("mousedown", dismissOnOutsidePointerDown, true);
      window.removeEventListener("mousedown", handlePointerMouseDown, true);
      window.removeEventListener("click", click, true);
      window.removeEventListener("pointerover", hover);
      window.removeEventListener("pointermove", handlePointerMoveFallback);
      window.removeEventListener("mouseup", select);
      window.removeEventListener("blur", handleWindowBlur);
      document.removeEventListener("selectionchange", handleSelectionChange);
      window.removeEventListener(
        "pt-terminal-selection-change",
        handleTerminalSelectionChange,
      );
      window.removeEventListener("pt-palette-open", handlePaletteOpen);
      window.removeEventListener("pt-palette-close", handlePaletteClose);
      window.removeEventListener("pt-point", toggle);
    });
  });
  return (
    <Show when={hit()}>
      {(h) => (
        <Portal
          mount={document.querySelector<HTMLElement>(".shell") ?? document.body}
        >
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
                <CommentEditor
                  ariaLabel="Reference comment"
                  ref={(el) => {
                    ta = el;
                  }}
                  placeholder="Add a comment…"
                  value={note()}
                  onInput={(val) => {
                    edit(val);
                    recordCommentDraftEdit(pointCommentDraftKey(h().r), val);
                  }}
                  onSubmit={() => add()}
                  onCancel={() => {
                    clearCommentDraft(pointCommentDraftKey(h().r));
                    mode(false);
                    set();
                  }}
                  maxHeight={220}
                />
              </div>
            </Show>
            <div class="row pin-actions">
              <Show when={h().editing}>
                <button
                  type="button"
                  onClick={() => {
                    clearCommentDraft(pointCommentDraftKey(h().r));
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
                type="button"
                class={h().editing ? "primary pin-submit" : "pin-comment"}
                aria-label={h().editing ? "Add to draft" : "Comment"}
                title={
                  h().editing ? "Add to draft" : shortcutTitle("Comment", "C")
                }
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
        </Portal>
      )}
    </Show>
  );
}
