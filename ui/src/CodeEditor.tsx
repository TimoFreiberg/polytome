import { createEffect, createSignal, onCleanup, onMount } from "solid-js";
import {
  type ChangeSet,
  Compartment,
  EditorState,
  type Extension,
  RangeSetBuilder,
  StateEffect,
  StateField,
  type Text,
  Transaction,
} from "@codemirror/state";
import {
  Decoration,
  type DecorationSet,
  EditorView,
  ViewPlugin,
  type ViewUpdate,
  drawSelection,
  highlightActiveLine,
  highlightActiveLineGutter,
  highlightSpecialChars,
  keymap,
  lineNumbers,
} from "@codemirror/view";
import {
  HighlightStyle,
  StreamLanguage,
  bracketMatching,
  foldGutter,
  foldKeymap,
  forceParsing,
  syntaxHighlighting,
  syntaxTreeAvailable,
} from "@codemirror/language";
import { highlightSelectionMatches, openSearchPanel, search, searchKeymap } from "@codemirror/search";
import { defaultKeymap, history, historyKeymap, invertedEffects } from "@codemirror/commands";
import { tags } from "@lezer/highlight";

export type CodeEditorHandle = {
  view: EditorView;
  scroller: HTMLElement;
  scrollToLine: (line: number) => void;
  openSearch: () => void;
};

export type CodeEditorProps = {
  content: string;
  relPath: string;
  readOnly?: boolean;
  hidden?: boolean;
  visible?: boolean;
  activeLine?: number | null;
  reloadRevision?: number;
  wordWrap?: boolean;
  markdownMode?: "live" | "source";
  onOpenFile?: (href: string) => void;
  onOpenExternalUrl?: (url: string) => void;
  loadImage?: (
    rawSrc: string,
  ) => Promise<{ dataUrl: string; resolvedPath: string } | null>;
  onChange?: (nextText: string) => void;
  onSave?: () => void;
  onReady?: (handle: CodeEditorHandle) => void;
  onCleanupView?: () => void;
};

const setActiveLineEffect = StateEffect.define<number | null>();

const activeLineField = StateField.define<number | null>({
  create: () => null,
  update(value, tr) {
    for (const effect of tr.effects) {
      if (effect.is(setActiveLineEffect)) return effect.value;
    }
    return value;
  },
});

function createLineAttributesPlugin(
  getRelPath: () => string,
  onViewportChanged: () => void,
) {
  function buildDecorations(view: EditorView): DecorationSet {
    const builder = new RangeSetBuilder<Decoration>();
    const activeLine = view.state.field(activeLineField);
    const relPath = getRelPath();
    let lastLine = 0;

    for (const { from, to } of view.visibleRanges) {
      let pos = from;
      while (pos <= to) {
        const line = view.state.doc.lineAt(pos);
        if (line.number > lastLine) {
          lastLine = line.number;
          const isTarget = activeLine === line.number;
          builder.add(
            line.from,
            line.from,
            Decoration.line({
              class: isTarget ? "cm-jump-line" : undefined,
              attributes: {
                "data-file-line": String(line.number),
                ...(isTarget ? { "data-file-line-active": "true" } : {}),
                "data-origin": `${relPath} L${line.number}`,
              },
            }),
          );
        }
        if (line.to >= to || line.to >= view.state.doc.length) break;
        pos = line.to + 1;
      }
    }
    return builder.finish();
  }

  return ViewPlugin.fromClass(
    class {
      decorations: DecorationSet;
      constructor(view: EditorView) {
        this.decorations = buildDecorations(view);
      }
      update(update: ViewUpdate) {
        const activeChanged =
          update.startState.field(activeLineField) !==
          update.state.field(activeLineField);
        if (update.docChanged || update.viewportChanged || activeChanged) {
          this.decorations = buildDecorations(update.view);
        }
        if (update.viewportChanged) {
          onViewportChanged();
        }
      }
    },
    { decorations: (v) => v.decorations },
  );
}

