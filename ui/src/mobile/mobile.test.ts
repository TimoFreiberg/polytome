import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  dismissFailedPromptDraft,
  getPromptDraft,
  recordRejectedFirstPrompt,
  resetDraftRegistryForTest,
  restoreFailedPromptDraft,
  updatePromptDraftText,
} from "../drafts";
import {
  attachBackSwipe,
  attachRowSwipe,
  classifyDrag,
  clampRowOffset,
  rowSwipeSettle,
  shouldCompleteBack,
  shouldIgnoreBackSwipeStart,
} from "./gestures";
import { computeViewport } from "./viewport";
import { isEmbeddablePath, parseEmbed, renderMarkdown } from "./markdown";
import { focusableElements, trapSheetKeydown } from "./focus";

afterEach(() => {
  document.body.innerHTML = "";
  resetDraftRegistryForTest();
});

function scrollable(el: HTMLElement, scrollWidth: number, clientWidth: number) {
  el.style.overflowX = "auto";
  Object.defineProperty(el, "scrollWidth", { value: scrollWidth });
  Object.defineProperty(el, "clientWidth", { value: clientWidth });
}

function pointer(type: string, x: number, y: number, target: Element) {
  const e = new MouseEvent(type, { bubbles: true, clientX: x, clientY: y, button: 0 }) as MouseEvent & {
    pointerId: number;
    isPrimary: boolean;
    pointerType: string;
  };
  Object.defineProperty(e, "pointerId", { value: 1 });
  Object.defineProperty(e, "isPrimary", { value: true });
  Object.defineProperty(e, "pointerType", { value: "touch" });
  target.dispatchEvent(e);
}

describe("back swipe start filtering", () => {
  it("ignores horizontally scrollable content unless starting at the edge", () => {
    const root = document.createElement("div");
    const pre = document.createElement("pre");
    const span = document.createElement("span");
    pre.append(span);
    root.append(pre);
    document.body.append(root);
    scrollable(pre, 900, 300);
    expect(shouldIgnoreBackSwipeStart(span, 120, root)).toBe(true);
    expect(shouldIgnoreBackSwipeStart(span, 8, root)).toBe(false);
  });

  it("honours data-hscroll and form controls", () => {
    const root = document.createElement("div");
    root.innerHTML = '<div data-hscroll><b id="b">x</b></div><textarea id="t"></textarea><p id="p">p</p>';
    document.body.append(root);
    expect(shouldIgnoreBackSwipeStart(root.querySelector("#b"), 100, root)).toBe(true);
    expect(shouldIgnoreBackSwipeStart(root.querySelector("#t"), 4, root)).toBe(true);
    expect(shouldIgnoreBackSwipeStart(root.querySelector("#p"), 100, root)).toBe(false);
    expect(shouldIgnoreBackSwipeStart(null, 100, root)).toBe(true);
  });

  it("classifies drags and decides completion", () => {
    expect(classifyDrag(3, 2)).toBe("pending");
    expect(classifyDrag(30, 5)).toBe("horizontal");
    expect(classifyDrag(10, 30)).toBe("vertical");
    expect(shouldCompleteBack(140, 0, 390)).toBe(true);
    expect(shouldCompleteBack(60, 0.8, 390)).toBe(true);
    expect(shouldCompleteBack(60, 0.1, 390)).toBe(false);
  });

  it("settles row swipes", () => {
    expect(clampRowOffset(0, -300)).toBe(-108);
    expect(clampRowOffset(-96, 200)).toBe(0);
    expect(rowSwipeSettle(-60)).toBe("open");
    expect(rowSwipeSettle(-20)).toBe("closed");
  });
});

describe("gesture binding", () => {
  it("navigates back on a horizontal swipe but not inside code", () => {
    const screen = document.createElement("div");
    screen.innerHTML = '<p id="text">hi</p><pre id="code" data-hscroll>code</pre>';
    document.body.append(screen);
    let backs = 0;
    const dispose = attachBackSwipe(screen, {
      enabled: () => true,
      onProgress: () => {},
      onBack: () => backs++,
    });
    const text = screen.querySelector("#text")!;
    pointer("pointerdown", 40, 100, text);
    pointer("pointermove", 80, 102, text);
    pointer("pointermove", 260, 104, text);
    pointer("pointerup", 260, 104, text);
    expect(backs).toBe(1);

    const code = screen.querySelector("#code")!;
    pointer("pointerdown", 40, 100, code);
    pointer("pointermove", 260, 100, code);
    pointer("pointerup", 260, 100, code);
    expect(backs).toBe(1);

    // Vertical scrolls never navigate.
    pointer("pointerdown", 40, 100, text);
    pointer("pointermove", 45, 200, text);
    pointer("pointerup", 300, 200, text);
    expect(backs).toBe(1);
    dispose();
  });

  it("opens a row on a left swipe", () => {
    const row = document.createElement("button");
    document.body.append(row);
    let open = false;
    const settled: string[] = [];
    attachRowSwipe(row, {
      isOpen: () => open,
      onDrag: () => {},
      onSettle: (s) => {
        settled.push(s);
        open = s === "open";
      },
    });
    pointer("pointerdown", 300, 30, row);
    pointer("pointermove", 260, 31, row);
    pointer("pointermove", 180, 31, row);
    pointer("pointerup", 180, 31, row);
    expect(settled).toEqual(["open"]);
    pointer("pointerdown", 200, 30, row);
    pointer("pointermove", 260, 30, row);
    pointer("pointerup", 300, 30, row);
    expect(settled).toEqual(["open", "closed"]);
  });
});

