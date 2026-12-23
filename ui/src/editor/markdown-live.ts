import { StateField, type EditorState, type Extension, type Range } from "@codemirror/state";
import { syntaxTree } from "@codemirror/language";
import {
  Decoration,
  type DecorationSet,
  EditorView,
  ViewPlugin,
  type ViewUpdate,
  WidgetType,
} from "@codemirror/view";
import DOMPurify from "dompurify";
import { marked } from "marked";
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
const IS_MAC =
  typeof navigator !== "undefined" &&
  /Mac|iPhone|iPad|iPod/i.test(navigator.platform || navigator.userAgent);
const MOD_CLICK_LABEL = IS_MAC ? "⌘-click" : "Ctrl-click";

const TABLE_ALLOWED_TAGS = [
  "table", "thead", "tbody", "tr", "th", "td",
  "code", "em", "strong", "del", "a", "br", "sup", "sub", "kbd",
];
const TABLE_ALLOWED_ATTR = ["href", "title", "align"];
const TABLE_ALLOWED_URI_REGEXP =
  /^(?:https?:\/\/[^\s]+|(?!(?:javascript|vbscript|data|file|blob|about)\s*:)(?:[^:\s]+(?::\d+(?::\d+)?)?(?:#[^\s]*)?|#[^\s]*))$/i;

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

class LiveTableWidget extends WidgetType {
  constructor(
    readonly rawMarkdown: string,
    readonly from: number,
    readonly to: number,
    readonly options: MarkdownLivePreviewOptions,
  ) {
    super();
  }

  eq(other: LiveTableWidget): boolean {
    return (
      other.rawMarkdown === this.rawMarkdown &&
      other.from === this.from &&
      other.to === this.to
    );
  }

  toDOM(view: EditorView): HTMLElement {
    const wrap = document.createElement("div");
    wrap.className = "cm-md-table-wrap";
    wrap.setAttribute("data-md-live-table", "true");
    wrap.title = "Click to edit Markdown table";

    const rawHtml = marked.parse(this.rawMarkdown, { async: false, gfm: true, breaks: false });
    const frag = DOMPurify.sanitize(rawHtml, {
      ALLOWED_TAGS: TABLE_ALLOWED_TAGS,
      ALLOWED_ATTR: TABLE_ALLOWED_ATTR,
      ALLOW_DATA_ATTR: false,
      ALLOWED_URI_REGEXP: TABLE_ALLOWED_URI_REGEXP,
      RETURN_DOM_FRAGMENT: true,
    }) as unknown as DocumentFragment;

    for (const el of Array.from(frag.querySelectorAll("[align]"))) {
      const align = (el.getAttribute("align") ?? "").trim().toLowerCase();
      el.removeAttribute("align");
      if (
        (el.tagName === "TH" || el.tagName === "TD") &&
        (align === "left" || align === "center" || align === "right")
      ) {
        el.classList.add(`md-align-${align}`);
      }
    }

    for (const a of Array.from(frag.querySelectorAll("a"))) {
      const href = (a.getAttribute("href") ?? "").trim();
      a.removeAttribute("href");
      if (!href) continue;
      a.classList.add("cm-md-live-link");
      a.setAttribute("data-md-live-href", href);
      a.setAttribute("role", "link");
      a.tabIndex = 0;
      a.title = `${href} (${MOD_CLICK_LABEL} to open)`;
    }

    const tableEl = frag.querySelector("table");
    if (tableEl) {
      tableEl.className = "cm-md-table";
      wrap.appendChild(tableEl);
    } else {
      wrap.textContent = this.rawMarkdown;
    }

    wrap.addEventListener("mousedown", (e) => {
      if (e.button !== 0) return;
      const target = e.target as HTMLElement | null;
      const link = target?.closest<HTMLElement>("[data-md-live-href]");
      if (link && (e.metaKey || e.ctrlKey)) {
        const href = link.getAttribute("data-md-live-href");
        if (href) {
          e.preventDefault();
          e.stopPropagation();
          dispatchLinkHref(href, this.options);
          return;
        }
      }
      e.preventDefault();
      e.stopPropagation();

      // Drop to raw Markdown, landing the caret on the clicked table row if possible.
      let targetPos = this.from;
      const tr = target?.closest("tr");
      if (tr && tableEl) {
        const startLineNo = view.state.doc.lineAt(this.from).number;
        const endLineNo = view.state.doc.lineAt(Math.max(this.from, this.to - 1)).number;
        const inThead = !!tr.closest("thead");
        let rowOffset = 0;
        if (!inThead) {
          const bodyRows = Array.from(tableEl.querySelectorAll("tbody tr"));
          const idx = bodyRows.indexOf(tr);
          // Line 0 = header, Line 1 = delimiter, Line 2+ = body rows.
          rowOffset = idx >= 0 ? 2 + idx : 0;
        }
        const desiredLine = Math.min(endLineNo, startLineNo + rowOffset);
        targetPos = view.state.doc.line(desiredLine).from;
      }

      view.dispatch({
        selection: { anchor: Math.max(0, Math.min(view.state.doc.length, targetPos)) },
      });
      view.focus();
    });

    wrap.addEventListener("keydown", (e) => {
      if (e.key !== "Enter") return;
      const target = e.target as HTMLElement | null;
      const link = target?.closest<HTMLElement>("[data-md-live-href]");
      const href = link?.getAttribute("data-md-live-href");
      if (!href) return;
      e.preventDefault();
      e.stopPropagation();
      dispatchLinkHref(href, this.options);
    });

    return wrap;
  }

  ignoreEvent(): boolean {
    return true;
  }
}

function getActiveLinesFromState(state: EditorState): Set<number> {
  const active = new Set<number>();
  const doc = state.doc;
  for (const range of state.selection.ranges) {
    const startLine = doc.lineAt(range.from).number;
    const endLine = doc.lineAt(range.to).number;
    for (let n = startLine; n <= endLine; n += 1) active.add(n);
  }
  return active;
}

function stateSelectionIntersects(state: EditorState, from: number, to: number): boolean {
  return state.selection.ranges.some((r) => r.from <= to && r.to >= from);
}

function isTableActiveInState(state: EditorState, from: number, to: number): boolean {
  if (stateSelectionIntersects(state, from, to)) return true;
  const activeLines = getActiveLinesFromState(state);
  const startLine = state.doc.lineAt(from).number;
  const endLine = state.doc.lineAt(Math.max(from, to - 1)).number;
  for (let ln = startLine; ln <= endLine; ln += 1) {
    if (activeLines.has(ln)) return true;
  }
  return false;
}

function buildTableDecorations(
  state: EditorState,
  options: MarkdownLivePreviewOptions,
): DecorationSet {
  const tree = syntaxTree(state);
  const doc = state.doc;
  const replaces: Range<Decoration>[] = [];

  tree.iterate({
    enter(nodeRef) {
      if (nodeRef.name !== "Table") return;
      const { from: nFrom, to: nTo } = nodeRef;
      if (nFrom >= nTo) return false;
      if (isTableActiveInState(state, nFrom, nTo)) return false;

      const startLine = doc.lineAt(nFrom);
      const endLine = doc.lineAt(Math.max(nFrom, nTo - 1));
      const replaceFrom = startLine.from;
      const replaceTo = endLine.to;
      const rawMarkdown = doc.sliceString(replaceFrom, replaceTo);
      replaces.push(
        Decoration.replace({
          widget: new LiveTableWidget(rawMarkdown, replaceFrom, replaceTo, options),
          block: true,
        }).range(replaceFrom, replaceTo),
      );
      return false;
    },
  });

  return Decoration.set(replaces, true);
}

function createLiveTableField(options: MarkdownLivePreviewOptions) {
  return StateField.define<DecorationSet>({
    create(state) {
      return buildTableDecorations(state, options);
    },
    update(decos, tr) {
      if (
        tr.docChanged ||
        tr.selection ||
        syntaxTree(tr.startState) !== syntaxTree(tr.state)
      ) {
        return buildTableDecorations(tr.state, options);
      }
      return decos;
    },
    provide: (f) => EditorView.decorations.from(f),
  });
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

        if (name === "Table") {
          if (!isTableActiveInState(view.state, nFrom, nTo)) {
            return false;
          }
          return;
        }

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
                attributes: {
                  "data-md-live-href": href,
                  title: `${href} (${MOD_CLICK_LABEL} to open)`,
                },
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

  const liveTableField = createLiveTableField(options);

  const modKeyPlugin = ViewPlugin.fromClass(
    class {
      view: EditorView;
      onKeyDown: (e: KeyboardEvent) => void;
      onKeyUp: (e: KeyboardEvent) => void;
      onBlur: () => void;
      onMouseMove: (e: MouseEvent) => void;

      constructor(view: EditorView) {
        this.view = view;
        const syncMod = (held: boolean) => {
          view.dom.classList.toggle("cm-md-mod-held", held);
        };
        this.onKeyDown = (e) => {
          if (IS_MAC ? e.key === "Meta" : e.key === "Control") syncMod(true);
        };
        this.onKeyUp = (e) => {
          if (IS_MAC ? e.key === "Meta" : e.key === "Control") syncMod(false);
        };
        this.onBlur = () => syncMod(false);
        this.onMouseMove = (e) => syncMod(IS_MAC ? e.metaKey : e.ctrlKey);
        window.addEventListener("keydown", this.onKeyDown, true);
        window.addEventListener("keyup", this.onKeyUp, true);
        window.addEventListener("blur", this.onBlur);
        view.dom.addEventListener("mousemove", this.onMouseMove);
      }

      destroy() {
        window.removeEventListener("keydown", this.onKeyDown, true);
        window.removeEventListener("keyup", this.onKeyUp, true);
        window.removeEventListener("blur", this.onBlur);
        this.view.dom.removeEventListener("mousemove", this.onMouseMove);
        this.view.dom.classList.remove("cm-md-mod-held");
      }
    },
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
    EditorView.editorAttributes.of({ class: "cm-md-live" }),
    liveTableField,
    livePlugin,
    modKeyPlugin,
    linkHandler,
  ];
}
