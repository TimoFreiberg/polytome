import type { Extension, Range } from "@codemirror/state";
import { syntaxTree } from "@codemirror/language";
import {
  Decoration,
  type DecorationSet,
  EditorView,
  ViewPlugin,
  type ViewUpdate,
  WidgetType,
} from "@codemirror/view";
import { markdownSourceStyling } from "./markdown";

export type LiveImageResult = { dataUrl: string; resolvedPath: string };

export type MarkdownLivePreviewOptions = {
  getRelPath?: () => string;
  onOpenFile?: (href: string) => void;
  onOpenExternalUrl?: (url: string) => void;
  loadImage?: (rawSrc: string) => Promise<LiveImageResult | null>;
};

const HIDE_DECO = Decoration.replace({});
const HIDDEN_LINE_DECO = Decoration.line({ class: "cm-md-hidden-line" });
const UNSAFE_SCHEME_RE = /^(?:javascript|vbscript|data|file|blob|about)\s*:/i;
const HTTP_URL_RE = /^https?:\/\//i;
const SCHEME_RE = /^[a-z][a-z0-9+.-]*:/i;
const PATH_WITH_LINE_RE = /^[^/\\:]+:\d+(?::\d+)?(?:#.*)?$/;

function unwrapUrl(raw: string): string {
  const trimmed = raw.trim();
  return trimmed.startsWith("<") && trimmed.endsWith(">")
    ? trimmed.slice(1, -1).trim()
    : trimmed;
}

function isBlockedImageSrc(src: string): boolean {
  return !src || HTTP_URL_RE.test(src) || src.startsWith("//") || UNSAFE_SCHEME_RE.test(src);
}

function dispatchLinkHref(rawHref: string, options: MarkdownLivePreviewOptions): boolean {
  const href = unwrapUrl(rawHref);
  if (!href || href.startsWith("#") || href.startsWith("//")) return false;
  if (UNSAFE_SCHEME_RE.test(href)) return true;
  if (HTTP_URL_RE.test(href)) {
    options.onOpenExternalUrl?.(href);
    return true;
  }
  if (SCHEME_RE.test(href) && !PATH_WITH_LINE_RE.test(href)) return true;
  options.onOpenFile?.(href);
  return true;
}

class TaskCheckboxWidget extends WidgetType {
  constructor(
    readonly checked: boolean,
    readonly pos: number,
  ) {
    super();
  }

  eq(other: TaskCheckboxWidget): boolean {
    return other.checked === this.checked && other.pos === this.pos;
  }

  toDOM(view: EditorView): HTMLElement {
    const input = document.createElement("input");
    input.type = "checkbox";
    input.className = "cm-md-task-checkbox";
    input.checked = this.checked;
    input.disabled = view.state.readOnly;
    input.setAttribute("aria-label", this.checked ? "Completed task" : "Incomplete task");
    input.setAttribute("data-md-task-checkbox", this.checked ? "checked" : "unchecked");
    input.addEventListener("mousedown", (e) => e.stopPropagation());
    input.addEventListener("change", (e) => {
      e.stopPropagation();
      if (view.state.readOnly) {
        input.checked = this.checked;
        return;
      }
      let from = this.pos;
      try {
        const domPos = view.posAtDOM(input);
        const slice = view.state.doc.sliceString(domPos, domPos + 3);
        if (slice === "[ ]" || slice === "[x]" || slice === "[X]") from = domPos;
      } catch {
        // Fall back to captured offset.
      }
      const current = view.state.doc.sliceString(from, from + 3);
      if (current !== "[ ]" && current !== "[x]" && current !== "[X]") return;
      view.dispatch({ changes: { from, to: from + 3, insert: current === "[ ]" ? "[x]" : "[ ]" } });
    });
    return input;
  }

  ignoreEvent(): boolean {
    return true;
  }
}

class LiveImageWidget extends WidgetType {
  constructor(
    readonly rawSrc: string,
    readonly alt: string,
    readonly relPath: string,
    readonly loadImage: MarkdownLivePreviewOptions["loadImage"],
    readonly cache: Map<string, LiveImageResult | null>,
  ) {
    super();
  }

  eq(other: LiveImageWidget): boolean {
    return other.rawSrc === this.rawSrc && other.alt === this.alt && other.relPath === this.relPath;
  }

  toDOM(view: EditorView): HTMLElement {
    if (isBlockedImageSrc(this.rawSrc)) {
      const badge = document.createElement("span");
      badge.className = "cm-md-img-blocked muted";
      badge.setAttribute("data-md-live-image-blocked", "true");
      const label = this.alt.trim();
      badge.textContent = label ? `[External image blocked: ${label}]` : "[External image blocked]";
      return badge;
    }

    const wrap = document.createElement("span");
    wrap.className = "cm-md-img-wrap";
    wrap.setAttribute("data-md-live-image", this.rawSrc);

    const img = document.createElement("img");
    img.className = "cm-md-img";
    img.alt = this.alt;
    img.addEventListener("load", () => view.requestMeasure());
    wrap.appendChild(img);

    const applyResult = (res: LiveImageResult | null | undefined) => {
      if (res && /^data:image\//i.test(res.dataUrl)) {
        img.setAttribute("data-md-live-image-loaded", res.resolvedPath);
        img.src = res.dataUrl;
      } else {
        wrap.setAttribute("data-md-live-image-error", "true");
      }
    };

    const cacheKey = `${this.relPath}\0${this.rawSrc}`;
    if (this.cache.has(cacheKey)) {
      applyResult(this.cache.get(cacheKey));
      return wrap;
    }
    if (!this.loadImage) {
      wrap.setAttribute("data-md-live-image-error", "true");
      return wrap;
    }

    void this.loadImage(this.rawSrc)
      .then((res) => {
        const valid = res && /^data:image\//i.test(res.dataUrl) ? res : null;
        this.cache.set(cacheKey, valid);
        if (img.isConnected) applyResult(valid);
      })
      .catch(() => {
        this.cache.set(cacheKey, null);
        if (wrap.isConnected) wrap.setAttribute("data-md-live-image-error", "true");
      });

    return wrap;
  }

  ignoreEvent(): boolean {
    return false;
  }
}

function getActiveLines(view: EditorView): Set<number> {
  const active = new Set<number>();
  const doc = view.state.doc;
  for (const range of view.state.selection.ranges) {
    const startLine = doc.lineAt(range.from).number;
    const endLine = doc.lineAt(range.to).number;
    for (let n = startLine; n <= endLine; n += 1) active.add(n);
  }
  return active;
}

function selectionIntersects(view: EditorView, from: number, to: number): boolean {
  return view.state.selection.ranges.some((r) => r.from <= to && r.to >= from);
}

function buildLiveDecorations(
  view: EditorView,
  options: MarkdownLivePreviewOptions,
  imageCache: Map<string, LiveImageResult | null>,
): DecorationSet {
  const doc = view.state.doc;
  const tree = syntaxTree(view.state);
  const activeLines = getActiveLines(view);
  const isComposing = view.composing || view.compositionStarted;
  const relPath = options.getRelPath?.() ?? "";
  const marks: Range<Decoration>[] = [];
  const replaces: Range<Decoration>[] = [];
  const hiddenLines = new Set<number>();

  for (const { from, to } of view.visibleRanges) {
    tree.iterate({
      from,
      to,
      enter(nodeRef) {
        const { name, from: nFrom, to: nTo } = nodeRef;
        if (nFrom >= nTo) return;
        const startLine = doc.lineAt(nFrom);
        const endLine = doc.lineAt(Math.max(nFrom, nTo - 1));
        const singleLine = startLine.number === endLine.number;
        const lineActive = activeLines.has(startLine.number);

        if (name === "TaskMarker") {
          const raw = doc.sliceString(nFrom, nTo);
          if (
            (raw === "[ ]" || raw === "[x]" || raw === "[X]") &&
            !selectionIntersects(view, nFrom, nTo) &&
            !(isComposing && lineActive)
          ) {
            replaces.push(
              Decoration.replace({ widget: new TaskCheckboxWidget(raw !== "[ ]", nFrom) }).range(nFrom, nTo),
            );
          }
          return false;
        }

        if (name === "Image") {
          if (!singleLine || lineActive || isComposing) return;
          const node = nodeRef.node;
          const urlNode = node.getChild("URL");
          if (!urlNode) return;
          let openMarkTo = nFrom + 2;
          let closeMarkFrom = urlNode.from - 2;
          for (let child = node.firstChild; child; child = child.nextSibling) {
            if (child.name !== "LinkMark") continue;
            const markText = doc.sliceString(child.from, child.to);
            if (markText === "![") openMarkTo = child.to;
            else if (markText === "]") {
              closeMarkFrom = child.from;
              break;
            }
          }
          const alt = closeMarkFrom >= openMarkTo ? doc.sliceString(openMarkTo, closeMarkFrom) : "";
          const rawSrc = unwrapUrl(doc.sliceString(urlNode.from, urlNode.to));
          replaces.push(
            Decoration.replace({
              widget: new LiveImageWidget(rawSrc, alt, relPath, options.loadImage, imageCache),
            }).range(nFrom, nTo),
          );
          return false;
        }

        if (name === "Link") {
          const node = nodeRef.node;
          const urlNode = node.getChild("URL");
          if (!urlNode) return;
          let openBracket: { from: number; to: number } | null = null;
          let closeBracket: { from: number; to: number } | null = null;
          for (let child = node.firstChild; child; child = child.nextSibling) {
            if (child.name !== "LinkMark") continue;
            const markText = doc.sliceString(child.from, child.to);
            if (markText === "[" && !openBracket) openBracket = { from: child.from, to: child.to };
            else if (markText === "]" && !closeBracket) closeBracket = { from: child.from, to: child.to };
          }
          if (!openBracket || !closeBracket) return;
          const href = unwrapUrl(doc.sliceString(urlNode.from, urlNode.to));
          if (href && openBracket.to < closeBracket.from) {
            marks.push(
              Decoration.mark({
                class: "cm-md-live-link",
                attributes: { "data-md-live-href": href, title: `${href} (⌘-click to open)` },
              }).range(openBracket.to, closeBracket.from),
            );
          }
          if (singleLine && !lineActive && !isComposing) {
            replaces.push(HIDE_DECO.range(openBracket.from, openBracket.to));
            replaces.push(HIDE_DECO.range(closeBracket.from, nTo));
          }
          return;
        }

        if (lineActive || isComposing || !singleLine) return;

        if (name === "HeaderMark") {
          const parent = nodeRef.node.parent;
          const parentName = parent?.name ?? "";
          if (parentName.startsWith("ATXHeading")) {
            let hideTo = nTo;
            if (nFrom === startLine.from && hideTo < startLine.to) {
              const nextCh = doc.sliceString(hideTo, hideTo + 1);
              if (nextCh === " " || nextCh === "\t") hideTo += 1;
            }
            replaces.push(HIDE_DECO.range(nFrom, hideTo));
          } else if (parent && parentName.startsWith("SetextHeading")) {
            const pStartLine = doc.lineAt(parent.from).number;
            const pEndLine = doc.lineAt(Math.max(parent.from, parent.to - 1)).number;
            let parentActive = selectionIntersects(view, parent.from, parent.to);
            if (!parentActive) {
              for (let ln = pStartLine; ln <= pEndLine; ln += 1) {
                if (activeLines.has(ln)) {
                  parentActive = true;
                  break;
                }
              }
            }
            if (!parentActive) {
              replaces.push(HIDE_DECO.range(nFrom, nTo));
              if (!hiddenLines.has(startLine.number)) {
                hiddenLines.add(startLine.number);
                marks.push(HIDDEN_LINE_DECO.range(startLine.from));
              }
            }
          }
        } else if (
          name === "EmphasisMark" ||
          name === "StrikethroughMark" ||
          (name === "CodeMark" && nodeRef.node.parent?.name === "InlineCode")
        ) {
          replaces.push(HIDE_DECO.range(nFrom, nTo));
        }
      },
    });
  }

  replaces.sort((a, b) => a.from - b.from || b.to - a.to);
  const filteredReplaces: Range<Decoration>[] = [];
  let lastTo = -1;
  for (const r of replaces) {
    if (r.from < lastTo) continue;
    filteredReplaces.push(r);
    lastTo = r.to;
  }

  return Decoration.set([...marks, ...filteredReplaces], true);
}

function findLinkHrefAtPos(view: EditorView, pos: number): string | null {
  let node: ReturnType<ReturnType<typeof syntaxTree>["resolveInner"]> | null =
    syntaxTree(view.state).resolveInner(pos, 0);
  while (node) {
    if (node.name === "Link") {
      const urlNode = node.getChild("URL");
      return urlNode ? unwrapUrl(view.state.doc.sliceString(urlNode.from, urlNode.to)) : null;
    }
    node = node.parent;
  }
  return null;
}

export function markdownLivePreview(options: MarkdownLivePreviewOptions = {}): Extension {
  const imageCache = new Map<string, LiveImageResult | null>();

  const livePlugin = ViewPlugin.fromClass(
    class {
      decorations: DecorationSet;
      wasComposing: boolean;

      constructor(view: EditorView) {
        this.wasComposing = view.composing || view.compositionStarted;
        this.decorations = buildLiveDecorations(view, options, imageCache);
      }

      update(update: ViewUpdate) {
        const composing = update.view.composing || update.view.compositionStarted;
        if (
          update.docChanged ||
          update.viewportChanged ||
          update.selectionSet ||
          composing !== this.wasComposing ||
          syntaxTree(update.startState) !== syntaxTree(update.state)
        ) {
          this.wasComposing = composing;
          this.decorations = buildLiveDecorations(update.view, options, imageCache);
        }
      }
    },
    { decorations: (v) => v.decorations },
  );

  const linkHandler = EditorView.domEventHandlers({
    mousedown(event, view) {
      if (!(event.metaKey || event.ctrlKey) || event.button !== 0) return false;
      const target = event.target as HTMLElement | null;
      let href =
        target?.closest?.<HTMLElement>("[data-md-live-href]")?.getAttribute("data-md-live-href") ??
        null;
      if (!href) {
        const pos = view.posAtCoords({ x: event.clientX, y: event.clientY });
        if (pos !== null) href = findLinkHrefAtPos(view, pos);
      }
      if (!href) return false;
      event.preventDefault();
      event.stopPropagation();
      return dispatchLinkHref(href, options);
    },
  });

  return [
    markdownSourceStyling(),
    EditorView.lineWrapping,
    EditorView.editorAttributes.of({ class: "cm-md-live" }),
    livePlugin,
    linkHandler,
  ];
}
