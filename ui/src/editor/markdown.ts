import type { Extension, Range } from "@codemirror/state";
import { syntaxTree } from "@codemirror/language";
import {
  Decoration,
  type DecorationSet,
  type EditorView,
  ViewPlugin,
  type ViewUpdate,
} from "@codemirror/view";

const HEADING_LINE_DECOS: Record<string, Decoration> = {
  ATXHeading1: Decoration.line({ class: "cm-md-h1" }),
  SetextHeading1: Decoration.line({ class: "cm-md-h1" }),
  ATXHeading2: Decoration.line({ class: "cm-md-h2" }),
  SetextHeading2: Decoration.line({ class: "cm-md-h2" }),
  ATXHeading3: Decoration.line({ class: "cm-md-h3" }),
  ATXHeading4: Decoration.line({ class: "cm-md-h4" }),
  ATXHeading5: Decoration.line({ class: "cm-md-h5" }),
  ATXHeading6: Decoration.line({ class: "cm-md-h6" }),
};

const CODE_BLOCK_LINE_DECO = Decoration.line({ class: "cm-md-code-block" });
const QUOTE_LINE_DECO = Decoration.line({ class: "cm-md-quote" });

const MARK_DECOS: Record<string, Decoration> = {
  StrongEmphasis: Decoration.mark({ class: "cm-md-strong" }),
  Emphasis: Decoration.mark({ class: "cm-md-em" }),
  Strikethrough: Decoration.mark({ class: "cm-md-strike" }),
  InlineCode: Decoration.mark({ class: "cm-md-inline-code" }),
  Link: Decoration.mark({ class: "cm-md-link" }),
  URL: Decoration.mark({ class: "cm-md-url" }),
};

const SYNTAX_MARK_DECO = Decoration.mark({ class: "cm-md-mark" });

const SYNTAX_MARK_NODES = new Set([
  "HeaderMark",
  "EmphasisMark",
  "CodeMark",
  "StrikethroughMark",
  "QuoteMark",
  "ListMark",
  "LinkMark",
  "TaskMarker",
]);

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

        const headingDeco = HEADING_LINE_DECOS[name];
        if (headingDeco) {
          addLineDecosForRange(view, clampedFrom, clampedTo, headingDeco, name, seenLines, ranges);
          return;
        }

        if (name === "FencedCode") {
          addLineDecosForRange(
            view,
            clampedFrom,
            clampedTo,
            CODE_BLOCK_LINE_DECO,
            "code-block",
            seenLines,
            ranges,
          );
          return;
        }

        if (name === "Blockquote") {
          addLineDecosForRange(
            view,
            clampedFrom,
            clampedTo,
            QUOTE_LINE_DECO,
            "quote",
            seenLines,
            ranges,
          );
          return;
        }

        if (clampedFrom >= clampedTo) return;

        if (SYNTAX_MARK_NODES.has(name)) {
          ranges.push(SYNTAX_MARK_DECO.range(clampedFrom, clampedTo));
          return;
        }

        const markDeco = MARK_DECOS[name];
        if (markDeco) {
          ranges.push(markDeco.range(clampedFrom, clampedTo));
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