const polytokenEditorTheme = EditorView.theme({
  "&": {
    height: "100%", flex: "1 1 auto", minHeight: "0",
    backgroundColor: "var(--bg)", color: "var(--fg)",
    fontFamily: 'var(--mono, "JetBrains Mono Variable", ui-monospace, monospace)',
    fontSize: "calc(12.5px * var(--pt-font-scale, 1))", lineHeight: "1.5",
  },
  "&.cm-focused": { outline: "none" },
  ".cm-scroller": { overflow: "auto", fontFamily: "inherit", lineHeight: "inherit" },
  ".cm-content": { padding: "8px 0", caretColor: "var(--accent)" },
  ".cm-line": { padding: "0 12px 0 8px" },
  ".cm-gutters": {
    backgroundColor: "var(--rail)", color: "var(--mut)",
    borderRight: "1px solid var(--line)", userSelect: "none",
  },
  ".cm-lineNumbers .cm-gutterElement": {
    padding: "0 10px 0 8px", minWidth: "3.2em", fontVariantNumeric: "tabular-nums",
  },
  ".cm-foldGutter .cm-gutterElement": { padding: "0 4px", color: "var(--dim)", cursor: "pointer" },
  ".cm-activeLine": { backgroundColor: "color-mix(in srgb, var(--hover) 62%, transparent)" },
  ".cm-activeLineGutter": {
    backgroundColor: "color-mix(in srgb, var(--hover) 78%, transparent)",
    color: "var(--fg)",
  },
  ".cm-selectionMatch": {
    backgroundColor: "color-mix(in srgb, var(--accent) 20%, transparent)",
    borderRadius: "2px",
  },
  ".cm-jump-line": {
    backgroundColor: "color-mix(in srgb, var(--gold) 18%, transparent)",
    boxShadow: "inset 3px 0 0 var(--gold)",
  },
  ".cm-selectionBackground, &.cm-focused .cm-selectionBackground, ::selection": {
    backgroundColor: "var(--sel)",
  },
  ".cm-matchingBracket, .cm-nonmatchingBracket": {
    backgroundColor: "color-mix(in srgb, var(--accent) 22%, transparent)",
    outline: "1px solid color-mix(in srgb, var(--accent) 55%, transparent)",
  },
  ".cm-searchMatch": {
    backgroundColor: "color-mix(in srgb, var(--warning) 28%, transparent)",
    borderRadius: "2px",
  },
  ".cm-searchMatch.cm-searchMatch-selected": {
    backgroundColor: "color-mix(in srgb, var(--gold) 42%, transparent)",
    outline: "1px solid var(--gold)",
  },
  ".cm-panels": { backgroundColor: "var(--rail)", color: "var(--fg)" },
  ".cm-panels.cm-panels-top": { borderBottom: "1px solid var(--line)" },
  ".cm-panels.cm-panels-bottom": { borderTop: "1px solid var(--line)" },
  ".cm-panel.cm-search": {
    position: "relative",
    display: "block",
    padding: "4px 28px 4px 8px",
    fontFamily: 'var(--sans)', fontSize: "calc(11.5px * var(--pt-font-scale, 1))", lineHeight: "1.2",
  },
  ".cm-panel.cm-search input, .cm-panel.cm-search button, .cm-panel.cm-search label": {
    verticalAlign: "middle",
    margin: "2px 5px 2px 0",
  },
  ".cm-panel.cm-search input.cm-textfield": {
    display: "inline-block",
    width: "clamp(92px, 32%, 200px)", height: "22px",
    backgroundColor: "var(--bg)", color: "var(--fg)",
    border: "1px solid color-mix(in srgb, var(--line) 85%, transparent)",
    borderRadius: "var(--radius)", padding: "2px 6px", fontSize: "calc(11.5px * var(--pt-font-scale, 1))",
  },
  ".cm-panel.cm-search input.cm-textfield:focus": { outline: "none", borderColor: "var(--line-focus)" },
  ".cm-panel.cm-search button.cm-button": {
    display: "inline-flex", alignItems: "center", justifyContent: "center", height: "22px",
    backgroundColor: "color-mix(in srgb, var(--box) 65%, transparent)", backgroundImage: "none",
    color: "var(--fg)", border: "1px solid color-mix(in srgb, var(--line) 55%, transparent)",
    borderRadius: "var(--radius)", padding: "2px 6px", fontSize: "calc(11px * var(--pt-font-scale, 1))", lineHeight: "1",
    cursor: "pointer", whiteSpace: "nowrap",
  },
  ".cm-panel.cm-search button.cm-button:hover": { backgroundColor: "var(--hover)", borderColor: "var(--line)" },
  '.cm-panel.cm-search button[name="close"]': {
    position: "absolute", top: "4px", right: "6px", width: "22px", height: "22px", margin: "0",
    display: "inline-flex", alignItems: "center", justifyContent: "center",
    borderRadius: "var(--radius)", color: "var(--mut)", backgroundColor: "transparent",
    border: "none", padding: "0", cursor: "pointer", fontSize: "calc(14px * var(--pt-font-scale, 1))", lineHeight: "1",
  },
  '.cm-panel.cm-search button[name="close"]:hover': { color: "var(--fg)", backgroundColor: "var(--hover)" },
  ".cm-panel.cm-search label": {
    display: "inline-flex", alignItems: "center", gap: "3px",
    fontSize: "calc(11px * var(--pt-font-scale, 1))", color: "var(--mut)", whiteSpace: "nowrap",
  },
  '.cm-panel.cm-search input[type="checkbox"]': {
    appearance: "auto", width: "12px", height: "12px", margin: "0", accentColor: "var(--accent)",
  },
  ".cm-foldPlaceholder": {
    backgroundColor: "var(--box)", color: "var(--mut)",
    border: "1px solid var(--line)", borderRadius: "3px", padding: "0 4px",
  },
});