describe("viewport", () => {
  it("detects the software keyboard from the visual viewport", () => {
    expect(computeViewport(844, null)).toEqual({ height: 844, offsetTop: 0, keyboard: false });
    expect(computeViewport(844, { height: 844, offsetTop: 0 }).keyboard).toBe(false);
    expect(computeViewport(844, { height: 508.4, offsetTop: 12.2 })).toEqual({
      height: 508,
      offsetTop: 12,
      keyboard: true,
    });
  });
});

describe("markdown", () => {
  it("wraps code in Wrap/Copy cards and keeps wrap state by key", () => {
    const blocks = renderMarkdown("Hi\n\n```ts\nconst a = 1;\n```", "t1", new Set(["t1:0"]));
    expect(blocks).toHaveLength(1);
    const html = (blocks[0] as { html: string }).html;
    expect(html).toContain('data-code-card="t1:0"');
    expect(html).toContain("code-card wrapped");
    expect(html).toContain(">Unwrap<");
    expect(html).toContain("data-code-copy");
  });

  it("opens external links on the phone and strips unsafe hrefs", () => {
    const html = (renderMarkdown("[a](https://x.dev) [b](javascript:alert(1)) [c](file:///etc/passwd)")[0] as { html: string }).html;
    expect(html).toContain('href="https://x.dev"');
    expect(html).toContain('target="_blank"');
    expect(html).toContain('rel="noopener noreferrer"');
    expect(html).not.toContain("javascript:");
    expect(html).not.toContain("file://");
  });

  it("splits agent-embed tags into artifact blocks", () => {
    const blocks = renderMarkdown('Before\n\n<agent-embed src="out/p99.html" title="p99"></agent-embed>\n\nAfter');
    expect(blocks.map((b) => b.kind)).toEqual(["html", "embed", "html"]);
    expect(blocks[1]).toEqual({ kind: "embed", src: "out/p99.html", title: "p99" });
    expect(parseEmbed('src="a/b.html"').title).toBe("b.html");
    expect(isEmbeddablePath("https://evil.test/x.html")).toBe(false);
    expect(isEmbeddablePath("file:///tmp/x.html")).toBe(true);
    // Embeds inside code are text, not frames.
    expect(renderMarkdown('```\n<agent-embed src="x.html"></agent-embed>\n```').every((b) => b.kind === "html")).toBe(true);
  });

  it("wraps tables for horizontal scrolling", () => {
    const html = (renderMarkdown("| a | b |\n| - | - |\n| 1 | 2 |")[0] as { html: string }).html;
    expect(html).toContain('class="md-table"');
    expect(html).toContain("data-hscroll");
  });
});

describe("mobile.html manifest link", () => {
  it("requests manifest.webmanifest with credentials", () => {
    const html = readFileSync(resolve(import.meta.dirname, "../../mobile.html"), "utf8");
    const doc = new DOMParser().parseFromString(html, "text/html");
    const link = doc.querySelector('link[rel="manifest"]');
    expect(link?.getAttribute("href")).toBe("/manifest.webmanifest");
    expect(link?.getAttribute("crossorigin")).toBe("use-credentials");
  });
});

