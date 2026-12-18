import { createEffect, createSignal, onCleanup, onMount } from "solid-js";
import {
  Compartment,
  EditorState,
  type Extension,
  RangeSetBuilder,
  StateEffect,
  StateField,
} from "@codemirror/state";
import {
  Decoration,
  type DecorationSet,
  EditorView,
  ViewPlugin,
  type ViewUpdate,
  drawSelection,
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
import { openSearchPanel, search, searchKeymap } from "@codemirror/search";
import { defaultKeymap, history, historyKeymap } from "@codemirror/commands";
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
  activeLine?: number | null;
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
    fontSize: "12.5px", lineHeight: "1.5",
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
  ".cm-activeLineGutter": { backgroundColor: "transparent" },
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
  ".cm-search": {
    display: "flex", flexWrap: "wrap", alignItems: "center", gap: "6px", padding: "6px 10px",
    fontFamily: '"Manrope Variable", system-ui, sans-serif', fontSize: "12.5px",
  },
  ".cm-search input.cm-textfield": {
    backgroundColor: "var(--bg)", color: "var(--fg)", border: "1px solid var(--line)",
    borderRadius: "var(--radius)", padding: "3px 7px", fontSize: "12.5px",
  },
  ".cm-search input.cm-textfield:focus": { outline: "none", borderColor: "var(--line-focus)" },
  ".cm-search button.cm-button": {
    backgroundColor: "var(--box)", backgroundImage: "none", color: "var(--fg)",
    border: "1px solid var(--line)", borderRadius: "var(--radius)",
    padding: "3px 8px", fontSize: "12px", cursor: "pointer",
  },
  ".cm-search button.cm-button:hover": { backgroundColor: "var(--sel)" },
  '.cm-search button[name="close"]': {
    color: "var(--mut)", backgroundColor: "transparent", border: "none",
    padding: "2px 6px", cursor: "pointer", fontSize: "15px",
  },
  ".cm-search label": {
    display: "inline-flex", alignItems: "center", gap: "4px", fontSize: "12px", color: "var(--mut)",
  },
  '.cm-search input[type="checkbox"]': {
    appearance: "auto", width: "13px", height: "13px", margin: "0", accentColor: "var(--accent)",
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
      const [m, { markdownSourceStyling }] = await Promise.all([
        import("@codemirror/lang-markdown"),
        import("./editor/markdown"),
      ]);
      extension = [m.markdown({ base: m.markdownLanguage }), markdownSourceStyling()];
      break;
    }
  }
  if (extension) languageCache.set(key, extension);
  return extension;
}

export function CodeEditor(props: CodeEditorProps) {
  let hostEl!: HTMLDivElement;
  let view: EditorView | undefined;
  let disposed = false;
  let langLoadSeq = 0;
  let appliedLangKey: string | null = null;
  let parseQueued = false;
  let parseRaf: number | undefined;
  let applyingExternal = false;
  const languageCompartment = new Compartment();
  const readOnlyCompartment = new Compartment();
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

    const state = EditorState.create({
      doc: props.content,
      extensions: [
        readOnlyCompartment.of(readOnlyExtensions(!!props.readOnly)),
        history(),
        lineNumbers(),
        highlightSpecialChars(),
        drawSelection(),
        foldGutter(),
        bracketMatching(),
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
            props.onChange?.(update.state.doc.toString());
          }
        }),
        activeLineField.init(() => props.activeLine ?? null),
        createLineAttributesPlugin(() => props.relPath, queueParseVisibleViewport),
        polytokenEditorTheme,
        syntaxHighlighting(polytokenHighlightStyle),
        languageCompartment.of(initialCached ?? []),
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
      if (e.isComposing || e.defaultPrevented || !view) return;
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
    const readOnly = !!props.readOnly;
    if (!view) return;
    view.dispatch({ effects: readOnlyCompartment.reconfigure(readOnlyExtensions(readOnly)) });
  });

  createEffect(() => {
    const nextContent = props.content;
    if (!view) return;
    const cur = view.state.doc.toString();
    if (cur !== nextContent) {
      applyingExternal = true;
      try {
        view.dispatch({ changes: { from: 0, to: cur.length, insert: nextContent } });
      } finally {
        applyingExternal = false;
      }
    }
  });

  createEffect(() => {
    const nextLine = props.activeLine ?? null;
    if (!view || view.state.field(activeLineField) === nextLine) return;
    view.dispatch({ effects: setActiveLineEffect.of(nextLine) });
  });

  return (
    <div class="file-editor-host" data-cm-editor data-cm-lang={loadedLang()} ref={hostEl} />
  );
}