const polytokenHighlightStyle = HighlightStyle.define([
  { tag: [tags.keyword, tags.controlKeyword, tags.operatorKeyword, tags.definitionKeyword, tags.moduleKeyword], color: "var(--syn-keyword)" },
  { tag: [tags.string, tags.special(tags.string), tags.regexp], color: "var(--syn-string)" },
  { tag: [tags.comment, tags.lineComment, tags.blockComment, tags.docComment], color: "var(--syn-comment)", fontStyle: "italic" },
  { tag: [tags.number, tags.integer, tags.float], color: "var(--syn-number)" },
  { tag: [tags.bool, tags.null, tags.atom, tags.self], color: "var(--syn-literal)" },
  { tag: [tags.typeName, tags.className, tags.namespace, tags.macroName, tags.tagName], color: "var(--syn-type)" },
  { tag: [tags.function(tags.variableName), tags.function(tags.propertyName), tags.definition(tags.function(tags.variableName)), tags.labelName], color: "var(--syn-function)" },
  { tag: [tags.operator, tags.compareOperator, tags.logicOperator, tags.arithmeticOperator], color: "var(--syn-operator)" },
  { tag: [tags.punctuation, tags.separator, tags.bracket, tags.paren, tags.squareBracket, tags.brace], color: "var(--syn-punctuation)" },
  { tag: [tags.propertyName, tags.attributeName], color: "var(--accent)" },
  { tag: [tags.heading, tags.heading1, tags.heading2, tags.heading3], color: "var(--accent)", fontWeight: "600" },
  { tag: tags.emphasis, fontStyle: "italic" },
  { tag: tags.strong, fontWeight: "600" },
  { tag: [tags.link, tags.url], color: "var(--link)", textDecoration: "underline" },
  { tag: tags.monospace, color: "var(--code-inline)" },
  { tag: [tags.meta, tags.processingInstruction], color: "var(--mut)" },
  { tag: tags.invalid, color: "var(--error)" },
]);

const languageCache = new Map<string, Extension>();

function extensionOf(relPath: string): string {
  const base = relPath.split("/").pop() ?? relPath;
  const dot = base.lastIndexOf(".");
  return dot <= 0 ? "" : base.slice(dot + 1).toLowerCase();
}

function languageKeyForPath(relPath: string): string | null {
  switch (extensionOf(relPath)) {
    case "rs":
      return "rust";
    case "ts":
    case "mts":
    case "cts":
      return "typescript";
    case "tsx":
      return "tsx";
    case "jsx":
      return "jsx";
    case "js":
    case "mjs":
    case "cjs":
      return "javascript";
    case "json":
    case "jsonc":
      return "json";
    case "yml":
    case "yaml":
      return "yaml";
    case "toml":
      return "toml";
    case "css":
      return "css";
    case "html":
    case "htm":
      return "html";
    case "py":
      return "python";
    case "sh":
    case "bash":
    case "zsh":
      return "shell";
    case "md":
    case "markdown":
      return "markdown";
    default:
      return null;
  }
}

