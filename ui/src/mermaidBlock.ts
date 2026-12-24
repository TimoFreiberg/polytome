import DOMPurify from "dompurify";
import { copyTextWithNotice } from "./model";

const COPY_SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" class="lucide"><rect width="14" height="14" x="8" y="8" rx="2" ry="2"/><path d="M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2"/></svg>';
const CHECK_SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" class="lucide"><path d="M20 6 9 17l-5-5"/></svg>';

let mermaidSeq = 0;
let mermaidModulePromise: Promise<typeof import("mermaid")> | null = null;
let lastInitializedTheme: string | null = null;

function isLightVariant(): boolean {
  if (typeof document === "undefined") return false;
  return !!document.querySelector('.shell[data-variant="light"]');
}

async function getMermaid() {
  if (!mermaidModulePromise) {
    mermaidModulePromise = import("mermaid");
  }
  const mod = await mermaidModulePromise;
  const mermaid = mod.default;
  const theme = isLightVariant() ? "default" : "dark";
  if (lastInitializedTheme !== theme) {
    mermaid.initialize({
      startOnLoad: false,
      securityLevel: "strict",
      htmlLabels: false,
      flowchart: { htmlLabels: false },
      theme,
      fontFamily: "var(--sans)",
    } as Parameters<typeof mermaid.initialize>[0]);
    lastInitializedTheme = theme;
  }
  return mermaid;
}

const FORBIDDEN_SVG_TAGS = new Set([
  "foreignobject",
  "style",
  "script",
  "iframe",
  "object",
  "embed",
  "link",
  "form",
  "input",
]);

