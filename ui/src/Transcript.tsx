import {
  For,
  Show,
  createSignal,
  createMemo,
  createEffect,
  createResource,
  onCleanup,
  onMount,
  type JSX,
} from "solid-js";
import { render } from "solid-js/web";
import {
  AlertCircle,
  ArrowDown,
  Check,
  ChevronDown,
  ChevronRight,
  ChevronUp,
  Copy,
  LoaderCircle,
  PanelRightOpen,
  RotateCcw,
  X,
} from "lucide-solid";
import DOMPurify from "dompurify";
import { marked } from "marked";
import type {
  ArtifactSandboxTicket,
  DiffPreviewSummary,
  EvidenceEntry,
  TranscriptItem,
  DeterministicActivityGroup,
  ToolInvocationDetail,
  UserPromptAttachment,
} from "./bridge-contract";
import {
  attachmentCache,
  type ReadAttachmentFn,
} from "./attachmentCache";
import { hasOpenModal } from "./Modal";
import {
  ImageLightbox,
  normalizeSafeImageMime,
  type LightboxImage,
} from "./ImageLightbox";
import { openExternalUrl } from "./transport";
import { linkifyTranscriptElement } from "./links";
import { writeClipboard } from "./model";
export { writeClipboard };

const [relClock, setRelClock] = createSignal(Date.now());
if (typeof window !== "undefined") {
  window.setInterval(() => setRelClock(Date.now()), 30_000);
}

const savedScrollState = new Map<
  string,
  { top: number; follow: boolean }
>();

export interface TranscriptJumpTarget {
  readonly sessionKey: string;
  readonly turnIndex: number;
  readonly promptId?: string;
  readonly matchedText?: string;
  readonly nonce: number;
}

const [pendingTranscriptJump, setPendingTranscriptJump] =
  createSignal<TranscriptJumpTarget | null>(null);

export function requestTranscriptJump(target: Omit<TranscriptJumpTarget, "nonce">) {
  setPendingTranscriptJump({ ...target, nonce: Date.now() + Math.random() });
}

function escapeRegExp(raw: string): string {
  return raw.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function stripInlineMarkdown(raw: string): string {
  return raw
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/(\*\*|__|~~|`|\*|_)/g, "");
}

function CopyActionButton(p: {
  label: string;
  kind: "prompt" | "answer";
  getText: () => string;
}) {
  const [copied, setCopied] = createSignal(false);
  let timer: number | undefined;
  onCleanup(() => clearTimeout(timer));
  return (
    <button
      type="button"
      class="msg-action copy-btn"
      data-ui-control
      data-copy-kind={p.kind}
      title={copied() ? "Copied" : p.label}
      aria-label={p.label}
      onClick={async () => {
        const ok = await writeClipboard(p.getText());
        if (!ok) return;
        clearTimeout(timer);
        setCopied(true);
        timer = window.setTimeout(() => setCopied(false), 1400);
      }}
    >
      <Show when={copied()} fallback={<Copy />}>
        <Check />
      </Show>
    </button>
  );
}

const COPY_SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" class="lucide"><rect width="14" height="14" x="8" y="8" rx="2" ry="2"/><path d="M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2"/></svg>';
const CHECK_SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" class="lucide"><path d="M20 6 9 17l-5-5"/></svg>';

const SYN_KEYWORDS = new Set([
  "as", "async", "await", "break", "case", "catch", "class", "const", "continue",
  "crate", "def", "default", "defer", "del", "do", "dyn", "elif", "else", "enum",
  "export", "extends", "extern", "finally", "fn", "for", "from", "func", "function",
  "go", "if", "impl", "import", "in", "interface", "is", "lambda", "let", "loop",
  "match", "mod", "move", "mut", "new", "not", "or", "package", "pass", "pub",
  "raise", "ref", "return", "select", "self", "Self", "static", "struct", "super",
  "switch", "throw", "trait", "try", "type", "typeof", "unsafe", "use", "var",
  "void", "where", "while", "with", "yield",
]);
const SYN_LITERALS = new Set([
  "true", "false", "null", "undefined", "None", "True", "False", "nil", "Some", "Ok", "Err",
]);

function highlightCodeElement(codeEl: HTMLElement, lang: string) {
  const src = codeEl.textContent ?? "";
  if (!src || src.length > 40_000) return;
  const lowerLang = lang.toLowerCase();
  const hashComments = new Set([
    "py", "python", "sh", "bash", "zsh", "shell", "yaml", "yml", "toml", "ruby", "rb", "makefile",
  ]).has(lowerLang);
  const re = hashComments
    ? /(#[^\n]*|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`|\b0x[0-9a-fA-F_]+\b|\b\d+(?:\.\d+)?\b|\b[A-Za-z_][A-Za-z0-9_]*\b|[+\-*/%=!<>&|^~?:]+|[()[\]{}.,;])/g
    : /(\/\/[^\n]*|\/\*[\s\S]*?\*\/|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`|\b0x[0-9a-fA-F_]+\b|\b\d+(?:\.\d+)?\b|\b[A-Za-z_][A-Za-z0-9_]*\b|[+\-*/%=!<>&|^~?:]+|[()[\]{}.,;])/g;
  const frag = document.createDocumentFragment();
  let last = 0;
  let m: RegExpExecArray | null;
  while ((m = re.exec(src)) !== null) {
    if (m.index > last) {
      frag.append(document.createTextNode(src.slice(last, m.index)));
    }
    const tok = m[0];
    let cls = "";
    if (tok.startsWith("//") || tok.startsWith("/*") || (hashComments && tok.startsWith("#"))) {
      cls = "tok-comment";
    } else if (tok.startsWith('"') || tok.startsWith("'") || tok.startsWith("`")) {
      cls = "tok-string";
    } else if (/^\d|^0x/i.test(tok)) {
      cls = "tok-number";
    } else if (/^[A-Za-z_]/.test(tok)) {
      if (SYN_KEYWORDS.has(tok)) cls = "tok-keyword";
      else if (SYN_LITERALS.has(tok)) cls = "tok-literal";
      else if (/^[A-Z][A-Za-z0-9_]*$/.test(tok)) cls = "tok-type";
      else if (src[m.index + tok.length] === "(") cls = "tok-function";
    } else if (/^[()[\]{}.,;]$/.test(tok)) {
      cls = "tok-punctuation";
    } else {
      cls = "tok-operator";
    }
    if (cls) {
      const span = document.createElement("span");
      span.className = cls;
      span.textContent = tok;
      frag.append(span);
    } else {
      frag.append(document.createTextNode(tok));
    }
    last = m.index + tok.length;
  }
  if (last < src.length) {
    frag.append(document.createTextNode(src.slice(last)));
  }
  codeEl.textContent = "";
  codeEl.append(frag);
}

const MARKDOWN_SANITIZE_CONFIG = {
  ALLOWED_TAGS: [
    "p",
    "ul",
    "ol",
    "li",
    "pre",
    "code",
    "kbd",
    "em",
    "strong",
    "blockquote",
    "hr",
    "br",
    "h1",
    "h2",
    "h3",
    "h4",
    "h5",
    "h6",
    "table",
    "thead",
    "tbody",
    "th",
    "tr",
    "td",
    "a",
    "del",
    "sup",
    "sub",
    "details",
    "summary",
  ],
  ALLOWED_ATTR: ["href", "title", "start", "class"],
  ALLOW_DATA_ATTR: false,
  ALLOWED_URI_REGEXP: /^https?:\/\//i,
};

const TAIL_HIGHLIGHT_MIN_INTERVAL_MS = 120;
const EMBED_NARROW_QUERY = "(max-width: 900px)";
const EMBED_MAX_HEIGHT_NARROW = 450;
const EMBED_MAX_HEIGHT_WIDE = 800;
const EMBED_MIN_HEIGHT = 32;
const EMBED_INITIAL_HEIGHT = 120;

export type OpenArtifactTicketFn = (
  path: string,
) => Promise<ArtifactSandboxTicket>;

type MarkdownBlock =
  | { kind: "html"; html: string }
  | { kind: "embed"; src: string; title?: string };

const AGENT_EMBED_RE =
  /<agent-embed\b([^>]*?)(?:\/>|>(?:(?:(?!<agent-embed\b)[\s\S])*?<\/agent-embed>)?)/gi;
const HTML_ATTR_RE =
  /([a-zA-Z_:][-a-zA-Z0-9_:.]*)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/g;

function decodeBasicHtmlEntities(raw: string): string {
  return raw
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&#x27;/gi, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&");
}

function parseEmbedAttributes(attrSource: string): {
  src: string;
  title?: string;
} {
  let src = "";
  let title: string | undefined;
  HTML_ATTR_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = HTML_ATTR_RE.exec(attrSource)) !== null) {
    const name = match[1].toLowerCase();
    const value = decodeBasicHtmlEntities(
      match[2] ?? match[3] ?? match[4] ?? "",
    ).trim();
    if (name === "src") {
      src = value;
    } else if (name === "title" && value) {
      title = value;
    }
  }
  return title ? { src, title } : { src };
}

function validateEmbedSrc(src: string): string | null {
  const trimmed = src.trim();
  if (!trimmed) return "Missing embed source path";
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(trimmed)) {
    return "Only local workspace or scratch artifact paths are supported";
  }
  return null;
}

function sanitizeMarkdownHtml(rawHtml: string): string {
  return DOMPurify.sanitize(rawHtml, MARKDOWN_SANITIZE_CONFIG);
}

function lexMarkdownBlocks(text: string): MarkdownBlock[] {
  if (!text) return [];
  const tokens = marked.lexer(text);
  const links = tokens.links;
  const out: MarkdownBlock[] = [];
  for (const tok of tokens) {
    if (tok.type === "space" || tok.type === "def") continue;
    const single = Object.assign([tok], { links }) as typeof tokens;
    const rawHtml = marked.parser(single);
    if (!rawHtml) continue;
    if (!/<agent-embed\b/i.test(rawHtml)) {
      const clean = sanitizeMarkdownHtml(rawHtml);
      if (clean.trim()) out.push({ kind: "html", html: clean });
      continue;
    }
    AGENT_EMBED_RE.lastIndex = 0;
    let lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = AGENT_EMBED_RE.exec(rawHtml)) !== null) {
      if (match.index > lastIndex) {
        const before = sanitizeMarkdownHtml(rawHtml.slice(lastIndex, match.index));
        if (before.trim()) out.push({ kind: "html", html: before });
      }
      const parsed = parseEmbedAttributes(match[1] ?? "");
      out.push({ kind: "embed", src: parsed.src, title: parsed.title });
      lastIndex = match.index + match[0].length;
    }
    if (lastIndex < rawHtml.length) {
      const after = sanitizeMarkdownHtml(rawHtml.slice(lastIndex));
      if (after.trim()) out.push({ kind: "html", html: after });
    }
  }
  return out;
}

