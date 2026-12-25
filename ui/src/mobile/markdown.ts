// Markdown rendering for the phone transcript. Output is sanitized with
// DOMPurify; code blocks become horizontally scrolling cards with Wrap/Copy;
// <agent-embed> tags become artifact blocks rendered through SandboxFrame.
import DOMPurify from "dompurify";
import { marked, type Token } from "marked";

export type MdBlock =
  | { kind: "html"; html: string }
  | { kind: "embed"; src: string; title: string };

const SANITIZE = {
  ALLOWED_TAGS: [
    "p", "ul", "ol", "li", "pre", "code", "kbd", "em", "strong", "blockquote",
    "hr", "br", "h1", "h2", "h3", "h4", "h5", "h6", "table", "thead", "tbody",
    "th", "tr", "td", "a", "del", "sup", "sub", "details", "summary", "input",
  ],
  ALLOWED_ATTR: ["href", "title", "start", "class", "type", "checked", "disabled", "align"],
  ALLOW_DATA_ATTR: false,
  ALLOWED_URI_REGEXP: /^(?:https?:\/\/|mailto:|#)/i,
};

const EMBED_RE =
  /<!--[\s\S]*?-->|<pre\b[^>]*>[\s\S]*?<\/pre>|<code\b[^>]*>[\s\S]*?<\/code>|<agent-embed\b((?:[^>"']|"[^"]*"|'[^']*')*?)(?:\/>|>(?:(?:(?!<agent-embed\b)[\s\S])*?<\/agent-embed>)?)/gi;
const ATTR_RE = /([a-zA-Z_:][-a-zA-Z0-9_:.]*)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/g;

function decode(raw: string) {
  return raw
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&#x27;/gi, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&");
}

export function parseEmbed(attrs: string): { src: string; title: string } {
  let src = "";
  let title = "";
  ATTR_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = ATTR_RE.exec(attrs))) {
    const v = decode(m[2] ?? m[3] ?? m[4] ?? "").trim();
    if (m[1].toLowerCase() === "src") src = v;
    else if (m[1].toLowerCase() === "title") title = v;
  }
  return { src, title: title || src.split("/").pop() || src };
}

/** Only workspace/scratch paths; never remote URLs. */
export function isEmbeddablePath(src: string): boolean {
  const s = src.trim();
  if (!s) return false;
  if (/^file:\/\//i.test(s)) return true;
  return !/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(s);
}

function escapeHtml(s: string) {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

function sanitizeToHtml(raw: string, codeKey: () => string, wrapped: ReadonlySet<string>): string {
  const frag = DOMPurify.sanitize(raw, { ...SANITIZE, RETURN_DOM_FRAGMENT: true }) as unknown as DocumentFragment;
  for (const a of Array.from(frag.querySelectorAll("a"))) {
    const href = a.getAttribute("href") ?? "";
    if (/^https?:\/\//i.test(href)) {
      // External links open directly on the phone, never via the host.
      a.setAttribute("target", "_blank");
      a.setAttribute("rel", "noopener noreferrer");
    } else if (!/^mailto:/i.test(href)) {
      a.removeAttribute("href");
    }
  }
  for (const table of Array.from(frag.querySelectorAll("table"))) {
    const wrap = document.createElement("div");
    wrap.className = "md-table";
    wrap.setAttribute("data-hscroll", "");
    table.replaceWith(wrap);
    wrap.append(table);
  }
  for (const pre of Array.from(frag.querySelectorAll("pre"))) {
    const code = pre.querySelector("code");
    const lang = /language-([\w+#.-]+)/.exec(code?.className ?? "")?.[1] ?? "";
    const key = codeKey();
    const card = document.createElement("div");
    card.className = "code-card" + (wrapped.has(key) ? " wrapped" : "");
    card.setAttribute("data-code-card", key);
    const head = document.createElement("div");
    head.className = "code-card-head";
    head.innerHTML =
      `<span>${escapeHtml(lang || "text")}</span><div class="code-card-actions">` +
      `<button type="button" data-code-wrap="${escapeHtml(key)}">${wrapped.has(key) ? "Unwrap" : "Wrap"}</button>` +
      `<button type="button" data-code-copy="${escapeHtml(key)}">Copy</button></div>`;
    pre.setAttribute("data-hscroll", "");
    pre.replaceWith(card);
    card.append(head, pre);
  }
  const div = document.createElement("div");
  div.append(frag);
  return div.innerHTML;
}

/**
 * Render Markdown into sanitized HTML and artifact-embed blocks. `keyPrefix`
 * gives code cards stable keys so Wrap survives streaming re-renders.
 */
export function renderMarkdown(
  source: string,
  keyPrefix = "md",
  wrapped: ReadonlySet<string> = new Set(),
): MdBlock[] {
  const out: MdBlock[] = [];
  if (!source.trim()) return out;
  let codeIndex = 0;
  const codeKey = () => `${keyPrefix}:${codeIndex++}`;
  let pending = "";
  const flush = () => {
    if (!pending) return;
    const html = sanitizeToHtml(pending, codeKey, wrapped);
    pending = "";
    if (html.trim()) out.push({ kind: "html", html });
  };
  const tokens: Token[] = marked.lexer(source, { gfm: true });
  for (const tok of tokens) {
    const raw = marked.parser([tok], { gfm: true });
    if (!raw) continue;
    if (!/<agent-embed\b/i.test(raw)) {
      pending += raw;
      continue;
    }
    EMBED_RE.lastIndex = 0;
    let last = 0;
    let m: RegExpExecArray | null;
    while ((m = EMBED_RE.exec(raw))) {
      if (m[1] === undefined) continue;
      pending += raw.slice(last, m.index);
      const embed = parseEmbed(m[1]);
      if (isEmbeddablePath(embed.src)) {
        flush();
        out.push({ kind: "embed", ...embed });
      }
      last = m.index + m[0].length;
    }
    pending += raw.slice(last);
  }
  flush();
  return out;
}

/** Plain text of a code card, for Copy. */
export function codeText(card: Element | null): string {
  return card?.querySelector("pre")?.textContent ?? "";
}
