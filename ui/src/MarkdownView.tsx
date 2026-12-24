import { Show, createEffect, createMemo, createSignal, onCleanup, onMount } from "solid-js";
import DOMPurify from "dompurify";
import { marked } from "marked";
import { ChevronDown, ChevronUp, X } from "lucide-solid";
import type { SessionViewSnapshot } from "./bridge-contract";
import type { Live } from "./live";
import { fsTarget } from "./FileTree";
import { decorateFencedCodeBlocks } from "./codeHighlight";
import { mountMermaidBlock } from "./mermaidBlock";
import { openExternalUrl } from "./transport";
import { hasOpenModal } from "./Modal";
import { isImeEvent } from "./keys";
import { registerInteractionScope } from "./interactionScope";
import { registerPaneHandle } from "./paneRouter";

export type MarkdownViewProps = {
  content: string;
  relPath: string;
  client: Live;
  view: SessionViewSnapshot;
  active?: boolean;
  paneId?: string;
  onOpenFile?: (relPath: string, opts?: { line?: number; pin?: boolean }) => void;
  onScrollerReady?: (el: HTMLElement | undefined) => void;
};

const MARKDOWN_EXTS = new Set(["md", "markdown"]);
const CALLOUT_LABELS: Record<string, string> = {
  note: "Note", tip: "Tip", important: "Important", warning: "Warning", caution: "Caution",
};
const CALLOUT_RE = /^\s*\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\](?:[ \t]+([^\n]*))?(?:\r?\n|$)/i;
const ALLOWED_TAGS = [
  "p", "ul", "ol", "li", "pre", "code", "kbd", "em", "strong", "blockquote",
  "hr", "br", "h1", "h2", "h3", "h4", "h5", "h6", "table", "thead", "tbody",
  "th", "tr", "td", "a", "del", "sup", "sub", "details", "summary", "img", "input",
];
const ALLOWED_ATTR = [
  "href", "title", "start", "class", "src", "alt", "width", "height", "type", "checked", "disabled", "align",
];
// Allow http(s) URLs, fragments, and relative repo paths (including path:line),
// while rejecting javascript:, vbscript:, data:, file:, blob:, etc.
const ALLOWED_URI_REGEXP =
  /^(?:https?:\/\/[^\s]+|(?!(?:javascript|vbscript|data|file|blob|about)\s*:)(?:[^:\s]+(?::\d+(?::\d+)?)?(?:#[^\s]*)?|#[^\s]*))$/i;

export const MAX_MARKDOWN_IMAGE_CONCURRENCY = 4;

export interface PendingMarkdownImage {
  img: Pick<HTMLImageElement, "isConnected" | "setAttribute" | "src">;
  primaryPath: string;
  fallbackPath: string | null;
}

export interface MarkdownImageRpcResult {
  mime?: string | null;
  data_base64?: string | null;
}

export async function loadMarkdownImages(
  pendingImages: readonly PendingMarkdownImage[],
  readImage: (relPath: string) => Promise<MarkdownImageRpcResult>,
  isCurrent: () => boolean,
  maxConcurrency = MAX_MARKDOWN_IMAGE_CONCURRENCY,
): Promise<void> {
  if (pendingImages.length === 0 || !isCurrent()) return;

  // Group DOM elements that share identical primary/fallback resolution so we
  // only resolve each distinct path pair once per render pass.
  const groups = new Map<
    string,
    {
      primaryPath: string;
      fallbackPath: string | null;
      imgs: PendingMarkdownImage["img"][];
    }
  >();
  for (const item of pendingImages) {
    const key = `${item.primaryPath}\0${item.fallbackPath ?? ""}`;
    let group = groups.get(key);
    if (!group) {
      group = {
        primaryPath: item.primaryPath,
        fallbackPath: item.fallbackPath,
        imgs: [],
      };
      groups.set(key, group);
    }
    group.imgs.push(item.img);
  }

  // Deduplicate individual canonical image paths across both primary and
  // fallback lookups, sharing in-flight promises and resolved results.
  const pathCache = new Map<string, Promise<string | null>>();
  const fetchCanonicalPath = (candidate: string): Promise<string | null> => {
    const cached = pathCache.get(candidate);
    if (cached) return cached;
    const promise = (async () => {
      if (!isCurrent()) return null;
      try {
        const res = await readImage(candidate);
        if (res?.mime && /^image\//i.test(res.mime) && res.data_base64) {
          return `data:${res.mime};base64,${res.data_base64}`;
        }
      } catch {
        // Treat read errors as missing so fallback candidates can be tried.
      }
      return null;
    })();
    pathCache.set(candidate, promise);
    return promise;
  };

  const groupList = Array.from(groups.values());
  let nextIndex = 0;
  const workerCount = Math.max(1, Math.min(maxConcurrency, groupList.length));

  const runWorker = async () => {
    while (isCurrent()) {
      const idx = nextIndex;
      if (idx >= groupList.length) return;
      nextIndex += 1;

      const group = groupList[idx]!;
      if (!group.imgs.some((img) => img.isConnected)) continue;

      const paths = group.fallbackPath
        ? [group.primaryPath, group.fallbackPath]
        : [group.primaryPath];

      let loadedPath: string | null = null;
      let loadedDataUrl: string | null = null;
      for (const candidate of paths) {
        if (!isCurrent()) return;
        const dataUrl = await fetchCanonicalPath(candidate);
        if (!isCurrent()) return;
        if (dataUrl) {
          loadedPath = candidate;
          loadedDataUrl = dataUrl;
          break;
        }
      }

      if (!isCurrent()) return;
      for (const img of group.imgs) {
        if (!img.isConnected) continue;
        if (loadedPath && loadedDataUrl) {
          img.setAttribute("data-md-image-loaded", loadedPath);
          img.src = loadedDataUrl;
        } else {
          img.setAttribute("data-md-image-error", "true");
        }
      }
    }
  };

  await Promise.all(Array.from({ length: workerCount }, () => runWorker()));
}

export function isMarkdownRelPath(relPath: string): boolean {
  const clean = relPath.split(/[?#]/)[0] ?? "";
  const dot = clean.lastIndexOf(".");
  return dot > 0 && MARKDOWN_EXTS.has(clean.slice(dot + 1).toLowerCase());
}

function splitYamlFrontmatter(raw: string): { frontmatter: string | null; body: string } {
  if (!raw.startsWith("---")) return { frontmatter: null, body: raw };
  const match = raw.match(/^---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/);
  if (match) return { frontmatter: match[1], body: raw.slice(match[0].length) };
  const empty = raw.match(/^---[ \t]*\r?\n---[ \t]*(?:\r?\n|$)/);
  return empty ? { frontmatter: "", body: raw.slice(empty[0].length) } : { frontmatter: null, body: raw };
}

export function dirOf(relPath: string): string {
  const idx = relPath.lastIndexOf("/");
  return idx >= 0 ? relPath.slice(0, idx) : "";
}

export function normalizeRepoPath(baseDir: string, target: string): string | null {
  const parts: string[] = [];
  if (!target.startsWith("/") && baseDir) {
    for (const seg of baseDir.split("/")) if (seg) parts.push(seg);
  }
  const clean = target.startsWith("/") ? target.slice(1) : target;
  for (const seg of clean.split("/")) {
    if (!seg || seg === ".") continue;
    if (seg === "..") {
      if (parts.length === 0) return null;
      parts.pop();
    } else parts.push(seg);
  }
  return parts.length > 0 ? parts.join("/") : null;
}

type ParsedLinkTarget = {
  rawPath: string;
  line?: number;
  explicitRelative: boolean;
  explicitRoot: boolean;
};

export function parseRelativeLinkHref(href: string): ParsedLinkTarget | null {
  const trimmed = href.trim();
  if (!trimmed || trimmed.startsWith("#") || trimmed.startsWith("//")) return null;
  if (/^[a-z][a-z0-9+.-]*:/i.test(trimmed) && !/^[^/\\:]+:\d+(?::\d+)?(?:#.*)?$/.test(trimmed)) {
    return null;
  }
  let pathPart = trimmed;
  let line: number | undefined;
  const hashIdx = pathPart.indexOf("#");
  if (hashIdx >= 0) {
    const lineMatch = pathPart.slice(hashIdx + 1).match(/^L(\d+)(?:-L?\d+)?$/i);
    pathPart = pathPart.slice(0, hashIdx);
    if (lineMatch) {
      const n = Number(lineMatch[1]);
      if (Number.isFinite(n) && n >= 1) line = n;
    }
  }
  const queryIdx = pathPart.indexOf("?");
  if (queryIdx >= 0) pathPart = pathPart.slice(0, queryIdx);
  const colonMatch = pathPart.match(/^(.*?):([1-9]\d*)(?::([1-9]\d*))?$/);
  if (colonMatch) {
    pathPart = colonMatch[1];
    if (line === undefined) {
      const n = Number(colonMatch[2]);
      if (Number.isFinite(n) && n >= 1) line = n;
    }
  }
  try { pathPart = decodeURIComponent(pathPart); } catch { /* keep raw */ }
  if (!pathPart) return null;
  return {
    rawPath: pathPart,
    line,
    explicitRelative: pathPart.startsWith("./") || pathPart.startsWith("../"),
    explicitRoot: pathPart.startsWith("/"),
  };
}

function enhanceCallouts(fragment: DocumentFragment) {
  for (const bq of Array.from(fragment.querySelectorAll("blockquote"))) {
    const firstP = bq.firstElementChild;
    if (!firstP || firstP.tagName !== "P") continue;
    const firstNode = firstP.firstChild;
    if (!firstNode || firstNode.nodeType !== Node.TEXT_NODE) continue;
    const text = firstNode.textContent ?? "";
    const match = text.match(CALLOUT_RE);
    if (!match) continue;
    const kind = match[1].toLowerCase();
    const label = match[2]?.trim() || CALLOUT_LABELS[kind] || kind;
    bq.classList.add("md-callout", `md-callout-${kind}`);
    bq.setAttribute("data-callout", kind);
    const rest = text.slice(match[0].length);
    if (rest) firstNode.textContent = rest;
    else {
      firstNode.remove();
      if (firstP.firstChild?.nodeName === "BR") firstP.firstChild.remove();
    }
    if (!firstP.textContent?.trim() && firstP.children.length === 0) firstP.remove();
    const titleEl = document.createElement("div");
    titleEl.className = "md-callout-title";
    titleEl.setAttribute("data-callout-title", kind);
    titleEl.textContent = label;
    bq.prepend(titleEl);
  }
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function MarkdownView(p: MarkdownViewProps) {
  let wrapEl: HTMLDivElement | undefined;
  let scrollerEl: HTMLDivElement | undefined;
  let bodyEl: HTMLDivElement | undefined;
  let findInputEl: HTMLInputElement | undefined;
  let renderSeq = 0;

  const [findOpen, setFindOpen] = createSignal(false);
  const [findQuery, setFindQuery] = createSignal("");
  const [findCaseSensitive, setFindCaseSensitive] = createSignal(false);
  const [findIdx, setFindIdx] = createSignal(0);
  const [findTotal, setFindTotal] = createSignal(0);
  const [renderVersion, setRenderVersion] = createSignal(0);

  let findRanges: Range[] = [];
  let lastFindQuery = "";
  let lastFindCaseSensitive = false;

  const parsed = createMemo(() => splitYamlFrontmatter(p.content));

  function clearFindHighlights() {
    try {
      const hl = (CSS as unknown as { highlights?: Map<string, unknown> }).highlights;
      hl?.delete("pt-md-find");
      hl?.delete("pt-md-find-current");
    } catch {
      // Optional CSS Custom Highlight API.
    }
  }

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
        hlMap.set("pt-md-find", new hlCtor(...findRanges));
        hlMap.set("pt-md-find-current", new hlCtor(r));
      }
    } catch {
      // Optional CSS Custom Highlight API.
    }
  }

  function scrollFindRangeIntoView(idx: number) {
    const r = findRanges[idx];
    if (!r || !scrollerEl) return;
    paintFindHighlights(idx);
    const rect = r.getBoundingClientRect();
    const box = scrollerEl.getBoundingClientRect();
    if (rect.height === 0 && rect.width === 0) return;
    if (rect.top < box.top + 40 || rect.bottom > box.bottom - 32) {
      scrollerEl.scrollTop += rect.top - box.top - scrollerEl.clientHeight * 0.4;
    }
  }

  function recomputeFindMatches(scrollToMatch: boolean) {
    clearFindHighlights();
    findRanges = [];
    const rawQ = findOpen() ? findQuery().trim() : "";
    const caseSensitive = findCaseSensitive();
    if (!rawQ || !scrollerEl) {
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
    const re = new RegExp(escapeRegExp(rawQ), caseSensitive ? "g" : "gi");
    const root = scrollerEl.querySelector<HTMLElement>(".md-view-inner") ?? bodyEl ?? scrollerEl;
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
      acceptNode(node) {
        const parent = node.parentElement;
        if (!parent) return NodeFilter.FILTER_REJECT;
        if (parent.closest("[data-ui-control], [data-find-bar], script, style")) {
          return NodeFilter.FILTER_REJECT;
        }
        const details = parent.closest("details");
        if (details && !details.open && !parent.closest("summary")) {
          return NodeFilter.FILTER_REJECT;
        }
        return NodeFilter.FILTER_ACCEPT;
      },
    });
    const BLOCK_SELECTOR =
      "p, li, pre, td, th, h1, h2, h3, h4, h5, h6, blockquote, summary, .md-callout-title";
    const blocks: Array<{ block: Element; nodes: Text[] }> = [];
    while (walker.nextNode()) {
      const textNode = walker.currentNode as Text;
      if (!textNode.data.length) continue;
      const block = textNode.parentElement?.closest(BLOCK_SELECTOR) ?? root;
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

  function stepFind(delta: 1 | -1) {
    if (!findRanges.length) return;
    const next = (findIdx() + delta + findRanges.length) % findRanges.length;
    setFindIdx(next);
    scrollFindRangeIntoView(next);
  }

  function openFindBar() {
    if (!findOpen()) {
      setFindOpen(true);
    }
    queueMicrotask(() => {
      findInputEl?.focus();
      findInputEl?.select();
    });
  }

  function closeFindBar() {
    setFindOpen(false);
    clearFindHighlights();
    findRanges = [];
    setFindTotal(0);
    setFindIdx(0);
    scrollerEl?.focus({ preventScroll: true });
  }

  createEffect(() => {
    if (p.active === false) {
      clearFindHighlights();
      return;
    }
    if (!findOpen()) {
      lastFindQuery = "";
      clearFindHighlights();
      return;
    }
    void findQuery();
    void findCaseSensitive();
    void renderVersion();
    queueMicrotask(() => recomputeFindMatches(false));
  });

  onMount(() => {
    const scopeRoot = (): HTMLElement | null =>
      wrapEl?.closest<HTMLElement>("[data-file-viewer]") ?? wrapEl ?? null;

    const onWindowKeyDown = (e: KeyboardEvent) => {
      if (isImeEvent(e) || e.defaultPrevented || p.active === false) return;
      const root = scopeRoot();
      if (!root) return;
      const target = e.target as Node | null;
      const activeEl = document.activeElement;
      const inScope =
        (target instanceof Node && root.contains(target)) ||
        (activeEl instanceof Node && root.contains(activeEl));
      const isNeutralFocus =
        !activeEl ||
        activeEl === document.body ||
        activeEl === document.documentElement;

      if (
        findOpen() &&
        (inScope || isNeutralFocus) &&
        (e.metaKey || e.ctrlKey) &&
        !e.altKey &&
        e.code === "KeyG"
      ) {
        e.preventDefault();
        e.stopPropagation();
        stepFind(e.shiftKey ? -1 : 1);
      }
    };

    const disposePaneHandle = registerPaneHandle({
      paneId: p.paneId ?? "markdown",
      paneKind: "markdown",
      sessionKey: () => p.view.session_key,
      root: () => scopeRoot() ?? null,
      paneEl: () => scopeRoot()?.closest<HTMLElement>("[data-pane]") ?? null,
      isActive: () => {
        if (p.active === false) return false;
        const root = scopeRoot();
        if (!root) return false;
        const myPane = root.closest("[data-pane]");
        return !myPane?.hasAttribute("hidden");
      },
      aliases: () => (p.paneId ? [p.paneId, "markdown"] : ["markdown"]),
      find: () => {
        openFindBar();
        return true;
      },
    });

    const disposeEscapeScope = registerInteractionScope({
      id: `markdown-find:${p.paneId ?? p.relPath}`,
      layer: "pane",
      isActive: (e) => {
        if (hasOpenModal() || p.active === false || !findOpen()) return false;
        const root = scopeRoot();
        if (!root) return false;
        const target = e.target as Node | null;
        const activeEl = document.activeElement;
        const inScope =
          (target instanceof Node && root.contains(target)) ||
          (activeEl instanceof Node && root.contains(activeEl));
        const isNeutralFocus =
          !activeEl ||
          activeEl === document.body ||
          activeEl === document.documentElement;
        return inScope || isNeutralFocus;
      },
      onEscape: () => {
        closeFindBar();
        return true;
      },
    });

    window.addEventListener("keydown", onWindowKeyDown, true);
    onCleanup(() => {
      window.removeEventListener("keydown", onWindowKeyDown, true);
      disposePaneHandle();
      disposeEscapeScope();
    });
  });

  createEffect(() => {
    const body = parsed().body;
    const relPath = p.relPath;
    const target = fsTarget(p.client, p.view);
    if (!bodyEl) return;

    const seq = ++renderSeq;
    const rawHtml = marked.parse(body, { async: false, gfm: true, breaks: false });
    const fragment = DOMPurify.sanitize(rawHtml, {
      ALLOWED_TAGS, ALLOWED_ATTR, ALLOW_DATA_ATTR: false, ALLOWED_URI_REGEXP, RETURN_DOM_FRAGMENT: true,
    }) as unknown as DocumentFragment;

    // Restrict classes strictly to language-* on <code>.
    for (const el of Array.from(fragment.querySelectorAll("[class]"))) {
      if (el.tagName === "CODE") {
        const lang = el.className.match(/\blanguage-([a-zA-Z0-9_+-]+)/);
        if (lang) el.className = `language-${lang[1]}`;
        else el.removeAttribute("class");
      } else el.removeAttribute("class");
    }

    // Translate GFM table column alignment to classes only on <th>/<td>.
    for (const el of Array.from(fragment.querySelectorAll("[align]"))) {
      const align = (el.getAttribute("align") ?? "").trim().toLowerCase();
      el.removeAttribute("align");
      if ((el.tagName === "TH" || el.tagName === "TD") && (align === "left" || align === "center" || align === "right")) {
        el.classList.add(`md-align-${align}`);
      }
    }

    // Lock down <input> strictly to disabled GFM task-list checkboxes.
    for (const input of Array.from(fragment.querySelectorAll("input"))) {
      if (input.getAttribute("type")?.toLowerCase() !== "checkbox") {
        input.remove();
        continue;
      }
      input.disabled = true;
      input.setAttribute("aria-disabled", "true");
      input.classList.add("md-task-checkbox");
      const li = input.closest("li");
      if (li) {
        li.classList.add("md-task-item");
        li.parentElement?.classList.add("md-task-list");
      }
    }

    enhanceCallouts(fragment);

    // Strip raw image src before DOM attachment to block external fetches & tracking.
    const baseDir = dirOf(relPath);
    const pendingImages: Array<{ img: HTMLImageElement; primaryPath: string; fallbackPath: string | null }> = [];
    for (const img of Array.from(fragment.querySelectorAll("img"))) {
      const rawSrc = (img.getAttribute("src") ?? "").trim();
      img.removeAttribute("src");
      img.classList.add("md-img");
      if (!rawSrc || /^https?:\/\//i.test(rawSrc) || rawSrc.startsWith("//")) {
        const badge = document.createElement("span");
        badge.className = "md-img-blocked muted";
        badge.setAttribute("data-md-image-blocked", "true");
        const alt = img.getAttribute("alt")?.trim();
        badge.textContent = alt ? `[External image blocked: ${alt}]` : "[External image blocked]";
        img.replaceWith(badge);
        continue;
      }
      const parsedSrc = parseRelativeLinkHref(rawSrc);
      if (!parsedSrc) { img.remove(); continue; }
      const primary = normalizeRepoPath(baseDir, parsedSrc.rawPath);
      const fallback = !parsedSrc.explicitRelative && !parsedSrc.explicitRoot && baseDir
        ? normalizeRepoPath("", parsedSrc.rawPath)
        : null;
      if (!primary && !fallback) { img.remove(); continue; }
      const chosenPrimary = primary ?? fallback!;
      img.setAttribute("data-md-image", chosenPrimary);
      pendingImages.push({
        img,
        primaryPath: chosenPrimary,
        fallbackPath: primary && fallback && fallback !== primary ? fallback : null,
      });
    }

    for (const a of Array.from(fragment.querySelectorAll("a"))) {
      const href = (a.getAttribute("href") ?? "").trim();
      if (!href) {
        a.removeAttribute("href");
        continue;
      }
      if (/^https?:\/\//i.test(href)) {
        a.classList.add("external-link");
        a.setAttribute("data-external-url", "true");
        a.rel = "noopener noreferrer";
      } else if (href.startsWith("#")) {
        a.setAttribute("data-md-anchor", href.slice(1));
      } else if (parseRelativeLinkHref(href)) {
        a.classList.add("md-file-link");
        a.setAttribute("data-md-file-link", href);
      } else a.removeAttribute("href");
    }

    bodyEl.replaceChildren(fragment);
    decorateFencedCodeBlocks(bodyEl, {
      highlightNow: true,
      onMermaid: (pre, source) => {
        mountMermaidBlock(pre, source);
        return true;
      },
    });
    setRenderVersion((n) => n + 1);

    void loadMarkdownImages(
      pendingImages,
      (rel_path) =>
        p.client.call({ type: "fs_read_image", ...target, rel_path }),
      () => seq === renderSeq,
    );
  });

  onCleanup(() => {
    renderSeq += 1;
    clearFindHighlights();
    p.onScrollerReady?.(undefined);
  });

  async function handleRelativeLinkClick(href: string) {
    const parsedLink = parseRelativeLinkHref(href);
    if (!parsedLink || !p.onOpenFile) return;
    const baseDir = dirOf(p.relPath);
    const primary = normalizeRepoPath(baseDir, parsedLink.rawPath);
    const fallback = !parsedLink.explicitRelative && !parsedLink.explicitRoot && baseDir
      ? normalizeRepoPath("", parsedLink.rawPath)
      : null;
    if (!primary && !fallback) return;
    if (!fallback || primary === fallback) {
      p.onOpenFile(primary ?? fallback!, { line: parsedLink.line });
      return;
    }
    try {
      const list = await p.client.call({ type: "fs_list", ...fsTarget(p.client, p.view), rel_path: dirOf(primary!) });
      if (list.entries.some((entry) => entry.rel_path === primary)) {
        p.onOpenFile(primary!, { line: parsedLink.line });
        return;
      }
    } catch { /* fall back to repo root */ }
    p.onOpenFile(fallback, { line: parsedLink.line });
  }

  return (
    <div class="md-view-wrap" ref={wrapEl}>
      <Show when={findOpen()}>
        <div
          class="find-bar row"
          role="search"
          aria-label="Find in document"
          data-md-find-bar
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
            aria-label="Find in document"
            placeholder="Find in document…"
            value={findQuery()}
            onInput={(e) => setFindQuery(e.currentTarget.value)}
            onKeyDown={(e) => {
              if (isImeEvent(e)) return;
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
            data-find-prev
            title="Previous match (⇧⌘G)"
            aria-label="Previous match"
            onClick={() => stepFind(-1)}
          >
            <ChevronUp />
          </button>
          <button
            type="button"
            data-find-next
            title="Next match (⌘G)"
            aria-label="Next match"
            onClick={() => stepFind(1)}
          >
            <ChevronDown />
          </button>
          <button
            type="button"
            data-find-close
            title="Close (Esc)"
            aria-label="Close find"
            onClick={closeFindBar}
          >
            <X />
          </button>
        </div>
      </Show>
      <div
        class="scroll md-view"
        tabindex="-1"
        data-markdown-view
        data-md-path={p.relPath}
        ref={(el) => { scrollerEl = el; p.onScrollerReady?.(el); }}
        onClick={(e) => {
          const a = (e.target as HTMLElement).closest("a");
          if (!a || !scrollerEl?.contains(a)) return;
          e.preventDefault();
          e.stopPropagation();
          const href = (a.getAttribute("href") ?? "").trim();
          if (!href) return;
          if (/^https?:\/\//i.test(href)) return openExternalUrl(href);
          if (href.startsWith("#")) {
            const slug = href.slice(1).toLowerCase();
            for (const h of Array.from(bodyEl?.querySelectorAll<HTMLElement>("h1,h2,h3,h4,h5,h6") ?? [])) {
              const id = (h.textContent ?? "").trim().toLowerCase().replace(/[^\w\s-]/g, "").replace(/\s+/g, "-");
              if (id === slug) { h.scrollIntoView({ block: "start" }); break; }
            }
            return;
          }
          void handleRelativeLinkClick(href);
        }}
      >
        <div class="md-view-inner">
          <Show when={parsed().frontmatter !== null}>
            <details class="md-frontmatter" data-md-frontmatter>
              <summary>Frontmatter</summary>
              <pre class="mono md-frontmatter-code">{parsed().frontmatter}</pre>
            </details>
          </Show>
          <div class="markdown md-body" data-md-body ref={bodyEl} />
        </div>
      </div>
    </div>
  );
}
