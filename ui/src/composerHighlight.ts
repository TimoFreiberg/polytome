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

type Point = [Node, number];

// Decorations replace one text node with one inline run. Retain the original
// node for native undo and for completions keyed by node identity.
const originals = new WeakMap<Element, Text>();

function sourcePoint(node: Text, offset: number): [Text, number];
function sourcePoint(node: Node, offset: number): Point;
function sourcePoint(node: Node, offset: number): Point {
  const run = (node instanceof Element ? node : node.parentElement)?.closest(
    "[data-composer-run]",
  );
  const text = run && originals.get(run);
  if (!run || !text) return [node, offset];
  const prefix = document.createRange();
  prefix.selectNodeContents(run);
  prefix.setEnd(node, offset);
  return [text, prefix.toString().length];
}

function swapRuns(
  editor: HTMLElement,
  replacements: Map<Node, Node>,
  saved?: Range,
) {
  if (!replacements.size) return;
  const sel = editor.ownerDocument.getSelection();
  function map(node: Node, offset: number): Point {
    const run = replacements.get(node);
    if (!run) return sourcePoint(node, offset);
    if (run instanceof Text) {
      const [, mappedOffset] = sourcePoint(node, offset);
      return [run, Math.min(mappedOffset, run.data.length)];
    }
    const walker = document.createTreeWalker(run, NodeFilter.SHOW_TEXT);
    for (
      let child = walker.nextNode() as Text | null;
      child;
      child = walker.nextNode() as Text | null
    ) {
      if (offset <= child.length) return [child, offset];
      offset -= child.length;
    }
    return [run, run.childNodes.length];
  }
  const live =
    sel?.anchorNode &&
    sel.focusNode &&
    editor.contains(sel.anchorNode) &&
    editor.contains(sel.focusNode)
      ? [
          map(sel.anchorNode, sel.anchorOffset),
          map(sel.focusNode, sel.focusOffset),
        ]
      : null;
  const start = saved && map(saved.startContainer, saved.startOffset);
  const end = saved && map(saved.endContainer, saved.endOffset);
  for (const [node, replacement] of replacements)
    node.parentNode!.replaceChild(replacement, node);
  if (saved && start && end) {
    saved.setStart(...start);
    saved.setEnd(...end);
  }
  if (live && sel) sel.setBaseAndExtent(...live[0], ...live[1]);
}

function decorate(editor: HTMLElement, saved?: Range) {
  let source = "";
  const runs: { node: Text; start: number }[] = [];
  function read(node: Node) {
    if (node instanceof Text) {
      runs.push({ node, start: source.length });
      source += node.data;
    } else if (node instanceof HTMLElement) {
      if (node.matches(".chip, [data-composer-code-block]")) {
        source += node.matches(".chip") ? "\uFFFC" : "\n\n";
        return;
      }
      if (node.matches("br, div, p")) source += "\n";
      node.childNodes.forEach(read);
    }
  }
  editor.childNodes.forEach(read);
  const marks = composerMarks(source);
  const replacements = new Map<Node, Node>();
  // Parser offsets span DOM boundaries. Reopen active marks in each new
  // text node so block structure and chip placement stay browser-native.
  let next = 0;
  let active: Mark[] = [];
  for (const { node, start } of runs) {
    const end = start + node.length;
    if (!active.some((m) => m.to > start) && (marks[next]?.from ?? end) >= end)
      continue;
    const output = document.createElement("span");
    output.dataset.composerRun = "";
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
    originals.set(output, node);
    replacements.set(node, output);
  }
  swapRuns(editor, replacements, saved);
}

export function mountComposerHighlight(
  editor: HTMLElement,
  composing: boolean,
  saved: () => Range | undefined,
) {
  let fallback: number | undefined;
  const observer = new MutationObserver(paint);
  function observe() {
    observer.observe(editor, {
      childList: true,
      characterData: true,
      subtree: true,
    });
  }
  function unwrap() {
    observer.disconnect();
    const replacements = new Map<Node, Node>();
    for (const run of editor.querySelectorAll("[data-composer-run]")) {
      const text = originals.get(run);
      if (!text) continue;
      if (text.data !== run.textContent) text.data = run.textContent ?? "";
      replacements.set(run, text);
    }
    swapRuns(editor, replacements, saved());
  }
  function paint() {
    clearTimeout(fallback);
    if (composing) return;
    unwrap();
    decorate(editor, saved());
    observe();
  }
  function prepare() {
    if (composing || !editor.querySelector("[data-composer-run]")) return;
    unwrap();
    observe();
    // Also repaint when a command was cancelled without an input event.
    clearTimeout(fallback);
    fallback = window.setTimeout(paint, 0);
  }
  // WebKit captures its edit target before beforeinput. Restore the original
  // nodes during keydown so typing, deletion and undo operate on those nodes.
  function keydown(event: KeyboardEvent) {
    if (event.target !== editor || event.isComposing || event.defaultPrevented)
      return;
    const modified = event.metaKey || event.ctrlKey;
    if (
      (!modified && (event.key.length === 1 || event.key === "Enter")) ||
      (modified && ["KeyX", "KeyZ", "KeyY"].includes(event.code)) ||
      event.key === "Backspace" ||
      event.key === "Delete"
    )
      prepare();
  }
  function before(event: Event) {
    if (
      event.target !== editor ||
      composing ||
      !editor.querySelector("[data-composer-run]")
    )
      return;
    prepare();
    // Text services can insert without a keydown. Retarget that insertion
    // through the browser's undoable editing command after moving the range.
    if (
      event instanceof InputEvent &&
      event.cancelable &&
      event.inputType === "insertText" &&
      event.data
    ) {
      if (document.execCommand("insertText", false, event.data))
        event.preventDefault();
    }
  }
  function start(event: Event) {
    if (event.target !== editor) return;
    composing = true;
    unwrap();
  }
  function end(event: Event) {
    if (event.target !== editor) return;
    composing = false;
    paint();
  }
  editor.addEventListener("keydown", keydown);
  editor.addEventListener("beforeinput", before);
  editor.addEventListener("compositionstart", start);
  editor.addEventListener("compositionend", end);
  paint();
  return {
    prepare,
    sourcePoint,
    destroy() {
      clearTimeout(fallback);
      composing = true;
      observer.disconnect();
      editor.removeEventListener("keydown", keydown);
      editor.removeEventListener("beforeinput", before);
      editor.removeEventListener("compositionstart", start);
      editor.removeEventListener("compositionend", end);
    },
  };
}