function AgentEmbed(p: {
  src: string;
  title?: string;
  openArtifactTicket?: OpenArtifactTicketFn;
  onOpenInSidebar?: (src: string) => void;
}) {
  let frameEl: HTMLIFrameElement | undefined;
  const [reloadSeq, setReloadSeq] = createSignal(0);
  const [rawHeight, setRawHeight] = createSignal<number | null>(null);
  const [isNarrow, setIsNarrow] = createSignal(
    typeof window !== "undefined" &&
      (window.innerWidth <= 900 || !!window.matchMedia?.(EMBED_NARROW_QUERY).matches),
  );

  onMount(() => {
    const syncNarrow = () => {
      setIsNarrow(
        window.innerWidth <= 900 ||
          !!window.matchMedia?.(EMBED_NARROW_QUERY).matches,
      );
    };
    const mql = window.matchMedia?.(EMBED_NARROW_QUERY);
    mql?.addEventListener?.("change", syncNarrow);
    window.addEventListener("resize", syncNarrow, { passive: true });
    onCleanup(() => {
      mql?.removeEventListener?.("change", syncNarrow);
      window.removeEventListener("resize", syncNarrow);
    });
  });

  const maxHeight = () =>
    isNarrow() ? EMBED_MAX_HEIGHT_NARROW : EMBED_MAX_HEIGHT_WIDE;

  const frameHeight = () => {
    const h = rawHeight();
    if (h === null) return Math.min(EMBED_INITIAL_HEIGHT, maxHeight());
    return Math.max(EMBED_MIN_HEIGHT, Math.min(h, maxHeight()));
  };

  const displayLabel = () => {
    if (p.title) return p.title;
    const trimmed = p.src.trim();
    if (!trimmed) return "Embedded widget";
    return trimmed.split("/").at(-1) || trimmed;
  };

  const [ticket] = createResource(
    () => ({ src: p.src.trim(), seq: reloadSeq() }),
    async ({ src }) => {
      const validationError = validateEmbedSrc(src);
      if (validationError) {
        throw new Error(validationError);
      }
      if (!p.openArtifactTicket) {
        throw new Error("Artifact embeds are unavailable in this view");
      }
      const t = await p.openArtifactTicket(src);
      const u = new URL(t.sandbox_url);
      if (
        u.origin === location.origin ||
        !(
          (u.protocol === "http:" && u.hostname === "127.0.0.1") ||
          (u.protocol === "pt-sandbox:" && u.hostname === "localhost")
        )
      ) {
        throw new Error("Unisolated artifact refused");
      }
      return t;
    },
  );

  onMount(() => {
    const onMessage = (e: MessageEvent) => {
      if (!frameEl || e.source !== frameEl.contentWindow) return;
      const curTicket = ticket();
      if (!curTicket) return;
      const d = e.data;
      if (
        !d ||
        typeof d !== "object" ||
        d.kind !== "pt_sandbox_resize" ||
        typeof d.frame_nonce !== "string" ||
        d.frame_nonce !== curTicket.frame_nonce
      ) {
        return;
      }
      const nextHeight = Number(d.height);
      if (!Number.isFinite(nextHeight) || nextHeight < 0) return;
      setRawHeight(Math.ceil(nextHeight));
    };
    window.addEventListener("message", onMessage);
    onCleanup(() => window.removeEventListener("message", onMessage));
  });

  const errorMessage = () => {
    const err = ticket.error;
    if (!err) return "";
    if (err instanceof Error) return err.message;
    return String(err);
  };

  const canRetry = () => !validateEmbedSrc(p.src) && !!p.openArtifactTicket;

  return (
    <div
      class="agent-embed"
      data-agent-embed
      data-embed-src={p.src}
      data-ui-control="true"
    >
      <div class="agent-embed-bar">
        <span class="agent-embed-title mono truncate" title={p.src || displayLabel()}>
          {displayLabel()}
        </span>
        <Show when={p.src.trim() && p.onOpenInSidebar}>
          <button
            type="button"
            class="agent-embed-expand"
            data-embed-open-sidebar
            title="Open in sidebar"
            aria-label="Open in sidebar"
            onClick={(ev) => {
              ev.preventDefault();
              ev.stopPropagation();
              p.onOpenInSidebar?.(p.src.trim());
            }}
          >
            <PanelRightOpen />
            <span>Open in sidebar</span>
          </button>
        </Show>
      </div>
      <div class="agent-embed-body">
        <Show
          when={!ticket.error}
          fallback={
            <div
              class="agent-embed-error"
              data-agent-embed-error
              role="alert"
            >
              <AlertCircle class="agent-embed-error-icon" />
              <div class="agent-embed-error-copy">
                <div class="agent-embed-error-title">
                  Couldn&apos;t load embedded widget
                </div>
                <div class="agent-embed-error-detail">{errorMessage()}</div>
              </div>
              <Show when={canRetry()}>
                <button
                  type="button"
                  class="agent-embed-retry"
                  data-embed-retry
                  onClick={() => {
                    setRawHeight(null);
                    setReloadSeq((n) => n + 1);
                  }}
                >
                  Retry
                </button>
              </Show>
            </div>
          }
        >
          <Show
            when={ticket()}
            fallback={
              <div class="agent-embed-loading" data-agent-embed-loading>
                <LoaderCircle class="spin" />
                <span>Loading widget…</span>
              </div>
            }
          >
            {(t) => (
              <iframe
                ref={frameEl}
                class="agent-embed-frame"
                title={displayLabel()}
                sandbox="allow-scripts"
                referrerpolicy="no-referrer"
                data-agent-embed-frame
                data-nonce={t().frame_nonce}
                data-embed-height={String(frameHeight())}
                style={{ height: `${frameHeight()}px` }}
                src={t().sandbox_url}
                onLoad={() => {
                  if (document.body.classList.contains("pointing")) {
                    frameEl?.contentWindow?.postMessage(
                      {
                        kind: "pt_point_mode",
                        enabled: true,
                        frame_nonce: t().frame_nonce,
                      },
                      "*",
                    );
                  }
                }}
              />
            )}
          </Show>
        </Show>
      </div>
    </div>
  );
}

function makeMarkdownTextWalker(container: Node): TreeWalker {
  return document.createTreeWalker(container, NodeFilter.SHOW_TEXT, {
    acceptNode(n) {
      return n.parentElement?.closest("[data-ui-control]")
        ? NodeFilter.FILTER_REJECT
        : NodeFilter.FILTER_ACCEPT;
    },
  });
}

function decorateMarkdownBlock(
  blockEl: HTMLElement,
  highlightNow: boolean,
  enableFileLinks: boolean,
): boolean {
  // Strip any non-language classes so DOMPurify class allowance stays tightly scoped.
  for (const elWithClass of Array.from(blockEl.querySelectorAll("[class]"))) {
    if (elWithClass.tagName === "CODE") {
      const langMatch = elWithClass.className.match(/\blanguage-([a-zA-Z0-9_+-]+)/);
      elWithClass.className = langMatch ? `language-${langMatch[1]}` : "";
      if (!elWithClass.className) elWithClass.removeAttribute("class");
    } else {
      elWithClass.removeAttribute("class");
    }
  }
  let hasDeferredHighlight = false;
  for (const pre of Array.from(blockEl.querySelectorAll("pre"))) {
    if (pre.parentElement?.classList.contains("code-block")) continue;
    const codeEl = pre.querySelector("code");
    const langMatch = codeEl?.className.match(/\blanguage-([a-zA-Z0-9_+-]+)/);
    const langLabel = langMatch?.[1] || "";
    if (codeEl && langLabel) {
      if (highlightNow) {
        highlightCodeElement(codeEl, langLabel);
      } else {
        hasDeferredHighlight = true;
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
      const ok = await writeClipboard(rawCode);
      if (!ok) return;
      clearTimeout(timer);
      btn.innerHTML = CHECK_SVG;
      btn.title = "Copied";
      timer = window.setTimeout(() => {
        btn.innerHTML = COPY_SVG;
        btn.title = "Copy code";
      }, 1400);
    });
    head.append(langSpan, btn);
    wrap.append(head, pre);
  }
  if (enableFileLinks) {
    linkifyTranscriptElement(blockEl);
  }
  return hasDeferredHighlight;
}

function highlightBlockCodeElements(blockEl: HTMLElement) {
  for (const codeEl of Array.from(blockEl.querySelectorAll<HTMLElement>("pre > code"))) {
    const langMatch = codeEl.className.match(/\blanguage-([a-zA-Z0-9_+-]+)/);
    const langLabel = langMatch?.[1] || "";
    if (langLabel) {
      highlightCodeElement(codeEl, langLabel);
    }
  }
}

export function Markdown(p: {
  text: string;
  streaming?: boolean;
  onOpenFileLink?: (candidate: string) => void;
  openArtifactTicket?: OpenArtifactTicketFn;
  onOpenEmbedInSidebar?: (src: string) => void;
}) {
  let root!: HTMLDivElement;
  type RenderedBlock =
    | {
        kind: "html";
        html: string;
        el: HTMLDivElement;
        needsHighlight: boolean;
      }
    | {
        kind: "embed";
        src: string;
        title?: string;
        el: HTMLDivElement;
        dispose: () => void;
      };
  const blocks: RenderedBlock[] = [];
  let lastTailHighlightAt = 0;
  let tailHighlightTimer: number | undefined;
  const parsedBlocks = createMemo(() => lexMarkdownBlocks(p.text));

  function clearTailHighlightTimer() {
    if (tailHighlightTimer !== undefined) {
      window.clearTimeout(tailHighlightTimer);
      tailHighlightTimer = undefined;
    }
  }

  function boundaryOffset(container: Node, offset: number): number {
    const pt = document.createRange();
    pt.setStart(container, offset);
    pt.collapse(true);
    const walker = makeMarkdownTextWalker(root);
    let pos = 0;
    while (walker.nextNode()) {
      const tn = walker.currentNode as Text;
      if (tn === container) {
        return pos + Math.min(offset, tn.data.length);
      }
      if (pt.comparePoint(tn, 0) >= 0) {
        return pos;
      }
      if (pt.comparePoint(tn, tn.data.length) >= 0) {
        return pos;
      }
      pos += tn.data.length;
    }
    return pos;
  }

  function captureTextSelection(): { start: number; end: number } | null {
    const sel = typeof getSelection === "function" ? getSelection() : null;
    if (!sel || !sel.rangeCount || sel.isCollapsed) return null;
    const r = sel.getRangeAt(0);
    if (!root || !root.contains(r.startContainer) || !root.contains(r.endContainer))
      return null;
    const start = boundaryOffset(r.startContainer, r.startOffset);
    const end = boundaryOffset(r.endContainer, r.endOffset);
    return end > start ? { start, end } : null;
  }

  function restoreTextSelection(saved: { start: number; end: number }) {
    const walker = makeMarkdownTextWalker(root);
    let pos = 0;
    let sNode: Text | null = null,
      sOff = 0,
      eNode: Text | null = null,
      eOff = 0;
    while (walker.nextNode()) {
      const tn = walker.currentNode as Text;
      const nextPos = pos + tn.data.length;
      if (!sNode && saved.start >= pos && saved.start <= nextPos) {
        sNode = tn;
        sOff = saved.start - pos;
      }
      if (!eNode && saved.end >= pos && saved.end <= nextPos) {
        eNode = tn;
        eOff = saved.end - pos;
        break;
      }
      pos = nextPos;
    }
    if (sNode && eNode) {
      const r = document.createRange();
      r.setStart(sNode, sOff);
      r.setEnd(eNode, eOff);
      const sel = getSelection();
      sel?.removeAllRanges();
      sel?.addRange(r);
    }
  }

  function selectionIntersects(nodes: HTMLElement[]): boolean {
    if (!nodes.length) return false;
    const sel = typeof getSelection === "function" ? getSelection() : null;
    if (!sel || !sel.rangeCount || sel.isCollapsed) return false;
    const r = sel.getRangeAt(0);
    if (!root || !root.contains(r.startContainer) || !root.contains(r.endContainer))
      return false;
    for (const node of nodes) {
      if (r.intersectsNode(node)) return true;
    }
    return false;
  }

  function scheduleTailHighlight(delayMs: number) {
    if (tailHighlightTimer !== undefined) return;
    tailHighlightTimer = window.setTimeout(() => {
      tailHighlightTimer = undefined;
      if (!root) return;
      const tail = blocks[blocks.length - 1];
      if (!tail || tail.kind !== "html" || !tail.needsHighlight) return;
      const saved = selectionIntersects([tail.el]) ? captureTextSelection() : null;
      highlightBlockCodeElements(tail.el);
      tail.needsHighlight = false;
      lastTailHighlightAt = performance.now();
      if (saved) restoreTextSelection(saved);
    }, Math.max(16, delayMs));
  }

  createEffect(() => {
    const nextBlocks = parsedBlocks();
    const isStreaming = !!p.streaming;
    if (!root) return;

    const dirtyNodes: HTMLElement[] = [];
    for (let i = nextBlocks.length; i < blocks.length; i += 1) {
      dirtyNodes.push(blocks[i].el);
    }
    for (let i = 0; i < nextBlocks.length; i += 1) {
      const existing = blocks[i];
      const next = nextBlocks[i];
      if (!existing) continue;
      if (existing.kind !== next.kind) {
        dirtyNodes.push(existing.el);
      } else if (existing.kind === "html" && next.kind === "html") {
        if (existing.html !== next.html) {
          dirtyNodes.push(existing.el);
        } else if (
          existing.needsHighlight &&
          (!isStreaming || i < nextBlocks.length - 1)
        ) {
          dirtyNodes.push(existing.el);
        }
      } else if (existing.kind === "embed" && next.kind === "embed") {
        if (existing.src !== next.src || existing.title !== next.title) {
          dirtyNodes.push(existing.el);
        }
      }
    }
    const willAppend = nextBlocks.length > blocks.length;
    if (!dirtyNodes.length && !willAppend) {
      if (!isStreaming) clearTailHighlightTimer();
      return;
    }

    const savedSel = selectionIntersects(dirtyNodes)
      ? captureTextSelection()
      : null;

    if (blocks.length > nextBlocks.length) {
      for (let i = nextBlocks.length; i < blocks.length; i += 1) {
        const removed = blocks[i];
        if (removed.kind === "embed") removed.dispose();
        removed.el.remove();
      }
      blocks.length = nextBlocks.length;
    }

    for (let i = 0; i < nextBlocks.length; i += 1) {
      const next = nextBlocks[i];
      const isTail = i === nextBlocks.length - 1;
      const existing = blocks[i];

      if (next.kind === "embed") {
        if (
          existing &&
          existing.kind === "embed" &&
          existing.src === next.src &&
          existing.title === next.title
        ) {
          continue;
        }
        let blockEl: HTMLDivElement;
        if (existing) {
          if (existing.kind === "embed") existing.dispose();
          blockEl = existing.el;
          blockEl.textContent = "";
        } else {
          blockEl = document.createElement("div");
          root.append(blockEl);
        }
        blockEl.className = "md-block md-embed-block";
        const dispose = render(
          () => (
            <AgentEmbed
              src={next.src}
              title={next.title}
              openArtifactTicket={p.openArtifactTicket}
              onOpenInSidebar={p.onOpenEmbedInSidebar}
            />
          ),
          blockEl,
        );
        const entry: RenderedBlock = {
          kind: "embed",
          src: next.src,
          title: next.title,
          el: blockEl,
          dispose,
        };
        if (existing) {
          blocks[i] = entry;
        } else {
          blocks.push(entry);
        }
        continue;
      }

      if (existing && existing.kind === "html" && existing.html === next.html) {
        if (existing.needsHighlight && (!isStreaming || !isTail)) {
          highlightBlockCodeElements(existing.el);
          existing.needsHighlight = false;
          if (isTail) lastTailHighlightAt = performance.now();
        }
        continue;
      }

      let blockEl: HTMLDivElement;
      if (existing) {
        if (existing.kind === "embed") existing.dispose();
        blockEl = existing.el;
      } else {
        blockEl = document.createElement("div");
        root.append(blockEl);
      }
      blockEl.className = "md-block";
      blockEl.innerHTML = next.html;
      let highlightNow = true;
      let delayMs = 0;
      if (isStreaming && isTail) {
        const now = performance.now();
        const elapsed = now - lastTailHighlightAt;
        if (elapsed >= TAIL_HIGHLIGHT_MIN_INTERVAL_MS) {
          highlightNow = true;
          lastTailHighlightAt = now;
        } else {
          highlightNow = false;
          delayMs = TAIL_HIGHLIGHT_MIN_INTERVAL_MS - elapsed;
        }
      }
      const needsHighlight = decorateMarkdownBlock(
        blockEl,
        highlightNow,
        !!p.onOpenFileLink,
      );
      const entry: RenderedBlock = {
        kind: "html",
        html: next.html,
        el: blockEl,
        needsHighlight,
      };
      if (existing) {
        blocks[i] = entry;
      } else {
        blocks.push(entry);
      }
      if (needsHighlight && isStreaming && isTail) {
        scheduleTailHighlight(delayMs);
      }
    }

    if (!isStreaming) {
      clearTailHighlightTimer();
    }
    if (savedSel) restoreTextSelection(savedSel);
  });

  onCleanup(() => {
    clearTailHighlightTimer();
    for (const block of blocks) {
      if (block.kind === "embed") block.dispose();
    }
    blocks.length = 0;
  });
  return (
    <div
      class="markdown"
      ref={root}
      onClick={(e) => {
        const fileLink = (e.target as HTMLElement).closest<HTMLElement>(
          "[data-file-link]",
        );
        if (fileLink) {
          e.preventDefault();
          e.stopPropagation();
          const sel = typeof getSelection === "function" ? getSelection() : null;
          if (sel && !sel.isCollapsed && sel.toString().trim().length > 0) {
            return;
          }
          const candidate = fileLink.dataset.fileLink;
          if (candidate && p.onOpenFileLink) {
            p.onOpenFileLink(candidate);
          }
          return;
        }
        const a = (e.target as HTMLElement).closest("a");
        if (a) {
          e.preventDefault();
          const href = a.getAttribute("href") || a.href;
          if (href && /^https?:\/\//i.test(href)) openExternalUrl(href);
        }
      }}
    />
  );
}

function prefersReducedMotion(): boolean {
  try {
    return !!window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
  } catch {
    return false;
  }
}

function clampSurrogateSafe(str: string, len: number): number {
  if (len <= 0) return 0;
  if (len >= str.length) return str.length;
  const code = str.charCodeAt(len - 1);
  if (code >= 0xd800 && code <= 0xdbff) {
    return Math.min(str.length, len + 1);
  }
  return len;
}

const SMOOTH_BURST_CEILING_MS = 150;

function isDocumentHidden(): boolean {
  return typeof document !== "undefined" && !!document.hidden;
}

function SmoothMarkdown(p: {
  text: () => string;
  live: () => boolean;
  animateInitial?: () => boolean;
  onOpenFileLink?: (candidate: string) => void;
  openArtifactTicket?: OpenArtifactTicketFn;
  onOpenEmbedInSidebar?: (src: string) => void;
}) {
  const initial = p.text();
  const canAnimateMount =
    p.live() &&
    !prefersReducedMotion() &&
    !isDocumentHidden() &&
    initial.length > 0 &&
    (p.animateInitial ? p.animateInitial() : initial.length <= 160);
  let shownLen = canAnimateMount
    ? clampSurrogateSafe(initial, Math.min(initial.length, 28))
    : initial.length;
  let targetText = initial;
  let rafId = 0;
  let backlogSince = shownLen < targetText.length ? performance.now() : 0;
  const [displayed, setDisplayed] = createSignal(initial.slice(0, shownLen));

  function stopAnim() {
    if (rafId) {
      cancelAnimationFrame(rafId);
      rafId = 0;
    }
  }

  function snapToTarget() {
    stopAnim();
    backlogSince = 0;
    shownLen = targetText.length;
    setDisplayed(targetText);
  }

  function stepFrame() {
    rafId = 0;
    if (!p.live() || prefersReducedMotion() || isDocumentHidden()) {
      snapToTarget();
      return;
    }
    const backlog = targetText.length - shownLen;
    if (backlog <= 0) {
      backlogSince = 0;
      return;
    }
    const now = performance.now();
    if (backlogSince === 0) backlogSince = now;
    if (now - backlogSince >= SMOOTH_BURST_CEILING_MS) {
      snapToTarget();
      return;
    }
    const step = Math.max(4, Math.ceil(backlog * 0.22));
    shownLen = clampSurrogateSafe(
      targetText,
      Math.min(targetText.length, shownLen + step),
    );
    setDisplayed(targetText.slice(0, shownLen));
    if (shownLen < targetText.length) {
      rafId = requestAnimationFrame(stepFrame);
    } else {
      backlogSince = 0;
    }
  }

  function ensureRunning() {
    if (!rafId && shownLen < targetText.length) {
      if (backlogSince === 0) backlogSince = performance.now();
      rafId = requestAnimationFrame(stepFrame);
    }
  }

  if (shownLen < targetText.length) {
    ensureRunning();
  }

  const onVisibilityChange = () => {
    if (isDocumentHidden() && shownLen < targetText.length) {
      snapToTarget();
    }
  };
  if (typeof document !== "undefined") {
    document.addEventListener("visibilitychange", onVisibilityChange);
  }

  createEffect(() => {
    const next = p.text();
    const isLive = p.live();
    if (!isLive || prefersReducedMotion() || isDocumentHidden()) {
      targetText = next;
      snapToTarget();
      return;
    }
    if (next === targetText) {
      if (shownLen < targetText.length) ensureRunning();
      return;
    }
    const prevTarget = targetText;
    const isPrefixGrowth =
      next.length > prevTarget.length && next.startsWith(prevTarget);
    targetText = next;
    if (!isPrefixGrowth) {
      snapToTarget();
      return;
    }
    if (shownLen === 0 && next.length > 0) {
      shownLen = clampSurrogateSafe(next, Math.min(next.length, 28));
      setDisplayed(next.slice(0, shownLen));
    }
    if (shownLen < next.length) {
      ensureRunning();
    }
  });

  onCleanup(() => {
    stopAnim();
    if (typeof document !== "undefined") {
      document.removeEventListener("visibilitychange", onVisibilityChange);
    }
  });
  return (
    <Markdown
      text={displayed()}
      streaming={p.live()}
      onOpenFileLink={p.onOpenFileLink}
      openArtifactTicket={p.openArtifactTicket}
      onOpenEmbedInSidebar={p.onOpenEmbedInSidebar}
    />
  );
}

export function Json(p: { value: unknown }) {
  return <pre>{JSON.stringify(p.value, null, 2)}</pre>;
}

function fmtElapsed(ms: number): string {
  const sec = Math.max(0, Math.floor(ms / 1000));
  return (sec >= 60 ? Math.floor(sec / 60) + "m " : "") + (sec % 60) + "s";
}

function duration(n?: number | null) {
  if (n == null) return "Worked";
  const sec = Math.max(0, Math.round(n / 1000));
  return (
    "Worked for " +
    (sec >= 60 ? Math.floor(sec / 60) + "m " : "") +
    (sec % 60) +
    "s"
  );
}

function parseTimestampMs(
  iso?: string | null,
  fallbackMs?: number | null,
): number | null {
  if (iso) {
    const parsed = Date.parse(iso);
    if (!Number.isNaN(parsed) && parsed > 0) return parsed;
  }
  if (typeof fallbackMs === "number" && fallbackMs > 1_000_000_000_000) {
    return fallbackMs;
  }
  return null;
}

function formatFullTimestamp(atMs: number | null): string {
  if (atMs === null) return "";
  try {
    return new Date(atMs).toLocaleString(undefined, {
      dateStyle: "medium",
      timeStyle: "medium",
    });
  } catch {
    return new Date(atMs).toISOString();
  }
}

function formatRelativeTime(atMs: number | null, nowMs: number): string {
  if (atMs === null) return "";
  const diff = Math.max(0, nowMs - atMs);
  if (diff < 45_000) return "just now";
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)}m ago`;
  if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)}h ago`;
  return `${Math.floor(diff / 86_400_000)}d ago`;
}

