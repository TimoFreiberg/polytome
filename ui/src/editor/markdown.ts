import type { Extension, Range } from "@codemirror/state";
import { syntaxTree } from "@codemirror/language";
import {
  Decoration,
  type DecorationSet,
  type EditorView,
  ViewPlugin,
  type ViewUpdate,
} from "@codemirror/view";

import { markdownLines, markdownMarks } from "./markdownClasses";

const lines = new Map(
  Object.entries(markdownLines).map(
    ([name, cls]) => [name, Decoration.line({ class: cls })] as const,
  ),
);
const marks = new Map(
  Object.entries(markdownMarks).map(
    ([name, cls]) => [name, Decoration.mark({ class: cls })] as const,
  ),
);

function addLineDecosForRange(
  view: EditorView,
  from: number,
  to: number,
  deco: Decoration,
  tag: string,
  seenLines: Set<string>,
  out: Range<Decoration>[],
) {
  const doc = view.state.doc;
  const startLine = doc.lineAt(from).number;
  const endPos = to > from ? to - 1 : from;
  const endLine = doc.lineAt(Math.min(endPos, doc.length)).number;
  for (let n = startLine; n <= endLine; n += 1) {
    const key = `${n}:${tag}`;
    if (seenLines.has(key)) continue;
    seenLines.add(key);
    const line = doc.line(n);
    out.push(deco.range(line.from));
  }
}

function buildMarkdownDecorations(view: EditorView): DecorationSet {
  const tree = syntaxTree(view.state);
  const ranges: Range<Decoration>[] = [];
  const seenLines = new Set<string>();

  for (const { from, to } of view.visibleRanges) {
    tree.iterate({
      from,
      to,
      enter(node) {
        const name = node.name;
        const clampedFrom = Math.max(node.from, from);
        const clampedTo = Math.min(node.to, to);

        const line = lines.get(name);
        if (line) {
          addLineDecosForRange(
            view,
            clampedFrom,
            clampedTo,
            line,
            name,
            seenLines,
            ranges,
          );
          return;
        }

        const mark = marks.get(name);
        if (mark && clampedFrom < clampedTo) {
          ranges.push(mark.range(clampedFrom, clampedTo));
        }
      },
    });
  }

  return Decoration.set(ranges, true);
}

const markdownSourceStylingPlugin = ViewPlugin.fromClass(
  class {
    decorations: DecorationSet;

    constructor(view: EditorView) {
      this.decorations = buildMarkdownDecorations(view);
    }

    update(update: ViewUpdate) {
      if (
        update.docChanged ||
        update.viewportChanged ||
        syntaxTree(update.startState) !== syntaxTree(update.state)
      ) {
        this.decorations = buildMarkdownDecorations(update.view);
      }
    }
  },
  { decorations: (v) => v.decorations },
);

export function markdownSourceStyling(): Extension {
  return markdownSourceStylingPlugin;
}