async function loadLanguageForKey(key: string): Promise<Extension | null> {
  const cached = languageCache.get(key);
  if (cached) return cached;
  let extension: Extension | null = null;
  switch (key) {
    case "rust":
      extension = (await import("@codemirror/lang-rust")).rust();
      break;
    case "typescript":
      extension = (await import("@codemirror/lang-javascript")).javascript({ typescript: true });
      break;
    case "tsx":
      extension = (await import("@codemirror/lang-javascript")).javascript({ typescript: true, jsx: true });
      break;
    case "jsx":
      extension = (await import("@codemirror/lang-javascript")).javascript({ jsx: true });
      break;
    case "javascript":
      extension = (await import("@codemirror/lang-javascript")).javascript();
      break;
    case "json":
      extension = (await import("@codemirror/lang-json")).json();
      break;
    case "yaml":
      extension = (await import("@codemirror/lang-yaml")).yaml();
      break;
    case "toml":
      extension = StreamLanguage.define((await import("@codemirror/legacy-modes/mode/toml")).toml);
      break;
    case "css":
      extension = (await import("@codemirror/lang-css")).css();
      break;
    case "html":
      extension = (await import("@codemirror/lang-html")).html();
      break;
    case "python":
      extension = (await import("@codemirror/lang-python")).python();
      break;
    case "shell":
      extension = StreamLanguage.define((await import("@codemirror/legacy-modes/mode/shell")).shell);
      break;
    case "markdown": {
      const m = await import("@codemirror/lang-markdown");
      extension = m.markdown({ base: m.markdownLanguage });
      break;
    }
  }
  if (extension) languageCache.set(key, extension);
  return extension;
}

const markdownExtCache: {
  source?: typeof import("./editor/markdown").markdownSourceStyling;
  live?: typeof import("./editor/markdown-live").markdownLivePreview;
} = {};

const UTF8_BOM = "\uFEFF";

export function extractLineEndings(raw: string): {
  lf: string;
  endings: string[];
  defaultSep: "\r\n" | "\n";
  hasBom: boolean;
} {
  const hasBom = raw.startsWith(UTF8_BOM);
  const body = hasBom ? raw.slice(1) : raw;
  const endings = body.match(/\r\n|\n|\r/g) ?? [];
  const lf = body.replace(/\r\n|\r/g, "\n");
  const defaultSep: "\r\n" | "\n" =
    endings.length > 0 && endings.every((e) => e === "\r\n") ? "\r\n" : "\n";
  return { lf, endings, defaultSep, hasBom };
}

export interface LineEndingOp {
  /** 0-based break index in the endings array immediately before this op is applied. */
  at: number;
  deleteCount: number;
  insert: string[];
}

export interface LineEndingPatch {
  /** Ops applied in order to transform `before` -> `after`. */
  ops: LineEndingOp[];
}

function spliceEndings(
  arr: string[],
  at: number,
  deleteCount: number,
  insert: string[],
): { next: string[]; deleted: string[] } {
  if (insert.length <= 1000) {
    const deleted = arr.splice(at, deleteCount, ...insert);
    return { next: arr, deleted };
  }
  const deleted = arr.slice(at, at + deleteCount);
  const next = new Array<string>(arr.length - deleteCount + insert.length);
  for (let i = 0; i < at; i++) next[i] = arr[i];
  for (let i = 0; i < insert.length; i++) next[at + i] = insert[i];
  const tailOffset = at + insert.length;
  const srcTail = at + deleteCount;
  for (let i = srcTail; i < arr.length; i++) {
    next[tailOffset + (i - srcTail)] = arr[i];
  }
  return { next, deleted };
}

export function applyLineEndingPatch(
  endings: string[],
  patch: LineEndingPatch,
): string[] {
  if (patch.ops.length === 0) return endings;
  let cur = endings.slice();
  for (const op of patch.ops) {
    cur = spliceEndings(cur, op.at, op.deleteCount, op.insert).next;
  }
  return cur;
}