function singleLine(raw: string): string {
  return raw.replace(/\s*\n+\s*/g, " ⏎ ");
}

function useTemporaryDetailsOpen(
  getEl: () => HTMLDetailsElement | undefined,
  forceOpen: () => boolean,
) {
  let openedByFind = false;
  createEffect(() => {
    const want = forceOpen();
    const el = getEl();
    if (!el) return;
    if (want) {
      if (!el.open) {
        openedByFind = true;
        el.open = true;
      }
    } else if (openedByFind) {
      openedByFind = false;
      el.open = false;
    }
  });
}

function ToolRow(p: {
  item: () => ToolInvocationDetail | undefined;
  findOpen: () => boolean;
}) {
  let detailsEl: HTMLDetailsElement | undefined;
  useTemporaryDetailsOpen(() => detailsEl, p.findOpen);
  return (
    <Show when={p.item()}>
      {(t) => {
        const rawLabel = () => t().summary_label || t().tool_name;
        return (
          <details
            ref={detailsEl}
            data-origin={t().tool_name + " · " + t().tool_use_id}
          >
            <summary
              class="tool-summary"
              classList={{ error: t().status === "error" }}
              data-full-summary={rawLabel()}
            >
              <ChevronRight class="disclosure" />
              <span class="summary-text truncate">
                {singleLine(rawLabel())}
              </span>
              <small class="summary-meta">· {t().status}</small>
            </summary>
            <Show when={t().input_json !== null && t().input_json !== undefined}>
              <Json value={t().input_json} />
            </Show>
            <Show when={t().output_text}>
              <pre>{t().output_text}</pre>
            </Show>
            <Show when={t().diff_preview}>
              <Json value={t().diff_preview} />
            </Show>
            <For each={t().images}>
              {(x) => (
                <Show
                  when={
                    x.data_base64 &&
                    /^image\/(png|jpeg|gif|webp)$/.test(x.media_type || "")
                  }
                  fallback={<Json value={{ attachment: x.attachment_id }} />}
                >
                  <img
                    alt={t().tool_name}
                    src={"data:" + x.media_type + ";base64," + x.data_base64}
                  />
                </Show>
              )}
            </For>
          </details>
        );
      }}
    </Show>
  );
}

type Turn = Extract<TranscriptItem, { kind: "turn" }>;
type Marker = Extract<TranscriptItem, { kind: "lifecycle_marker" }>;

type PromptAttachmentState =
  | { status: "loading" }
  | { status: "loaded"; src: string }
  | { status: "error"; reason: string };

function UserPromptAttachments(p: {
  sessionKey?: string;
  attachments: UserPromptAttachment[];
  readAttachment?: ReadAttachmentFn;
  onOpenLightbox: (
    images: LightboxImage[],
    index: number,
    opener?: HTMLElement | null,
  ) => void;
}) {
  const [states, setStates] = createSignal<
    Record<number, PromptAttachmentState>
  >({});

  createEffect(() => {
    const list = p.attachments;
    const reader = p.readAttachment;
    const sessionScope = p.sessionKey ?? "";
    let cancelled = false;
    const controller = new AbortController();

    const initial: Record<number, PromptAttachmentState> = {};
    list.forEach((att, idx) => {
      const safeMime = normalizeSafeImageMime(att.media_type);
      if (!safeMime) {
        initial[idx] = {
          status: "error",
          reason: att.text_fallback || "Unsupported image",
        };
        return;
      }
      const id = att.attachment_id?.trim();
      if (!id || att.availability === "unavailable" || !reader) {
        initial[idx] = {
          status: "error",
          reason: att.text_fallback || "Image unavailable",
        };
        return;
      }
      const cacheKey = `${sessionScope}\0${id}`;
      const cached = attachmentCache.get(cacheKey);
      if (cached) {
        initial[idx] = { status: "loaded", src: cached };
      } else {
        initial[idx] = { status: "loading" };
        void attachmentCache
          .fetch(cacheKey, id, safeMime, reader, controller.signal)
          .then((src) => {
            if (cancelled) return;
            setStates((prev) => ({ ...prev, [idx]: { status: "loaded", src } }));
          })
          .catch(() => {
            if (cancelled) return;
            setStates((prev) => ({
              ...prev,
              [idx]: {
                status: "error",
                reason: att.text_fallback || "Image unavailable",
              },
            }));
          });
      }
    });
    setStates(initial);

    onCleanup(() => {
      cancelled = true;
      controller.abort();
    });
  });

  const openAt = (clickedIdx: number, opener?: HTMLElement | null) => {
    const currentStates = states();
    const loaded: Array<{ idx: number; item: LightboxImage }> = [];
    p.attachments.forEach((att, idx) => {
      const st = currentStates[idx];
      if (st?.status === "loaded") {
        loaded.push({
          idx,
          item: {
            src: st.src,
            alt: att.text_fallback || `Attached image ${idx + 1}`,
            label: att.text_fallback || undefined,
          },
        });
      }
    });
    const matchIdx = loaded.findIndex((entry) => entry.idx === clickedIdx);
    if (matchIdx >= 0) {
      p.onOpenLightbox(
        loaded.map((entry) => entry.item),
        matchIdx,
        opener,
      );
    }
  };

  return (
    <div class="prompt-images" data-prompt-images>
      <For each={p.attachments}>
        {(att, idx) => {
          const entry = () => states()[idx()] ?? { status: "loading" as const };
          return (
            <Show
              when={entry().status === "loaded"}
              fallback={
                <Show
                  when={entry().status === "loading"}
                  fallback={
                    <span
                      class="prompt-image-fallback"
                      data-prompt-image-error
                      title={
                        (
                          entry() as Extract<
                            PromptAttachmentState,
                            { status: "error" }
                          >
                        ).reason
                      }
                    >
                      {
                        (
                          entry() as Extract<
                            PromptAttachmentState,
                            { status: "error" }
                          >
                        ).reason
                      }
                    </span>
                  }
                >
                  <span
                    class="prompt-image-placeholder"
                    data-prompt-image-loading
                    aria-label="Loading image"
                  >
                    <LoaderCircle class="spin" />
                  </span>
                </Show>
              }
            >
              <button
                type="button"
                class="prompt-image-thumb"
                data-prompt-image-thumb
                title="Preview image"
                aria-label={`Preview attached image ${idx() + 1}`}
                onClick={(e) => openAt(idx(), e.currentTarget)}
              >
                <img
                  src={
                    (
                      entry() as Extract<
                        PromptAttachmentState,
                        { status: "loaded" }
                      >
                    ).src
                  }
                  alt={att.text_fallback || `Attached image ${idx() + 1}`}
                />
              </button>
            </Show>
          );
        }}
      </For>
    </div>
  );
}

