import { markdownLanguage } from "@codemirror/lang-markdown";
import { parseAtToken } from "./at-complete";
import { markdownLines, markdownMarks } from "./editor/markdownClasses";

type Mark = { from: number; to: number; cls: string };

export function composerMarks(source: string): Mark[] {
  const marks: Mark[] = [];
  const literal: { from: number; to: number }[] = [];
  markdownLanguage.parser.parse(source).iterate({
    enter({ name, from, to }) {
      const cls = markdownLines[name] ?? markdownMarks[name];
      if (cls && from < to) marks.push({ from, to, cls });
      if (
        [
          "InlineCode",
          "FencedCode",
          "CodeBlock",
          "URL",
          "HTMLBlock",
          "HTMLTag",
        ].includes(name)
      ) {
        literal.push({ from, to });
      }
    },
  });
  let i = 0;
  for (const match of source.matchAll(/(?<!\S)@[^\s\uFFFC]+/gu)) {
    const from = match.index;
    while (i < literal.length && literal[i].to <= from) i++;
    if (i < literal.length && literal[i].from <= from) continue;
    const token = match[0].replace(/[.,;!?)}\]]+$/, "");
    const parsed = parseAtToken(token);
    if (!parsed?.query || parsed.query.startsWith("@")) continue;
    const kind = parsed.mode === "typed" ? parsed.category : "file";
    marks.push({
      from,
      to: from + token.length,
      cls:
        "composer-ref pt-ref-chip--" + (kind === "group" ? "modelgroup" : kind),
    });
  }
  return marks.sort((a, b) => a.from - b.from || b.to - a.to);
}

// Keep the browser's undo records, IME range and autocomplete offsets attached
// to the original text nodes. Only the inert sibling gets decoration spans.
export function paintComposer(editor: HTMLElement, layer: HTMLElement) {
  let source = "";
  const runs: { node: Text; start: number }[] = [];
  function copy(node: Node, parent: Node) {
    if (node instanceof Text) {
      const text = node.cloneNode() as Text;
      runs.push({ node: text, start: source.length });
      source += text.data;
      parent.appendChild(text);
    } else if (node instanceof HTMLElement) {
      if (node.matches(".chip, [data-composer-code-block]")) {
        const box = document.createElement("span");
        const rect = node.getBoundingClientRect();
        box.style.width = rect.width + "px";
        box.style.height = rect.height + "px";
        const block = node.hasAttribute("data-composer-code-block");
        box.className = block
          ? "source-block"
          : node.classList.contains("expanded")
            ? "source-expanded"
            : "source-chip";
        source += block ? "\n\n" : "\uFFFC";
        parent.appendChild(box);
        return;
      }
      const tag = node.tagName;
      if (tag === "BR" || tag === "DIV" || tag === "P") source += "\n";
      const child = document.createElement(
        tag === "BR" ? "br" : tag === "DIV" || tag === "P" ? "div" : "span",
      );
      parent.appendChild(child);
      node.childNodes.forEach((n) => copy(n, child));
    }
  }
  const fragment = document.createDocumentFragment();
  editor.childNodes.forEach((n) => copy(n, fragment));
  const marks = composerMarks(source);
  if (!marks.length) {
    layer.hidden = true;
    layer.replaceChildren();
    return;
  }
  // Parser offsets span DOM boundaries. Reopen active marks in each new
  // text node so block structure and chip placement stay browser-native.
  let next = 0;
  let active: Mark[] = [];
  for (const { node, start } of runs) {
    const end = start + node.length;
    const output = document.createDocumentFragment();
    const spans = new Map<Mark, HTMLElement>();
    for (let pos = start; pos < end;) {
      while (next < marks.length && marks[next].from <= pos)
        active.push(marks[next++]);
      active = active.filter((m) => m.to > pos);
      const stop = Math.min(
        end,
        marks[next]?.from ?? end,
        ...active.map((m) => m.to),
      );
      let parent: Node = output;
      for (const mark of active) {
        let span = spans.get(mark);
        if (!span || span.parentNode !== parent) {
          span = document.createElement("span");
          span.className = mark.cls;
          spans.set(mark, span);
          parent.appendChild(span);
        }
        parent = span;
      }
      parent.appendChild(
        document.createTextNode(node.data.slice(pos - start, stop - start)),
      );
      pos = stop;
    }
    node.replaceWith(output);
  }
  layer.hidden = false;
  layer.replaceChildren(fragment);
}

export function composerClientWidth(editor: HTMLElement): number {
  const rect = editor.getBoundingClientRect();
  if (rect.width > 0) {
    const style = getComputedStyle(editor);
    const borderX =
      (parseFloat(style.borderLeftWidth) || 0) +
      (parseFloat(style.borderRightWidth) || 0);
    const scrollbar = Math.max(
      0,
      editor.offsetWidth - editor.clientWidth - Math.round(borderX),
    );
    return Math.max(0, rect.width - borderX - scrollbar);
  }
  return editor.clientWidth;
}

export function mountComposerHighlight(
  editor: HTMLElement,
  layer: HTMLElement,
  composing: boolean,
) {
  function scroll() {
    layer.scrollTop = editor.scrollTop;
    layer.scrollLeft = editor.scrollLeft;
  }
  function paint() {
    if (composing) return;
    paintComposer(editor, layer);
    if (layer.hidden) return;
    layer.style.width = composerClientWidth(editor) + "px";
    scroll();
  }
  function start() {
    composing = true;
    layer.hidden = true;
  }
  function end() {
    composing = false;
    paint();
  }
  const observer = new MutationObserver(paint);
  observer.observe(editor, {
    childList: true,
    characterData: true,
    subtree: true,
    attributes: true,
    attributeFilter: ["class", "style"],
  });
  const resize = new ResizeObserver(paint);
  resize.observe(editor);
  editor.addEventListener("scroll", scroll);
  editor.addEventListener("compositionstart", start);
  editor.addEventListener("compositionend", end);
  paint();
  return () => {
    observer.disconnect();
    resize.disconnect();
    editor.removeEventListener("scroll", scroll);
    editor.removeEventListener("compositionstart", start);
    editor.removeEventListener("compositionend", end);
  };
}
