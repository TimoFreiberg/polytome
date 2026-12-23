import { highlightTree, tagHighlighter, tags } from "@lezer/highlight";
import { StreamLanguage } from "@codemirror/language";
import { copyTextWithNotice } from "./model";

const COPY_SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" class="lucide"><rect width="14" height="14" x="8" y="8" rx="2" ry="2"/><path d="M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2"/></svg>';
const CHECK_SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" class="lucide"><path d="M20 6 9 17l-5-5"/></svg>';
const WRAP_SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" class="lucide"><line x1="3" x2="21" y1="6" y2="6"/><path d="M3 12h15a3 3 0 1 1 0 6h-4"/><polyline points="16 16 14 18 16 20"/><line x1="3" x2="10" y1="18" y2="18"/></svg>';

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

export function decorateFencedCodeBlocks(
  container: ParentNode,
  opts?: {
    highlightNow?: boolean;
    onMermaid?: (pre: HTMLPreElement, source: string) => boolean;
  },
): { needsHighlight: boolean; needsMermaid: boolean } {
  const highlightNow = opts?.highlightNow ?? true;
  let needsHighlight = false;
  let needsMermaid = false;

  for (const pre of Array.from(container.querySelectorAll("pre"))) {
    if (pre.parentElement?.classList.contains("code-block")) continue;
    const codeEl = pre.querySelector("code");
    const langMatch = codeEl?.className.match(/\blanguage-([a-zA-Z0-9_+-]+)/);
    const langLabel = langMatch?.[1] || "";

    if (codeEl && langLabel.toLowerCase() === "mermaid" && opts?.onMermaid) {
      if (opts.onMermaid(pre, codeEl.textContent ?? "")) {
        continue;
      }
      needsMermaid = true;
    }

    if (codeEl && langLabel && langLabel.toLowerCase() !== "mermaid") {
      if (highlightNow) {
        highlightCodeElement(codeEl, langLabel);
      } else {
        needsHighlight = true;
      }
    }

    const wrap = document.createElement("div");
    wrap.className = "code-block";
    pre.replaceWith(wrap);

    const head = document.createElement("div");
    head.className = "code-head";
    head.setAttribute("data-ui-control", "true");
    head.setAttribute("data-code-head", "true");

    const langSpan = document.createElement("span");
    langSpan.className = "code-lang";
    langSpan.setAttribute("data-code-lang", langLabel);
    langSpan.textContent = langLabel;

    const actions = document.createElement("div");
    actions.className = "code-head-actions";

    const wrapBtn = document.createElement("button");
    wrapBtn.type = "button";
    wrapBtn.className = "code-wrap-btn msg-action";
    wrapBtn.setAttribute("data-ui-control", "true");
    wrapBtn.setAttribute("data-wrap-code", "true");
    wrapBtn.setAttribute("aria-label", "Toggle word wrap");
    wrapBtn.setAttribute("aria-pressed", "false");
    wrapBtn.title = "Toggle word wrap";
    wrapBtn.innerHTML = WRAP_SVG;
    wrapBtn.addEventListener("click", (ev) => {
      ev.preventDefault();
      ev.stopPropagation();
      const wrapped = wrap.classList.toggle("code-wrapped");
      wrapBtn.setAttribute("aria-pressed", wrapped ? "true" : "false");
      wrapBtn.title = wrapped ? "Disable word wrap" : "Toggle word wrap";
    });

    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "code-copy msg-action";
    btn.setAttribute("data-ui-control", "true");
    btn.setAttribute("data-copy-code", "true");
    btn.setAttribute("aria-label", "Copy code");
    btn.title = "Copy code";
    btn.innerHTML = COPY_SVG;
    let timer: number | undefined;
    btn.addEventListener("click", async (ev) => {
      ev.preventDefault();
      ev.stopPropagation();
      const innerCode = pre.querySelector("code") ?? pre;
      const rawCode = (innerCode.textContent ?? "").replace(/\n$/, "");
      const ok = await copyTextWithNotice(rawCode);
      if (!ok) return;
      clearTimeout(timer);
      btn.classList.add("copied");
      btn.innerHTML = CHECK_SVG;
      btn.title = "Copied";
      timer = window.setTimeout(() => {
        btn.classList.remove("copied");
        btn.innerHTML = COPY_SVG;
        btn.title = "Copy code";
      }, 1400);
    });

    actions.append(wrapBtn, btn);
    head.append(langSpan, actions);
    wrap.append(head, pre);
  }

  return { needsHighlight, needsMermaid };
}