const LOCAL_FRAGMENT_RE = /^#[^#\s'"]+$/;
const URL_FUNC_RE = /url\s*\(([^)]*)\)/gi;
const UNSAFE_CSS_DECL_RE = /expression\s*\(|@import|-moz-binding|behavior\s*:|\\/i;

function isLocalFragmentUrl(raw: string): boolean {
  const trimmed = raw.trim().replace(/^(['"])(.*)\1$/, "$2").trim();
  return LOCAL_FRAGMENT_RE.test(trimmed);
}

function hasOnlyLocalUrlRefs(value: string): boolean {
  if (value.includes("\\")) return false;
  URL_FUNC_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = URL_FUNC_RE.exec(value)) !== null) {
    if (!isLocalFragmentUrl(match[1] ?? "")) {
      return false;
    }
  }
  return true;
}

function sanitizeInlineStyle(styleValue: string): string {
  const safeDecls: string[] = [];
  for (const part of styleValue.split(";")) {
    const decl = part.trim();
    if (!decl) continue;
    if (UNSAFE_CSS_DECL_RE.test(decl)) continue;
    if (/url\s*\(/i.test(decl) && !hasOnlyLocalUrlRefs(decl)) continue;
    safeDecls.push(decl);
  }
  return safeDecls.join("; ");
}

export function sanitizeMermaidSvg(rawSvg: string): string {
  const fragment = DOMPurify.sanitize(rawSvg, {
    USE_PROFILES: { svg: true, svgFilters: true },
    FORBID_TAGS: [
      "foreignObject",
      "style",
      "script",
      "iframe",
      "object",
      "embed",
      "link",
      "form",
      "input",
    ],
    FORBID_ATTR: ["onerror", "onload", "onclick", "onmouseover", "onfocus"],
    RETURN_DOM_FRAGMENT: true,
  });

  const svgEl = fragment?.querySelector("svg");
  if (!svgEl) return "";

  const elements = [svgEl, ...Array.from(svgEl.querySelectorAll("*"))];
  for (const el of elements) {
    const tag = el.localName.toLowerCase();
    if (FORBIDDEN_SVG_TAGS.has(tag)) {
      el.remove();
      continue;
    }
    for (const attr of Array.from(el.attributes)) {
      const name = attr.name.toLowerCase();
      const val = attr.value;
      if (name.startsWith("on")) {
        el.removeAttribute(attr.name);
        continue;
      }
      if (name === "href" || name === "xlink:href" || name === "src") {
        if (!isLocalFragmentUrl(val)) {
          el.removeAttribute(attr.name);
        }
        continue;
      }
      if (name === "style") {
        const cleaned = sanitizeInlineStyle(val);
        if (cleaned) {
          el.setAttribute("style", cleaned);
        } else {
          el.removeAttribute("style");
        }
        continue;
      }
      if (/url\s*\(/i.test(val) && !hasOnlyLocalUrlRefs(val)) {
        el.removeAttribute(attr.name);
      }
    }
  }

  return svgEl.outerHTML;
}

function cleanupStrayMermaidNode(id: string) {
  const stray = document.getElementById(`d${id}`) ?? document.getElementById(id);
  if (stray && stray.parentElement === document.body) {
    stray.remove();
  }
}

export function mountMermaidBlock(pre: HTMLPreElement, source: string): HTMLDivElement {
  const wrap = document.createElement("div");
  wrap.className = "mermaid-block code-block";
  wrap.setAttribute("data-mermaid-block", "true");
  wrap.setAttribute("data-mermaid-state", "loading");

  const head = document.createElement("div");
  head.className = "code-head";
  head.setAttribute("data-ui-control", "true");
  head.setAttribute("data-code-head", "true");

  const langSpan = document.createElement("span");
  langSpan.className = "code-lang";
  langSpan.setAttribute("data-code-lang", "mermaid");
  langSpan.textContent = "mermaid";

  const actions = document.createElement("div");
  actions.className = "code-head-actions";

  const toggleBtn = document.createElement("button");
  toggleBtn.type = "button";
  toggleBtn.className = "code-action-btn msg-action";
  toggleBtn.setAttribute("data-ui-control", "true");
  toggleBtn.setAttribute("data-mermaid-toggle", "true");
  toggleBtn.textContent = "Source";
  toggleBtn.title = "Show Mermaid source";

  const copyBtn = document.createElement("button");
  copyBtn.type = "button";
  copyBtn.className = "code-copy msg-action";
  copyBtn.setAttribute("data-ui-control", "true");
  copyBtn.setAttribute("data-copy-code", "true");
  copyBtn.setAttribute("aria-label", "Copy Mermaid source");
  copyBtn.title = "Copy Mermaid source";
  copyBtn.innerHTML = COPY_SVG;

  let copyTimer: number | undefined;
  copyBtn.addEventListener("click", async (ev) => {
    ev.preventDefault();
    ev.stopPropagation();
    const ok = await copyTextWithNotice(source.replace(/\n$/, ""));
    if (!ok) return;
    clearTimeout(copyTimer);
    copyBtn.classList.add("copied");
    copyBtn.innerHTML = CHECK_SVG;
    copyBtn.title = "Copied";
    copyTimer = window.setTimeout(() => {
      copyBtn.classList.remove("copied");
      copyBtn.innerHTML = COPY_SVG;
      copyBtn.title = "Copy Mermaid source";
    }, 1400);
  });

  actions.append(toggleBtn, copyBtn);
  head.append(langSpan, actions);

  const diagramEl = document.createElement("div");
  diagramEl.className = "mermaid-diagram";
  diagramEl.setAttribute("data-mermaid-diagram", "true");
  diagramEl.setAttribute("data-ui-control", "true");

  const errorBanner = document.createElement("div");
  errorBanner.className = "mermaid-error muted";
  errorBanner.setAttribute("data-mermaid-error", "true");
  errorBanner.hidden = true;

  pre.replaceWith(wrap);
  pre.hidden = true;
  wrap.append(head, diagramEl, errorBanner, pre);

  let showingSource = false;
  let renderedOk = false;

  const syncView = () => {
    if (!renderedOk) {
      diagramEl.hidden = true;
      pre.hidden = false;
      toggleBtn.hidden = true;
      return;
    }
    toggleBtn.hidden = false;
    diagramEl.hidden = showingSource;
    pre.hidden = !showingSource;
    toggleBtn.textContent = showingSource ? "Diagram" : "Source";
    toggleBtn.title = showingSource ? "Show Mermaid diagram" : "Show Mermaid source";
  };

  toggleBtn.addEventListener("click", (ev) => {
    ev.preventDefault();
    ev.stopPropagation();
    if (!renderedOk) return;
    showingSource = !showingSource;
    syncView();
  });

  const renderId = `pt-mermaid-${++mermaidSeq}`;
  void (async () => {
    try {
      const mermaid = await getMermaid();
      const { svg } = await mermaid.render(renderId, source);
      cleanupStrayMermaidNode(renderId);
      if (!wrap.isConnected) return;
      const cleanSvg = sanitizeMermaidSvg(svg);
      if (!cleanSvg.includes("<svg")) {
        throw new Error("Mermaid did not produce valid SVG");
      }
      diagramEl.innerHTML = cleanSvg;
      renderedOk = true;
      errorBanner.hidden = true;
      wrap.setAttribute("data-mermaid-state", "rendered");
      syncView();
    } catch (err) {
      cleanupStrayMermaidNode(renderId);
      if (!wrap.isConnected) return;
      renderedOk = false;
      const msg = err instanceof Error ? err.message : String(err);
      errorBanner.textContent = `Mermaid diagram failed to render: ${msg.split("\n")[0]}`;
      errorBanner.hidden = false;
      wrap.setAttribute("data-mermaid-state", "error");
      syncView();
    }
  })();

  return wrap;
}