function invertLineEndingPatches(
  endings: string[],
  patches: LineEndingPatch[],
): LineEndingPatch {
  let totalOps = 0;
  let singleOp: LineEndingOp | undefined;
  for (const patch of patches) {
    totalOps += patch.ops.length;
    if (patch.ops.length === 1 && totalOps === 1) {
      singleOp = patch.ops[0];
    }
  }
  if (totalOps === 0) return { ops: [] };
  if (totalOps === 1 && singleOp) {
    return {
      ops: [
        {
          at: singleOp.at,
          deleteCount: singleOp.insert.length,
          insert: endings.slice(singleOp.at, singleOp.at + singleOp.deleteCount),
        },
      ],
    };
  }
  let cur = endings.slice();
  const invOps: LineEndingOp[] = [];
  for (const patch of patches) {
    for (const op of patch.ops) {
      const res = spliceEndings(cur, op.at, op.deleteCount, op.insert);
      cur = res.next;
      invOps.push({ at: op.at, deleteCount: op.insert.length, insert: res.deleted });
    }
  }
  invOps.reverse();
  return { ops: invOps };
}

export function computeLineEndingDelta(
  oldDoc: Text,
  oldEndings: string[],
  changes: ChangeSet,
  defaultSep: string,
): { forward: LineEndingPatch; inverse: LineEndingPatch } | null {
  let forwardOps: LineEndingOp[] | null = null;
  let inverseOps: LineEndingOp[] | null = null;
  let delta = 0;

  changes.iterChanges((fromA, toA, _fromB, _toB, inserted) => {
    const startLine = oldDoc.lineAt(fromA).number;
    const endLine = toA === fromA ? startLine : oldDoc.lineAt(toA).number;
    const deleteCount = endLine - startLine;
    const insertedBreaks = inserted.lines - 1;
    if (deleteCount === 0 && insertedBreaks === 0) return;

    if (!forwardOps) {
      forwardOps = [];
      inverseOps = [];
    }
    const atOld = startLine - 1;
    const at = atOld + delta;
    const insert = insertedBreaks > 0 ? new Array<string>(insertedBreaks).fill(defaultSep) : [];
    const deleted = deleteCount > 0 ? oldEndings.slice(atOld, atOld + deleteCount) : [];

    forwardOps.push({ at, deleteCount, insert });
    inverseOps!.push({ at, deleteCount: insertedBreaks, insert: deleted });
    delta += insertedBreaks - deleteCount;
  });

  if (!forwardOps) return null;
  inverseOps!.reverse();
  return {
    forward: { ops: forwardOps },
    inverse: { ops: inverseOps! },
  };
}

export function serializeDocWithEndings(
  doc: Text,
  endings: string[],
  fallbackSep: string,
  hasBom = false,
): string {
  if (doc.lines === 0) return hasBom ? UTF8_BOM : "";
  let out = (hasBom ? UTF8_BOM : "") + doc.line(1).text;
  for (let i = 1; i < doc.lines; i++) {
    out += (endings[i - 1] ?? fallbackSep) + doc.line(i + 1).text;
  }
  return out;
}

interface LineEndingsState {
  endings: string[];
  defaultSep: "\r\n" | "\n";
  hasBom: boolean;
}

const patchLineEndingsEffect = StateEffect.define<LineEndingPatch>();
const resetLineEndingsEffect = StateEffect.define<LineEndingsState>();

const lineEndingsField = StateField.define<LineEndingsState>({
  create: () => ({ endings: [], defaultSep: "\n", hasBom: false }),
  update(value, tr) {
    let next = value;
    let reset = false;
    const patches: LineEndingPatch[] = [];
    for (const e of tr.effects) {
      if (e.is(resetLineEndingsEffect)) {
        next = {
          endings: e.value.endings,
          defaultSep: e.value.defaultSep,
          hasBom: e.value.hasBom,
        };
        reset = true;
        patches.length = 0;
      } else if (e.is(patchLineEndingsEffect)) {
        patches.push(e.value);
      }
    }
    if (patches.length > 0) {
      let endings = next.endings;
      for (const patch of patches) {
        endings = applyLineEndingPatch(endings, patch);
      }
      return { endings, defaultSep: next.defaultSep, hasBom: next.hasBom };
    }
    if (reset) return next;
    if (tr.docChanged) {
      const delta = computeLineEndingDelta(
        tr.startState.doc,
        value.endings,
        tr.changes,
        value.defaultSep,
      );
      if (!delta) return value;
      return {
        endings: applyLineEndingPatch(value.endings, delta.forward),
        defaultSep: value.defaultSep,
        hasBom: value.hasBom,
      };
    }
    return value;
  },
});

