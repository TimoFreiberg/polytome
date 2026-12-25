import { expect, it } from "vitest";
import { composerMarks, mountComposerHighlight } from "./composerHighlight";

function tokens(source: string, cls: string) {
  return composerMarks(source)
    .filter((m) => m.cls.split(" ").includes(cls))
    .map((m) => source.slice(m.from, m.to));
}

it("uses autocomplete aliases and transcript accents without matching email or code", () => {
  const refs = [
    "@skill:pr-review",
    "@s:one",
    "@subagent:review",
    "@a:two",
    "@model:astra-copilot",
    "@m:three",
    "@modelgroup:fast-tier",
    "@mg:four",
    "@src/main.rs",
    "@.env",
    "@../README",
  ];
  const source =
    refs.join(" ") + ", mail@example.com @ @s: ` @m:no `\n\n~~~\n@ignored\n~~~";
  expect(tokens(source, "composer-ref")).toEqual(refs);
  for (const [i, kind] of [
    "skill",
    "subagent",
    "model",
    "modelgroup",
    "file",
  ].entries()) {
    expect(tokens(source, "pt-ref-chip--" + kind)).toEqual(
      refs.slice(i * 2, i === 4 ? undefined : i * 2 + 2),
    );
  }
});

it("uses GFM structure for headings, nested formatting, URLs and punctuation", () => {
  const source =
    "> - __bold _italic___ ~~gone~~ [site](https://a.com) https://b.com\n\n\\*literal*";
  expect(tokens(source, "cm-md-strong")).toEqual(["__bold _italic___"]);
  expect(tokens(source, "cm-md-em")).toEqual(["_italic_"]);
  expect(tokens(source, "cm-md-strike")).toEqual(["~~gone~~"]);
  expect(tokens(source, "cm-md-url")).toEqual([
    "https://a.com",
    "https://b.com",
  ]);
  expect(tokens(source, "cm-md-mark")).toEqual([
    ">",
    "-",
    "__",
    "_",
    "_",
    "__",
    "~~",
    "~~",
    "[",
    "]",
    "(",
    ")",
  ]);
  for (let n = 1; n <= 6; n++) {
    const heading = "#".repeat(n) + " Title";
    expect(tokens(heading, "cm-md-h" + n)).toEqual([heading]);
  }
});

it("decorates split text in place and leaves widgets opaque", () => {
  const editor = document.createElement("div");
  editor.innerHTML =
    '<div>**bo<span>ld</span>** 😄 @a:x</div><span class="chip">@chip</span><div data-composer-code-block>@code</div><span class="chip paste-chip">@paste</span>';
  const before = editor.innerHTML;
  const first = editor.firstChild?.firstChild;
  const widgets = Array.from(editor.children).slice(1);
  const surface = mountComposerHighlight(editor, false, () => undefined);
  expect(editor.querySelectorAll(".composer-ref")).toHaveLength(1);
  expect(
    Array.from(
      editor.querySelectorAll(".cm-md-strong"),
      (n) => n.textContent,
    ).join(""),
  ).toBe("**bold**");
  widgets.forEach((widget, i) => {
    expect(editor.children[i + 1]).toBe(widget);
    expect(widget.childElementCount).toBe(0);
  });
  surface.prepare();
  expect(editor.innerHTML).toBe(before);
  expect(editor.firstChild?.firstChild).toBe(first);
  surface.destroy();
});

it("maps a saved selection through inline syntax and back to the original text", () => {
  const editor = document.createElement("div");
  const text = document.createTextNode("😄 `code` @s:test");
  editor.append(text);
  const saved = document.createRange();
  saved.setStart(text, 5);
  saved.setEnd(text, 12);
  const surface = mountComposerHighlight(editor, false, () => saved);
  expect(saved.toString()).toBe(text.data.slice(5, 12));
  expect(saved.startContainer.parentElement?.className).toBe(
    "cm-md-inline-code",
  );
  surface.prepare();
  expect(saved.startContainer).toBe(text);
  expect(saved.startOffset).toBe(5);
  expect(saved.endOffset).toBe(12);
  surface.destroy();
});

it("preserves a full run selection with endpoints on [data-composer-run] across unwrap", () => {
  const editor = document.createElement("div");
  document.body.append(editor);
  const text = document.createTextNode("**bold** `code` @s:test");
  editor.append(text);
  const saved = document.createRange();
  const surface = mountComposerHighlight(editor, false, () => saved);
  const run = editor.querySelector("[data-composer-run]")!;
  expect(run).toBeTruthy();
  expect(run.childNodes.length).toBeGreaterThan(1);

  saved.setStart(run, 0);
  saved.setEnd(run, run.childNodes.length);
  const sel = window.getSelection()!;
  sel.removeAllRanges();
  sel.addRange(saved.cloneRange());

  surface.prepare();
  expect(saved.startContainer).toBe(text);
  expect(saved.endContainer).toBe(text);
  expect(saved.startOffset).toBe(0);
  expect(saved.endOffset).toBe(text.data.length);
  expect(sel.anchorNode).toBe(text);
  expect(sel.focusNode).toBe(text);
  expect(sel.anchorOffset).toBe(0);
  expect(sel.focusOffset).toBe(text.data.length);
  expect(sel.toString()).toBe(text.data);

  surface.destroy();
  editor.remove();
});

it("ignores composition events from nested textareas", async () => {
  const editor = document.createElement("div");
  const text = document.createTextNode("**bold**");
  const codeBlock = document.createElement("div");
  codeBlock.setAttribute("data-composer-code-block", "true");
  const ta = document.createElement("textarea");
  codeBlock.append(ta);
  editor.append(text, codeBlock);
  document.body.append(editor);

  const surface = mountComposerHighlight(editor, false, () => undefined);
  expect(editor.querySelector(".cm-md-strong")).toBeTruthy();

  ta.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
  expect(editor.querySelector(".cm-md-strong")).toBeTruthy();

  // Mutating outer text while a nested textarea is composing still re-highlights.
  surface.prepare();
  text.data = "**bold** `code`";
  await Promise.resolve();
  expect(editor.querySelector(".cm-md-inline-code")).toBeTruthy();

  ta.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true }));
  expect(editor.querySelector(".cm-md-inline-code")).toBeTruthy();

  surface.destroy();
  editor.remove();
});
