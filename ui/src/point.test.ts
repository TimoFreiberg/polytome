import { afterEach, describe, expect, it } from "vitest";
import {
  clampPointToRect,
  domSelectionsEqual,
  resolveSelectionElement,
  snapshotDomSelection,
} from "./pointSelection";

function setDomSelection(
  anchorNode: Node,
  anchorOffset: number,
  focusNode: Node,
  focusOffset: number,
): Selection {
  const sel = window.getSelection();
  if (!sel) throw new Error("Selection API unavailable");
  sel.removeAllRanges();
  const range = document.createRange();
  const pos = anchorNode.compareDocumentPosition(focusNode);
  const isBackward =
    (anchorNode === focusNode && focusOffset < anchorOffset) ||
    Boolean(pos & Node.DOCUMENT_POSITION_PRECEDING);
  if (isBackward) {
    range.setStart(focusNode, focusOffset);
    range.setEnd(anchorNode, anchorOffset);
  } else {
    range.setStart(anchorNode, anchorOffset);
    range.setEnd(focusNode, focusOffset);
  }
  sel.addRange(range);
  if (isBackward && typeof sel.setBaseAndExtent === "function") {
    sel.setBaseAndExtent(anchorNode, anchorOffset, focusNode, focusOffset);
  }
  return sel;
}

describe("point selection helpers", () => {
  afterEach(() => {
    window.getSelection()?.removeAllRanges();
    document.body.innerHTML = "";
  });

  it("resolveSelectionElement resolves paragraph inside .pane from text nodes", () => {
    document.body.innerHTML = `
      <div class="pane">
        <div class="thread">
          <div class="markdown"><p id="p1">Alpha beta gamma</p></div>
        </div>
      </div>
    `;
    const p = document.getElementById("p1")!;
    const textNode = p.firstChild!;
    const sel = setDomSelection(textNode, 10, textNode, 0);
    expect(resolveSelectionElement(sel)).toBe(p);
  });

  it("resolveSelectionElement falls back to anchorNode when focusNode is outside selectable text", () => {
    document.body.innerHTML = `
      <aside class="sidebar">Sidebar label</aside>
      <div class="pane">
        <div class="thread">
          <div class="markdown"><p id="p1">Alpha beta gamma</p></div>
        </div>
      </div>
    `;
    const sidebarText = document.querySelector(".sidebar")!.firstChild!;
    const p = document.getElementById("p1")!;
    const pText = p.firstChild!;
    const sel = setDomSelection(pText, 10, sidebarText, 0);
    expect(resolveSelectionElement(sel)).toBe(p);
  });

  it("resolveSelectionElement returns null outside .pane and inside [data-terminal-pane]", () => {
    document.body.innerHTML = `
      <aside class="sidebar"><div class="markdown"><p id="outside">Outside</p></div></aside>
      <div class="pane">
        <div data-terminal-pane><div class="markdown"><p id="term">Terminal text</p></div></div>
      </div>
    `;
    const outsideP = document.getElementById("outside")!;
    const outsideSel = setDomSelection(
      outsideP.firstChild!,
      0,
      outsideP.firstChild!,
      7,
    );
    expect(resolveSelectionElement(outsideSel)).toBeNull();

    const termP = document.getElementById("term")!;
    const termSel = setDomSelection(termP.firstChild!, 0, termP.firstChild!, 8);
    expect(resolveSelectionElement(termSel)).toBeNull();
  });

  it("snapshotDomSelection and domSelectionsEqual detect unchanged vs changed selections", () => {
    document.body.innerHTML = `
      <div class="pane"><div class="markdown"><p id="p1">Alpha beta gamma</p></div></div>
    `;
    const textNode = document.getElementById("p1")!.firstChild!;

    const collapsed = setDomSelection(textNode, 3, textNode, 3);
    expect(snapshotDomSelection(collapsed)).toBeNull();

    const sel1 = setDomSelection(textNode, 0, textNode, 5);
    const snap1 = snapshotDomSelection(sel1);
    const snap1Copy = snapshotDomSelection(sel1);
    expect(snap1).not.toBeNull();
    expect(snap1?.text).toBe("Alpha");
    expect(domSelectionsEqual(snap1, snap1Copy)).toBe(true);
    expect(domSelectionsEqual(snap1, null)).toBe(false);

    const sel2 = setDomSelection(textNode, 0, textNode, 10);
    const snap2 = snapshotDomSelection(sel2);
    expect(domSelectionsEqual(snap1, snap2)).toBe(false);
  });

  it("clampPointToRect keeps interior points and clamps exterior points to rect bounds", () => {
    const rect = {
      left: 300,
      right: 700,
      top: 120,
      bottom: 180,
      width: 400,
      height: 60,
    };
    expect(clampPointToRect(450, 150, rect)).toEqual({ x: 450, y: 150 });
    expect(clampPointToRect(40, 150, rect)).toEqual({ x: 300, y: 150 });
    expect(clampPointToRect(950, 20, rect)).toEqual({ x: 700, y: 120 });
    expect(clampPointToRect(500, 400, rect)).toEqual({ x: 500, y: 180 });
    expect(clampPointToRect(40, 150, null)).toEqual({ x: 40, y: 150 });
    expect(
      clampPointToRect(40, 150, {
        left: 0,
        right: 0,
        top: 0,
        bottom: 0,
        width: 0,
        height: 0,
      }),
    ).toEqual({ x: 40, y: 150 });
  });
});
