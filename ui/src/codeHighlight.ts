import { highlightTree, tagHighlighter, tags } from "@lezer/highlight";
import { StreamLanguage } from "@codemirror/language";

type LezerTree = Parameters<typeof highlightTree>[0];
type LezerParser = { parse(input: string): LezerTree };

const MAX_HIGHLIGHT_CHARS = 40_000;

const tokHighlighter = tagHighlighter([
  {
    tag: [
      tags.keyword,
      tags.controlKeyword,
      tags.operatorKeyword,
      tags.definitionKeyword,
      tags.moduleKeyword,
      tags.modifier,
    ],
    class: "tok-keyword",
  },
  {
    tag: [
      tags.string,
      tags.special(tags.string),
      tags.regexp,
      tags.attributeValue,
    ],
    class: "tok-string",
  },
  {
    tag: [tags.comment, tags.lineComment, tags.blockComment, tags.docComment],
    class: "tok-comment",
  },
  {
    tag: [tags.bool, tags.null, tags.atom, tags.self],
    class: "tok-literal",
  },
  {
    tag: [tags.number, tags.integer, tags.float],
    class: "tok-number",
  },
  {
    tag: [
      tags.typeName,
      tags.className,
      tags.namespace,
      tags.macroName,
      tags.tagName,
    ],
    class: "tok-type",
  },
  {
    tag: [
      tags.function(tags.variableName),
      tags.function(tags.propertyName),
      tags.definition(tags.function(tags.variableName)),
      tags.labelName,
      tags.propertyName,
      tags.attributeName,
    ],
    class: "tok-function",
  },
  {
    tag: [
      tags.operator,
      tags.compareOperator,
      tags.logicOperator,
      tags.arithmeticOperator,
      tags.updateOperator,
    ],
    class: "tok-operator",
  },
  {
    tag: [
      tags.punctuation,
      tags.separator,
      tags.bracket,
      tags.paren,
      tags.squareBracket,
      tags.brace,
      tags.angleBracket,
    ],
    class: "tok-punctuation",
  },
]);

type CanonicalLang =
  | "javascript"
  | "typescript"
  | "jsx"
  | "tsx"
  | "rust"
  | "python"
  | "json"
  | "html"
  | "css"
  | "yaml"
  | "markdown"
  | "shell"
  | "toml";

function normalizeLang(raw: string): CanonicalLang | null {
  switch (raw.trim().toLowerCase()) {
    case "js":
    case "javascript":
    case "mjs":
    case "cjs":
      return "javascript";
    case "ts":
    case "typescript":
    case "mts":
    case "cts":
      return "typescript";
    case "jsx":
      return "jsx";
    case "tsx":
      return "tsx";
    case "rs":
    case "rust":
      return "rust";
    case "py":
    case "python":
      return "python";
    case "json":
    case "jsonc":
      return "json";
    case "html":
    case "htm":
    case "xml":
    case "svg":
      return "html";
    case "css":
    case "scss":
      return "css";
    case "yml":
    case "yaml":
      return "yaml";
    case "md":
    case "markdown":
      return "markdown";
    case "sh":
    case "bash":
    case "zsh":
    case "shell":
      return "shell";
    case "toml":
      return "toml";
    default:
      return null;
  }
}

const parserCache = new Map<CanonicalLang, LezerParser>();
const pendingLoads = new Map<CanonicalLang, Promise<LezerParser | null>>();

async function loadParser(lang: CanonicalLang): Promise<LezerParser | null> {
  const cached = parserCache.get(lang);
  if (cached) return cached;
  const inflight = pendingLoads.get(lang);
  if (inflight) return inflight;

  const task = (async (): Promise<LezerParser | null> => {
    try {
      let parser: LezerParser | null = null;
      switch (lang) {
        case "javascript":
          parser = (await import("@codemirror/lang-javascript")).javascriptLanguage.parser;
          break;
        case "typescript":
          parser = (await import("@codemirror/lang-javascript")).typescriptLanguage.parser;
          break;
        case "jsx":
          parser = (await import("@codemirror/lang-javascript")).jsxLanguage.parser;
          break;
        case "tsx":
          parser = (await import("@codemirror/lang-javascript")).tsxLanguage.parser;
          break;
        case "rust":
          parser = (await import("@codemirror/lang-rust")).rustLanguage.parser;
          break;
        case "python":
          parser = (await import("@codemirror/lang-python")).pythonLanguage.parser;
          break;
        case "json":
          parser = (await import("@codemirror/lang-json")).jsonLanguage.parser;
          break;
        case "html":
          parser = (await import("@codemirror/lang-html")).htmlLanguage.parser;
          break;
        case "css":
          parser = (await import("@codemirror/lang-css")).cssLanguage.parser;
          break;
        case "yaml":
          parser = (await import("@codemirror/lang-yaml")).yamlLanguage.parser;
          break;
        case "markdown":
          parser = (await import("@codemirror/lang-markdown")).markdownLanguage.parser;
          break;
        case "shell": {
          const { shell } = await import("@codemirror/legacy-modes/mode/shell");
          parser = StreamLanguage.define(shell).parser;
          break;
        }
        case "toml": {
          const { toml } = await import("@codemirror/legacy-modes/mode/toml");
          parser = StreamLanguage.define(toml).parser;
          break;
        }
      }
      if (parser) parserCache.set(lang, parser);
      return parser;
    } catch {
      return null;
    } finally {
      pendingLoads.delete(lang);
    }
  })();

  pendingLoads.set(lang, task);
  return task;
}

function applyLezerHighlight(codeEl: HTMLElement, src: string, parser: LezerParser): void {
  const tree = parser.parse(src);
  const frag = document.createDocumentFragment();
  let pos = 0;

  highlightTree(tree, tokHighlighter, (from, to, classes) => {
    if (from > pos) {
      frag.append(document.createTextNode(src.slice(pos, from)));
    }
    if (to > from) {
      const span = document.createElement("span");
      span.className = classes;
      span.textContent = src.slice(from, to);
      frag.append(span);
    }
    pos = to;
  });

  if (pos < src.length) {
    frag.append(document.createTextNode(src.slice(pos)));
  }

  codeEl.textContent = "";
  codeEl.append(frag);
  codeEl.dataset.lezerHighlighted = "true";
}

export function highlightCodeElement(codeEl: HTMLElement, lang: string): void {
  const src = codeEl.textContent ?? "";
  if (!src || src.length > MAX_HIGHLIGHT_CHARS) return;
  const canonical = normalizeLang(lang);
  if (!canonical) return;

  const cached = parserCache.get(canonical);
  if (cached) {
    applyLezerHighlight(codeEl, src, cached);
    return;
  }

  void loadParser(canonical).then((parser) => {
    if (!parser || !codeEl.isConnected) return;
    if ((codeEl.textContent ?? "") !== src) return;
    applyLezerHighlight(codeEl, src, parser);
  });
}