export function CodeEditor(props: CodeEditorProps) {
  let hostEl!: HTMLDivElement;
  let view: EditorView | undefined;
  let disposed = false;
  let langLoadSeq = 0;
  let mdModeSeq = 0;
  let appliedLangKey: string | null = null;
  let parseQueued = false;
  let parseRaf: number | undefined;
  let applyingExternal = false;
  let lastEmittedValue: string | undefined;
  let lastReloadRevision = 0;
  const languageCompartment = new Compartment();
  const markdownModeCompartment = new Compartment();
  const readOnlyCompartment = new Compartment();
  const historyCompartment = new Compartment();
  const wordWrapCompartment = new Compartment();
  const [loadedLang, setLoadedLang] = createSignal("plain");

  function readOnlyExtensions(readOnly: boolean): Extension {
    return readOnly
      ? [
          EditorState.readOnly.of(true),
          EditorView.editable.of(false),
          EditorView.contentAttributes.of({ tabindex: "0", role: "document" }),
        ]
      : [
          EditorState.readOnly.of(false),
          EditorView.editable.of(true),
          EditorView.contentAttributes.of({
            tabindex: "0",
            role: "textbox",
            "aria-multiline": "true",
          }),
        ];
  }

  function parseVisibleViewport() {
    if (disposed || !view) return;
    if (!syntaxTreeAvailable(view.state, view.viewport.to)) {
      forceParsing(view, view.viewport.to, 100);
    }
  }

  function queueParseVisibleViewport() {
    if (parseQueued) return;
    parseQueued = true;
    queueMicrotask(() => {
      parseQueued = false;
      parseVisibleViewport();
    });
  }

  function scheduleParseAfterFrame() {
    if (parseRaf !== undefined) return;
    parseRaf = requestAnimationFrame(() => {
      parseRaf = undefined;
      parseVisibleViewport();
    });
  }

  function applyLanguage(relPath: string) {
    const key = languageKeyForPath(relPath);
    if (key === appliedLangKey) return;
    const seq = ++langLoadSeq;
    if (!key) {
      appliedLangKey = null;
      setLoadedLang("plain");
      view?.dispatch({ effects: languageCompartment.reconfigure([]) });
      return;
    }
    const cached = languageCache.get(key);
    if (cached) {
      appliedLangKey = key;
      setLoadedLang(key);
      if (view) {
        view.dispatch({ effects: languageCompartment.reconfigure(cached) });
        parseVisibleViewport();
        scheduleParseAfterFrame();
      }
      return;
    }
    void loadLanguageForKey(key)
      .then((extension) => {
        if (disposed || seq !== langLoadSeq || !view) return;
        appliedLangKey = extension ? key : null;
        setLoadedLang(extension ? key : "plain");
        view.dispatch({
          effects: languageCompartment.reconfigure(extension ?? []),
        });
        if (extension) {
          parseVisibleViewport();
          scheduleParseAfterFrame();
        }
      })
      .catch(() => {
        if (!disposed && seq === langLoadSeq) {
          appliedLangKey = null;
          setLoadedLang("plain");
        }
      });
  }

  onMount(() => {
    const initialKey = languageKeyForPath(props.relPath);
    const initialCached = initialKey ? languageCache.get(initialKey) : undefined;
    if (initialKey && initialCached) {
      appliedLangKey = initialKey;
      setLoadedLang(initialKey);
    }

    const init = extractLineEndings(props.content);
    lastEmittedValue = props.content;
    lastReloadRevision = props.reloadRevision ?? 0;
    const state = EditorState.create({
      doc: init.lf,
      extensions: [
        readOnlyCompartment.of(readOnlyExtensions(!!props.readOnly)),
        lineEndingsField.init(() => ({
          endings: init.endings,
          defaultSep: init.defaultSep,
          hasBom: init.hasBom,
        })),
        invertedEffects.of((tr) => {
          if (!tr.docChanged) return [];
          const patches: LineEndingPatch[] = [];
          for (const e of tr.effects) {
            if (e.is(patchLineEndingsEffect)) {
              patches.push(e.value);
            }
          }
          const le = tr.startState.field(lineEndingsField);
          if (patches.length > 0) {
            const inverse = invertLineEndingPatches(le.endings, patches);
            return inverse.ops.length > 0 ? [patchLineEndingsEffect.of(inverse)] : [];
          }
          const delta = computeLineEndingDelta(
            tr.startState.doc,
            le.endings,
            tr.changes,
            le.defaultSep,
          );
          return delta ? [patchLineEndingsEffect.of(delta.inverse)] : [];
        }),
        historyCompartment.of(history()),
        lineNumbers(),
        highlightActiveLineGutter(),
        highlightActiveLine(),
        highlightSpecialChars(),
        drawSelection(),
        foldGutter(),
        bracketMatching(),
        highlightSelectionMatches(),
        wordWrapCompartment.of(props.wordWrap ? EditorView.lineWrapping : []),
        search({ top: true }),
        keymap.of([
          {
            key: "Mod-s",
            run: () => {
              if (!props.readOnly && props.onSave) {
                props.onSave();
                return true;
              }
              return false;
            },
          },
          ...searchKeymap,
          ...historyKeymap,
          ...foldKeymap,
          ...defaultKeymap,
        ]),
        EditorView.updateListener.of((update) => {
          if (update.docChanged && !applyingExternal && !props.readOnly) {
            const le = update.state.field(lineEndingsField);
            const serialized = serializeDocWithEndings(
              update.state.doc,
              le.endings,
              le.defaultSep,
              le.hasBom,
            );
            lastEmittedValue = serialized;
            props.onChange?.(serialized);
          }
        }),
        activeLineField.init(() => props.activeLine ?? null),
        createLineAttributesPlugin(() => props.relPath, queueParseVisibleViewport),
        polytokenEditorTheme,
        syntaxHighlighting(polytokenHighlightStyle),
        languageCompartment.of(initialCached ?? []),
        markdownModeCompartment.of([]),
      ],
    });

    view = new EditorView({ state, parent: hostEl });
    view.scrollDOM.setAttribute("data-file-scroller", "");
    if (initialCached) {
      parseVisibleViewport();
      scheduleParseAfterFrame();
    }

    props.onReady?.({
      view,
      scroller: view.scrollDOM,
      scrollToLine(line: number) {
        if (!view || view.state.doc.lines === 0) return;
        const clamped = Math.max(1, Math.min(view.state.doc.lines, Math.floor(line)));
        const lineInfo = view.state.doc.line(clamped);
        view.dispatch({
          effects: [
            setActiveLineEffect.of(clamped),
            EditorView.scrollIntoView(lineInfo.from, { y: "center" }),
          ],
        });
        scheduleParseAfterFrame();
      },
      openSearch() {
        if (view) openSearchPanel(view);
      },
    });

    const onHostKeyDown = (e: KeyboardEvent) => {
      if (
        e.isComposing ||
        e.defaultPrevented ||
        !view ||
        props.hidden ||
        props.visible === false
      ) {
        return;
      }
      if ((e.metaKey || e.ctrlKey) && !e.shiftKey && !e.altKey && e.code === "KeyF") {
        e.preventDefault();
        e.stopPropagation();
        openSearchPanel(view);
      } else if (
        (e.metaKey || e.ctrlKey) &&
        !e.shiftKey &&
        !e.altKey &&
        e.code === "KeyS" &&
        !props.readOnly &&
        props.onSave
      ) {
        e.preventDefault();
        e.stopPropagation();
        props.onSave();
      }
    };
    hostEl.addEventListener("keydown", onHostKeyDown);

    onCleanup(() => {
      disposed = true;
      if (parseRaf !== undefined) {
        cancelAnimationFrame(parseRaf);
        parseRaf = undefined;
      }
      hostEl.removeEventListener("keydown", onHostKeyDown);
      props.onCleanupView?.();
      view?.destroy();
      view = undefined;
    });
  });

  createEffect(() => {
    const relPath = props.relPath;
    if (view) applyLanguage(relPath);
  });

  createEffect(() => {
    const lang = loadedLang();
    const mode = props.markdownMode ?? "source";
    if (!view) return;
    const seq = ++mdModeSeq;
    if (lang !== "markdown") {
      view.dispatch({ effects: markdownModeCompartment.reconfigure([]) });
      return;
    }
    const buildLive = (
      fn: typeof import("./editor/markdown-live").markdownLivePreview,
    ) =>
      fn({
        getRelPath: () => props.relPath,
        onOpenFile: (href) => props.onOpenFile?.(href),
        onOpenExternalUrl: (url) => props.onOpenExternalUrl?.(url),
        loadImage: (src) => props.loadImage?.(src) ?? Promise.resolve(null),
      });

    if (mode === "live" && markdownExtCache.live) {
      view.dispatch({
        effects: markdownModeCompartment.reconfigure(buildLive(markdownExtCache.live)),
      });
      parseVisibleViewport();
      scheduleParseAfterFrame();
      return;
    }
    if (mode === "source" && markdownExtCache.source) {
      view.dispatch({
        effects: markdownModeCompartment.reconfigure(markdownExtCache.source()),
      });
      parseVisibleViewport();
      scheduleParseAfterFrame();
      return;
    }
    if (mode === "live") {
      void import("./editor/markdown-live")
        .then(({ markdownLivePreview }) => {
          markdownExtCache.live = markdownLivePreview;
          if (disposed || seq !== mdModeSeq || !view) return;
          view.dispatch({
            effects: markdownModeCompartment.reconfigure(buildLive(markdownLivePreview)),
          });
          parseVisibleViewport();
          scheduleParseAfterFrame();
        })
        .catch(() => {});
    } else {
      void import("./editor/markdown")
        .then(({ markdownSourceStyling }) => {
          markdownExtCache.source = markdownSourceStyling;
          if (disposed || seq !== mdModeSeq || !view) return;
          view.dispatch({
            effects: markdownModeCompartment.reconfigure(markdownSourceStyling()),
          });
          parseVisibleViewport();
          scheduleParseAfterFrame();
        })
        .catch(() => {});
    }
  });

  createEffect(() => {
    const readOnly = !!props.readOnly;
    if (!view) return;
    view.dispatch({ effects: readOnlyCompartment.reconfigure(readOnlyExtensions(readOnly)) });
  });

  createEffect(() => {
    const wrap = !!props.wordWrap;
    if (!view) return;
    view.dispatch({
      effects: wordWrapCompartment.reconfigure(wrap ? EditorView.lineWrapping : []),
    });
  });

  createEffect(() => {
    const nextContent = props.content;
    const nextReloadRev = props.reloadRevision ?? 0;
    if (!view) return;
    const forcedReload = nextReloadRev !== lastReloadRevision;
    if (forcedReload) lastReloadRevision = nextReloadRev;
    if (!forcedReload && nextContent === lastEmittedValue) return;
    const le = view.state.field(lineEndingsField);
    const cur = serializeDocWithEndings(
      view.state.doc,
      le.endings,
      le.defaultSep,
      le.hasBom,
    );
    if (forcedReload || cur !== nextContent) {
      const next = extractLineEndings(nextContent);
      lastEmittedValue = nextContent;
      applyingExternal = true;
      try {
        view.dispatch({
          ...(cur !== nextContent
            ? { changes: { from: 0, to: view.state.doc.length, insert: next.lf } }
            : {}),
          effects: [
            resetLineEndingsEffect.of({
              endings: next.endings,
              defaultSep: next.defaultSep,
              hasBom: next.hasBom,
            }),
            historyCompartment.reconfigure([]),
          ],
          annotations: Transaction.addToHistory.of(false),
        });
        view.dispatch({
          effects: historyCompartment.reconfigure(history()),
        });
      } finally {
        applyingExternal = false;
      }
    } else {
      lastEmittedValue = nextContent;
    }
  });

  createEffect(() => {
    const nextLine = props.activeLine ?? null;
    if (!view || view.state.field(activeLineField) === nextLine) return;
    view.dispatch({ effects: setActiveLineEffect.of(nextLine) });
  });

  createEffect(() => {
    if (props.visible && !props.hidden && view) {
      const target = view;
      const rafId = requestAnimationFrame(() => {
        if (view === target && target.dom.isConnected) {
          target.requestMeasure();
        }
      });
      onCleanup(() => cancelAnimationFrame(rafId));
    }
  });

  return (
    <div
      class="file-editor-host"
      hidden={props.hidden}
      data-cm-editor
      data-cm-lang={loadedLang()}
      data-cm-md-mode={loadedLang() === "markdown" ? (props.markdownMode ?? "source") : undefined}
      ref={hostEl}
    />
  );
}