function NoticeDetail(p: { detail: unknown; label: string }) {
  if (p.detail && typeof p.detail === "object" && !Array.isArray(p.detail)) {
    const rec = p.detail as Record<string, unknown>;
    if (typeof rec.body === "string" && rec.body.trim().length > 0) {
      const meta = [rec.reason, rec.slug]
        .filter(
          (v): v is string =>
            typeof v === "string" && v.length > 0 && v !== p.label,
        )
        .join(" · ");
      return (
        <>
          <Show when={meta}>
            <small class="muted">{meta}</small>
          </Show>
          <pre>{rec.body}</pre>
        </>
      );
    }
    if (
      typeof rec.text === "string" &&
      rec.text.trim().length > 0 &&
      rec.text !== p.label
    ) {
      return <pre>{rec.text}</pre>;
    }
  }
  return (
    <Show when={p.detail !== undefined && p.detail !== null}>
      <Json value={p.detail} />
    </Show>
  );
}

function NoticeItem(p: { notice: () => Marker | undefined; findOpen: () => boolean }) {
  let detailsEl: HTMLDetailsElement | undefined;
  useTemporaryDetailsOpen(() => detailsEl, p.findOpen);
  return (
    <Show when={p.notice()}>
      {(n) => (
        <details ref={detailsEl} data-origin={n().label}>
          <summary class="tool-summary" data-full-summary={n().label}>
            <ChevronRight class="disclosure" />
            <span class="summary-text truncate">{singleLine(n().label)}</span>
          </summary>
          <NoticeDetail detail={n().detail} label={n().label} />
        </details>
      )}
    </Show>
  );
}

function ContextGroup(p: {
  notices: () => Marker[];
  findOpenIds?: () => ReadonlySet<string>;
}) {
  let groupEl: HTMLDetailsElement | undefined;
  const anyNoticeMatched = () =>
    p.notices().some((n) => p.findOpenIds?.().has("notice:" + n.id));
  useTemporaryDetailsOpen(() => groupEl, anyNoticeMatched);
  const ids = createMemo(() => p.notices().map((n) => n.id));
  return (
    <details ref={groupEl} class="group" data-origin="Session context">
      <summary class="tool-summary">
        <ChevronRight class="disclosure" />
        <span class="summary-text truncate">
          Context · {p.notices().length}{" "}
          {p.notices().length === 1 ? "item" : "items"}
        </span>
      </summary>
      <For each={ids()}>
        {(nid) => (
          <NoticeItem
            notice={() => p.notices().find((n) => n.id === nid)}
            findOpen={() => !!p.findOpenIds?.().has("notice:" + nid)}
          />
        )}
      </For>
    </details>
  );
}

function MetricBadge(p: { metric?: string | null; inProgress?: boolean }) {
  const diffCounts = () => {
    const m = p.metric?.match(/^\+(\d+)\s+[-−](\d+)$/);
    return m ? { add: m[1], del: m[2] } : null;
  };
  return (
    <Show when={p.metric || p.inProgress}>
      <small class="summary-meta">
        <Show when={diffCounts()} fallback={p.metric}>
          {(d) => (
            <>
              <span class="diff-add">+{d().add}</span>{" "}
              <span class="diff-del">-{d().del}</span>
            </>
          )}
        </Show>
        {p.inProgress ? (p.metric ? " …" : "…") : ""}
      </small>
    </Show>
  );
}

function Group(p: {
  g: () => DeterministicActivityGroup | undefined;
  findOpenIds: () => ReadonlySet<string>;
}) {
  let detailsEl: HTMLDetailsElement | undefined;
  const groupOpenForFind = () => {
    const grp = p.g();
    if (!grp) return false;
    const set = p.findOpenIds();
    return (
      set.has("group:" + grp.group_id) ||
      grp.items.some((i) => set.has("tool:" + i.tool_use_id))
    );
  };
  useTemporaryDetailsOpen(() => detailsEl, groupOpenForFind);
  return (
    <Show when={p.g()}>
      {(grp) => {
        const isThinking = () =>
          grp().items.length > 0 &&
          grp().items.every((i) => i.tool_name === "thinking");
        const toolIds = createMemo(() => grp().items.map((i) => i.tool_use_id));
        return (
          <details ref={detailsEl} class="group" data-origin={grp().label}>
            <summary class="tool-summary" data-full-summary={grp().label}>
              <ChevronRight class="disclosure" />
              <span class="summary-text truncate">
                {singleLine(grp().label)}
              </span>
              <MetricBadge
                metric={grp().metric}
                inProgress={grp().in_progress}
              />
            </summary>
            <Show
              when={isThinking()}
              fallback={
                <For each={toolIds()}>
                  {(tid) => (
                    <ToolRow
                      item={() =>
                        grp().items.find((x) => x.tool_use_id === tid)
                      }
                      findOpen={() => p.findOpenIds().has("tool:" + tid)}
                    />
                  )}
                </For>
              }
            >
              <Show when={grp().items[0]?.output_text}>
                <pre>{grp().items[0].output_text}</pre>
              </Show>
            </Show>
          </details>
        );
      }}
    </Show>
  );
}

const LONG_PROMPT_CHAR_THRESHOLD = 560;
const LONG_PROMPT_LINE_THRESHOLD = 10;

export type TurnEditKind = "write" | "edit" | "delete";

export type TurnEditFile = {
  absPath: string;
  relPath: string;
  displayPath: string;
  workspace: string | null;
  kind: TurnEditKind;
  addedLines: number;
  removedLines: number;
  hasCounts: boolean;
  previews: DiffPreviewSummary[];
};

function toRepoRelative(
  absPath: string,
  projectPath?: string,
): { relPath: string; displayPath: string; workspace: string | null } {
  const normRoot = projectPath?.replace(/\/+$/, "") || "";
  const relPath =
    normRoot && absPath.startsWith(`${normRoot}/`)
      ? absPath.slice(normRoot.length + 1)
      : absPath;
  if (relPath.startsWith(".workspaces/")) {
    const rest = relPath.slice(".workspaces/".length);
    const slash = rest.indexOf("/");
    if (slash > 0) {
      return {
        relPath,
        workspace: rest.slice(0, slash),
        displayPath: rest.slice(slash + 1),
      };
    }
  }
  return { relPath, displayPath: relPath, workspace: null };
}

export function buildTurnEdits(
  entries: EvidenceEntry[],
  projectPath?: string,
): TurnEditFile[] {
  const byPath = new Map<string, TurnEditFile>();
  const seenCallsByPath = new Map<string, Set<string>>();
  for (const entry of entries) {
    if (
      entry.kind !== "write" &&
      entry.kind !== "edit" &&
      entry.kind !== "delete"
    ) {
      continue;
    }
    let item = byPath.get(entry.abs_path);
    if (!item) {
      const { relPath, displayPath, workspace } = toRepoRelative(
        entry.abs_path,
        projectPath,
      );
      item = {
        absPath: entry.abs_path,
        relPath,
        displayPath,
        workspace,
        kind: entry.kind,
        addedLines: 0,
        removedLines: 0,
        hasCounts: false,
        previews: [],
      };
      byPath.set(entry.abs_path, item);
    } else {
      item.kind = entry.kind;
    }
    const preview = entry.diff_preview;
    if (preview) {
      let dup = false;
      if (entry.call_id) {
        const callKey = `${entry.subagent_id ?? ""}\0${entry.call_id}`;
        let seen = seenCallsByPath.get(entry.abs_path);
        if (!seen) {
          seen = new Set<string>();
          seenCallsByPath.set(entry.abs_path, seen);
        }
        if (seen.has(callKey)) {
          dup = true;
        } else {
          seen.add(callKey);
        }
      }
      if (!dup) {
        item.previews.push(preview);
        item.addedLines += preview.added_lines;
        item.removedLines += preview.removed_lines;
        item.hasCounts = true;
      }
    }
  }
  return Array.from(byPath.values());
}