describe("sheet focus trap and keyboard dismissal", () => {
  it("lists focusable elements while ignoring disabled and hidden controls", () => {
    const sheet = document.createElement("div");
    sheet.innerHTML =
      '<button id="a">A</button><button id="dis" disabled>D</button><button id="hid" hidden>H</button><input id="b" /><button id="c">C</button>';
    document.body.append(sheet);
    expect(focusableElements(sheet).map((el) => el.id)).toEqual(["a", "b", "c"]);
  });

  it("allows native Tab inside the sheet and wraps only at boundaries without preventScroll", () => {
    const sheet = document.createElement("div");
    sheet.tabIndex = -1;
    sheet.innerHTML = '<button id="first">Close</button><button id="mid">Mid</button><button id="last">Done</button>';
    document.body.append(sheet);
    const first = sheet.querySelector<HTMLButtonElement>("#first")!;
    const mid = sheet.querySelector<HTMLButtonElement>("#mid")!;
    const last = sheet.querySelector<HTMLButtonElement>("#last")!;

    const firstFocus = vi.spyOn(first, "focus");
    const lastFocus = vi.spyOn(last, "focus");

    let closed = 0;
    const dispatchKey = (key: string, shiftKey = false) => {
      const e = new KeyboardEvent("keydown", { key, shiftKey, cancelable: true });
      trapSheetKeydown(e, sheet, () => closed++);
      return e;
    };

    // Focus outside the sheet is pulled into it without preventScroll.
    document.body.focus();
    expect(dispatchKey("Tab").defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(first);
    expect(firstFocus).toHaveBeenLastCalledWith();

    // Focus on the sheet container itself is pulled into the first/last control.
    sheet.focus();
    expect(dispatchKey("Tab", true).defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(last);
    expect(lastFocus).toHaveBeenLastCalledWith();

    // In-between Tab / Shift+Tab let native browser focus and scrolling run.
    first.focus();
    expect(dispatchKey("Tab").defaultPrevented).toBe(false);
    mid.focus();
    expect(dispatchKey("Tab").defaultPrevented).toBe(false);
    expect(dispatchKey("Tab", true).defaultPrevented).toBe(false);
    last.focus();
    expect(dispatchKey("Tab", true).defaultPrevented).toBe(false);

    // Wraps forward from last to first without preventScroll.
    last.focus();
    firstFocus.mockClear();
    expect(dispatchKey("Tab").defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(first);
    expect(firstFocus).toHaveBeenCalledWith();

    // Wraps backward from first to last without preventScroll.
    first.focus();
    lastFocus.mockClear();
    expect(dispatchKey("Tab", true).defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(last);
    expect(lastFocus).toHaveBeenCalledWith();

    // Escape closes the sheet.
    const esc = dispatchKey("Escape");
    expect(esc.defaultPrevented).toBe(true);
    expect(closed).toBe(1);
  });
});

describe("mobile draft recovery preservation", () => {
  it("preserves failed_prompt across follow-up edits and clears until explicitly restored or dismissed", () => {
    const key = "local:s-recovery";
    // Simulate typing a follow-up before the first send fails.
    updatePromptDraftText(key, "Follow-up draft");
    recordRejectedFirstPrompt(
      key,
      { parts: ["Original first prompt"], images: [] },
      "First prompt was not sent: timeout",
    );

    expect(getPromptDraft(key)?.parts).toEqual(["Follow-up draft"]);
    expect(getPromptDraft(key)?.failed_prompt?.payload.parts).toEqual(["Original first prompt"]);

    // Further follow-up edits preserve failed_prompt.
    updatePromptDraftText(key, "Follow-up draft edited");
    expect(getPromptDraft(key)?.parts).toEqual(["Follow-up draft edited"]);
    expect(getPromptDraft(key)?.failed_prompt?.payload.parts).toEqual(["Original first prompt"]);

    // Clearing the follow-up (e.g. after follow-up send succeeds) still preserves failed_prompt.
    updatePromptDraftText(key, "");
    expect(getPromptDraft(key)?.parts).toEqual([]);
    expect(getPromptDraft(key)?.failed_prompt?.payload.parts).toEqual(["Original first prompt"]);

    // Restoring writes the combined/restored text and clears failed_prompt.
    expect(restoreFailedPromptDraft(key, "Original first prompt")).toBe(true);
    expect(getPromptDraft(key)?.parts).toEqual(["Original first prompt"]);
    expect(getPromptDraft(key)?.failed_prompt).toBeNull();

    // Dismissing clears failed_prompt while preserving the current follow-up text.
    recordRejectedFirstPrompt(
      key,
      { parts: ["Another failed prompt"], images: [] },
      "First prompt was not sent: error",
    );
    expect(getPromptDraft(key)?.failed_prompt?.payload.parts).toEqual(["Another failed prompt"]);
    expect(getPromptDraft(key)?.failed_prompt?.uncertain).toBeUndefined();
    expect(dismissFailedPromptDraft(key)).toBe(true);
    expect(getPromptDraft(key)?.parts).toEqual(["Original first prompt"]);
    expect(getPromptDraft(key)?.failed_prompt).toBeNull();
  });

  it("preserves uncertain delivery flag on failed_prompt across follow-up edits", () => {
    const key = "local:s-recovery-uncertain";
    updatePromptDraftText(key, "Follow-up draft");
    recordRejectedFirstPrompt(
      key,
      { parts: ["Uncertain first prompt"], images: [] },
      "First prompt delivery was not confirmed. Check the session before retrying.",
      undefined,
      null,
      null,
      true,
    );

    expect(getPromptDraft(key)?.failed_prompt?.uncertain).toBe(true);

    updatePromptDraftText(key, "Follow-up draft edited");
    expect(getPromptDraft(key)?.failed_prompt?.uncertain).toBe(true);
    expect(getPromptDraft(key)?.failed_prompt?.payload.parts).toEqual(["Uncertain first prompt"]);

    expect(dismissFailedPromptDraft(key)).toBe(true);
    expect(getPromptDraft(key)?.failed_prompt).toBeNull();
  });
});
