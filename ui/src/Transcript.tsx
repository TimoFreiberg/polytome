import { SandboxFrame } from "./SandboxFrame";
import {
  For,
  Show,
  createSignal,
  createMemo,
  createEffect,
  onCleanup,
  onMount,
  type JSX,
} from "solid-js";
import { Portal, render } from "solid-js/web";
import {
  ArrowDown,
  Bot,
  Check,
  ChevronDown,
  ChevronRight,
  ChevronUp,
  Copy,
  Cpu,
  FileText,
  Layers,
  LoaderCircle,
  Maximize2,
  RotateCcw,
  Sparkles,
  Tag,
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
import { cycleTab } from "./cycleTab";
import { Modal, hasOpenModal } from "./Modal";
import { isImeEvent, registerCommandHandlers } from "./keys";
import { registerInteractionScope } from "./interactionScope";
import { registerPaneHandle } from "./paneRouter";
import {
  ImageLightbox,
  normalizeSafeImageMime,
  type LightboxImage,
} from "./ImageLightbox";
import { openExternalUrl } from "./transport";
import { formatError } from "./formatError";
import {
  classifyPolytokenRefType,
  formatPromptPlainText,
  parsePolytokenRefs,
  splitRefFilePath,
  type PromptRefSegment,
} from "./polytokenRefs";
import {
  FILE_LINK_CHECK_ICON_SVG,
  FILE_LINK_COPY_ICON_SVG,
  fileUriPath,
  linkifyTranscriptElement,
} from "./links";
import { decorateFencedCodeBlocks, highlightCodeElement } from "./codeHighlight";
import { mountMermaidBlock } from "./mermaidBlock";
import { copyTextWithNotice, formatRelativeTime, writeClipboard } from "./model";
import {
  canToggleTurnActivity,
  computeTurnActivityToggle,
  createJumpHistoryProgressTracker,
  fmtElapsed,
  formatCompletedTurnSummary,
  formatStepCountLabel,
  formatUnknownWireSummary,
  formatUnknownWireValue,
  isTurnActivityExpanded,
  isTurnActivityVisible,
  resolveTranscriptJumpTarget,
  stripInlineMarkdown,
  transcriptJumpSection,
  summarizeActivityGroups,
  type JumpHistoryPageSnapshot,
  type JumpableTurnEntry,
  type TranscriptJumpTarget,
  type TurnActivityToggleResult,
  type TurnActivityVisibilityInput,
} from "./transcriptActivity";
import {
  buildTurnEdits,
  chooseDiffWorkspace,
  type TurnDiffScope,
  type TurnEditFile,
  type TurnEditKind,
} from "./turnDiff";
export {
  writeClipboard,
  buildTurnEdits,
  chooseDiffWorkspace,
  type TurnEditFile,
  type TurnEditKind,
};

const isMacPlatform =
  typeof navigator !== "undefined" &&
  /Mac|iPhone|iPad|iPod/i.test(navigator.platform || navigator.userAgent);

const [relClock, setRelClock] = createSignal(Date.now());
if (typeof window !== "undefined") {
  window.setInterval(() => setRelClock(Date.now()), 30_000);
}

const savedScrollState = new Map<
  string,
  { top: number; follow: boolean }
>();

export {
  createJumpHistoryProgressTracker,
  resolveTranscriptJumpTarget,
  type JumpHistoryPageSnapshot,
  type JumpableTurnEntry,
  type TranscriptJumpTarget,
};

const [pendingTranscriptJump, setPendingTranscriptJump] =
  createSignal<TranscriptJumpTarget | null>(null);

export function requestTranscriptJump(target: Omit<TranscriptJumpTarget, "nonce">) {
  setPendingTranscriptJump({ ...target, nonce: Date.now() + Math.random() });
}

function escapeRegExp(raw: string): string {
  return raw.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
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
      classList={{ copied: copied() }}
      data-ui-control
      data-copy-kind={p.kind}
      title={copied() ? "Copied" : p.label}
      aria-label={p.label}
      onClick={async () => {
        const ok = await copyTextWithNotice(p.getText());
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

const SAFE_DATA_IMAGE_RE = /^data:image\/(?:png|jpe?g|gif|webp);base64,[A-Za-z0-9+/=]+$/i;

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
    "img",
    "del",
    "sup",
    "sub",
    "details",
    "summary",
    "input",
  ],
  ALLOWED_ATTR: [
    "href",
    "title",
    "start",
    "class",
    "src",
    "alt",
    "width",
    "height",
    "type",
    "checked",
    "disabled",
    "align",
  ],
  ALLOW_DATA_ATTR: false,
  ALLOWED_URI_REGEXP:
    /^(?:https?:\/\/[^\s]+|file:\/\/[^\s]+|data:image\/(?:png|jpe?g|gif|webp);base64,[A-Za-z0-9+/=]+|(?!(?:javascript|vbscript|data|file|blob|about)\s*:)(?:[^:\s]+(?::\d+(?::\d+)?)?(?:#[^\s]*)?|#[^\s]*))$/i,
};

const TAIL_HIGHLIGHT_MIN_INTERVAL_MS = 120;
export type OpenArtifactTicketFn = (
  path: string,
) => Promise<ArtifactSandboxTicket>;

type MarkdownBlock =
  | { kind: "html"; html: string }
  | { kind: "embed"; src: string; title?: string };

const EMBED_SCAN_RE =
  /<!--[\s\S]*?-->|<pre\b[^>]*>[\s\S]*?<\/pre>|<code\b[^>]*>[\s\S]*?<\/code>|<agent-embed\b((?:[^>"']|"[^"]*"|'[^']*')*?)(?:\/>|>(?:(?:(?!<agent-embed\b)[\s\S])*?<\/agent-embed>)?)/gi;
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
  if (/^file:/i.test(trimmed)) {
    return fileUriPath(trimmed)
      ? null
      : "Only local workspace or scratch artifact paths are supported";
  }
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(trimmed)) {
    return "Only local workspace or scratch artifact paths are supported";
  }
  return null;
}

function sanitizeMarkdownHtml(rawHtml: string): string {
  const frag = DOMPurify.sanitize(rawHtml, {
    ...MARKDOWN_SANITIZE_CONFIG,
    RETURN_DOM_FRAGMENT: true,
  }) as unknown as DocumentFragment;

  // Strip any non-language classes so DOMPurify class allowance stays tightly scoped.
  for (const elWithClass of Array.from(frag.querySelectorAll("[class]"))) {
    if (elWithClass.tagName === "CODE") {
      const langMatch = elWithClass.className.match(/\blanguage-([a-zA-Z0-9_+-]+)/);
      elWithClass.className = langMatch ? `language-${langMatch[1]}` : "";
      if (!elWithClass.className) elWithClass.removeAttribute("class");
    } else {
      elWithClass.removeAttribute("class");
    }
  }

  // Translate GFM table column alignment to classes only on <th>/<td>.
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

  // Lock down <input> strictly to disabled GFM task-list checkboxes.
  for (const input of Array.from(frag.querySelectorAll("input"))) {
    if (input.getAttribute("type")?.toLowerCase() !== "checkbox") {
      input.remove();
      continue;
    }
    input.disabled = true;
    input.setAttribute("disabled", "");
    input.setAttribute("aria-disabled", "true");
    input.classList.add("md-task-checkbox");
    const li = input.closest("li");
    if (li) {
      li.classList.add("md-task-item");
      li.parentElement?.classList.add("md-task-list");
    }
  }

  // Filter <img> elements before live DOM insertion so remote http(s) images never fetch.
  for (const img of Array.from(frag.querySelectorAll("img"))) {
    const rawSrc = (img.getAttribute("src") ?? "").trim();
    if (!rawSrc || /^https?:\/\//i.test(rawSrc) || rawSrc.startsWith("//")) {
      const badge = document.createElement("span");
      badge.className = "md-img-blocked muted";
      badge.setAttribute("data-md-image-blocked", "true");
      const alt = img.getAttribute("alt")?.trim();
      badge.textContent = alt
        ? `[External image blocked: ${alt}]`
        : "[External image blocked]";
      img.replaceWith(badge);
      continue;
    }
    if (SAFE_DATA_IMAGE_RE.test(rawSrc)) {
      img.className = "md-img md-img-loading";
      img.setAttribute("data-md-image-state", "loading");
      continue;
    }
    // Local file path or file:// URI — strip src until resolved via HostFs RPC.
    img.removeAttribute("src");
    img.className = "md-img md-img-loading";
    img.setAttribute("data-md-local-image", rawSrc);
    img.setAttribute("data-md-image-state", "loading");
  }

  const tmp = document.createElement("div");
  tmp.append(frag);
  return tmp.innerHTML;
}

function lexMarkdownBlocks(
  text: string,
  streaming = false,
  allowEmbeds = false,
): MarkdownBlock[] {
  if (allowEmbeds && streaming)
    text = text.replace(
      /<agent-embed\b(?:[^>"']|"[^"]*"|'[^']*')*(?:"[^"]*|'[^']*)?$/i,
      "",
    );
  if (!text) return [];
  const tokens = marked.lexer(text);
  const links = tokens.links;
  const out: MarkdownBlock[] = [];
  for (const tok of tokens) {
    if (tok.type === "space" || tok.type === "def") continue;
    const single = Object.assign([tok], { links }) as typeof tokens;
    const rawHtml = marked.parser(single);
    if (!rawHtml) continue;
    if (!allowEmbeds || !/<agent-embed\b/i.test(rawHtml)) {
      const clean = sanitizeMarkdownHtml(rawHtml);
      if (clean.trim()) out.push({ kind: "html", html: clean });
      continue;
    }
    EMBED_SCAN_RE.lastIndex = 0;
    let lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = EMBED_SCAN_RE.exec(rawHtml)) !== null) {
      if (match[1] === undefined) continue;
      if (match.index > lastIndex) {
        const before = sanitizeMarkdownHtml(rawHtml.slice(lastIndex, match.index));
        if (before.trim()) out.push({ kind: "html", html: before });
      }
      const parsed = parseEmbedAttributes(match[1]);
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
  sessionKey?: string;
  onOpenFileLink?: (candidate: string) => void;
  src: string;
  title?: string;
  openArtifactTicket?: OpenArtifactTicketFn;
  revokeArtifactTicket?: (sandboxUrl: string) => void;
  onOpenInSidebar?: (src: string) => void;
}) {
  const displayLabel = () => {
    if (p.title) return p.title;
    const trimmed = p.src.trim();
    if (!trimmed) return "Embedded widget";
    const normalized = fileUriPath(trimmed) ?? trimmed;
    return normalized.split("/").at(-1) || normalized;
  };

  async function openTicket() {
    const error = validateEmbedSrc(p.src);
    if (error) throw Error(error);
    if (!p.openArtifactTicket) throw Error("Artifact embeds are unavailable in this view");
    return p.openArtifactTicket(p.src.trim());
  }

  return (
    <div
      class="agent-embed"
      data-agent-embed
      data-embed-src={p.src}
      data-ui-control="true"
    >
      <Show when={p.src.trim() && p.onOpenInSidebar}>
        <button
          type="button"
          class="agent-embed-expand"
          data-embed-open-sidebar
          title={`Open ${displayLabel()} in pane`}
          aria-label={`Open ${displayLabel()} in pane`}
          onClick={(ev) => {
            ev.preventDefault();
            ev.stopPropagation();
            p.onOpenInSidebar?.(fileUriPath(p.src.trim()) ?? p.src.trim());
          }}
        >
          <Maximize2 aria-hidden="true" />
        </button>
      </Show>
      <div class="agent-embed-body">
        <SandboxFrame
          inline
          path={p.src}
          title={displayLabel()}
          sessionKey={p.sessionKey ?? ""}
          openTicket={openTicket}
          revokeTicket={p.revokeArtifactTicket}
          onOpenFile={p.onOpenFileLink}
        />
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

const TABLE_COPY_SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" class="lucide"><rect width="14" height="14" x="8" y="8" rx="2" ry="2"/><path d="M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2"/></svg>';
const TABLE_CHECK_SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" class="lucide"><path d="M20 6 9 17l-5-5"/></svg>';
const TABLE_EXPAND_SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" class="lucide"><polyline points="15 3 21 3 21 9"/><polyline points="9 21 3 21 3 15"/><line x1="21" x2="14" y1="3" y2="10"/><line x1="3" x2="10" y1="21" y2="14"/></svg>';

export interface ExpandedTablePayload {
  readonly table: HTMLTableElement;
  readonly markdown: string;
  readonly opener?: HTMLElement | null;
  readonly onOpenFileLink?: (candidate: string) => void;
}

export function serializeTableToMarkdown(table: HTMLTableElement): string {
  const escapeCell = (cell: Element): string =>
    (cell.textContent ?? "")
      .replace(/\r?\n/g, " ")
      .replace(/\s+/g, " ")
      .trim()
      .replace(/\|/g, "\\|");

  const extractRow = (tr: HTMLTableRowElement): string[] =>
    Array.from(tr.children)
      .filter((el) => el.tagName === "TH" || el.tagName === "TD")
      .map(escapeCell);

  const theadRows = Array.from(table.tHead?.rows ?? []);
  const tbodyRows = Array.from(table.tBodies).flatMap((tb) =>
    Array.from(tb.rows),
  );
  const directRows =
    theadRows.length === 0 && tbodyRows.length === 0
      ? Array.from(table.rows)
      : [];

  let headerRowEl: HTMLTableRowElement | undefined;
  let bodyRowEls: HTMLTableRowElement[];

  if (theadRows.length > 0) {
    headerRowEl = theadRows[0];
    bodyRowEls = [...theadRows.slice(1), ...tbodyRows];
  } else {
    const all = tbodyRows.length > 0 ? tbodyRows : directRows;
    if (all.length === 0) return "";
    headerRowEl = all[0];
    bodyRowEls = all.slice(1);
  }

  const headerCells = extractRow(headerRowEl);
  const bodyRows = bodyRowEls.map(extractRow);
  const colCount = Math.max(
    headerCells.length,
    ...bodyRows.map((r) => r.length),
  );
  if (colCount === 0) return "";

  const pad = (cells: string[]): string[] => {
    const out = cells.slice(0, colCount);
    while (out.length < colCount) out.push("");
    return out;
  };

  const headerDomCells = Array.from(headerRowEl.children).filter(
    (el) => el.tagName === "TH" || el.tagName === "TD",
  );
  const alignments = Array.from({ length: colCount }, (_, i) => {
    const cell = headerDomCells[i] as HTMLElement | undefined;
    const classAlign = cell?.classList.contains("md-align-center")
      ? "center"
      : cell?.classList.contains("md-align-right")
        ? "right"
        : cell?.classList.contains("md-align-left")
          ? "left"
          : "";
    const align = (
      classAlign ||
      cell?.style?.textAlign ||
      cell?.getAttribute("align") ||
      ""
    )
      .trim()
      .toLowerCase();
    if (align === "center") return ":---:";
    if (align === "right") return "---:";
    if (align === "left") return ":---";
    return "---";
  });

  const formatRow = (cells: string[]) => `| ${pad(cells).join(" | ")} |`;
  const lines = [
    formatRow(headerCells),
    `| ${alignments.join(" | ")} |`,
    ...bodyRows.map(formatRow),
  ];
  return lines.join("\n");
}

function decorateMarkdownTables(
  container: ParentNode,
  opts?: {
    onExpandTable?: (payload: ExpandedTablePayload) => void;
  },
) {
  for (const table of Array.from(container.querySelectorAll("table"))) {
    if (table.closest(".table-block")) continue;

    const wrap = document.createElement("div");
    wrap.className = "table-block";
    wrap.setAttribute("data-table-block", "true");

    const actions = document.createElement("div");
    actions.className = "table-actions";
    actions.setAttribute("data-ui-control", "true");
    actions.setAttribute("data-table-actions", "true");

    const copyBtn = document.createElement("button");
    copyBtn.type = "button";
    copyBtn.className = "msg-action table-action-btn table-copy-btn";
    copyBtn.setAttribute("data-ui-control", "true");
    copyBtn.setAttribute("data-copy-table", "true");
    copyBtn.setAttribute("aria-label", "Copy table");
    copyBtn.title = "Copy table";
    copyBtn.innerHTML = TABLE_COPY_SVG;
    let timer: number | undefined;
    copyBtn.addEventListener("click", async (ev) => {
      ev.preventDefault();
      ev.stopPropagation();
      const md = serializeTableToMarkdown(table);
      const ok = await copyTextWithNotice(md);
      if (!ok) return;
      clearTimeout(timer);
      copyBtn.classList.add("copied");
      copyBtn.innerHTML = TABLE_CHECK_SVG;
      copyBtn.title = "Copied";
      timer = window.setTimeout(() => {
        copyBtn.classList.remove("copied");
        copyBtn.innerHTML = TABLE_COPY_SVG;
        copyBtn.title = "Copy table";
      }, 1400);
    });
    actions.append(copyBtn);

    if (opts?.onExpandTable) {
      const expandBtn = document.createElement("button");
      expandBtn.type = "button";
      expandBtn.className = "msg-action table-action-btn table-expand-btn";
      expandBtn.setAttribute("data-ui-control", "true");
      expandBtn.setAttribute("data-expand-table", "true");
      expandBtn.setAttribute("aria-label", "Expand table");
      expandBtn.title = "Expand table";
      expandBtn.innerHTML = TABLE_EXPAND_SVG;
      expandBtn.addEventListener("click", (ev) => {
        ev.preventDefault();
        ev.stopPropagation();
        const cloned = table.cloneNode(true) as HTMLTableElement;
        opts.onExpandTable?.({
          table: cloned,
          markdown: serializeTableToMarkdown(table),
          opener: expandBtn,
        });
      });
      actions.append(expandBtn);
    }

    const scroll = document.createElement("div");
    scroll.className = "table-scroll";

    table.replaceWith(wrap);
    scroll.append(table);
    wrap.append(actions, scroll);
  }
}

function decorateMarkdownBlock(
  blockEl: HTMLElement,
  opts: {
    highlightNow: boolean;
    allowMermaid: boolean;
    enableFileLinks: boolean;
    loadLocalImage?: (rawSrc: string) => Promise<string | null>;
    onExpandTable?: (payload: ExpandedTablePayload) => void;
  },
): { needsHighlight: boolean; needsMermaid: boolean } {
  const { needsHighlight, needsMermaid } = decorateFencedCodeBlocks(blockEl, {
    highlightNow: opts.highlightNow,
    onMermaid: (pre, source) => {
      if (!opts.allowMermaid) return false;
      mountMermaidBlock(pre, source);
      return true;
    },
  });

  decorateMarkdownTables(blockEl, {
    onExpandTable: opts.onExpandTable,
  });

  for (const img of Array.from(
    blockEl.querySelectorAll<HTMLImageElement>("img.md-img"),
  )) {
    attachMarkdownImageLifecycle(img, opts.loadLocalImage);
  }

  if (opts.enableFileLinks) {
    linkifyTranscriptElement(blockEl);
  }
  return { needsHighlight, needsMermaid };
}

function attachMarkdownImageLifecycle(
  img: HTMLImageElement,
  loadLocalImage?: (rawSrc: string) => Promise<string | null>,
) {
  const rawLocalSrc = img.getAttribute("data-md-local-image");
  const originalDataSrc = rawLocalSrc ? null : img.getAttribute("src");
  const altText = img.getAttribute("alt")?.trim() ?? "";
  const fileLabel = rawLocalSrc
    ? rawLocalSrc.replace(/^file:\/\//i, "").split(/[\\/]/).pop()?.trim() || rawLocalSrc
    : "";
  const displayName = altText || fileLabel;

  let loadGen = 0;

  const setLoading = () => {
    img.classList.add("md-img-loading");
    img.classList.remove("md-img-decoded");
    img.setAttribute("data-md-image-state", "loading");
    img.removeAttribute("data-md-image-ready");
    img.removeAttribute("data-md-image-error");
    img.removeAttribute("tabindex");
    img.removeAttribute("data-ui-control");
  };

  const setDecoded = () => {
    img.classList.remove("md-img-loading");
    img.classList.add("md-img-decoded");
    img.setAttribute("data-md-image-state", "decoded");
    img.setAttribute("data-md-image-ready", "true");
    img.removeAttribute("data-md-image-error");
    img.setAttribute("data-ui-control", "true");
    img.setAttribute("tabindex", "0");
  };

  const setFailed = (canRetry: boolean) => {
    img.classList.remove("md-img-loading", "md-img-decoded");
    img.setAttribute("data-md-image-state", "failed");
    img.removeAttribute("data-md-image-ready");
    img.removeAttribute("tabindex");
    img.removeAttribute("data-ui-control");

    const placeholder = document.createElement("span");
    placeholder.className = "md-img-failed";
    placeholder.setAttribute("data-md-image-state", "failed");
    placeholder.setAttribute("data-md-image-error", "true");
    if (rawLocalSrc) {
      placeholder.setAttribute("data-md-local-image", rawLocalSrc);
    }
    placeholder.setAttribute("role", "status");

    const label = document.createElement("span");
    label.className = "md-img-failed-label";
    label.textContent = displayName
      ? `Failed to load image: ${displayName}`
      : "Failed to load image";
    placeholder.append(label);

    if (canRetry) {
      const retryBtn = document.createElement("button");
      retryBtn.type = "button";
      retryBtn.className = "md-img-retry";
      retryBtn.setAttribute("data-md-image-retry", "true");
      retryBtn.setAttribute("data-ui-control", "true");
      retryBtn.textContent = "Retry";
      retryBtn.addEventListener("click", (ev) => {
        ev.preventDefault();
        ev.stopPropagation();
        if (!placeholder.isConnected) return;
        placeholder.replaceWith(img);
        startLoad();
      });
      placeholder.append(retryBtn);
    }

    img.replaceWith(placeholder);
  };

  const bindDecode = (gen: number, canRetry: boolean) => {
    const onLoad = () => {
      img.removeEventListener("load", onLoad);
      img.removeEventListener("error", onError);
      if (gen !== loadGen || !img.isConnected) return;
      if (img.naturalWidth > 0) {
        setDecoded();
      } else {
        setFailed(canRetry);
      }
    };
    const onError = () => {
      img.removeEventListener("load", onLoad);
      img.removeEventListener("error", onError);
      if (gen !== loadGen || !img.isConnected) return;
      setFailed(canRetry);
    };
    if (img.complete && img.getAttribute("src")) {
      if (img.naturalWidth > 0) {
        setDecoded();
      } else {
        setFailed(canRetry);
      }
      return;
    }
    img.addEventListener("load", onLoad, { once: true });
    img.addEventListener("error", onError, { once: true });
  };

  const startLoad = () => {
    const gen = ++loadGen;
    setLoading();
    if (rawLocalSrc !== null) {
      if (!rawLocalSrc || !loadLocalImage) {
        setFailed(false);
        return;
      }
      img.removeAttribute("src");
      void loadLocalImage(rawLocalSrc)
        .then((dataUrl) => {
          if (gen !== loadGen || !img.isConnected) return;
          if (!dataUrl) {
            setFailed(true);
            return;
          }
          img.src = dataUrl;
          bindDecode(gen, true);
        })
        .catch(() => {
          if (gen !== loadGen || !img.isConnected) return;
          setFailed(true);
        });
      return;
    }
    if (!originalDataSrc) {
      setFailed(false);
      return;
    }
    if (img.getAttribute("src") !== originalDataSrc) {
      img.src = originalDataSrc;
    }
    bindDecode(gen, true);
  };

  startLoad();
}

function highlightBlockCodeElements(blockEl: HTMLElement) {
  for (const codeEl of Array.from(blockEl.querySelectorAll<HTMLElement>("pre > code"))) {
    const langMatch = codeEl.className.match(/\blanguage-([a-zA-Z0-9_+-]+)/);
    const langLabel = langMatch?.[1] || "";
    if (langLabel && langLabel.toLowerCase() !== "mermaid") {
      highlightCodeElement(codeEl, langLabel);
    }
  }
}

function upgradeDeferredMermaidBlocks(blockEl: HTMLElement) {
  for (const pre of Array.from(blockEl.querySelectorAll<HTMLPreElement>("pre"))) {
    const codeEl = pre.querySelector("code");
    const langMatch = codeEl?.className.match(/\blanguage-([a-zA-Z0-9_+-]+)/);
    if (!codeEl || langMatch?.[1]?.toLowerCase() !== "mermaid") continue;
    const parent = pre.parentElement;
    if (parent?.classList.contains("mermaid-block")) continue;
    if (parent?.classList.contains("code-block")) {
      parent.replaceWith(pre);
    }
    mountMermaidBlock(pre, codeEl.textContent ?? "");
  }
}

export function Markdown(p: {
  sessionKey?: string;
  text: string;
  streaming?: boolean;
  onOpenFileLink?: (candidate: string) => void;
  openArtifactTicket?: OpenArtifactTicketFn;
  revokeArtifactTicket?: (sandboxUrl: string) => void;
  onOpenEmbedInSidebar?: (src: string) => void;
  loadLocalImage?: (rawSrc: string) => Promise<string | null>;
  onOpenLightbox?: (
    images: LightboxImage[],
    index: number,
    opener?: HTMLElement | null,
  ) => void;
  onExpandTable?: (payload: ExpandedTablePayload) => void;
}) {
  let root!: HTMLDivElement;
  type RenderedBlock =
    | {
        kind: "html";
        html: string;
        el: HTMLDivElement;
        needsHighlight: boolean;
        needsMermaid: boolean;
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
  const parsedBlocks = createMemo(() =>
    lexMarkdownBlocks(p.text, p.streaming, Boolean(p.openArtifactTicket)),
  );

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
          (existing.needsHighlight || existing.needsMermaid) &&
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
              sessionKey={p.sessionKey}
              onOpenFileLink={p.onOpenFileLink}
              src={next.src}
              title={next.title}
              openArtifactTicket={p.openArtifactTicket}
              revokeArtifactTicket={p.revokeArtifactTicket}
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
        if (existing.needsMermaid && (!isStreaming || !isTail)) {
          upgradeDeferredMermaidBlocks(existing.el);
          existing.needsMermaid = false;
        }
        continue;
      }

      let blockEl: HTMLDivElement;
      const isNewBlock = !existing;
      if (existing) {
        if (existing.kind === "embed") existing.dispose();
        blockEl = existing.el;
      } else {
        blockEl = document.createElement("div");
        root.append(blockEl);
      }
      blockEl.className =
        isNewBlock && isStreaming ? "md-block md-block-enter" : "md-block";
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
      const { needsHighlight, needsMermaid } = decorateMarkdownBlock(blockEl, {
        highlightNow,
        allowMermaid: !(isStreaming && isTail),
        enableFileLinks: !!p.onOpenFileLink,
        loadLocalImage: p.loadLocalImage,
        onExpandTable: p.onExpandTable
          ? (payload) =>
              p.onExpandTable?.({
                ...payload,
                onOpenFileLink: p.onOpenFileLink,
              })
          : undefined,
      });
      const entry: RenderedBlock = {
        kind: "html",
        html: next.html,
        el: blockEl,
        needsHighlight,
        needsMermaid,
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
  const openMarkdownImageLightbox = (img: HTMLImageElement) => {
    if (!p.onOpenLightbox || !root) return;
    const readyImgs = Array.from(
      root.querySelectorAll<HTMLImageElement>('img.md-img[data-md-image-ready="true"]'),
    );
    const idx = readyImgs.indexOf(img);
    if (idx < 0) return;
    const items: LightboxImage[] = readyImgs.map((el, i) => ({
      src: el.currentSrc || el.src,
      alt: el.alt || `Image ${i + 1}`,
      label: el.alt || el.getAttribute("data-md-local-image") || undefined,
    }));
    p.onOpenLightbox(items, idx, img);
  };

  return (
    <div
      class="markdown"
      ref={root}
      onKeyDown={(e) => {
        if (e.key !== "Enter" && e.key !== " ") return;
        const img = (e.target as HTMLElement).closest<HTMLImageElement>(
          'img.md-img[data-md-image-ready="true"]',
        );
        if (img && p.onOpenLightbox) {
          e.preventDefault();
          e.stopPropagation();
          openMarkdownImageLightbox(img);
        }
      }}
      onClick={(e) =>
        handleMarkdownClick(e, {
          onOpenFileLink: p.onOpenFileLink,
          onOpenImage: p.onOpenLightbox ? openMarkdownImageLightbox : undefined,
        })
      }
    />
  );
}

const fileLinkCopyTimers = new WeakMap<HTMLButtonElement, number>();

function handleMarkdownClick(
  e: MouseEvent,
  opts: {
    onOpenFileLink?: (candidate: string) => void;
    onOpenImage?: (img: HTMLImageElement) => void;
  },
) {
  const img = (e.target as HTMLElement).closest<HTMLImageElement>(
    'img.md-img[data-md-image-ready="true"]',
  );
  if (img && opts.onOpenImage) {
    e.preventDefault();
    e.stopPropagation();
    opts.onOpenImage(img);
    return;
  }
  const copyBtn = (e.target as HTMLElement).closest<HTMLButtonElement>(
    "[data-file-link-copy]",
  );
  if (copyBtn) {
    e.preventDefault();
    e.stopPropagation();
    const path = copyBtn.dataset.fileLinkCopy;
    if (!path) return;
    void copyTextWithNotice(path, "Could not copy path.").then((ok) => {
      if (!ok) return;
      const prevTimer = fileLinkCopyTimers.get(copyBtn);
      if (prevTimer !== undefined) window.clearTimeout(prevTimer);
      copyBtn.classList.add("copied");
      copyBtn.innerHTML = FILE_LINK_CHECK_ICON_SVG;
      copyBtn.title = "Copied";
      copyBtn.setAttribute("aria-label", "Copied path");
      const timer = window.setTimeout(() => {
        fileLinkCopyTimers.delete(copyBtn);
        copyBtn.classList.remove("copied");
        copyBtn.innerHTML = FILE_LINK_COPY_ICON_SVG;
        copyBtn.title = "Copy path";
        copyBtn.setAttribute("aria-label", "Copy path");
      }, 1200);
      fileLinkCopyTimers.set(copyBtn, timer);
    });
    return;
  }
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
    if (candidate && opts.onOpenFileLink) {
      opts.onOpenFileLink(candidate);
    }
    return;
  }
  const a = (e.target as HTMLElement).closest("a");
  if (a) {
    e.preventDefault();
    const href = a.getAttribute("href") || a.href;
    if (href && /^https?:\/\//i.test(href)) openExternalUrl(href);
  }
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
  sessionKey?: string;
  text: () => string;
  live: () => boolean;
  animateInitial?: () => boolean;
  onOpenFileLink?: (candidate: string) => void;
  openArtifactTicket?: OpenArtifactTicketFn;
  revokeArtifactTicket?: (sandboxUrl: string) => void;
  onOpenEmbedInSidebar?: (src: string) => void;
  loadLocalImage?: (rawSrc: string) => Promise<string | null>;
  onOpenLightbox?: (
    images: LightboxImage[],
    index: number,
    opener?: HTMLElement | null,
  ) => void;
  onExpandTable?: (payload: ExpandedTablePayload) => void;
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
      sessionKey={p.sessionKey}
      onOpenFileLink={p.onOpenFileLink}
      openArtifactTicket={p.openArtifactTicket}
      revokeArtifactTicket={p.revokeArtifactTicket}
      onOpenEmbedInSidebar={p.onOpenEmbedInSidebar}
      loadLocalImage={p.loadLocalImage}
      onOpenLightbox={p.onOpenLightbox}
      onExpandTable={p.onExpandTable}
    />
  );
}

export function Json(p: { value: unknown }) {
  return <pre>{JSON.stringify(p.value, null, 2)}</pre>;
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

export function RetainedDiffPreviewView(p: { preview: DiffPreviewSummary }) {
  const numberedLines = createMemo(() => {
    let oldLine = 1;
    let newLine = 1;
    return p.preview.lines.map((line) => {
      if (line.kind === "hunk") {
        oldLine = line.old_start;
        newLine = line.new_start;
        return { kind: "hunk" as const, line };
      }
      if (line.kind === "added") {
        const num = newLine++;
        return {
          kind: "added" as const,
          line,
          oldNum: null as number | null,
          newNum: num as number | null,
        };
      }
      if (line.kind === "removed") {
        const num = oldLine++;
        return {
          kind: "removed" as const,
          line,
          oldNum: num as number | null,
          newNum: null as number | null,
        };
      }
      const o = oldLine++;
      const n = newLine++;
      return {
        kind: "context" as const,
        line,
        oldNum: o as number | null,
        newNum: n as number | null,
      };
    });
  });

  return (
    <div class="retained-diff-preview" data-retained-diff-preview>
      <div class="retained-diff-head">
        <span class="retained-diff-summary">{p.preview.summary}</span>
        <span class="retained-diff-counts mono">
          <span class="diff-add">+{p.preview.added_lines}</span>{" "}
          <span class="diff-del">−{p.preview.removed_lines}</span>
        </span>
      </div>
      <pre class="retained-diff-lines mono">
        <For each={numberedLines()}>
          {(entry) => {
            if (entry.kind === "hunk") {
              const hunk = entry.line;
              return (
                <div class="diff-line hunk muted" data-retained-diff-line="hunk">
                  <span class="diff-ln diff-ln-old" aria-hidden="true" />
                  <span class="diff-ln diff-ln-new" aria-hidden="true" />
                  <span class="diff-hunk-text">
                    @@ -{hunk.old_start},{hunk.old_len} +{hunk.new_start},
                    {hunk.new_len} @@
                  </span>
                </div>
              );
            }
            const cls =
              entry.kind === "added"
                ? "add"
                : entry.kind === "removed"
                  ? "del"
                  : "ctx";
            const sign =
              entry.kind === "added"
                ? "+"
                : entry.kind === "removed"
                  ? "-"
                  : " ";
            return (
              <div class={`diff-line ${cls}`} data-retained-diff-line={cls}>
                <span
                  class="diff-ln diff-ln-old"
                  data-diff-old-line={entry.oldNum ?? undefined}
                  aria-hidden="true"
                >
                  {entry.oldNum ?? ""}
                </span>
                <span
                  class="diff-ln diff-ln-new"
                  data-diff-new-line={entry.newNum ?? undefined}
                  aria-hidden="true"
                >
                  {entry.newNum ?? ""}
                </span>
                <span class="sign">{sign}</span>
                <span class="diff-text">{entry.line.text}</span>
              </div>
            );
          }}
        </For>
      </pre>
      <Show when={p.preview.omitted_line_count > 0}>
        <p class="muted retained-diff-omitted">
          … {p.preview.omitted_line_count} more{" "}
          {p.preview.omitted_line_count === 1 ? "line" : "lines"} omitted
        </p>
      </Show>
    </div>
  );
}

function asDiffPreviewSummary(v: unknown): DiffPreviewSummary | null {
  if (!v || typeof v !== "object") return null;
  const rec = v as Record<string, unknown>;
  if (
    typeof rec.summary === "string" &&
    typeof rec.added_lines === "number" &&
    typeof rec.removed_lines === "number" &&
    typeof rec.omitted_line_count === "number" &&
    Array.isArray(rec.lines)
  ) {
    return rec as unknown as DiffPreviewSummary;
  }
  return null;
}

function formatToolDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return "";
  if (ms < 1000) return `${Math.round(ms)}ms`;
  const sec = ms / 1000;
  if (sec < 60) return `${sec < 10 ? sec.toFixed(1) : Math.round(sec)}s`;
  const mins = Math.floor(sec / 60);
  const rem = Math.round(sec % 60);
  return `${mins}m ${rem}s`;
}

type ToolInputSummary = {
  command?: string;
  cwd?: string;
  paths: string[];
  lineRange?: string;
  pattern?: string;
  glob?: string;
};

function extractToolInputSummary(
  category: ToolInvocationDetail["category"],
  input: unknown,
): ToolInputSummary | null {
  if (!input || typeof input !== "object" || Array.isArray(input)) return null;
  const rec = input as Record<string, unknown>;
  const str = (keys: string[]): string | undefined => {
    for (const k of keys) {
      const v = rec[k];
      if (typeof v === "string" && v.trim()) return v.trim();
    }
    return undefined;
  };
  const out: ToolInputSummary = { paths: [] };

  if (category === "shell") {
    const rawCmd = rec.command ?? rec.cmd ?? rec.script;
    if (typeof rawCmd === "string" && rawCmd.trim()) {
      out.command = rawCmd.trim();
    } else if (Array.isArray(rawCmd) && rawCmd.every((x) => typeof x === "string")) {
      out.command = rawCmd.join(" ").trim();
    }
    out.cwd = str(["cwd", "workdir", "working_directory", "dir"]);
  }

  if (category === "read" || category === "edit" || category === "search") {
    const singlePath = str([
      "path",
      "file_path",
      "target_path",
      "filepath",
      "file",
      "directory",
      "dir",
    ]);
    if (singlePath) out.paths.push(singlePath);
    if (Array.isArray(rec.paths)) {
      for (const p of rec.paths) {
        if (typeof p === "string" && p.trim() && !out.paths.includes(p.trim())) {
          out.paths.push(p.trim());
        }
      }
    }
    const startLine =
      typeof rec.start_line === "number"
        ? rec.start_line
        : typeof rec.offset === "number"
          ? rec.offset
          : undefined;
    const endLine =
      typeof rec.end_line === "number"
        ? rec.end_line
        : typeof rec.limit === "number" && startLine !== undefined
          ? startLine + rec.limit
          : undefined;
    if (startLine !== undefined) {
      out.lineRange =
        endLine !== undefined ? `L${startLine}–${endLine}` : `L${startLine}+`;
    }
  }

  if (category === "search") {
    out.pattern = str(["pattern", "query", "regex", "search", "text"]);
    out.glob = str(["glob", "include", "file_glob", "filter"]);
  }

  const hasAny =
    !!out.command ||
    !!out.cwd ||
    out.paths.length > 0 ||
    !!out.pattern ||
    !!out.glob;
  return hasAny ? out : null;
}

function ToolRow(p: {
  item: () => ToolInvocationDetail | undefined;
  findOpen: () => boolean;
  rawInputFindOpen?: () => boolean;
  rawDiffFindOpen?: () => boolean;
  onOpenFileLink?: (candidate: string) => void;
  onOpenJob?: (handle: string) => void;
  onOpenLightbox?: (
    images: LightboxImage[],
    index: number,
    opener?: HTMLElement | null,
  ) => void;
}) {
  let detailsEl: HTMLDetailsElement | undefined;
  const [rawInputDetailsEl, setRawInputDetailsEl] = createSignal<
    HTMLDetailsElement | undefined
  >(undefined);
  const [rawDiffDetailsEl, setRawDiffDetailsEl] = createSignal<
    HTMLDetailsElement | undefined
  >(undefined);
  useTemporaryDetailsOpen(() => detailsEl, p.findOpen);
  useTemporaryDetailsOpen(rawInputDetailsEl, () => !!p.rawInputFindOpen?.());
  useTemporaryDetailsOpen(rawDiffDetailsEl, () => !!p.rawDiffFindOpen?.());
  return (
    <Show when={p.item()}>
      {(t) => {
        const rawLabel = () => t().summary_label || t().tool_name;
        const parsedInput = createMemo(() =>
          extractToolInputSummary(t().category, t().input_json),
        );
        const diffPreview = createMemo(() =>
          asDiffPreviewSummary(t().diff_preview),
        );
        const durText = () =>
          t().duration_ms != null ? formatToolDuration(t().duration_ms!) : "";
        return (
          <details
            ref={detailsEl}
            class="tool-row"
            data-tool-row
            data-tool-category={t().category}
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
              <Show when={durText()}>
                {(d) => (
                  <small class="summary-meta tool-duration mono" data-tool-duration>
                    {d()}
                  </small>
                )}
              </Show>
              <small class="summary-meta">· {t().status}</small>
            </summary>
            <div class="tool-body">
              <Show when={parsedInput()}>
                {(info) => (
                  <div class="tool-formatted-input" data-tool-formatted-input>
                    <Show when={info().command}>
                      {(cmd) => (
                        <div class="tool-cmd mono" data-tool-command>
                          <span class="tool-cmd-prompt" aria-hidden="true">
                            $
                          </span>
                          <span class="tool-cmd-text">{cmd()}</span>
                        </div>
                      )}
                    </Show>
                    <Show when={info().cwd}>
                      {(cwd) => (
                        <div class="tool-meta-row muted">
                          <span class="tool-meta-key">cwd</span>
                          <span class="mono truncate" title={cwd()}>
                            {cwd()}
                          </span>
                        </div>
                      )}
                    </Show>
                    <Show when={info().pattern || info().glob}>
                      <div class="tool-meta-row" data-tool-search-meta>
                        <Show when={info().pattern}>
                          {(pat) => (
                            <span class="tool-pill mono" data-tool-pattern>
                              /{pat()}/
                            </span>
                          )}
                        </Show>
                        <Show when={info().glob}>
                          {(g) => (
                            <span class="tool-pill mono muted" data-tool-glob>
                              {g()}
                            </span>
                          )}
                        </Show>
                      </div>
                    </Show>
                    <Show when={info().paths.length > 0}>
                      <div class="tool-paths" data-tool-paths>
                        <For each={info().paths}>
                          {(path) => (
                            <button
                              type="button"
                              class="tool-path-btn mono"
                              data-tool-path={path}
                              title={path}
                              disabled={!p.onOpenFileLink}
                              onClick={(ev) => {
                                ev.preventDefault();
                                ev.stopPropagation();
                                p.onOpenFileLink?.(path);
                              }}
                            >
                              {path}
                            </button>
                          )}
                        </For>
                        <Show when={info().lineRange}>
                          {(rng) => (
                            <span class="tool-pill mono muted">{rng()}</span>
                          )}
                        </Show>
                      </div>
                    </Show>
                  </div>
                )}
              </Show>
              <Show when={t().promoted_job_handle}>
                {(handle) => (
                  <div class="tool-promoted-job-row">
                    <button
                      type="button"
                      class="tool-promoted-job-btn mono"
                      data-tool-promoted-job={handle()}
                      disabled={!p.onOpenJob}
                      onClick={(ev) => {
                        ev.preventDefault();
                        ev.stopPropagation();
                        p.onOpenJob?.(handle());
                      }}
                    >
                      Open background job · {handle()}
                    </button>
                  </div>
                )}
              </Show>
              <Show when={diffPreview()}>
                {(diff) => <RetainedDiffPreviewView preview={diff()} />}
              </Show>
              <Show when={!diffPreview() && t().diff_preview}>
                <details ref={setRawDiffDetailsEl} class="tool-raw-json">
                  <summary class="tool-summary">
                    <ChevronRight class="disclosure" />
                    <span class="summary-text">Raw diff preview</span>
                  </summary>
                  <Json value={t().diff_preview} />
                </details>
              </Show>
              <Show when={t().output_text}>
                <pre class="tool-output">{t().output_text}</pre>
              </Show>
              <For each={t().images}>
                {(x, idx) => (
                  <Show
                    when={
                      x.data_base64 &&
                      /^image\/(png|jpeg|gif|webp)$/.test(x.media_type || "")
                    }
                    fallback={<Json value={{ attachment: x.attachment_id }} />}
                  >
                    <button
                      type="button"
                      class="prompt-image-thumb"
                      data-tool-image-thumb
                      title="Preview image"
                      aria-label={`Preview ${t().tool_name || "tool"} image ${idx() + 1}`}
                      onClick={(ev) => {
                        if (!p.onOpenLightbox) return;
                        const src =
                          "data:" + x.media_type + ";base64," + x.data_base64;
                        p.onOpenLightbox(
                          [
                            {
                              src,
                              alt: t().tool_name || `Tool image ${idx() + 1}`,
                              label: t().summary_label || t().tool_name,
                            },
                          ],
                          0,
                          ev.currentTarget,
                        );
                      }}
                    >
                      <img
                        alt={t().tool_name || `Tool image ${idx() + 1}`}
                        src={"data:" + x.media_type + ";base64," + x.data_base64}
                      />
                    </button>
                  </Show>
                )}
              </For>
              <Show when={t().input_json !== null && t().input_json !== undefined}>
                <details
                  ref={setRawInputDetailsEl}
                  class="tool-raw-json"
                  data-tool-raw-json
                >
                  <summary class="tool-summary">
                    <ChevronRight class="disclosure" />
                    <span class="summary-text">Raw input</span>
                  </summary>
                  <Json value={t().input_json} />
                </details>
              </Show>
            </div>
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
          const attId = () => att.attachment_id?.trim() || undefined;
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
                      data-attachment-id={attId()}
                      data-attachment-index={idx()}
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
                    data-attachment-id={attId()}
                    data-attachment-index={idx()}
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
                data-attachment-id={attId()}
                data-attachment-index={idx()}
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
  onOpenFileLink?: (candidate: string) => void;
  onOpenJob?: (handle: string) => void;
  onOpenLightbox?: (
    images: LightboxImage[],
    index: number,
    opener?: HTMLElement | null,
  ) => void;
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
        const thinkingStepIndices = createMemo(() => {
          const out: number[] = [];
          const items = grp().items;
          for (let i = 0; i < items.length; i++) {
            const text = items[i].output_text;
            if (text && text.trim().length > 0) {
              out.push(i);
            }
          }
          return out;
        });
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
                      rawInputFindOpen={() =>
                        p.findOpenIds().has("tool-raw-input:" + tid)
                      }
                      rawDiffFindOpen={() =>
                        p.findOpenIds().has("tool-raw-diff:" + tid)
                      }
                      onOpenFileLink={p.onOpenFileLink}
                      onOpenJob={p.onOpenJob}
                      onOpenLightbox={p.onOpenLightbox}
                    />
                  )}
                </For>
              }
            >
              <For each={thinkingStepIndices()}>
                {(stepIdx, visibleIdx) => {
                  const item = () => grp().items[stepIdx];
                  return (
                    <>
                      <Show when={visibleIdx() > 0}>
                        <hr
                          class="thinking-step-divider"
                          style={{
                            border: "none",
                            "border-top": "1px solid var(--divider)",
                            margin: "4px 14px",
                          }}
                        />
                      </Show>
                      <pre
                        class="thinking-step"
                        data-thinking-step={
                          item()?.tool_use_id || String(stepIdx)
                        }
                      >
                        {item()?.output_text}
                      </pre>
                    </>
                  );
                }}
              </For>
            </Show>
          </details>
        );
      }}
    </Show>
  );
}

const LONG_PROMPT_CHAR_THRESHOLD = 560;
const LONG_PROMPT_LINE_THRESHOLD = 10;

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
  turnId: string;
  files: () => TurnEditFile[];
  onOpenFile?: (absPath: string) => void;
  onViewWorkingCopyDiff?: (req: {
    paths: string[];
    workspace: string | null;
    turnScope?: TurnDiffScope;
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
            {p.files().length === 1 ? "file" : "files"} (via tools)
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
                turnScope: `turn:${p.turnId}`,
              });
            }}
          >
            Review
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
                </li>
              );
            }}
          </For>
        </ul>
      </Show>
    </div>
  );
}

function DiagnosticDetails(p: {
  completion: () => Turn["completion"];
  findOpen: () => boolean;
}) {
  let detailsEl: HTMLDetailsElement | undefined;
  useTemporaryDetailsOpen(() => detailsEl, p.findOpen);
  return (
    <details ref={detailsEl} data-diagnostic-details>
      <summary class="tool-summary">
        <ChevronRight class="disclosure" />
        <span class="summary-text">Diagnostics</span>
      </summary>
      <Json value={p.completion()} />
    </details>
  );
}

function polytokenRefTypeLabel(refType: string): string {
  switch (classifyPolytokenRefType(refType)) {
    case "file":
      return "File";
    case "skill":
      return "skill";
    case "subagent":
      return "subagent";
    case "model":
      return "model";
    case "modelgroup":
      return "group";
    default:
      return refType;
  }
}

function PolytokenRefIcon(p: { refType: string }) {
  switch (classifyPolytokenRefType(p.refType)) {
    case "file":
      return <FileText class="pt-ref-icon" aria-hidden="true" />;
    case "skill":
      return <Sparkles class="pt-ref-icon" aria-hidden="true" />;
    case "subagent":
      return <Bot class="pt-ref-icon" aria-hidden="true" />;
    case "model":
      return <Cpu class="pt-ref-icon" aria-hidden="true" />;
    case "modelgroup":
      return <Layers class="pt-ref-icon" aria-hidden="true" />;
    default:
      return <Tag class="pt-ref-icon" aria-hidden="true" />;
  }
}

function PolytokenRefChip(p: {
  seg: PromptRefSegment;
  onOpenFile?: (candidate: string) => void;
}) {
  const kind = () => classifyPolytokenRefType(p.seg.refType);

  if (kind() === "file") {
    const parts = splitRefFilePath(p.seg.name);
    const clickable = () => Boolean(p.onOpenFile);
    return (
      <button
        type="button"
        class="pt-ref-chip pt-ref-chip--file"
        classList={{ "is-clickable": clickable() }}
        data-polytoken-ref-type={p.seg.refType}
        data-polytoken-ref-name={p.seg.name}
        title={p.seg.name}
        aria-label={`Open file ${p.seg.name}`}
        disabled={!clickable()}
        onClick={(e) => {
          e.stopPropagation();
          p.onOpenFile?.(p.seg.name);
        }}
      >
        <PolytokenRefIcon refType="file" />
        <Show when={parts.dir}>
          <span class="pt-ref-dir">{parts.dir}</span>
        </Show>
        <span class="pt-ref-name">{parts.base}</span>
      </button>
    );
  }

  const label = polytokenRefTypeLabel(p.seg.refType);
  return (
    <span
      class={`pt-ref-chip pt-ref-chip--${kind()}`}
      data-polytoken-ref-type={p.seg.refType}
      data-polytoken-ref-name={p.seg.name}
      title={`${label}: ${p.seg.name}`}
    >
      <PolytokenRefIcon refType={p.seg.refType} />
      <span class="pt-ref-type">{label}</span>
      <span class="pt-ref-name">{p.seg.name}</span>
    </span>
  );
}

function UserPromptContent(p: {
  text: string;
  onOpenFile?: (candidate: string) => void;
}) {
  const segments = createMemo(() => parsePolytokenRefs(p.text));
  return (
    <For each={segments()}>
      {(seg) =>
        seg.kind === "text" ? (
          seg.text
        ) : (
          <PolytokenRefChip seg={seg} onOpenFile={p.onOpenFile} />
        )
      }
    </For>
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
  onExpandTable?: (payload: ExpandedTablePayload) => void;
  notices: () => Marker[];
  editedFiles: () => TurnEditFile[];
  expanded: () => boolean;
  onToggleActivity: (next: TurnActivityToggleResult) => void;
  findRevealActivity: () => boolean;
  findDismissedActivity: () => boolean;
  searchJumpRevealActivity: () => boolean;
  revealPrompt: () => boolean;
  dismissPromptReveal: (id: string) => void;
  findOpenIds: () => ReadonlySet<string>;
  searchHighlighted?: () => boolean;
  minimapHighlighted?: () => boolean;
  animateLiveMounts: () => boolean;
  onOpenFileLink?: (candidate: string) => void;
  onOpenJob?: (handle: string) => void;
  loadLocalImage?: (rawSrc: string) => Promise<string | null>;
  openArtifactTicket?: OpenArtifactTicketFn;
  revokeArtifactTicket?: (sandboxUrl: string) => void;
  onOpenEmbedInSidebar?: (src: string) => void;
  onViewWorkingCopyDiff?: (req: {
    paths: string[];
    workspace: string | null;
    turnScope?: TurnDiffScope;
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
  let cancelRewindBtn: HTMLButtonElement | undefined;
  let rewindTriggerBtn: HTMLButtonElement | undefined;

  function dismissRewindConfirm() {
    setAsk(false);
    queueMicrotask(() => rewindTriggerBtn?.focus({ preventScroll: true }));
  }

  createEffect(() => {
    if (!ask()) return;
    queueMicrotask(() => cancelRewindBtn?.focus({ preventScroll: true }));
    const onEsc = (e: KeyboardEvent) => {
      if (
        e.defaultPrevented ||
        e.key !== "Escape" ||
        isImeEvent(e) ||
        hasOpenModal()
      ) {
        return;
      }
      if (
        document.querySelector(
          '.context-menu, [data-pt-select-menu], [role="menu"], [role="listbox"], .foot-pop',
        )
      ) {
        return;
      }
      e.preventDefault();
      e.stopPropagation();
      dismissRewindConfirm();
    };
    window.addEventListener("keydown", onEsc, true);
    onCleanup(() => window.removeEventListener("keydown", onEsc, true));
  });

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
      label = summarizeActivityGroups(toolGroups) || "Working";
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

  const completedSummary = createMemo(() => {
    if (!done()) return { primary: "", detail: "" };
    return formatCompletedTurnSummary(p.t());
  });

  const terminalErrorSummary = createMemo(() => {
    const comp = p.t().completion;
    const stepDetail = formatStepCountLabel(p.t().activity_groups);
    if (comp.state === "cancelled") {
      const r = comp.reason?.trim() || "";
      const distinct =
        r && !["cancelled", "canceled", "interrupted"].includes(r.toLowerCase())
          ? ` · ${singleLine(r)}`
          : "";
      const time =
        comp.duration_ms != null ? fmtElapsed(comp.duration_ms) : "";
      return {
        label: `Turn cancelled${distinct}`,
        detail: stepDetail,
        elapsed: time,
      };
    }
    if (comp.state === "failed") {
      const msg = comp.error_message?.trim() || "failed";
      const distinct =
        msg.toLowerCase() === "failed" ? "" : ` · ${singleLine(msg)}`;
      const time =
        comp.duration_ms != null ? fmtElapsed(comp.duration_ms) : "";
      return {
        label: `Turn failed${distinct}`,
        detail: stepDetail,
        elapsed: time,
      };
    }
    return { label: "", detail: "", elapsed: "" };
  });

  const promptTimestamp = createMemo(() => {
    const ms = parseTimestampMs(
      p.t().user_prompt?.submitted_at,
      p.t().started_at_ms,
    );
    const rel = formatRelativeTime(ms, relClock(), { style: "ago" });
    if (!rel || ms === null) return null;
    return { rel, full: formatFullTimestamp(ms), iso: new Date(ms).toISOString() };
  });

  const answerTimestamp = createMemo(() => {
    const ms = parseTimestampMs(null, p.t().ended_at_ms);
    const rel = formatRelativeTime(ms, relClock(), { style: "ago" });
    if (!rel || ms === null) return null;
    return { rel, full: formatFullTimestamp(ms), iso: new Date(ms).toISOString() };
  });

  const hasActivityContent = () =>
    activityKeys().length > 0 || p.notices().length > 0 || failedOrCancelled();

  const activityVisibilityInput = (): TurnActivityVisibilityInput => ({
    state: state(),
    hasActivityContent: hasActivityContent(),
    storedExpanded: p.expanded(),
    findRevealed: p.findRevealActivity(),
    findDismissed: p.findDismissedActivity(),
    searchJumpRevealed: p.searchJumpRevealActivity(),
  });

  const canToggleActivity = () =>
    canToggleTurnActivity(state(), hasActivityContent());

  const showActivity = () => isTurnActivityVisible(activityVisibilityInput());

  return (
    <article
      data-turn={p.t().turn_id}
      data-search-highlight={p.searchHighlighted?.() ? "true" : undefined}
      data-minimap-flash={p.minimapHighlighted?.() ? "true" : undefined}
      classList={{
        "turn-search-highlight": !!p.searchHighlighted?.(),
        "turn-minimap-flash": !!p.minimapHighlighted?.(),
      }}
    >
      <Show when={p.t().user_prompt}>
        {(q) => {
          const isLong = () =>
            q().text.length > LONG_PROMPT_CHAR_THRESHOLD ||
            q().text.split("\n").length > LONG_PROMPT_LINE_THRESHOLD;
          const isFolded = () =>
            isLong() && !promptExpanded() && !p.revealPrompt();
          const togglePromptFold = () => {
            const expand = isFolded();
            if (!expand && p.revealPrompt()) p.dismissPromptReveal(p.t().turn_id);
            setPromptExpanded(expand);
          };
          const handleFoldedBubbleClick = (e: MouseEvent) => {
            if (!isFolded() || e.defaultPrevented) return;
            const target = e.target;
            if (
              target instanceof Element &&
              target.closest(
                "a, button, input, textarea, select, [role='button'], [data-file-link], [data-prompt-image-thumb], [data-ui-control]",
              )
            ) {
              return;
            }
            const sel = window.getSelection();
            if (sel && !sel.isCollapsed && sel.toString().length > 0) return;
            togglePromptFold();
          };
          return (
            <div class="operator-wrap">
              <div
                class="operator"
                classList={{ "prompt-folded": isFolded() }}
                data-origin="Your prompt"
                onClick={handleFoldedBubbleClick}
              >
                <Show when={q().text}>
                  <div class="operator-text">
                    <UserPromptContent
                      text={q().text}
                      onOpenFile={p.onOpenFileLink}
                    />
                  </div>
                </Show>
                <Show when={(q().attachments?.length ?? 0) > 0}>
                  <UserPromptAttachments
                    sessionKey={p.sessionKey}
                    attachments={q().attachments!}
                    readAttachment={p.readAttachment}
                    onOpenLightbox={p.onOpenLightbox}
                  />
                </Show>
                <Show when={isLong()}>
                  <button
                    type="button"
                    class="prompt-toggle"
                    data-ui-control
                    aria-expanded={!isFolded()}
                    aria-label={isFolded() ? "Expand prompt" : "Collapse prompt"}
                    title={isFolded() ? "Expand prompt" : "Collapse prompt"}
                    onClick={(e) => {
                      e.stopPropagation();
                      togglePromptFold();
                    }}
                  >
                    <Show
                      when={isFolded()}
                      fallback={<ChevronUp class="prompt-toggle-chevron" />}
                    >
                      <ChevronDown class="prompt-toggle-chevron" />
                    </Show>
                  </button>
                </Show>
              </div>
              <div class="msg-meta operator-meta" data-ui-control>
                <CopyActionButton
                  label="Copy prompt"
                  kind="prompt"
                  getText={() => q().text}
                />
                <Show when={p.rewind && p.t().rewind_target_id}>
                  <button
                    ref={rewindTriggerBtn}
                    type="button"
                    class="msg-action rewind"
                    title="Rewind to this prompt"
                    aria-label="Rewind to this prompt"
                    onClick={() => {
                      fail("");
                      setAsk(true);
                    }}
                  >
                    <RotateCcw />
                  </button>
                </Show>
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
              </div>
            </div>
          );
        }}
      </Show>
      <Show when={ask()}>
        <div
          class="rewind-confirm"
          role="alertdialog"
          aria-label="Confirm rewind"
          data-rewind-confirm
          data-ui-control
          onKeyDown={(e) => {
            if (e.defaultPrevented || isImeEvent(e)) return;
            if (e.key === "Tab") cycleTab(e, e.currentTarget);
            if (e.key === "Escape") {
              e.preventDefault();
              e.stopPropagation();
              dismissRewindConfirm();
            }
          }}
        >
          <span class="rewind-confirm-copy">
            Rewind conversation to here? Files on disk stay untouched.
          </span>
          <div class="rewind-confirm-actions">
            <button
              ref={cancelRewindBtn}
              type="button"
              onClick={dismissRewindConfirm}
            >
              Cancel
            </button>
            <button
              type="button"
              class="danger"
              onClick={async () => {
                setAsk(false);
                fail("");
                try {
                  await p.rewind!(p.t().rewind_target_id!);
                } catch (e) {
                  fail(formatError(e));
                }
              }}
            >
              Rewind
            </button>
          </div>
        </div>
      </Show>
      <Show when={error()}>
        <div class="rewind-error error" role="alert" data-rewind-error>
          {error()}
        </div>
      </Show>
      <button
        type="button"
        class="duration"
        classList={{
          running: inProg(),
          "terminal-error": state() === "failed",
          "terminal-cancelled": state() === "cancelled",
        }}
        data-turn-activity-toggle
        disabled={!canToggleActivity()}
        aria-expanded={showActivity()}
        onClick={() => {
          const next = computeTurnActivityToggle(activityVisibilityInput());
          if (!next) return;
          p.onToggleActivity(next);
        }}
      >
        <ChevronRight />
        <Show
          when={!done()}
          fallback={
            <>
              <span class="duration-primary">{completedSummary().primary}</span>
              <Show when={completedSummary().detail}>
                <span class="duration-sep" aria-hidden="true">
                  ·
                </span>
                <span class="duration-detail truncate">
                  {completedSummary().detail}
                </span>
              </Show>
            </>
          }
        >
          <Show
            when={inProg()}
            fallback={
              <>
                <span class="summary-text truncate">
                  {terminalErrorSummary().label}
                </span>
                <Show when={terminalErrorSummary().detail}>
                  <span class="duration-sep" aria-hidden="true">
                    ·
                  </span>
                  <span class="duration-detail truncate">
                    {terminalErrorSummary().detail}
                  </span>
                </Show>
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
                  sessionKey={p.sessionKey}
                  onOpenFileLink={p.onOpenFileLink}
                  openArtifactTicket={p.openArtifactTicket}
                  revokeArtifactTicket={p.revokeArtifactTicket}
                  onOpenEmbedInSidebar={p.onOpenEmbedInSidebar}
                  loadLocalImage={p.loadLocalImage}
                  onOpenLightbox={p.onOpenLightbox}
                  onExpandTable={p.onExpandTable}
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
                  onOpenFileLink={p.onOpenFileLink}
                  onOpenJob={p.onOpenJob}
                  onOpenLightbox={p.onOpenLightbox}
                />
              )
            }
          </For>
          <Show when={failedOrCancelled()}>
            <DiagnosticDetails
              completion={() => p.t().completion}
              findOpen={() =>
                p.findOpenIds().has("diagnostics:" + p.t().turn_id)
              }
            />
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
                  sessionKey={p.sessionKey}
                  onOpenFileLink={p.onOpenFileLink}
                  openArtifactTicket={p.openArtifactTicket}
                  revokeArtifactTicket={p.revokeArtifactTicket}
                  onOpenEmbedInSidebar={p.onOpenEmbedInSidebar}
                  loadLocalImage={p.loadLocalImage}
                  onOpenLightbox={p.onOpenLightbox}
                  onExpandTable={p.onExpandTable}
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
                sessionKey={p.sessionKey}
                onOpenFileLink={p.onOpenFileLink}
                openArtifactTicket={p.openArtifactTicket}
                revokeArtifactTicket={p.revokeArtifactTicket}
                onOpenEmbedInSidebar={p.onOpenEmbedInSidebar}
                loadLocalImage={p.loadLocalImage}
                onOpenLightbox={p.onOpenLightbox}
                onExpandTable={p.onExpandTable}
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
          turnId={p.t().turn_id}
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
const LOCKED_RESTORE_SETTLE_MS = 150;
const USER_SCROLL_INTENT_MS = 350;
const SCROLL_KEYS = new Set([
  "ArrowUp",
  "ArrowDown",
  "PageUp",
  "PageDown",
  "Home",
  "End",
  " ",
]);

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
  subscriptionReady?: boolean;
  hasOlderHistory?: boolean;
  olderHistoryToken?: string | null;
  onLoadOlderHistory?: () => Promise<
    "loaded" | "exhausted" | "stale" | "error" | void
  >;
  evidence?: EvidenceEntry[];
  projectPath?: string;
  readAttachment?: ReadAttachmentFn;
  loadLocalImage?: (rawSrc: string) => Promise<string | null>;
  onResolveFileLink?: (req: {
    candidate: string;
    turnIndex?: number;
    promptId?: string;
  }) => Promise<void> | void;
  onOpenJob?: (handle: string) => void;
  openArtifactTicket?: OpenArtifactTicketFn;
  revokeArtifactTicket?: (sandboxUrl: string) => void;
  onOpenEmbedInSidebar?: (src: string) => void;
  onViewWorkingCopyDiff?: (req: {
    paths: string[];
    workspace: string | null;
    turnScope?: TurnDiffScope;
  }) => void;
  rewind?: (id: string) => Promise<void>;
  children?: JSX.Element;
}) {
  let el!: HTMLDivElement,
    wrapEl!: HTMLDivElement,
    content!: HTMLDivElement,
    findInputEl: HTMLInputElement | undefined,
    mounted = false,
    activeSessionKey: string | undefined = undefined,
    follow = true,
    lastScrollTop = 0,
    lockedRestoreTop: number | null = null,
    lockedRestoreSettleTimer: number | undefined = undefined,
    lockedRestoreSettleTarget: number | null = null,
    postLayoutScrollRaf = 0,
    userScrollIntent: "up" | "down" | "any" | null = null,
    userScrollIntentTimer: number | undefined = undefined,
    pointerScrolling = false,
    lastTouchY: number | null = null,
    readingAnchor: { node: HTMLElement; offsetTop: number } | null = null,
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
  const [expandedTable, setExpandedTable] =
    createSignal<ExpandedTablePayload | null>(null);
  const [modalTableCopied, setModalTableCopied] = createSignal(false);
  let modalTableCopyTimer: number | undefined;
  onCleanup(() => clearTimeout(modalTableCopyTimer));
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
  const [jumpPillMounted, setJumpPillMounted] = createSignal(false);
  const [jumpPillExiting, setJumpPillExiting] = createSignal(false);
  let jumpPillExitTimer: number | undefined;
  createEffect(() => {
    const visible = showJumpPill();
    if (jumpPillExitTimer !== undefined) {
      window.clearTimeout(jumpPillExitTimer);
      jumpPillExitTimer = undefined;
    }
    if (visible) {
      setJumpPillExiting(false);
      setJumpPillMounted(true);
    } else if (jumpPillMounted()) {
      if (prefersReducedMotion()) {
        setJumpPillExiting(false);
        setJumpPillMounted(false);
      } else {
        setJumpPillExiting(true);
        jumpPillExitTimer = window.setTimeout(() => {
          jumpPillExitTimer = undefined;
          setJumpPillMounted(false);
          setJumpPillExiting(false);
        }, 140);
      }
    }
  });
  onCleanup(() => {
    if (jumpPillExitTimer !== undefined) window.clearTimeout(jumpPillExitTimer);
  });

  const [docHidden, setDocHidden] = createSignal(isDocumentHidden());
  onMount(() => {
    const onVis = () => setDocHidden(isDocumentHidden());
    document.addEventListener("visibilitychange", onVis);
    onCleanup(() => document.removeEventListener("visibilitychange", onVis));
  });

  let minimapRaf = 0;
  const [liveExpanded, setLiveExpanded] = createSignal<Record<string, boolean>>(
    {},
  );
  const [terminalExpanded, setTerminalExpanded] = createSignal<
    Record<string, boolean>
  >(p.sessionKey ? { ...(savedTerminalExpanded.get(p.sessionKey) ?? {}) } : {});
  const [activeTurnId, setActiveTurnId] = createSignal("");
  const [searchHighlightTurnId, setSearchHighlightTurnId] = createSignal<string | null>(null);
  const [searchPromptId, setSearchPromptId] = createSignal<string | null>(null);
  const [searchJumpRevealTurnId, setSearchJumpRevealTurnId] = createSignal<string | null>(null);
  const [minimapFlashTurnId, setMinimapFlashTurnId] = createSignal<string | null>(null);
  createEffect(() => {
    void p.sessionKey;
    setSearchJumpRevealTurnId(null);
    setSearchPromptId(null);
  });
  let searchHighlightTimer: number | undefined;
  let minimapFlashTimer: number | undefined;
  let searchJumpRaf: number | undefined;
  onCleanup(() => {
    CSS.highlights?.delete("pt-search");
    if (searchHighlightTimer !== undefined) window.clearTimeout(searchHighlightTimer);
    if (minimapFlashTimer !== undefined) window.clearTimeout(minimapFlashTimer);
    if (searchJumpRaf !== undefined) window.cancelAnimationFrame(searchJumpRaf);
  });
  const [minimapPreview, setMinimapPreview] = createSignal<{
    text: string;
    top: number;
  } | null>(null);

  const [findOpen, setFindOpen] = createSignal(false);
  const [findQuery, setFindQuery] = createSignal("");
  const [findCaseSensitive, setFindCaseSensitive] = createSignal(false);
  const [findDismissedPrompts, setFindDismissedPrompts] = createSignal<ReadonlySet<string>>(new Set());
  const [findDismissedTurns, setFindDismissedTurns] = createSignal<
    ReadonlySet<string>
  >(new Set());
  createEffect(() => {
    void findOpen();
    void findQuery();
    void findCaseSensitive();
    setFindDismissedPrompts(new Set<string>());
    setFindDismissedTurns((prev) =>
      prev.size === 0 ? prev : new Set<string>(),
    );
  });
  const [findIdx, setFindIdx] = createSignal(0);
  const [findTotal, setFindTotal] = createSignal(0);
  let findRanges: Range[] = [];
  let lastFindQuery = "";
  let lastFindCaseSensitive = false;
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
      writeScrollTop(el.scrollTop + delta);
      persistScroll();
    }
  }

  function clearLockedRestoreSettleTimer() {
    if (lockedRestoreSettleTimer !== undefined) {
      window.clearTimeout(lockedRestoreSettleTimer);
      lockedRestoreSettleTimer = undefined;
    }
    lockedRestoreSettleTarget = null;
  }

  function clearLockedRestore() {
    lockedRestoreTop = null;
    clearLockedRestoreSettleTimer();
  }

  function clearUserScrollIntent() {
    userScrollIntent = null;
    if (userScrollIntentTimer !== undefined) {
      window.clearTimeout(userScrollIntentTimer);
      userScrollIntentTimer = undefined;
    }
  }

  function armUserScrollIntentTimer(ms = USER_SCROLL_INTENT_MS) {
    if (userScrollIntentTimer !== undefined) {
      window.clearTimeout(userScrollIntentTimer);
      userScrollIntentTimer = undefined;
    }
    if (!pointerScrolling && userScrollIntent !== null) {
      userScrollIntentTimer = window.setTimeout(() => {
        userScrollIntentTimer = undefined;
        userScrollIntent = null;
      }, ms);
    }
  }

  function noteUserScrollIntent(dir: "up" | "down" | "any") {
    userScrollIntent = pointerScrolling ? "any" : dir;
    armUserScrollIntentTimer(USER_SCROLL_INTENT_MS);
  }

  function cancelScrollMaintenance() {
    clearLockedRestoreSettleTimer();
    clearUserScrollIntent();
    if (postLayoutScrollRaf) {
      cancelAnimationFrame(postLayoutScrollRaf);
      postLayoutScrollRaf = 0;
    }
  }

  function writeScrollTop(target: number) {
    if (!el) return;
    el.scrollTop = target;
    lastScrollTop = el.scrollTop;
  }

  function persistScroll(sessionKey = activeSessionKey ?? p.sessionKey) {
    if (!sessionKey || !el) return;
    if (el.clientHeight === 0 || el.scrollHeight === 0) return;
    if (lockedRestoreTop !== null) return;
    savedScrollState.set(sessionKey, { top: el.scrollTop, follow });
  }

  function pinToBottom() {
    if (!el) return;
    writeScrollTop(el.scrollHeight);
    setShowJumpPill(false);
    if (!follow) captureReadingAnchor();
    persistScroll();
  }

  function applyLockedRestore() {
    if (!el || lockedRestoreTop === null) return;
    const target = lockedRestoreTop;
    writeScrollTop(target);
    updateJumpPill();
    captureReadingAnchor();
    scheduleMinimapUpdate();

    const maxScroll = el.scrollHeight - el.clientHeight;
    const reachedTarget =
      el.clientHeight > 0 &&
      el.scrollHeight > 0 &&
      maxScroll >= target - 1 &&
      Math.abs(el.scrollTop - target) <= 2;

    if (!reachedTarget) {
      clearLockedRestoreSettleTimer();
      return;
    }

    if (
      lockedRestoreSettleTimer !== undefined &&
      lockedRestoreSettleTarget === target
    ) {
      return;
    }

    clearLockedRestoreSettleTimer();
    lockedRestoreSettleTarget = target;
    lockedRestoreSettleTimer = window.setTimeout(() => {
      lockedRestoreSettleTimer = undefined;
      lockedRestoreSettleTarget = null;
      if (!el || lockedRestoreTop !== target) return;
      const curMax = el.scrollHeight - el.clientHeight;
      if (curMax >= target - 1 && Math.abs(el.scrollTop - target) <= 2) {
        lockedRestoreTop = null;
        captureReadingAnchor();
        persistScroll();
      }
    }, LOCKED_RESTORE_SETTLE_MS);
  }

  function schedulePostLayoutScroll() {
    if (postLayoutScrollRaf) return;
    postLayoutScrollRaf = requestAnimationFrame(() => {
      postLayoutScrollRaf = 0;
      if (!el) return;
      if (lockedRestoreTop !== null) {
        applyLockedRestore();
      } else if (follow) {
        pinToBottom();
      }
    });
  }

  function restoreScrollForSession(sessionKey: string | undefined) {
    if (!el) return;
    cancelScrollMaintenance();
    readingAnchor = null;
    const prev = sessionKey ? savedScrollState.get(sessionKey) : undefined;
    if (prev && !prev.follow) {
      follow = false;
      lockedRestoreTop = prev.top;
      applyLockedRestore();
      schedulePostLayoutScroll();
    } else {
      follow = true;
      clearLockedRestore();
      pinToBottom();
      schedulePostLayoutScroll();
    }
    updateActiveMinimapTurn();
    if (!follow && lockedRestoreTop === null) captureReadingAnchor();
  }

  function resumeFollow() {
    if (!el) return;
    clearUserScrollIntent();
    clearLockedRestore();
    follow = true;
    pinToBottom();
    schedulePostLayoutScroll();
    updateActiveMinimapTurn();
  }

  function jumpToLatest() {
    if (!el) return;
    resumeFollow();
    el.focus({ preventScroll: true });
  }

  function jumpToTurn(turnId: string) {
    if (!el || !content) return;
    clearUserScrollIntent();
    clearLockedRestore();
    const target = content.querySelector<HTMLElement>(
      `article[data-turn="${CSS.escape(turnId)}"]`,
    );
    if (target) {
      target.scrollIntoView({ block: "start" });
      const dist = el.scrollHeight - el.scrollTop - el.clientHeight;
      follow = dist <= FOLLOW_SNAP_PX;
      setShowJumpPill(!follow && dist > JUMP_PILL_PX);
      lastScrollTop = el.scrollTop;
      if (!follow) captureReadingAnchor();
      persistScroll();
    }
    setActiveTurnId(turnId);
    if (minimapFlashTimer !== undefined) {
      window.clearTimeout(minimapFlashTimer);
    }
    // Restart animation cleanly if jumping to the same turn twice.
    setMinimapFlashTurnId(null);
    queueMicrotask(() => {
      setMinimapFlashTurnId(turnId);
      minimapFlashTimer = window.setTimeout(() => {
        minimapFlashTimer = undefined;
        setMinimapFlashTurnId((cur) => (cur === turnId ? null : cur));
      }, 1200);
    });
  }

  function jumpPrompt(delta: -1 | 1) {
    const promptList = prompts();
    if (!promptList.length || !el || !content) return;
    if (minimapRaf) {
      cancelAnimationFrame(minimapRaf);
      minimapRaf = 0;
      updateActiveMinimapTurn();
    }
    let activeIdx = promptList.findIndex((t) => t.turn_id === activeTurnId());
    if (activeIdx < 0) {
      updateActiveMinimapTurn();
      activeIdx = promptList.findIndex((t) => t.turn_id === activeTurnId());
    }
    if (activeIdx < 0) {
      activeIdx = delta < 0 ? promptList.length - 1 : 0;
    }
    if (delta < 0) {
      const curTurn = promptList[activeIdx];
      const curEl = content.querySelector<HTMLElement>(
        `article[data-turn="${CSS.escape(curTurn.turn_id)}"]`,
      );
      const relTop = curEl
        ? curEl.getBoundingClientRect().top - el.getBoundingClientRect().top
        : 0;
      if (relTop < -12) {
        jumpToTurn(curTurn.turn_id);
        return;
      }
      const prevIdx = Math.max(0, activeIdx - 1);
      jumpToTurn(promptList[prevIdx].turn_id);
      return;
    }
    const nextIdx = Math.min(promptList.length - 1, activeIdx + 1);
    jumpToTurn(promptList[nextIdx].turn_id);
  }

  const entryIndex = createMemo(() => {
    const keys: string[] = [];
    const map = new Map<string, DisplayEntry>();
    const noticesByTurn = new Map<string, Marker[]>();
    let pendingNotices: Marker[] = [];
    let lastTurnId: string | undefined;
    let fallbackTurnIndex = 0;

    for (const item of p.items) {
      if (item.kind === "turn") {
        const turnIndex = item.turn_index ?? fallbackTurnIndex;
        const list = noticesByTurn.get(item.turn_id) ?? [];
        if (pendingNotices.length > 0) {
          list.push(...pendingNotices);
          pendingNotices = [];
        }
        noticesByTurn.set(item.turn_id, list);
        const k = "turn:" + item.turn_id;
        keys.push(k);
        map.set(k, { kind: "turn", turn: item, turnIndex, notices: list });
        fallbackTurnIndex = turnIndex + 1;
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

  const [jumpHistoryTick, setJumpHistoryTick] = createSignal(0);
  let olderLoadInFlightNonce: number | null = null;
  let olderLoadExhaustedNonce: number | null = null;
  let olderLoadTrackerNonce: number | null = null;
  let olderLoadTracker = createJumpHistoryProgressTracker();
  let transcriptDisposed = false;
  onCleanup(() => {
    transcriptDisposed = true;
  });

  createEffect(() => {
    void jumpHistoryTick();
    const jump = pendingTranscriptJump();
    if (!jump || !p.sessionKey || jump.sessionKey !== p.sessionKey) return;
    if (p.subscriptionReady === false) return;

    if (olderLoadTrackerNonce !== jump.nonce) {
      olderLoadTrackerNonce = jump.nonce;
      olderLoadTracker = createJumpHistoryProgressTracker();
    }

    const entries = Array.from(entryIndex().map.values()).filter(
      (entry): entry is Extract<DisplayEntry, { kind: "turn" }> =>
        entry.kind === "turn",
    );

    const target = resolveTranscriptJumpTarget(
      entries,
      jump,
      Boolean(p.hasOlderHistory),
    );

    if (!target) {
      if (
        p.hasOlderHistory &&
        p.onLoadOlderHistory &&
        olderLoadExhaustedNonce !== jump.nonce
      ) {
        if (olderLoadInFlightNonce === jump.nonce) return;
        const snapshot = olderLoadTracker.beginPage(
          p.olderHistoryToken,
          p.items,
        );
        if (!snapshot) {
          olderLoadExhaustedNonce = jump.nonce;
          setPendingTranscriptJump((cur) =>
            cur?.nonce === jump.nonce ? null : cur,
          );
          return;
        }
        olderLoadInFlightNonce = jump.nonce;
        void p
          .onLoadOlderHistory()
          .then((status) => {
            if (transcriptDisposed) return;
            if (status === "exhausted" || status === "error") {
              olderLoadExhaustedNonce = jump.nonce;
              return;
            }
            const advanced = olderLoadTracker.completePage(
              snapshot,
              p.olderHistoryToken,
              Boolean(p.hasOlderHistory),
              p.items,
              status ?? "loaded",
            );
            if (!advanced) {
              olderLoadExhaustedNonce = jump.nonce;
            }
          })
          .catch(() => {
            if (!transcriptDisposed) {
              olderLoadExhaustedNonce = jump.nonce;
            }
          })
          .finally(() => {
            if (olderLoadInFlightNonce === jump.nonce) {
              olderLoadInFlightNonce = null;
            }
            if (!transcriptDisposed) {
              setJumpHistoryTick((n) => n + 1);
            }
          });
        return;
      }

      setPendingTranscriptJump((cur) =>
        cur?.nonce === jump.nonce ? null : cur,
      );
      return;
    }

    const targetTurnId = target.turn.turn_id;
    const section = transcriptJumpSection(
      target.turn,
      jump.matchedText,
      jump.role,
    );
    CSS.highlights?.delete("pt-search");
    setSearchPromptId(section === "prompt" ? targetTurnId : null);
    setSearchJumpRevealTurnId(section === "activity" ? targetTurnId : null);
    clearUserScrollIntent();
    clearLockedRestore();
    follow = false;
    updateJumpPill();
    setActiveTurnId(targetTurnId);
    setSearchHighlightTurnId(targetTurnId);
    if (searchHighlightTimer !== undefined) {
      window.clearTimeout(searchHighlightTimer);
    }
    searchHighlightTimer = window.setTimeout(() => {
      CSS.highlights?.delete("pt-search");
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
      const selector = section === "prompt" ? ".operator-text"
        : section === "activity" ? ".activity" : ".answer-wrap";
      const scope = section && node?.querySelector<HTMLElement>(selector);
      const needle = jump.matchedText?.trim();
      if (scope && needle) {
        const rendered = stripInlineMarkdown(needle);
        const range = textRanges(scope, needle, false)[0] ??
          (rendered && rendered !== needle && textRanges(scope, rendered, false)[0]);
        if (range && range.getClientRects().length) {
          if (CSS.highlights && typeof Highlight !== "undefined") {
            CSS.highlights.set("pt-search", new Highlight(range));
          }
          scrollTextRange(range, true);
          return;
        }
      }
      (scope || node)?.scrollIntoView({ block: "center" });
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
    const re = new RegExp(escapeRegExp(rawQ), findCaseSensitive() ? "" : "i");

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
            const matchedInput = has(item.input_json);
            const matchedDiff = has(item.diff_preview);
            if (
              has(item.summary_label) ||
              has(item.tool_name) ||
              has(item.output_text) ||
              matchedInput ||
              matchedDiff
            ) {
              inAct = true;
              openIds.add("group:" + g.group_id);
              openIds.add("tool:" + item.tool_use_id);
              if (matchedInput) openIds.add("tool-raw-input:" + item.tool_use_id);
              if (matchedDiff) openIds.add("tool-raw-diff:" + item.tool_use_id);
            }
          }
        }
        if (
          (t.completion.state === "failed" ||
            t.completion.state === "cancelled") &&
          has(t.completion)
        ) {
          inAct = true;
          openIds.add("diagnostics:" + t.turn_id);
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
    scrollTextRange(r, false);
  }

  function scrollTextRange(r: Range, center: boolean) {
    if (!el) return;
    const rect = r.getBoundingClientRect();
    const box = el.getBoundingClientRect();
    if (rect.height === 0 && rect.width === 0) return;
    clearUserScrollIntent();
    follow = false;
    clearLockedRestore();
    if (center || rect.top < box.top + 36 || rect.bottom > box.bottom - 36) {
      const offset = center ? (el.clientHeight - rect.height) / 2 : el.clientHeight * 0.4;
      writeScrollTop(el.scrollTop + rect.top - box.top - offset);
      updateJumpPill();
      captureReadingAnchor();
      persistScroll();
      scheduleMinimapUpdate();
    } else {
      captureReadingAnchor();
    }
  }

  function textRanges(content: HTMLElement, rawQ: string, caseSensitive: boolean) {
    const ranges: Range[] = [];
    const re = new RegExp(escapeRegExp(rawQ), caseSensitive ? "g" : "gi");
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
          ranges.push(range);
        }
      }
    }
    return ranges;
  }

  function recomputeFindMatches(scrollToMatch: boolean) {
    clearFindHighlights();
    findRanges = [];
    const rawQ = findOpen() ? findQuery().trim() : "";
    const caseSensitive = findCaseSensitive();
    if (!rawQ || !content) {
      lastFindQuery = "";
      lastFindCaseSensitive = caseSensitive;
      setFindTotal(0);
      setFindIdx(0);
      return;
    }
    const queryChanged =
      rawQ !== lastFindQuery || caseSensitive !== lastFindCaseSensitive;
    lastFindQuery = rawQ;
    lastFindCaseSensitive = caseSensitive;
    findRanges = textRanges(content, rawQ, caseSensitive);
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
    const cs = findCaseSensitive();
    p.items.length;
    for (const item of p.items) {
      if (item.kind === "turn") {
        void item.final_answer_markdown;
        void item.activity_groups.length;
      }
    }
    findReveals();
    findDismissedTurns();
    findDismissedPrompts();
    void q;
    void cs;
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
        clearLockedRestore();
        follow = saved.follow;
        writeScrollTop(saved.follow ? el.scrollHeight : saved.scrollTop);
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
    cancelScrollMaintenance();
    clearFindHighlights();
    persistScroll();
  });

  createEffect(() => {
    const nextKey = p.sessionKey;
    if (!mounted) return;
    if (nextKey === activeSessionKey) return;
    if (
      activeSessionKey &&
      !savedScrollState.has(activeSessionKey) &&
      lockedRestoreTop === null &&
      el &&
      el.clientHeight > 0 &&
      el.scrollHeight > 0
    ) {
      savedScrollState.set(activeSessionKey, { top: lastScrollTop, follow });
    }
    activeSessionKey = nextKey;
    restoreScrollForSession(nextKey);
  });

  createEffect(() => {
    const items = p.items;
    void items.length;
    const last = items[items.length - 1];
    if (last?.kind === "turn") {
      void last.turn_id;
      void last.final_answer_markdown;
      void last.completion.state;
      void last.activity_groups.length;
    }
    if (!mounted || !el) return;
    if (lockedRestoreTop !== null) {
      applyLockedRestore();
      schedulePostLayoutScroll();
    } else if (follow) {
      pinToBottom();
      schedulePostLayoutScroll();
    }
  });

  onMount(() => {
    mounted = true;
    activeSessionKey = p.sessionKey;
    restoreScrollForSession(p.sessionKey);

    const observer = new ResizeObserver(() => {
      if (lockedRestoreTop !== null) {
        applyLockedRestore();
        return;
      }
      if (follow) {
        pinToBottom();
        schedulePostLayoutScroll();
      } else {
        restoreReadingAnchor();
        updateJumpPill();
      }
      scheduleMinimapUpdate();
    });
    observer.observe(content);
    observer.observe(el);
    const onImgLoad = () => {
      if (lockedRestoreTop !== null) {
        applyLockedRestore();
        return;
      }
      if (!follow) restoreReadingAnchor();
      else {
        pinToBottom();
        schedulePostLayoutScroll();
      }
    };
    el.addEventListener("load", onImgLoad, true);
    const onDetailsToggle = () => {
      if (lockedRestoreTop !== null) {
        applyLockedRestore();
        return;
      }
      if (follow) {
        pinToBottom();
        schedulePostLayoutScroll();
        scheduleMinimapUpdate();
      } else {
        restoreReadingAnchor();
      }
    };
    content.addEventListener("toggle", onDetailsToggle, true);
    const onResumeFollow = (ev: Event) => {
      const detail = (
        ev as CustomEvent<{ session_key?: string; if_following?: boolean }>
      ).detail;
      if (detail?.session_key && detail.session_key !== p.sessionKey) return;
      if (detail?.if_following && !follow) return;
      resumeFollow();
    };
    window.addEventListener("pt-resume-follow", onResumeFollow);
    const onPrepareHistoryPrepend = (ev: Event) => {
      const detail = (ev as CustomEvent<{ session_key?: string }>).detail;
      if (detail?.session_key && detail.session_key !== p.sessionKey) return;
      clearUserScrollIntent();
      clearLockedRestore();
      follow = false;
      captureReadingAnchor();
      persistScroll();
    };
    window.addEventListener("pt-prepare-history-prepend", onPrepareHistoryPrepend);
    const onRevealUpload = (ev: Event) => {
      const detail = (
        ev as CustomEvent<{
          session_key?: string;
          turn_id?: string;
          attachment_id?: string;
          attachment_index?: number;
        }>
      ).detail;
      if (!detail?.turn_id) return;
      if (detail.session_key && detail.session_key !== p.sessionKey) return;
      const turnEl = content.querySelector<HTMLElement>(
        `[data-turn="${CSS.escape(detail.turn_id)}"]`,
      );
      if (!turnEl) return;
      clearUserScrollIntent();
      clearLockedRestore();
      follow = false;
      const foldedOperator = turnEl.querySelector<HTMLElement>(
        ".operator.prompt-folded",
      );
      if (foldedOperator) {
        const toggle = turnEl.querySelector<HTMLButtonElement>(
          ".prompt-toggle[aria-expanded='false']",
        );
        toggle?.click();
      }
      const scrollTarget = () => {
        const idEsc = detail.attachment_id
          ? CSS.escape(detail.attachment_id)
          : "";
        const idxAttr =
          typeof detail.attachment_index === "number"
            ? `[data-attachment-index="${detail.attachment_index}"]`
            : "";
        const target =
          (idEsc && idxAttr
            ? turnEl.querySelector<HTMLElement>(
                `[data-attachment-id="${idEsc}"]${idxAttr}`,
              )
            : null) ??
          (idEsc
            ? turnEl.querySelector<HTMLElement>(
                `[data-attachment-id="${idEsc}"]`,
              )
            : null) ??
          (idxAttr ? turnEl.querySelector<HTMLElement>(idxAttr) : null) ??
          turnEl.querySelector<HTMLElement>("[data-prompt-images]") ??
          turnEl;
        target.scrollIntoView({ block: "center" });
        const dist = el.scrollHeight - el.scrollTop - el.clientHeight;
        follow = dist <= FOLLOW_SNAP_PX;
        setShowJumpPill(!follow && dist > JUMP_PILL_PX);
        lastScrollTop = el.scrollTop;
        if (!follow) captureReadingAnchor();
        persistScroll();
      };
      if (foldedOperator) {
        requestAnimationFrame(scrollTarget);
      } else {
        scrollTarget();
      }
    };
    window.addEventListener("pt-reveal-upload", onRevealUpload);
    const disposePaneHandle = registerPaneHandle({
      paneId: "chat",
      paneKind: "transcript",
      sessionKey: () => p.sessionKey,
      root: () => el,
      paneEl: () => el.closest<HTMLElement>("[data-pane]"),
      isActive: () => {
        const myPane = el.closest("[data-pane]");
        return (
          !!myPane &&
          !myPane.hasAttribute("hidden") &&
          myPane.getAttribute("data-pane") === "chat"
        );
      },
      aliases: () => ["chat", "transcript"],
      find: () => {
        openFindBar();
        return true;
      },
    });

    const disposeFindEscapeScope = registerInteractionScope({
      id: `transcript-find:${p.sessionKey ?? "chat"}`,
      layer: "pane",
      isActive: (e) => {
        if (hasOpenModal() || !findOpen()) return false;
        const myPane = el.closest("[data-pane]");
        if (!myPane || myPane.hasAttribute("hidden")) return false;
        if (myPane.querySelector("[data-rewind-confirm], .rewind-confirm")) {
          return false;
        }
        const shouldYieldEscape = (node: EventTarget | null) => {
          if (!(node instanceof Element)) return false;
          if (
            node.closest(
              ".cm-editor, [data-overview-popover], .suggestions-popover, [data-prompt-history-search], .prompt-history-search, [data-history-search], .history-search, .foot-pop, .context-menu, [data-rewind-confirm], .rewind-confirm",
            )
          ) {
            return true;
          }
          const overviewTrigger = node.closest("[data-overview-trigger]");
          if (
            overviewTrigger &&
            (overviewTrigger.getAttribute("aria-expanded") === "true" ||
              !!document.querySelector("[data-overview-popover]"))
          ) {
            return true;
          }
          const composeWrap = node.closest(".compose-wrap");
          if (
            composeWrap &&
            composeWrap.querySelector(
              '.suggestions-popover, .suggestions, [data-prompt-history-search], .prompt-history-search, [data-history-search], .history-search, .foot-pop, [role="listbox"], [role="menu"], [role="dialog"]',
            )
          ) {
            return true;
          }
          const pane = node.closest("[data-pane]");
          return !!pane && pane !== myPane;
        };
        return (
          !shouldYieldEscape(document.activeElement) &&
          !shouldYieldEscape(e.target)
        );
      },
      onEscape: () => {
        closeFindBar();
        return true;
      },
    });

    const onWindowKey = (e: KeyboardEvent) => {
      if (isImeEvent(e) || e.defaultPrevented || hasOpenModal()) return;
      if (
        findOpen() &&
        e.metaKey !== e.ctrlKey &&
        !e.altKey &&
        e.code === "KeyG"
      ) {
        const myPane = el.closest("[data-pane]");
        if (!myPane || myPane.hasAttribute("hidden")) return;
        if (myPane.getAttribute("data-pane") !== "chat") return;
        const active = document.activeElement;
        if (active instanceof HTMLIFrameElement) return;
        const isInFindBar = (node: EventTarget | null) =>
          node instanceof Element && !!node.closest("[data-find-bar]");
        const isForeignTarget = (node: EventTarget | null) => {
          if (!(node instanceof Element)) return false;
          const pane = node.closest("[data-pane]");
          if (pane && pane !== myPane) return true;
          if (node.closest("[data-find-bar]")) return false;
          return !!node.closest(
            '.cm-editor, [data-composer], .compose-wrap, .modal, .foot-pop, [role="menu"], [role="listbox"], [role="dialog"], input, textarea, select, [contenteditable]:not([contenteditable="false"])',
          );
        };
        const inFindBar = isInFindBar(active) || isInFindBar(e.target);
        if (e.ctrlKey && !inFindBar && isMacPlatform) return;
        if (isForeignTarget(active) || isForeignTarget(e.target)) return;
        e.preventDefault();
        e.stopPropagation();
        stepFind(e.shiftKey ? -1 : 1);
      }
    };
    window.addEventListener("keydown", onWindowKey, true);
    const paneEl = el.closest("[data-pane]");
    const isMainChat = !paneEl || paneEl.getAttribute("data-pane") === "chat";
    const disposePromptNav = isMainChat
      ? registerCommandHandlers({
          prevPrompt: () => {
            if (paneEl?.hasAttribute("hidden")) return false;
            jumpPrompt(-1);
          },
          nextPrompt: () => {
            if (paneEl?.hasAttribute("hidden")) return false;
            jumpPrompt(1);
          },
        })
      : undefined;
    const onPointerEnd = () => {
      if (!pointerScrolling) return;
      pointerScrolling = false;
      armUserScrollIntentTimer(150);
    };
    const onScrollEnd = () => {
      if (pointerScrolling) return;
      clearUserScrollIntent();
    };
    el.addEventListener("scrollend", onScrollEnd);
    window.addEventListener("pointerup", onPointerEnd);
    window.addEventListener("pointercancel", onPointerEnd);
    onCleanup(() => {
      disposePromptNav?.();
      observer.disconnect();
      clearUserScrollIntent();
      pointerScrolling = false;
      el.removeEventListener("scrollend", onScrollEnd);
      window.removeEventListener("pointerup", onPointerEnd);
      window.removeEventListener("pointercancel", onPointerEnd);
      el.removeEventListener("load", onImgLoad, true);
      content.removeEventListener("toggle", onDetailsToggle, true);
      window.removeEventListener("pt-resume-follow", onResumeFollow);
      window.removeEventListener("pt-prepare-history-prepend", onPrepareHistoryPrepend);
      window.removeEventListener("pt-reveal-upload", onRevealUpload);
      disposePaneHandle();
      disposeFindEscapeScope();
      window.removeEventListener("keydown", onWindowKey, true);
    });
  });

  const prompts = createMemo(() =>
    p.items.filter((t): t is Turn => t.kind === "turn" && !!t.user_prompt),
  );

  return (
    <div
      class="thread-wrap fill"
      ref={wrapEl}
      data-doc-hidden={docHidden() ? "true" : undefined}
    >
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
            classList={{
              "find-unmatched": Boolean(findQuery().trim()) && findTotal() === 0,
            }}
            aria-label="Find in conversation"
            placeholder="Find in conversation…"
            value={findQuery()}
            onInput={(e) => setFindQuery(e.currentTarget.value)}
            onKeyDown={(e) => {
              if (e.defaultPrevented || isImeEvent(e)) return;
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
          <small
            class="muted find-count"
            classList={{
              "find-unmatched": Boolean(findQuery().trim()) && findTotal() === 0,
            }}
            data-find-count
            data-find-unmatched={
              findQuery().trim() && findTotal() === 0 ? "true" : undefined
            }
          >
            {findQuery().trim()
              ? `${findTotal() ? findIdx() + 1 : 0} / ${findTotal()}`
              : ""}
          </small>
          <button
            type="button"
            class="find-case-btn"
            classList={{ chosen: findCaseSensitive() }}
            data-find-case
            title="Match case"
            aria-label="Match case"
            aria-pressed={findCaseSensitive()}
            onClick={() => setFindCaseSensitive((v) => !v)}
          >
            Aa
          </button>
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
          clearLockedRestore();
          if (e.deltaY < 0) {
            noteUserScrollIntent("up");
            if (
              follow &&
              el.scrollHeight > el.clientHeight + 1 &&
              el.scrollTop > 0
            ) {
              follow = false;
              persistScroll();
            }
          } else if (e.deltaY > 0) {
            noteUserScrollIntent("down");
            if (
              !follow &&
              el.scrollHeight - el.scrollTop - el.clientHeight <= FOLLOW_SNAP_PX
            ) {
              follow = true;
              setShowJumpPill(false);
              persistScroll();
            }
          }
        }}
        onPointerDown={(e) => {
          clearLockedRestore();
          if (e.target === el) {
            pointerScrolling = true;
            noteUserScrollIntent("any");
          }
        }}
        onTouchStart={(e) => {
          clearLockedRestore();
          lastTouchY = e.touches[0]?.clientY ?? null;
        }}
        onTouchMove={(e) => {
          const y = e.touches[0]?.clientY;
          if (y === undefined) return;
          if (lastTouchY !== null) {
            const dy = y - lastTouchY;
            if (dy > 1) {
              noteUserScrollIntent("up");
              if (
                follow &&
                el.scrollHeight > el.clientHeight + 1 &&
                el.scrollTop > 0
              ) {
                follow = false;
                persistScroll();
              }
            } else if (dy < -1) {
              noteUserScrollIntent("down");
              if (
                !follow &&
                el.scrollHeight - el.scrollTop - el.clientHeight <=
                  FOLLOW_SNAP_PX
              ) {
                follow = true;
                setShowJumpPill(false);
                persistScroll();
              }
            }
          }
          lastTouchY = y;
        }}
        onTouchEnd={() => {
          lastTouchY = null;
        }}
        onTouchCancel={() => {
          lastTouchY = null;
        }}
        onKeyDown={(e) => {
          if (e.metaKey || e.ctrlKey || e.altKey) return;
          if (!SCROLL_KEYS.has(e.key)) return;
          if (
            e.target instanceof Element &&
            e.target.closest(
              'input, textarea, select, [contenteditable]:not([contenteditable="false"])',
            )
          ) {
            return;
          }
          clearLockedRestore();
          const isUp =
            e.key === "ArrowUp" ||
            e.key === "PageUp" ||
            e.key === "Home" ||
            (e.key === " " && e.shiftKey);
          if (isUp) {
            noteUserScrollIntent("up");
            if (
              follow &&
              el.scrollHeight > el.clientHeight + 1 &&
              el.scrollTop > 0
            ) {
              follow = false;
              persistScroll();
            }
          } else {
            noteUserScrollIntent("down");
          }
        }}
        onScroll={() => {
          const prevScrollTop = lastScrollTop;
          const nextScrollTop = el.scrollTop;
          if (Math.abs(nextScrollTop - prevScrollTop) < 0.5) return;
          if (Math.abs(nextScrollTop - prevScrollTop) > 2 && summaryTip())
            clearTip();
          lastScrollTop = nextScrollTop;
          if (lockedRestoreTop !== null) {
            updateJumpPill();
            scheduleMinimapUpdate();
            return;
          }
          const distFromBottom =
            el.scrollHeight - nextScrollTop - el.clientHeight;
          const scrolledDown = nextScrollTop > prevScrollTop;
          const scrolledUp = nextScrollTop < prevScrollTop;
          const intent = userScrollIntent;
          const matchesIntent =
            intent !== null &&
            (intent === "any" ||
              (intent === "down" && scrolledDown) ||
              (intent === "up" && scrolledUp));
          if (matchesIntent) {
            armUserScrollIntentTimer(USER_SCROLL_INTENT_MS);
            if (follow && scrolledUp && distFromBottom > 1) {
              follow = false;
            } else if (
              !follow &&
              scrolledDown &&
              distFromBottom <= FOLLOW_SNAP_PX
            ) {
              follow = true;
            }
          }
          setShowJumpPill(!follow && distFromBottom > JUMP_PILL_PX);
          if (!follow && matchesIntent) captureReadingAnchor();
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
                        onExpandTable={(payload) => {
                          setModalTableCopied(false);
                          setExpandedTable(payload);
                        }}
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
                          return isTurnActivityExpanded(
                            turn.completion.state,
                            turn.turn_id,
                            liveExpanded(),
                            terminalExpanded(),
                          );
                        }}
                        onToggleActivity={(next) => {
                          const wasAtBottom =
                            follow ||
                            (!!el &&
                              el.scrollHeight - el.scrollTop - el.clientHeight <=
                                FOLLOW_SNAP_PX);
                          const turn = (
                            e() as Extract<DisplayEntry, { kind: "turn" }>
                          ).turn;
                          const currentlyStored = isTurnActivityExpanded(
                            turn.completion.state,
                            turn.turn_id,
                            liveExpanded(),
                            terminalExpanded(),
                          );
                          if (next.dismissFindReveal) {
                            setFindDismissedTurns((prev) => {
                              if (prev.has(turn.turn_id)) return prev;
                              const copy = new Set(prev);
                              copy.add(turn.turn_id);
                              return copy;
                            });
                          } else {
                            setFindDismissedTurns((prev) => {
                              if (!prev.has(turn.turn_id)) return prev;
                              const copy = new Set(prev);
                              copy.delete(turn.turn_id);
                              return copy;
                            });
                          }
                          if (next.clearSearchJumpReveal) {
                            setSearchJumpRevealTurnId((cur) =>
                              cur === turn.turn_id ? null : cur,
                            );
                          }
                          if (next.nextStoredExpanded !== currentlyStored) {
                            if (turn.completion.state === "in_progress") {
                              setLiveExpanded((prev) => ({
                                ...prev,
                                [turn.turn_id]: next.nextStoredExpanded,
                              }));
                            } else {
                              setTerminalExpanded((prev) => {
                                const updated = {
                                  ...prev,
                                  [turn.turn_id]: next.nextStoredExpanded,
                                };
                                if (p.sessionKey)
                                  savedTerminalExpanded.set(
                                    p.sessionKey,
                                    updated,
                                  );
                                return updated;
                              });
                            }
                          }
                          if (el && wasAtBottom) {
                            clearLockedRestore();
                            follow = true;
                            pinToBottom();
                            schedulePostLayoutScroll();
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
                        findDismissedActivity={() =>
                          findDismissedTurns().has(
                            (
                              e() as Extract<DisplayEntry, { kind: "turn" }>
                            ).turn.turn_id,
                          )
                        }
                        searchJumpRevealActivity={() =>
                          searchJumpRevealTurnId() ===
                          (
                            e() as Extract<DisplayEntry, { kind: "turn" }>
                          ).turn.turn_id
                        }
                        revealPrompt={() => {
                          const id = (e() as Extract<DisplayEntry, { kind: "turn" }>).turn.turn_id;
                          return searchPromptId() === id ||
                            (findReveals().promptTurns.has(id) && !findDismissedPrompts().has(id));
                        }}
                        dismissPromptReveal={(id) => {
                          if (searchPromptId() === id) setSearchPromptId(null);
                          if (findReveals().promptTurns.has(id)) {
                            setFindDismissedPrompts(prev => new Set(prev).add(id));
                          }
                        }}
                        findOpenIds={() => findReveals().openIds}
                        searchHighlighted={() =>
                          searchHighlightTurnId() ===
                          (
                            e() as Extract<DisplayEntry, { kind: "turn" }>
                          ).turn.turn_id
                        }
                        minimapHighlighted={() =>
                          minimapFlashTurnId() ===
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
                        onOpenJob={p.onOpenJob}
                        loadLocalImage={p.loadLocalImage}
                        onViewWorkingCopyDiff={p.onViewWorkingCopyDiff}
                        openArtifactTicket={p.openArtifactTicket}
                        revokeArtifactTicket={p.revokeArtifactTicket}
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
                      <details
                        class="unknown-wire-card error"
                        data-unknown-wire-card
                      >
                        <summary class="tool-summary">
                          <ChevronRight class="disclosure" />
                          <span class="summary-text">
                            {formatUnknownWireSummary(
                              (
                                e() as Extract<
                                  DisplayEntry,
                                  { kind: "unknown" }
                                >
                              ).item.diagnostic,
                            )}
                          </span>
                        </summary>
                        <Json
                          value={formatUnknownWireValue(
                            (
                              e() as Extract<DisplayEntry, { kind: "unknown" }>
                            ).item,
                          )}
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
      <Show when={jumpPillMounted()}>
        <button
          type="button"
          class="jump-latest"
          classList={{ "is-exiting": jumpPillExiting() }}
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
          <Portal
            mount={
              wrapEl?.closest<HTMLElement>(".shell") ??
              document.querySelector<HTMLElement>(".shell") ??
              document.body
            }
          >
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
          </Portal>
        )}
      </Show>
      <Show when={prompts().length > 1}>
        <div class="minimap" data-ui-control>
          <For each={prompts()}>
            {(t) => {
              const previewText = () =>
                singleLine(
                  formatPromptPlainText(t.user_prompt?.text || ""),
                ).slice(0, 120);
              const showPreview = (btn: HTMLElement) => {
                const r = btn.getBoundingClientRect();
                const wrapRect = wrapEl?.getBoundingClientRect();
                setMinimapPreview({
                  text: previewText(),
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
                  aria-label={("Jump to " + previewText()).slice(0, 120)}
                  onMouseEnter={(ev) => showPreview(ev.currentTarget)}
                  onMouseLeave={() => setMinimapPreview(null)}
                  onFocus={(ev) => showPreview(ev.currentTarget)}
                  onBlur={() => setMinimapPreview(null)}
                  onClick={() => jumpToTurn(t.turn_id)}
                />
              );
            }}
          </For>
        </div>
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
      </Show>
      <Show when={expandedTable()}>
        {(et) => (
          <Modal
            backdropClass="overlay table-modal-overlay"
            dialogClass="modal table-modal"
            ariaLabel="Expanded table"
            restoreFocus={() => et().opener ?? null}
            onClose={() => setExpandedTable(null)}
            dialogRef={(dlg) => {
              dlg.setAttribute("data-table-modal", "true");
            }}
          >
            <div class="table-modal-head">
              <span class="table-modal-title">Table</span>
              <div class="table-modal-actions">
                <button
                  type="button"
                  class="msg-action table-modal-copy"
                  classList={{ copied: modalTableCopied() }}
                  data-table-modal-copy
                  aria-label="Copy table"
                  title={modalTableCopied() ? "Copied" : "Copy table"}
                  onClick={async () => {
                    const ok = await copyTextWithNotice(et().markdown);
                    if (!ok) return;
                    clearTimeout(modalTableCopyTimer);
                    setModalTableCopied(true);
                    modalTableCopyTimer = window.setTimeout(
                      () => setModalTableCopied(false),
                      1400,
                    );
                  }}
                >
                  <Show when={modalTableCopied()} fallback={<Copy />}>
                    <Check />
                  </Show>
                  <span>{modalTableCopied() ? "Copied" : "Copy table"}</span>
                </button>
                <button
                  type="button"
                  class="table-modal-close"
                  data-table-modal-close
                  aria-label="Close expanded table"
                  title="Close"
                  onClick={() => setExpandedTable(null)}
                >
                  <X />
                </button>
              </div>
            </div>
            <div
              class="table-modal-body"
              data-table-modal-body
              onClick={(e) =>
                handleMarkdownClick(e, {
                  onOpenFileLink: et().onOpenFileLink,
                })
              }
              ref={(host) => {
                host.textContent = "";
                host.append(et().table);
              }}
            />
          </Modal>
        )}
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
      <summary class="tool-summary">
        <ChevronRight class="disclosure" />
        <span class="summary-text">{p.marker().label}</span>
      </summary>
      <NoticeDetail detail={p.marker().detail} label={p.marker().label} />
    </details>
  );
}