export function chooseDiffWorkspace(files: TurnEditFile[]): string | null {
  const counts = new Map<string, number>();
  for (const f of files) {
    const key = f.workspace ?? "";
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  let bestKey = "";
  let bestCount = -1;
  for (const [key, count] of counts.entries()) {
    if (
      count > bestCount ||
      (count === bestCount &&
        (key === "" || (bestKey !== "" && key.localeCompare(bestKey) < 0)))
    ) {
      bestKey = key;
      bestCount = count;
    }
  }
  return bestKey || null;
}

export function editKindBadge(kind: TurnEditKind): {
  code: "W" | "E" | "D";
  label: string;
  cls: "added" | "modified" | "deleted";
} {
  if (kind === "write") return { code: "W", label: "Created", cls: "added" };
  if (kind === "delete") return { code: "D", label: "Deleted", cls: "deleted" };
  return { code: "E", label: "Edited", cls: "modified" };
}

function TurnEditsCard(p: {
  files: () => TurnEditFile[];
  onOpenFile?: (absPath: string) => void;
  onViewWorkingCopyDiff?: (req: {
    paths: string[];
    workspace: string | null;
  }) => void;
}) {
  const [open, setOpen] = createSignal(false);
  const totals = createMemo(() => {
    let added = 0;
    let removed = 0;
    let hasCounts = false;
    for (const f of p.files()) {
      if (f.hasCounts) {
        added += f.addedLines;
        removed += f.removedLines;
        hasCounts = true;
      }
    }
    return { added, removed, hasCounts };
  });

  return (
    <div
      class="turn-edits-card"
      data-turn-edits-card
      data-turn-edits-expanded={open() ? "true" : "false"}
      data-ui-control
    >
      <div class="turn-edits-head">
        <button
          type="button"
          class="turn-edits-toggle"
          data-turn-edits-toggle
          aria-expanded={open()}
          onClick={() => setOpen(!open())}
        >
          <Show when={open()} fallback={<ChevronRight class="disclosure" />}>
            <ChevronDown class="disclosure" />
          </Show>
          <span class="turn-edits-summary">
            Edited {p.files().length}{" "}
            {p.files().length === 1 ? "file" : "files"}
          </span>
          <Show when={totals().hasCounts}>
            <span class="diff-counts mono" data-turn-edits-counts>
              <span class="diff-add">+{totals().added}</span>{" "}
              <span class="diff-del">−{totals().removed}</span>
            </span>
          </Show>
        </button>
        <Show when={p.onViewWorkingCopyDiff}>
          <button
            type="button"
            class="turn-edits-wc-btn"
            data-view-wc-diff
            onClick={(ev) => {
              ev.stopPropagation();
              const list = p.files();
              p.onViewWorkingCopyDiff?.({
                paths: list.map((f) => f.relPath),
                workspace: chooseDiffWorkspace(list),
              });
            }}
          >
            View working-copy diff
          </button>
        </Show>
      </div>
      <Show when={open()}>
        <ul class="turn-edits-list" data-turn-edits-list>
          <For each={p.files()}>
            {(file) => {
              const badge = editKindBadge(file.kind);
              return (
                <li
                  class="turn-edit-item"
                  data-turn-edit-file={file.relPath}
                  data-turn-edit-kind={file.kind}
                >
                  <div class="turn-edit-row">
                    <span
                      class={`diff-status ${badge.cls}`}
                      title={badge.label}
                      aria-label={badge.label}
                    >
                      {badge.code}
                    </span>
                    <button
                      type="button"
                      class="turn-edit-link mono truncate"
                      data-turn-edit-open={file.relPath}
                      title={file.relPath}
                      onClick={() => p.onOpenFile?.(file.absPath)}
                    >
                      {file.displayPath}
                    </button>
                    <Show when={file.workspace}>
                      {(ws) => (
                        <span
                          class="file-ws-badge mono"
                          data-workspace-badge={ws()}
                        >
                          .workspaces/{ws()}
                        </span>
                      )}
                    </Show>
                    <Show when={file.hasCounts}>
                      <span class="diff-counts mono">
                        <span class="diff-add">+{file.addedLines}</span>{" "}
                        <span class="diff-del">−{file.removedLines}</span>
                      </span>
                    </Show>
                  </div>
                  <Show when={file.previews.length > 0}>
                    <div class="turn-edit-previews">
                      <For each={file.previews}>
                        {(preview) => (
                          <div
                            class="turn-edit-preview"
                            data-turn-edit-preview={file.relPath}
                          >
                            <pre class="retained-diff-lines mono">
                              <For each={preview.lines}>
                                {(line) => {
                                  if (line.kind === "hunk") {
                                    return (
                                      <div class="diff-line hunk muted">
                                        @@ -{line.old_start},{line.old_len} +
                                        {line.new_start},{line.new_len} @@
                                      </div>
                                    );
                                  }
                                  const cls =
                                    line.kind === "added"
                                      ? "add"
                                      : line.kind === "removed"
                                        ? "del"
                                        : "ctx";
                                  const sign =
                                    line.kind === "added"
                                      ? "+"
                                      : line.kind === "removed"
                                        ? "-"
                                        : " ";
                                  return (
                                    <div class={`diff-line ${cls}`}>
                                      <span class="sign">{sign}</span>
                                      <span class="diff-text">{line.text}</span>
                                    </div>
                                  );
                                }}
                              </For>
                            </pre>
                            <Show when={preview.omitted_line_count > 0}>
                              <p class="muted retained-diff-omitted">
                                … {preview.omitted_line_count} more lines omitted
                              </p>
                            </Show>
                          </div>
                        )}
                      </For>
                    </div>
                  </Show>
                </li>
              );
            }}
          </For>
        </ul>
      </Show>
    </div>
  );
}

function TurnView(p: {
  t: () => Turn;
  sessionKey?: string;
  readAttachment?: ReadAttachmentFn;
  onOpenLightbox: (
    images: LightboxImage[],
    index: number,
    opener?: HTMLElement | null,
  ) => void;
  notices: () => Marker[];
  editedFiles: () => TurnEditFile[];
  expanded: () => boolean;
  setExpanded: (v: boolean) => void;
  findRevealActivity: () => boolean;
  findRevealPrompt: () => boolean;
  findOpenIds: () => ReadonlySet<string>;
  searchHighlighted?: () => boolean;
  animateLiveMounts: () => boolean;
  onOpenFileLink?: (candidate: string) => void;
  openArtifactTicket?: OpenArtifactTicketFn;
  onOpenEmbedInSidebar?: (src: string) => void;
  onViewWorkingCopyDiff?: (req: {
    paths: string[];
    workspace: string | null;
  }) => void;
  rewind?: (target: string) => Promise<void>;
}) {
  const state = () => p.t().completion.state;
  const done = () => state() === "completed_collapsed";
  const inProg = () => state() === "in_progress";
  const failedOrCancelled = () =>
    state() === "failed" || state() === "cancelled";

  const [ask, setAsk] = createSignal(false),
    [error, fail] = createSignal(""),
    [nowMs, setNowMs] = createSignal(Date.now()),
    [promptExpanded, setPromptExpanded] = createSignal(false);

  createEffect(() => {
    if (!inProg()) return;
    setNowMs(Date.now());
    const timer = window.setInterval(() => setNowMs(Date.now()), 1000);
    onCleanup(() => clearInterval(timer));
  });

  const order = createMemo(
    () => {
      const turn = p.t();
      return turn.content_order?.length
        ? turn.content_order
        : [
            ...turn.pre_answer_prose.map((_, prose_index) => ({ prose_index })),
            ...turn.activity_groups.map((g) => ({ group_id: g.group_id })),
          ];
    },
    undefined,
    { equals: (a, b) => JSON.stringify(a) === JSON.stringify(b) },
  );

  const splitOrder = createMemo(() => {
    const items = order();
    if (!inProg()) return { activity: items, trailingProse: [] as number[] };
    let lastGroupIdx = -1;
    for (let i = items.length - 1; i >= 0; i -= 1) {
      if ("group_id" in items[i]) {
        lastGroupIdx = i;
        break;
      }
    }
    const trailingProse: number[] = [];
    for (let i = lastGroupIdx + 1; i < items.length; i += 1) {
      const entry = items[i];
      if ("prose_index" in entry) trailingProse.push(entry.prose_index);
    }
    const activity = lastGroupIdx >= 0 ? items.slice(0, lastGroupIdx + 1) : [];
    return { activity, trailingProse };
  });

  const activityKeys = createMemo(() => {
    const items = inProg() ? splitOrder().activity : order();
    return items.map((item) =>
      "prose_index" in item
        ? `prose:${item.prose_index}`
        : `group:${item.group_id}`,
    );
  });

  const inProgressSummary = createMemo(() => {
    const comp = p.t().completion;
    if (comp.state !== "in_progress") return { label: "", elapsed: "" };
    const elapsed = fmtElapsed(nowMs() - comp.started_at_ms);
    const toolGroups = p.t().activity_groups.filter((g) =>
      g.items.some((i) => i.tool_name !== "thinking"),
    );
    const totalTools = toolGroups.reduce(
      (sum, g) =>
        sum + g.items.filter((i) => i.tool_name !== "thinking").length,
      0,
    );
    const phase = comp.phase?.trim() || "";
    const phaseNote =
      phase &&
      ![
        "started",
        "starting",
        "streaming",
        "tool_execution",
        "finalizing",
      ].includes(phase)
        ? phase
        : "";
    let label = "Working";
    if (totalTools > 0) {
      const latest = singleLine(toolGroups[toolGroups.length - 1].label);
      if (toolGroups.length === 1 && totalTools > 1) {
        label = latest;
      } else if (totalTools === 1) {
        label = `1 tool call · ${latest}`;
      } else {
        label = `${totalTools} tool calls · ${latest}`;
      }
      if (phaseNote) label += ` · ${phaseNote}`;
    } else if (
      p.t().activity_groups.some((g) =>
        g.items.every((i) => i.tool_name === "thinking"),
      )
    ) {
      label = phaseNote ? `Thinking · ${phaseNote}` : "Thinking";
    } else if (phaseNote) {
      label = phaseNote;
    }
    return { label, elapsed };
  });

  const terminalErrorSummary = createMemo(() => {
    const comp = p.t().completion;
    if (comp.state === "cancelled") {
      const r = comp.reason?.trim() || "";
      const distinct =
        r && !["cancelled", "canceled", "interrupted"].includes(r.toLowerCase())
          ? ` · ${singleLine(r)}`
          : "";
      const time =
        comp.duration_ms != null ? fmtElapsed(comp.duration_ms) : "";
      return { label: `Turn cancelled${distinct}`, elapsed: time };
    }
    if (comp.state === "failed") {
      const msg = comp.error_message?.trim() || "failed";
      const distinct =
        msg.toLowerCase() === "failed" ? "" : ` · ${singleLine(msg)}`;
      const time =
        comp.duration_ms != null ? fmtElapsed(comp.duration_ms) : "";
      return { label: `Turn failed${distinct}`, elapsed: time };
    }
    return { label: "", elapsed: "" };
  });

  const promptTimestamp = createMemo(() => {
    const ms = parseTimestampMs(
      p.t().user_prompt?.submitted_at,
      p.t().started_at_ms,
    );
    const rel = formatRelativeTime(ms, relClock());
    if (!rel || ms === null) return null;
    return { rel, full: formatFullTimestamp(ms), iso: new Date(ms).toISOString() };
  });

  const answerTimestamp = createMemo(() => {
    const ms = parseTimestampMs(null, p.t().ended_at_ms);
    const rel = formatRelativeTime(ms, relClock());
    if (!rel || ms === null) return null;
    return { rel, full: formatFullTimestamp(ms), iso: new Date(ms).toISOString() };
  });

  const showActivity = () => p.expanded() || p.findRevealActivity();

  return (
    <article
      data-turn={p.t().turn_id}
      data-search-highlight={p.searchHighlighted?.() ? "true" : undefined}
      classList={{ "turn-search-highlight": !!p.searchHighlighted?.() }}
    >
      <Show when={p.t().user_prompt}>
        {(q) => {
          const isLong = () =>
            q().text.length > LONG_PROMPT_CHAR_THRESHOLD ||
            q().text.split("\n").length > LONG_PROMPT_LINE_THRESHOLD;
          const isFolded = () =>
            isLong() && !promptExpanded() && !p.findRevealPrompt();
          return (
            <div class="operator-wrap">
              <div
                class="operator"
                classList={{ "prompt-folded": isFolded() }}
                data-origin="Your prompt"
              >
                {q().text}
                <Show
                  when={(q().attachments?.length ?? 0) > 0}
                  fallback={
                    <Show when={(q().images_count ?? 0) > 0}>
                      <div class="operator-images-legacy">
                        {q().images_count}{" "}
                        {q().images_count === 1 ? "image" : "images"}
                      </div>
                    </Show>
                  }
                >
                  <UserPromptAttachments
                    sessionKey={p.sessionKey}
                    attachments={q().attachments!}
                    readAttachment={p.readAttachment}
                    onOpenLightbox={p.onOpenLightbox}
                  />
                </Show>
              </div>
              <div class="msg-meta operator-meta" data-ui-control>
                <Show when={promptTimestamp()}>
                  {(ts) => (
                    <time
                      class="msg-time"
                      dateTime={ts().iso}
                      title={ts().full}
                    >
                      {ts().rel}
                    </time>
                  )}
                </Show>
                <Show when={isLong()}>
                  <button
                    type="button"
                    class="prompt-toggle"
                    aria-expanded={!isFolded()}
                    onClick={() => setPromptExpanded(isFolded())}
                  >
                    {!isFolded() ? "Show less" : "Show full prompt"}
                  </button>
                </Show>
                <CopyActionButton
                  label="Copy prompt"
                  kind="prompt"
                  getText={() => q().text}
                />
                <Show when={p.rewind && p.t().rewind_target_id}>
                  <button
                    type="button"
                    class="msg-action rewind"
                    title="Rewind to this prompt"
                    aria-label="Rewind to this prompt"
                    onClick={() => setAsk(true)}
                  >
                    <RotateCcw />
                  </button>
                </Show>
              </div>
            </div>
          );
        }}
      </Show>
      <Show when={ask()}>
        <div class="row" data-ui-control>
          <span class="fill">Discard the conversation after this point?</span>
          <button onClick={() => setAsk(false)}>Cancel</button>
          <button
            class="danger"
            onClick={async () => {
              setAsk(false);
              try {
                await p.rewind!(p.t().rewind_target_id!);
              } catch (e) {
                fail(String(e));
              }
            }}
          >
            Rewind
          </button>
        </div>
      </Show>
      <Show when={error()}>
        <div class="error">{error()}</div>
      </Show>
      <button
        type="button"
        class="duration"
        classList={{
          running: inProg(),
          "terminal-error": failedOrCancelled(),
        }}
        aria-expanded={showActivity()}
        onClick={() => p.setExpanded(!p.expanded())}
      >
        <ChevronRight />
        <Show
          when={!done()}
          fallback={
            <span>
              {duration(
                (
                  p.t().completion as Extract<
                    Turn["completion"],
                    { state: "completed_collapsed" }
                  >
                ).duration_ms,
              )}
            </span>
          }
        >
          <Show
            when={inProg()}
            fallback={
              <>
                <span class="summary-text truncate">
                  {terminalErrorSummary().label}
                </span>
                <Show when={terminalErrorSummary().elapsed}>
                  <span class="duration-time">
                    {terminalErrorSummary().elapsed}
                  </span>
                </Show>
              </>
            }
          >
            <LoaderCircle class="spin duration-spin" />
            <span class="summary-text truncate">
              {inProgressSummary().label}
            </span>
            <span class="duration-time">{inProgressSummary().elapsed}</span>
          </Show>
        </Show>
      </button>
      <Show when={showActivity()}>
        <div class="activity">
          <Show when={p.notices().length > 0}>
            <ContextGroup
              notices={p.notices}
              findOpenIds={p.findOpenIds}
            />
          </Show>
          <For each={activityKeys()}>
            {(itemKey) =>
              itemKey.startsWith("prose:") ? (
                <Markdown
                  text={
                    p.t().pre_answer_prose[Number(itemKey.slice(6))] || ""
                  }
                  onOpenFileLink={p.onOpenFileLink}
                  openArtifactTicket={p.openArtifactTicket}
                  onOpenEmbedInSidebar={p.onOpenEmbedInSidebar}
                />
              ) : (
                <Group
                  g={() =>
                    p
                      .t()
                      .activity_groups.find(
                        (g) => g.group_id === itemKey.slice(6),
                      )
                  }
                  findOpenIds={p.findOpenIds}
                />
              )
            }
          </For>
          <Show when={failedOrCancelled()}>
            <details data-diagnostic-details>
              <summary class="tool-summary">
                <ChevronRight class="disclosure" />
                <span class="summary-text">Diagnostics</span>
              </summary>
              <Json value={p.t().completion} />
            </details>
          </Show>
          <Show
            when={
              !failedOrCancelled() &&
              showActivity() &&
              activityKeys().length === 0 &&
              p.notices().length === 0
            }
          >
            <small class="muted">
              No intermediate tool calls or context updates in this turn.
            </small>
          </Show>
        </div>
      </Show>
      <Show when={inProg() && splitOrder().trailingProse.length > 0}>
        <div class="answer-wrap">
          <div data-origin="Agent answer">
            <For each={splitOrder().trailingProse}>
              {(idx) => (
                <SmoothMarkdown
                  text={() => p.t().pre_answer_prose[idx] || ""}
                  live={inProg}
                  animateInitial={p.animateLiveMounts}
                  onOpenFileLink={p.onOpenFileLink}
                  openArtifactTicket={p.openArtifactTicket}
                  onOpenEmbedInSidebar={p.onOpenEmbedInSidebar}
                />
              )}
            </For>
          </div>
        </div>
      </Show>
      <Show when={p.t().final_answer_markdown}>
        {(text) => (
          <div class="answer-wrap">
            <div data-origin="Agent answer">
              <SmoothMarkdown
                text={text}
                live={inProg}
                animateInitial={p.animateLiveMounts}
                onOpenFileLink={p.onOpenFileLink}
                openArtifactTicket={p.openArtifactTicket}
                onOpenEmbedInSidebar={p.onOpenEmbedInSidebar}
              />
            </div>
            <div class="msg-meta answer-meta" data-ui-control>
              <Show when={answerTimestamp()}>
                {(ts) => (
                  <time
                    class="msg-time"
                    dateTime={ts().iso}
                    title={ts().full}
                  >
                    {ts().rel}
                  </time>
                )}
              </Show>
              <CopyActionButton
                label="Copy answer"
                kind="answer"
                getText={() => text()}
              />
            </div>
          </div>
        )}
      </Show>
      <Show when={done() && p.editedFiles().length > 0}>
        <TurnEditsCard
          files={p.editedFiles}
          onOpenFile={p.onOpenFileLink}
          onViewWorkingCopyDiff={p.onViewWorkingCopyDiff}
        />
      </Show>
    </article>
  );
}

type DisplayEntry =
  | { kind: "turn"; turn: Turn; turnIndex: number; notices: Marker[] }
  | { kind: "context_only"; notices: Marker[] }
  | { kind: "marker"; marker: Marker }
  | {
      kind: "unknown";
      item: Extract<TranscriptItem, { kind: "unknown_wire" }>;
    };

const savedTerminalExpanded = new Map<string, Record<string, boolean>>();

function clearFindHighlights() {
  try {
    const hl = (CSS as unknown as { highlights?: Map<string, unknown> })
      .highlights;
    hl?.delete("pt-find");
    hl?.delete("pt-find-current");
  } catch {
    // Highlight API optional.
  }
}

const FOLLOW_SNAP_PX = 24;
const JUMP_PILL_PX = 120;

function hasUnmeasuredImage(el: HTMLElement): boolean {
  if (el instanceof HTMLImageElement) {
    return !el.complete || el.naturalHeight === 0;
  }
  const imgs = el.querySelectorAll("img");
  for (const img of Array.from(imgs)) {
    if (!img.complete || img.naturalHeight === 0) return true;
  }
  return false;
}

function isScrollableDescendantHandlingWheel(
  target: EventTarget | null,
  root: HTMLElement,
  deltaX: number,
  deltaY: number,
): boolean {
  let node = target instanceof Element ? target : null;
  while (node && node !== root) {
    if (node instanceof HTMLElement) {
      const style = getComputedStyle(node);
      const canScrollY =
        (style.overflowY === "auto" || style.overflowY === "scroll") &&
        node.scrollHeight > node.clientHeight + 1;
      if (
        canScrollY &&
        Math.abs(deltaY) >= Math.abs(deltaX) &&
        ((deltaY > 0 && node.scrollTop + node.clientHeight < node.scrollHeight - 1) ||
          (deltaY < 0 && node.scrollTop > 1))
      ) {
        return true;
      }
      const canScrollX =
        (style.overflowX === "auto" || style.overflowX === "scroll") &&
        node.scrollWidth > node.clientWidth + 1;
      if (
        canScrollX &&
        Math.abs(deltaX) > Math.abs(deltaY) &&
        ((deltaX > 0 && node.scrollLeft + node.clientWidth < node.scrollWidth - 1) ||
          (deltaX < 0 && node.scrollLeft > 1))
      ) {
        return true;
      }
    }
    node = node.parentElement;
  }
  return false;
}

export function Transcript(p: {
  sessionKey?: string;
  items: TranscriptItem[];
  evidence?: EvidenceEntry[];
  projectPath?: string;
  readAttachment?: ReadAttachmentFn;
  onResolveFileLink?: (req: {
    candidate: string;
    turnIndex?: number;
    promptId?: string;
  }) => Promise<void> | void;
  openArtifactTicket?: OpenArtifactTicketFn;
  onOpenEmbedInSidebar?: (src: string) => void;
  onViewWorkingCopyDiff?: (req: {
    paths: string[];
    workspace: string | null;
  }) => void;
  rewind?: (id: string) => Promise<void>;
  children?: JSX.Element;
}) {
  let el!: HTMLDivElement,
    content!: HTMLDivElement,
    findInputEl: HTMLInputElement | undefined,
    follow = true,
    lastScrollTop = 0,
    lastClientHeight = 0,
    lockedRestoreTop: number | null = null,
    readingAnchor: { node: HTMLElement; offsetTop: number } | null = null,
    adjustingAnchor = false,
    hydratedInitialItems = p.items.length > 0;
  const [lightbox, setLightbox] = createSignal<{
    images: LightboxImage[];
    index: number;
    opener?: HTMLElement | null;
  } | null>(null);
  const openLightbox = (
    images: LightboxImage[],
    index: number,
    opener?: HTMLElement | null,
  ) => {
    if (images.length === 0) return;
    setLightbox({ images, index, opener: opener ?? null });
  };
  const mountedAt = performance.now();
  createEffect(() => {
    const len = p.items.length;
    if (!hydratedInitialItems && len > 0) {
      queueMicrotask(() => {
        hydratedInitialItems = true;
      });
    } else if (!hydratedInitialItems && performance.now() - mountedAt > 250) {
      hydratedInitialItems = true;
    }
  });
  const canAnimateLiveMount = () =>
    hydratedInitialItems || performance.now() - mountedAt > 250;

  const [showJumpPill, setShowJumpPill] = createSignal(false);
  let minimapRaf = 0;
  const [liveExpanded, setLiveExpanded] = createSignal<Record<string, boolean>>(
    {},
  );
  const [terminalExpanded, setTerminalExpanded] = createSignal<
    Record<string, boolean>
  >(p.sessionKey ? { ...(savedTerminalExpanded.get(p.sessionKey) ?? {}) } : {});
  const [activeTurnId, setActiveTurnId] = createSignal("");
  const [searchHighlightTurnId, setSearchHighlightTurnId] = createSignal<string | null>(null);
  let searchHighlightTimer: number | undefined;
  let searchJumpRaf: number | undefined;
  onCleanup(() => {
    if (searchHighlightTimer !== undefined) window.clearTimeout(searchHighlightTimer);
    if (searchJumpRaf !== undefined) window.cancelAnimationFrame(searchJumpRaf);
  });
  const [minimapPreview, setMinimapPreview] = createSignal<{
    text: string;
    top: number;
  } | null>(null);

  const [findOpen, setFindOpen] = createSignal(false);
  const [findQuery, setFindQuery] = createSignal("");
  const [findIdx, setFindIdx] = createSignal(0);
  const [findTotal, setFindTotal] = createSignal(0);
  let findRanges: Range[] = [];
  let lastFindQuery = "";
  let savedBeforeFind: {
    el: HTMLElement | null;
    range: Range | null;
    scrollTop: number;
    follow: boolean;
  } | null = null;

  const [summaryTip, setSummaryTip] = createSignal<{
    text: string;
    x: number;
    top?: string;
    bottom?: string;
  } | null>(null);
  let tipTimer: number | undefined,
    hoveredSummary: HTMLElement | null = null;

  function clearTip() {
    clearTimeout(tipTimer);
    tipTimer = undefined;
    hoveredSummary = null;
    setSummaryTip(null);
  }

  function onSummaryHover(e: PointerEvent) {
    const sum =
      e.target instanceof Element
        ? e.target.closest<HTMLElement>(".tool-summary[data-full-summary]")
        : null;
    if (
      sum &&
      sum === hoveredSummary &&
      (tipTimer !== undefined || summaryTip())
    )
      return;
    clearTip();
    if (!sum) return;
    const full = sum.dataset.fullSummary || "";
    const textSpan = sum.querySelector<HTMLElement>(".summary-text");
    const truncated =
      !!textSpan && textSpan.scrollWidth > textSpan.clientWidth + 1;
    if (!truncated && !full.includes("\n")) return;
    hoveredSummary = sum;
    tipTimer = window.setTimeout(() => {
      tipTimer = undefined;
      if (!sum.isConnected || !sum.matches(":hover")) return;
      const r = sum.getBoundingClientRect();
      const above = r.top > 180;
      setSummaryTip({
        text: full,
        x: Math.max(12, Math.min(r.left, innerWidth - 520)),
        top: above ? undefined : r.bottom + 6 + "px",
        bottom: above ? innerHeight - r.top + 6 + "px" : undefined,
      });
    }, 180);
  }

  function updateJumpPill() {
    if (!el) return;
    const dist = el.scrollHeight - el.scrollTop - el.clientHeight;
    setShowJumpPill(!follow && dist > JUMP_PILL_PX);
  }

  function scheduleMinimapUpdate() {
    if (minimapRaf) return;
    minimapRaf = requestAnimationFrame(() => {
      minimapRaf = 0;
      updateActiveMinimapTurn();
    });
  }

  function updateActiveMinimapTurn() {
    if (!el || !content) return;
    const articles = Array.from(
      content.querySelectorAll<HTMLElement>("article[data-turn]"),
    );
    if (!articles.length) {
      setActiveTurnId("");
      return;
    }
    const isBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 20;
    if (isBottom) {
      setActiveTurnId(articles[articles.length - 1].dataset.turn || "");
      return;
    }
    const anchorY = el.getBoundingClientRect().top + el.clientHeight * 0.32;
    let chosen = articles[0].dataset.turn || "";
    for (const art of articles) {
      const rect = art.getBoundingClientRect();
      if (rect.top <= anchorY) {
        chosen = art.dataset.turn || chosen;
      } else {
        break;
      }
    }
    setActiveTurnId(chosen);
  }

  function captureReadingAnchor() {
    if (!el || !content) {
      readingAnchor = null;
      return;
    }
    const box = el.getBoundingClientRect();
    const candidates = content.querySelectorAll<HTMLElement>(
      ".operator, .duration, .markdown > *, .activity details > summary, .code-block",
    );
    for (const cand of Array.from(candidates)) {
      if (hasUnmeasuredImage(cand)) continue;
      const r = cand.getBoundingClientRect();
      if (r.height > 0 && r.bottom > box.top + 6) {
        readingAnchor = { node: cand, offsetTop: r.top - box.top };
        return;
      }
    }
    readingAnchor = null;
  }

  function restoreReadingAnchor() {
    if (
      follow ||
      !readingAnchor ||
      !el ||
      !content ||
      !readingAnchor.node.isConnected ||
      !content.contains(readingAnchor.node)
    ) {
      return;
    }
    const box = el.getBoundingClientRect();
    const r = readingAnchor.node.getBoundingClientRect();
    if (r.height === 0 && r.width === 0) return;
    const delta = r.top - box.top - readingAnchor.offsetTop;
    if (Math.abs(delta) > 1) {
      adjustingAnchor = true;
      el.scrollTop += delta;
      lastScrollTop = el.scrollTop;
      persistScroll();
      requestAnimationFrame(() => {
        adjustingAnchor = false;
      });
    }
  }

  function persistScroll() {
    if (!p.sessionKey || !el) return;
    savedScrollState.set(p.sessionKey, { top: el.scrollTop, follow });
  }

  function pinToBottom() {
    if (!el) return;
    el.scrollTop = el.scrollHeight;
    lastScrollTop = el.scrollTop;
    setShowJumpPill(false);
    if (!follow) captureReadingAnchor();
    persistScroll();
  }

  function resumeFollow() {
    if (!el) return;
    lockedRestoreTop = null;
    follow = true;
    pinToBottom();
    updateActiveMinimapTurn();
  }

  function jumpToLatest() {
    if (!el) return;
    resumeFollow();
    el.focus({ preventScroll: true });
  }

  const entryIndex = createMemo(() => {
    const keys: string[] = [];
    const map = new Map<string, DisplayEntry>();
    const noticesByTurn = new Map<string, Marker[]>();
    let pendingNotices: Marker[] = [];
    let lastTurnId: string | undefined;
    let turnIndex = 0;

    for (const item of p.items) {
      if (item.kind === "turn") {
        const list = noticesByTurn.get(item.turn_id) ?? [];
        if (pendingNotices.length > 0) {
          list.push(...pendingNotices);
          pendingNotices = [];
        }
        noticesByTurn.set(item.turn_id, list);
        const k = "turn:" + item.turn_id;
        keys.push(k);
        map.set(k, { kind: "turn", turn: item, turnIndex, notices: list });
        turnIndex += 1;
        lastTurnId = item.turn_id;
      } else if (
        item.kind === "lifecycle_marker" &&
        item.marker_type === "system_notice"
      ) {
        const targetId = item.rewind_target_id;
        if (targetId && noticesByTurn.has(targetId)) {
          noticesByTurn.get(targetId)!.push(item);
        } else {
          pendingNotices.push(item);
        }
      } else if (item.kind === "lifecycle_marker") {
        const k = "marker:" + item.id;
        keys.push(k);
        map.set(k, { kind: "marker", marker: item });
      } else {
        const k = "unknown:" + item.diagnostic.id;
        keys.push(k);
        map.set(k, { kind: "unknown", item });
      }
    }

    if (pendingNotices.length > 0) {
      if (lastTurnId && map.has("turn:" + lastTurnId)) {
        const prev = map.get("turn:" + lastTurnId) as Extract<
          DisplayEntry,
          { kind: "turn" }
        >;
        prev.notices.push(...pendingNotices);
      } else {
        keys.unshift("context_only");
        map.set("context_only", {
          kind: "context_only",
          notices: pendingNotices,
        });
      }
    }
    return { keys, map };
  });

  const entryKeys = createMemo(() => entryIndex().keys, undefined, {
    equals: (a, b) => a.length === b.length && a.every((v, i) => v === b[i]),
  });

  createEffect(() => {
    const jump = pendingTranscriptJump();
    if (!jump || !p.sessionKey || jump.sessionKey !== p.sessionKey) return;
    const entries = Array.from(entryIndex().map.values()).filter(
      (entry): entry is Extract<DisplayEntry, { kind: "turn" }> =>
        entry.kind === "turn",
    );
    if (entries.length === 0) return;

    let target =
      (jump.promptId
        ? entries.find(
            (e) =>
              e.turn.prompt_id === jump.promptId ||
              e.turn.turn_id === jump.promptId,
          )
        : undefined) ??
      entries.find((e) => e.turnIndex === jump.turnIndex);

    if (!target && jump.matchedText) {
      const needle = jump.matchedText.toLowerCase();
      target = entries.find((e) => {
        const prompt = e.turn.user_prompt?.text?.toLowerCase() ?? "";
        const answer = e.turn.final_answer_markdown?.toLowerCase() ?? "";
        const prose = e.turn.pre_answer_prose.join("\n").toLowerCase();
        return (
          prompt.includes(needle) ||
          answer.includes(needle) ||
          prose.includes(needle)
        );
      });
    }
    if (!target) {
      target = entries[Math.min(jump.turnIndex, entries.length - 1)];
    }
    if (!target) return;

    const targetTurnId = target.turn.turn_id;
    follow = false;
    updateJumpPill();
    setActiveTurnId(targetTurnId);
    setSearchHighlightTurnId(targetTurnId);
    if (searchHighlightTimer !== undefined) {
      window.clearTimeout(searchHighlightTimer);
    }
    searchHighlightTimer = window.setTimeout(() => {
      setSearchHighlightTurnId((cur) => (cur === targetTurnId ? null : cur));
    }, 3600);

    if (searchJumpRaf !== undefined) {
      window.cancelAnimationFrame(searchJumpRaf);
    }
    searchJumpRaf = window.requestAnimationFrame(() => {
      searchJumpRaf = undefined;
      const node = content?.querySelector<HTMLElement>(
        `article[data-turn="${CSS.escape(targetTurnId)}"]`,
      );
      node?.scrollIntoView({ block: "center" });
    });

    setPendingTranscriptJump((cur) => (cur?.nonce === jump.nonce ? null : cur));
  });

  const turnEditsByTurnId = createMemo(() => {
    const out = new Map<string, TurnEditFile[]>();
    const raw = p.evidence ?? [];
    if (raw.length === 0) return out;

    const turns: Array<{ turn: Turn; turnIndex: number }> = [];
    const byPromptOrTurnId = new Map<string, string>();
    const byIndex = new Map<number, string>();
    for (const entry of entryIndex().map.values()) {
      if (entry.kind !== "turn") continue;
      turns.push({ turn: entry.turn, turnIndex: entry.turnIndex });
      byIndex.set(entry.turnIndex, entry.turn.turn_id);
      byPromptOrTurnId.set(entry.turn.turn_id, entry.turn.turn_id);
      if (entry.turn.prompt_id) {
        byPromptOrTurnId.set(entry.turn.prompt_id, entry.turn.turn_id);
      }
    }
    if (turns.length === 0) return out;

    const grouped = new Map<string, EvidenceEntry[]>();
    for (const ev of raw) {
      if (ev.kind !== "write" && ev.kind !== "edit" && ev.kind !== "delete") {
        continue;
      }
      const promptId = ev.prompt_id?.trim();
      const targetTurnId = promptId
        ? byPromptOrTurnId.get(promptId)
        : byIndex.get(ev.turn_index);
      if (!targetTurnId) continue;
      let bucket = grouped.get(targetTurnId);
      if (!bucket) {
        bucket = [];
        grouped.set(targetTurnId, bucket);
      }
      bucket.push(ev);
    }

    for (const [turnId, list] of grouped.entries()) {
      const files = buildTurnEdits(list, p.projectPath);
      if (files.length > 0) {
        out.set(turnId, files);
      }
    }
    return out;
  });

  const findReveals = createMemo(() => {
    const rawQ = findOpen() ? findQuery().trim() : "";
    const activityTurns = new Set<string>();
    const promptTurns = new Set<string>();
    const openIds = new Set<string>();
    if (!rawQ) return { activityTurns, promptTurns, openIds };
    const re = new RegExp(escapeRegExp(rawQ), "i");

    const has = (val: unknown): boolean => {
      if (typeof val === "string") {
        return re.test(val) || re.test(stripInlineMarkdown(val));
      }
      if (val && typeof val === "object") {
        try {
          return re.test(JSON.stringify(val));
        } catch {
          return false;
        }
      }
      return false;
    };

    for (const entry of entryIndex().map.values()) {
      if (entry.kind === "turn") {
        const t = entry.turn;
        if (has(t.user_prompt?.text)) promptTurns.add(t.turn_id);
        let inAct = t.pre_answer_prose.some(has);
        for (const n of entry.notices) {
          if (has(n.label) || has(n.detail)) {
            inAct = true;
            openIds.add("notice:" + n.id);
          }
        }
        for (const g of t.activity_groups) {
          if (has(g.label) || has(g.metric)) {
            inAct = true;
            openIds.add("group:" + g.group_id);
          }
          for (const item of g.items) {
            if (
              has(item.summary_label) ||
              has(item.tool_name) ||
              has(item.output_text) ||
              has(item.input_json)
            ) {
              inAct = true;
              openIds.add("group:" + g.group_id);
              openIds.add("tool:" + item.tool_use_id);
            }
          }
        }
        if (
          (t.completion.state === "failed" ||
            t.completion.state === "cancelled") &&
          has(t.completion)
        ) {
          inAct = true;
        }
        if (inAct) activityTurns.add(t.turn_id);
      } else if (entry.kind === "context_only") {
        for (const n of entry.notices) {
          if (has(n.label) || has(n.detail)) openIds.add("notice:" + n.id);
        }
      } else if (entry.kind === "marker") {
        if (has(entry.marker.label) || has(entry.marker.detail)) {
          openIds.add("marker:" + entry.marker.id);
        }
      }
    }
    return { activityTurns, promptTurns, openIds };
  });

  function paintFindHighlights(idx: number) {
    const r = findRanges[idx];
    if (!r) return;
    try {
      const hlCtor = (
        window as unknown as { Highlight?: new (...r: Range[]) => unknown }
      ).Highlight;
      const hlMap = (CSS as unknown as { highlights?: Map<string, unknown> })
        .highlights;
      if (hlCtor && hlMap) {
        hlMap.set("pt-find", new hlCtor(...findRanges));
        hlMap.set("pt-find-current", new hlCtor(r));
      }
    } catch {
      // Optional CSS Custom Highlight API.
    }
  }

  function scrollFindRangeIntoView(idx: number) {
    const r = findRanges[idx];
    if (!r || !el) return;
    paintFindHighlights(idx);
    const rect = r.getBoundingClientRect();
    const box = el.getBoundingClientRect();
    if (rect.height === 0 && rect.width === 0) return;
    follow = false;
    lockedRestoreTop = null;
    if (rect.top < box.top + 36 || rect.bottom > box.bottom - 36) {
      el.scrollTop += rect.top - box.top - el.clientHeight * 0.4;
      lastScrollTop = el.scrollTop;
      updateJumpPill();
      captureReadingAnchor();
      persistScroll();
      scheduleMinimapUpdate();
    } else {
      captureReadingAnchor();
    }
  }

  function recomputeFindMatches(scrollToMatch: boolean) {
    clearFindHighlights();
    findRanges = [];
    const rawQ = findOpen() ? findQuery().trim() : "";
    if (!rawQ || !content) {
      lastFindQuery = "";
      setFindTotal(0);
      setFindIdx(0);
      return;
    }
    const queryChanged = rawQ !== lastFindQuery;
    lastFindQuery = rawQ;
    const re = new RegExp(escapeRegExp(rawQ), "gi");
    const walker = document.createTreeWalker(content, NodeFilter.SHOW_TEXT, {
      acceptNode(node) {
        const parent = node.parentElement;
        if (!parent) return NodeFilter.FILTER_REJECT;
        if (
          parent.closest(
            "[data-ui-control], [data-find-bar], script, style",
          )
        ) {
          return NodeFilter.FILTER_REJECT;
        }
        return NodeFilter.FILTER_ACCEPT;
      },
    });
    const BLOCK_SELECTOR =
      "p, li, pre, td, th, h1, h2, h3, h4, h5, h6, blockquote, .operator, .summary-text, .duration, summary, article";
    const blocks: Array<{ block: Element; nodes: Text[] }> = [];
    while (walker.nextNode()) {
      const textNode = walker.currentNode as Text;
      if (!textNode.data.length) continue;
      const block = textNode.parentElement?.closest(BLOCK_SELECTOR) ?? content;
      const prev = blocks[blocks.length - 1];
      if (prev && prev.block === block) {
        prev.nodes.push(textNode);
      } else {
        blocks.push({ block, nodes: [textNode] });
      }
    }
    for (const group of blocks) {
      const segs: Array<{ node: Text; start: number; end: number }> = [];
      let acc = "";
      for (const n of group.nodes) {
        const start = acc.length;
        acc += n.data;
        segs.push({ node: n, start, end: acc.length });
      }
      re.lastIndex = 0;
      let m: RegExpExecArray | null;
      while ((m = re.exec(acc)) !== null) {
        if (!m[0].length) {
          re.lastIndex += 1;
          continue;
        }
        const mStart = m.index;
        const mEnd = mStart + m[0].length;
        const sSeg = segs.find((s) => mStart >= s.start && mStart < s.end);
        const eSeg = segs.find((s) => mEnd > s.start && mEnd <= s.end);
        if (sSeg && eSeg) {
          const range = document.createRange();
          range.setStart(sSeg.node, mStart - sSeg.start);
          range.setEnd(eSeg.node, mEnd - eSeg.start);
          findRanges.push(range);
        }
      }
    }
    setFindTotal(findRanges.length);
    if (!findRanges.length) {
      setFindIdx(0);
      return;
    }
    const nextIdx = queryChanged
      ? 0
      : Math.min(findIdx(), findRanges.length - 1);
    setFindIdx(nextIdx);
    if (queryChanged || scrollToMatch) {
      scrollFindRangeIntoView(nextIdx);
    } else {
      paintFindHighlights(nextIdx);
    }
  }

  createEffect(() => {
    if (!findOpen()) {
      lastFindQuery = "";
      clearFindHighlights();
      return;
    }
    const q = findQuery();
    p.items.length;
    for (const item of p.items) {
      if (item.kind === "turn") {
        void item.final_answer_markdown;
        void item.activity_groups.length;
      }
    }
    findReveals();
    void q;
    queueMicrotask(() => recomputeFindMatches(false));
  });

  function stepFind(delta: 1 | -1) {
    if (!findRanges.length) return;
    const next =
      (findIdx() + delta + findRanges.length) % findRanges.length;
    setFindIdx(next);
    scrollFindRangeIntoView(next);
  }

  function openFindBar() {
    if (!findOpen()) {
      const active =
        document.activeElement instanceof HTMLElement
          ? document.activeElement
          : null;
      const sel = getSelection();
      const range =
        active &&
        sel?.rangeCount &&
        active.contains(sel.anchorNode) &&
        active.contains(sel.focusNode)
          ? sel.getRangeAt(0).cloneRange()
          : null;
      savedBeforeFind = {
        el: active,
        range,
        scrollTop: el?.scrollTop ?? 0,
        follow,
      };
      setFindOpen(true);
    }
    queueMicrotask(() => {
      findInputEl?.focus();
      findInputEl?.select();
    });
  }

  function closeFindBar() {
    const saved = savedBeforeFind;
    savedBeforeFind = null;
    clearFindHighlights();
    setFindOpen(false);
    queueMicrotask(() => {
      if (saved && el) {
        follow = saved.follow;
        el.scrollTop = saved.follow ? el.scrollHeight : saved.scrollTop;
        lastScrollTop = el.scrollTop;
        updateJumpPill();
        if (!follow) captureReadingAnchor();
        persistScroll();
        scheduleMinimapUpdate();
      }
      if (saved?.el?.isConnected) {
        saved.el.focus();
        if (saved.range && saved.el.contains(saved.range.startContainer)) {
          const sel = getSelection();
          sel?.removeAllRanges();
          sel?.addRange(saved.range);
        }
      }
    });
  }

  onCleanup(() => {
    clearTimeout(tipTimer);
    if (minimapRaf) {
      cancelAnimationFrame(minimapRaf);
      minimapRaf = 0;
    }
    clearFindHighlights();
    persistScroll();
  });

  onMount(() => {
    const prev = p.sessionKey ? savedScrollState.get(p.sessionKey) : undefined;
    if (prev && !prev.follow) {
      follow = false;
      lockedRestoreTop = prev.top;
      el.scrollTop = prev.top;
      lastScrollTop = el.scrollTop;
      updateJumpPill();
    } else {
      follow = true;
      lockedRestoreTop = null;
      el.scrollTop = el.scrollHeight;
      lastScrollTop = el.scrollTop;
      setShowJumpPill(false);
    }
    lastClientHeight = el.clientHeight;
    updateActiveMinimapTurn();
    if (!follow) captureReadingAnchor();

    const observer = new ResizeObserver(() => {
      lastClientHeight = el.clientHeight;
      if (lockedRestoreTop !== null) {
        el.scrollTop = lockedRestoreTop;
        lastScrollTop = el.scrollTop;
        updateJumpPill();
        captureReadingAnchor();
        scheduleMinimapUpdate();
        return;
      }
      if (follow) {
        pinToBottom();
      } else {
        restoreReadingAnchor();
        updateJumpPill();
      }
      scheduleMinimapUpdate();
    });
    observer.observe(content);
    observer.observe(el);
    const onImgLoad = () => {
      if (!follow) restoreReadingAnchor();
      else pinToBottom();
    };
    el.addEventListener("load", onImgLoad, true);
    const onDetailsToggle = () => {
      if (follow) {
        pinToBottom();
        scheduleMinimapUpdate();
      } else {
        restoreReadingAnchor();
      }
    };
    content.addEventListener("toggle", onDetailsToggle, true);
    const onResumeFollow = (ev: Event) => {
      const detail = (ev as CustomEvent<{ session_key?: string }>).detail;
      if (detail?.session_key && detail.session_key !== p.sessionKey) return;
      resumeFollow();
    };
    window.addEventListener("pt-resume-follow", onResumeFollow);
    const onPrepareHistoryPrepend = (ev: Event) => {
      const detail = (ev as CustomEvent<{ session_key?: string }>).detail;
      if (detail?.session_key && detail.session_key !== p.sessionKey) return;
      lockedRestoreTop = null;
      follow = false;
      captureReadingAnchor();
      persistScroll();
    };
    window.addEventListener("pt-prepare-history-prepend", onPrepareHistoryPrepend);

    const onWindowKey = (e: KeyboardEvent) => {
      if (e.isComposing || e.defaultPrevented || hasOpenModal()) return;
      if (
        (e.metaKey || e.ctrlKey) &&
        !e.shiftKey &&
        !e.altKey &&
        e.code === "KeyF"
      ) {
        const myPane = el.closest("[data-pane]");
        if (!myPane || myPane.hasAttribute("hidden")) return;
        if (myPane.getAttribute("data-pane") !== "chat") return;
        const active = document.activeElement;
        if (active instanceof HTMLIFrameElement) return;
        if (active instanceof Element) {
          const activePane = active.closest("[data-pane]");
          if (activePane && activePane !== myPane) return;
          if (
            active.closest(
              ".modal, .foot-pop, textarea, input:not([data-find-input])",
            )
          ) {
            return;
          }
        }
        e.preventDefault();
        e.stopPropagation();
        openFindBar();
        return;
      }
      if (e.key === "Escape" && findOpen()) {
        const myPane = el.closest("[data-pane]");
        if (!myPane || myPane.hasAttribute("hidden")) return;
        const isOutsidePane = (node: EventTarget | null) => {
          if (!(node instanceof Element)) return false;
          if (node.closest(".cm-editor")) return true;
          const pane = node.closest("[data-pane]");
          return !!pane && pane !== myPane;
        };
        if (isOutsidePane(document.activeElement) || isOutsidePane(e.target)) {
          return;
        }
        e.preventDefault();
        e.stopPropagation();
        closeFindBar();
      }
    };
    window.addEventListener("keydown", onWindowKey, true);
    onCleanup(() => {
      observer.disconnect();
      el.removeEventListener("load", onImgLoad, true);
      content.removeEventListener("toggle", onDetailsToggle, true);
      window.removeEventListener("pt-resume-follow", onResumeFollow);
      window.removeEventListener("pt-prepare-history-prepend", onPrepareHistoryPrepend);
      window.removeEventListener("keydown", onWindowKey, true);
    });
  });

  const prompts = createMemo(() =>
    p.items.filter((t): t is Turn => t.kind === "turn" && !!t.user_prompt),
  );

  return (
    <div class="thread-wrap fill">
      <Show when={findOpen()}>
        <div
          class="find-bar row"
          role="search"
          aria-label="Find in conversation"
          data-find-bar
          data-ui-control
        >
          <input
            ref={findInputEl}
            type="text"
            data-find-input
            aria-label="Find in conversation"
            placeholder="Find in conversation…"
            value={findQuery()}
            onInput={(e) => setFindQuery(e.currentTarget.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                e.preventDefault();
                stepFind(e.shiftKey ? -1 : 1);
              } else if (e.key === "Escape") {
                e.preventDefault();
                e.stopPropagation();
                closeFindBar();
              }
            }}
          />
          <small class="muted find-count" data-find-count>
            {findQuery().trim()
              ? `${findTotal() ? findIdx() + 1 : 0} / ${findTotal()}`
              : ""}
          </small>
          <button
            type="button"
            title="Previous match"
            aria-label="Previous match"
            data-find-prev
            disabled={!findTotal()}
            onClick={() => stepFind(-1)}
          >
            <ChevronUp />
          </button>
          <button
            type="button"
            title="Next match"
            aria-label="Next match"
            data-find-next
            disabled={!findTotal()}
            onClick={() => stepFind(1)}
          >
            <ChevronDown />
          </button>
          <button
            type="button"
            title="Close find"
            aria-label="Close find"
            data-find-close
            onClick={closeFindBar}
          >
            <X />
          </button>
        </div>
      </Show>
      <div
        class="thread scroll"
        ref={el}
        tabIndex={-1}
        onWheel={(e) => {
          if (
            isScrollableDescendantHandlingWheel(
              e.target,
              el,
              e.deltaX,
              e.deltaY,
            )
          ) {
            return;
          }
          lockedRestoreTop = null;
        }}
        onPointerDown={() => {
          lockedRestoreTop = null;
        }}
        onScroll={() => {
          const prevScrollTop = lastScrollTop;
          if (Math.abs(el.scrollTop - prevScrollTop) < 0.5) return;
          if (follow && el.clientHeight < lastClientHeight - 1) return;
          if (Math.abs(el.scrollTop - prevScrollTop) > 2 && summaryTip())
            clearTip();
          lastScrollTop = el.scrollTop;
          if (lockedRestoreTop !== null) {
            if (Math.abs(el.scrollTop - lockedRestoreTop) > 4) {
              lockedRestoreTop = null;
            }
          }
          const distFromBottom =
            el.scrollHeight - el.scrollTop - el.clientHeight;
          const scrolledDown = el.scrollTop > prevScrollTop;
          if (!adjustingAnchor) {
            if (distFromBottom <= FOLLOW_SNAP_PX) {
              if (follow || scrolledDown) {
                follow = true;
              }
            } else {
              follow = false;
            }
          }
          setShowJumpPill(!follow && distFromBottom > JUMP_PILL_PX);
          if (!adjustingAnchor && !follow) captureReadingAnchor();
          persistScroll();
          scheduleMinimapUpdate();
        }}
      >
        <div
          class="prose"
          ref={content}
          onPointerOver={onSummaryHover}
          onPointerMove={onSummaryHover}
          onPointerLeave={clearTip}
          onClick={() => {
            clearTip();
          }}
        >
          {p.children}
          <For each={entryKeys()}>
            {(key) => {
              const entry = () => entryIndex().map.get(key);
              return (
                <Show when={entry()}>
                  {(e) =>
                    e().kind === "turn" ? (
                      <TurnView
                        sessionKey={p.sessionKey}
                        readAttachment={p.readAttachment}
                        onOpenLightbox={openLightbox}
                        t={() =>
                          (
                            e() as Extract<DisplayEntry, { kind: "turn" }>
                          ).turn
                        }
                        notices={() =>
                          (
                            e() as Extract<DisplayEntry, { kind: "turn" }>
                          ).notices
                        }
                        editedFiles={() =>
                          turnEditsByTurnId().get(
                            (
                              e() as Extract<DisplayEntry, { kind: "turn" }>
                            ).turn.turn_id,
                          ) ?? []
                        }
                        expanded={() => {
                          const turn = (
                            e() as Extract<DisplayEntry, { kind: "turn" }>
                          ).turn;
                          return turn.completion.state === "in_progress"
                            ? !!liveExpanded()[turn.turn_id]
                            : !!terminalExpanded()[turn.turn_id];
                        }}
                        setExpanded={(v) => {
                          const wasAtBottom =
                            follow ||
                            (!!el &&
                              el.scrollHeight - el.scrollTop - el.clientHeight <=
                                FOLLOW_SNAP_PX);
                          const turn = (
                            e() as Extract<DisplayEntry, { kind: "turn" }>
                          ).turn;
                          if (turn.completion.state === "in_progress") {
                            setLiveExpanded((prev) => ({
                              ...prev,
                              [turn.turn_id]: v,
                            }));
                          } else {
                            setTerminalExpanded((prev) => {
                              const next = { ...prev, [turn.turn_id]: v };
                              if (p.sessionKey)
                                savedTerminalExpanded.set(p.sessionKey, next);
                              return next;
                            });
                          }
                          if (el && wasAtBottom) {
                            follow = true;
                            pinToBottom();
                            scheduleMinimapUpdate();
                          }
                        }}
                        findRevealActivity={() =>
                          findReveals().activityTurns.has(
                            (
                              e() as Extract<DisplayEntry, { kind: "turn" }>
                            ).turn.turn_id,
                          )
                        }
                        findRevealPrompt={() =>
                          findReveals().promptTurns.has(
                            (
                              e() as Extract<DisplayEntry, { kind: "turn" }>
                            ).turn.turn_id,
                          )
                        }
                        findOpenIds={() => findReveals().openIds}
                        searchHighlighted={() =>
                          searchHighlightTurnId() ===
                          (
                            e() as Extract<DisplayEntry, { kind: "turn" }>
                          ).turn.turn_id
                        }
                        animateLiveMounts={canAnimateLiveMount}
                        onOpenFileLink={
                          p.onResolveFileLink
                            ? (candidate) => {
                                const cur = e() as Extract<
                                  DisplayEntry,
                                  { kind: "turn" }
                                >;
                                void p.onResolveFileLink?.({
                                  candidate,
                                  turnIndex: cur.turnIndex,
                                  promptId:
                                    cur.turn.prompt_id ?? cur.turn.turn_id,
                                });
                              }
                            : undefined
                        }
                        onViewWorkingCopyDiff={p.onViewWorkingCopyDiff}
                        openArtifactTicket={p.openArtifactTicket}
                        onOpenEmbedInSidebar={p.onOpenEmbedInSidebar}
                        rewind={p.rewind}
                      />
                    ) : e().kind === "context_only" ? (
                      <ContextGroup
                        notices={() =>
                          (
                            e() as Extract<
                              DisplayEntry,
                              { kind: "context_only" }
                            >
                          ).notices
                        }
                        findOpenIds={() => findReveals().openIds}
                      />
                    ) : e().kind === "marker" ? (
                      <MarkerEntry
                        marker={() =>
                          (
                            e() as Extract<DisplayEntry, { kind: "marker" }>
                          ).marker
                        }
                        findOpen={() =>
                          findReveals().openIds.has(
                            "marker:" +
                              (
                                e() as Extract<
                                  DisplayEntry,
                                  { kind: "marker" }
                                >
                              ).marker.id,
                          )
                        }
                      />
                    ) : (
                      <details class="error">
                        <summary>Unhandled wire message / field</summary>
                        <Json
                          value={
                            (
                              e() as Extract<DisplayEntry, { kind: "unknown" }>
                            ).item
                          }
                        />
                      </details>
                    )
                  }
                </Show>
              );
            }}
          </For>
        </div>
      </div>
      <Show when={showJumpPill()}>
        <button
          type="button"
          class="jump-latest"
          data-jump-latest
          data-ui-control
          title="Jump to latest"
          aria-label="Jump to latest"
          onClick={jumpToLatest}
        >
          <ArrowDown />
        </button>
      </Show>
      <Show when={summaryTip()}>
        {(tip) => (
          <pre
            class="summary-tooltip"
            data-summary-tooltip
            style={{
              left: tip().x + "px",
              top: tip().top,
              bottom: tip().bottom,
            }}
          >
            {tip().text}
          </pre>
        )}
      </Show>
      <Show when={prompts().length > 1}>
        <div class="minimap" data-ui-control>
          <For each={prompts()}>
            {(t) => {
              const showPreview = (btn: HTMLElement) => {
                const r = btn.getBoundingClientRect();
                const wrapRect = btn.parentElement?.getBoundingClientRect();
                setMinimapPreview({
                  text: singleLine(t.user_prompt?.text || "").slice(0, 120),
                  top: r.top - (wrapRect?.top ?? 0) + r.height / 2,
                });
              };
              return (
                <button
                  type="button"
                  classList={{ current: activeTurnId() === t.turn_id }}
                  aria-current={
                    activeTurnId() === t.turn_id ? "true" : undefined
                  }
                  aria-label={"Jump to " + t.user_prompt?.text}
                  onMouseEnter={(ev) => showPreview(ev.currentTarget)}
                  onMouseLeave={() => setMinimapPreview(null)}
                  onFocus={(ev) => showPreview(ev.currentTarget)}
                  onBlur={() => setMinimapPreview(null)}
                  onClick={() => {
                    lockedRestoreTop = null;
                    const target = content.querySelector(
                      '[data-turn="' + CSS.escape(t.turn_id) + '"]',
                    );
                    if (target) {
                      target.scrollIntoView({ block: "start" });
                      const dist =
                        el.scrollHeight - el.scrollTop - el.clientHeight;
                      follow = dist <= FOLLOW_SNAP_PX;
                      setShowJumpPill(!follow && dist > JUMP_PILL_PX);
                      lastScrollTop = el.scrollTop;
                      if (!follow) captureReadingAnchor();
                      persistScroll();
                    }
                    setActiveTurnId(t.turn_id);
                  }}
                />
              );
            }}
          </For>
          <Show when={minimapPreview()}>
            {(mp) => (
              <div
                class="minimap-preview truncate"
                data-minimap-preview
                style={{ top: mp().top + "px" }}
              >
                {mp().text}
              </div>
            )}
          </Show>
        </div>
      </Show>
      <Show when={lightbox()}>
        {(lb) => (
          <ImageLightbox
            images={lb().images}
            index={lb().index}
            opener={lb().opener}
            onIndexChange={(index) =>
              setLightbox((prev) => (prev ? { ...prev, index } : null))
            }
            onClose={() => setLightbox(null)}
          />
        )}
      </Show>
    </div>
  );
}

function MarkerEntry(p: { marker: () => Marker; findOpen: () => boolean }) {
  let detailsEl: HTMLDetailsElement | undefined;
  useTemporaryDetailsOpen(() => detailsEl, p.findOpen);
  return (
    <details ref={detailsEl}>
      <summary>{p.marker().label}</summary>
      <NoticeDetail detail={p.marker().detail} label={p.marker().label} />
    </details>
  );
}
