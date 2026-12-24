const FILE_ICON_SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" class="lucide"><path d="M15 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7Z"/><path d="M14 2v4a2 2 0 0 0 2 2h4"/></svg>';

const SEARCH_ICON_SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" class="lucide"><circle cx="11" cy="11" r="8"/><path d="m21 21-4.3-4.3"/></svg>';

export const FILE_LINK_COPY_ICON_SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" class="lucide"><rect width="14" height="14" x="8" y="8" rx="2" ry="2"/><path d="M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2"/></svg>';

export const FILE_LINK_CHECK_ICON_SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" class="lucide"><path d="M20 6 9 17l-5-5"/></svg>';

const KNOWN_BARE_NAMES = new Set([
  "Makefile",
  "Dockerfile",
  "Procfile",
  "Justfile",
  "Brewfile",
  "Gemfile",
  "Rakefile",
  "Vagrantfile",
  "LICENSE",
  "README",
  "CHANGELOG",
  "AUTHORS",
  "NOTICE",
  "COPYING",
]);

const KNOWN_EXTENSIONS = new Set([
  "rs", "ts", "tsx", "js", "jsx", "mjs", "cjs", "json", "jsonl", "toml",
  "yaml", "yml", "md", "mdx", "txt", "html", "htm", "css", "scss", "less",
  "svg", "png", "jpg", "jpeg", "gif", "webp", "ico", "pdf", "wasm",
  "py", "rb", "go", "java", "kt", "kts", "swift", "c", "h", "cc", "cpp", "hpp",
  "sh", "bash", "zsh", "fish", "ps1", "sql", "xml", "ini", "cfg", "conf",
  "env", "lock", "diff", "patch", "nix", "lua", "zig", "vue", "svelte",
  "astro", "proto", "graphql", "gql", "csv", "tsv", "mk", "cmake", "gradle",
  "tf", "hcl", "ex", "exs", "erl", "hs", "ml", "mli", "clj", "scala",
  "r", "jl", "php", "pl", "pm", "cs", "fs", "vb", "dart", "elm", "nim",
  "sol", "prisma", "dockerfile", "gitignore", "editorconfig", "npmrc",
  "nvmrc", "prettierrc", "eslintrc", "babelrc",
]);

function stripLineCol(raw: string): string {
  const m = raw.match(/^(.*?)(?::([1-9]\d*)(?::([1-9]\d*))?)?$/);
  return m ? m[1] : raw;
}

export function isFileLinkCandidate(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed || /\s/.test(trimmed)) return false;
  if (/^(?:https?:|mailto:|file:|\/\/)/i.test(trimmed)) return false;
  const pathPart = stripLineCol(trimmed);
  if (!pathPart || pathPart.endsWith("/")) return false;

  const hasSlash = pathPart.includes("/");
  if (hasSlash) {
    const clean = pathPart.startsWith("/") ? pathPart.slice(1) : pathPart;
    const segments = clean.split("/");
    if (pathPart.startsWith("/") && segments.length < 2) return false;
    if (segments.some((seg) => !seg || !/^[A-Za-z0-9._+-]+$/.test(seg))) {
      return false;
    }
    const base = segments[segments.length - 1];
    if (KNOWN_BARE_NAMES.has(base)) return true;
    const extMatch = base.match(/^.+\.([A-Za-z][A-Za-z0-9]{0,11})$/);
    return !!extMatch;
  }

  if (KNOWN_BARE_NAMES.has(pathPart)) return true;
  const bareMatch = pathPart.match(
    /^[A-Za-z0-9_][A-Za-z0-9._-]*\.([A-Za-z][A-Za-z0-9]{0,11})$/,
  );
  if (!bareMatch) return false;
  return KNOWN_EXTENSIONS.has(bareMatch[1].toLowerCase());
}

function isAbsoluteCandidate(candidate: string): boolean {
  return candidate.startsWith("/");
}

function formatAbsoluteDisplay(candidate: string): string {
  const m = candidate.match(/^(.*?)(:[1-9]\d*(?::[1-9]\d*)?)?$/);
  const pathPart = m ? m[1] : candidate;
  const suffix = m?.[2] ?? "";
  const base = pathPart.split("/").filter(Boolean).pop() || pathPart;
  return base + suffix;
}

function makeFileLinkCopyButton(candidate: string): HTMLButtonElement {
  const btn = document.createElement("button");
  btn.type = "button";
  btn.className = "file-link-copy";
  btn.setAttribute("data-file-link-copy", candidate);
  btn.setAttribute("data-ui-control", "true");
  btn.setAttribute("aria-label", "Copy path");
  btn.title = "Copy path";
  btn.innerHTML = FILE_LINK_COPY_ICON_SVG;
  return btn;
}

function makeFileLinkElement(candidate: string, content: Node | string): HTMLElement {
  const exact = isAbsoluteCandidate(candidate);
  const a = document.createElement("a");
  a.href = "#";
  a.className = exact ? "file-link file-link-exact" : "file-link file-link-search";
  a.setAttribute("data-file-link", candidate);
  a.setAttribute("data-file-link-kind", exact ? "exact" : "search");
  a.title = exact ? candidate : `Search ${candidate}`;
  const icon = document.createElement("span");
  icon.className = "file-link-icon";
  icon.setAttribute("aria-hidden", "true");
  icon.innerHTML = exact ? FILE_ICON_SVG : SEARCH_ICON_SVG;
  a.append(icon);
  if (typeof content === "string") {
    const text = document.createElement("span");
    text.className = "file-link-text";
    text.textContent = exact ? formatAbsoluteDisplay(candidate) : content;
    a.append(text);
  } else {
    a.classList.add("file-link-code");
    if (exact && (content.textContent ?? "").trim() === candidate) {
      content.textContent = formatAbsoluteDisplay(candidate);
    }
    a.append(content);
  }
  if (!exact) return a;
  const group = document.createElement("span");
  group.className = "file-link-group";
  group.append(a, makeFileLinkCopyButton(candidate));
  return group;
}

function makeExternalLinkElement(url: string, content: Node | string): HTMLAnchorElement {
  const a = document.createElement("a");
  a.href = url;
  a.className = "external-link";
  a.setAttribute("data-external-url", "true");
  a.rel = "noopener noreferrer";
  if (typeof content === "string") {
    a.textContent = content;
  } else {
    a.append(content);
  }
  return a;
}

export function trimUrlTrailing(raw: string): { url: string; trailing: string } {
  let openCount = 0;
  let closeCount = 0;
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i];
    if (ch === "(") openCount += 1;
    else if (ch === ")") closeCount += 1;
  }

  let end = raw.length;
  while (end > 0) {
    const ch = raw[end - 1];
    if (/[.,;:!?'"`>\]}]/.test(ch)) {
      end -= 1;
    } else if (ch === ")") {
      if (closeCount > openCount) {
        closeCount -= 1;
        end -= 1;
      } else {
        break;
      }
    } else {
      break;
    }
  }
  return { url: raw.slice(0, end), trailing: raw.slice(end) };
}

export interface ParsedLocalFileUri {
  path: string;
  line?: number;
}

// Parse local `file://` URIs (`file:///...` and `file://localhost/...`), matching
// Rust's `normalize_artifact_path` rules. The Rust resolver canonicalizes against
// the project root.
export function parseLocalFileUri(href: unknown): ParsedLocalFileUri | undefined {
  if (typeof href !== "string") return undefined;
  const trimmed = href.trim();
  const match = /^file:\/\/(?:localhost)?(\/[^?#]*)(?:\?[^#]*)?(?:#(.*))?$/i.exec(trimmed);
  if (!match) return undefined;
  try {
    const path = decodeURIComponent(match[1]);
    if (!path || path === "/" || path.includes("\0") || path.split("/").includes("..")) {
      return undefined;
    }
    const fragment = match[2];
    const lineMatch = fragment ? /^L([1-9]\d*)(?:-L?[1-9]\d*)?$/i.exec(fragment) : null;
    const line = lineMatch ? Number(lineMatch[1]) : undefined;
    return line ? { path, line } : { path };
  } catch {
    return undefined;
  }
}

// Convert only local URIs into a transcript file-link candidate (`path` or `path:line`).
export function fileUriCandidate(href: unknown): string | undefined {
  const parsed = parseLocalFileUri(href);
  if (!parsed) return undefined;
  return parsed.line ? `${parsed.path}:${parsed.line}` : parsed.path;
}

// Return the normalized local path for a `file://` URI (without query/fragment/line).
export function fileUriPath(href: unknown): string | undefined {
  return parseLocalFileUri(href)?.path;
}

const TOKEN_RE =
  /((?:https?|file):\/\/[^\s<>"'`]+)|((?:\/|\.{1,2}\/)?[A-Za-z0-9._+-]+(?:\/[A-Za-z0-9._+-]+)*(?::[1-9]\d*(?::[1-9]\d*)?)?)/g;

function isLeftBoundary(text: string, index: number): boolean {
  if (index === 0) return true;
  const prev = text[index - 1];
  return /[\s([{"'<,;:]/.test(prev);
}

function isRightBoundary(text: string, endIndex: number): boolean {
  if (endIndex >= text.length) return true;
  const next = text[endIndex];
  // Avoid matching method calls like `foo.ts(` or emails like `a.md@host`.
  if (next === "(" || next === "@") return false;
  return /[\s)\]}"',.;:!?/]/.test(next);
}

function linkifyTextNode(node: Text): boolean {
  const text = node.data;
  if (!text || text.length < 3) return false;
  TOKEN_RE.lastIndex = 0;
  let last = 0;
  let changed = false;
  let frag: DocumentFragment | null = null;
  let m: RegExpExecArray | null;

  while ((m = TOKEN_RE.exec(text)) !== null) {
    const start = m.index;
    const full = m[0];
    if (m[1]) {
      const { url, trailing } = trimUrlTrailing(m[1]);
      if (url.length > 8) {
        if (!frag) frag = document.createDocumentFragment();
        if (start > last) frag.append(document.createTextNode(text.slice(last, start)));
        const file = fileUriCandidate(url);
        if (file) frag.append(makeFileLinkElement(file, url));
        else if (url.startsWith("file:")) frag.append(document.createTextNode(url));
        else frag.append(makeExternalLinkElement(url, url));
        if (trailing) frag.append(document.createTextNode(trailing));
        last = start + full.length;
        changed = true;
      }
      continue;
    }
    if (!isLeftBoundary(text, start)) continue;
    // Strip trailing sentence punctuation like `.` or `,` that the regex may have captured
    // (only `.` is in `[A-Za-z0-9._+-]`).
    let candidate = full;
    while (candidate.endsWith(".")) {
      candidate = candidate.slice(0, -1);
    }
    const end = start + candidate.length;
    if (!candidate || !isRightBoundary(text, end)) continue;
    if (!isFileLinkCandidate(candidate)) continue;

    if (!frag) frag = document.createDocumentFragment();
    if (start > last) frag.append(document.createTextNode(text.slice(last, start)));
    frag.append(makeFileLinkElement(candidate, candidate));
    last = end;
    changed = true;
  }

  if (!changed || !frag) return false;
  if (last < text.length) {
    frag.append(document.createTextNode(text.slice(last)));
  }
  node.replaceWith(frag);
  return true;
}

const SKIP_SELECTOR = "pre, .code-block, a, button, [data-ui-control], [data-file-link]";

/**
 * Linkifies file paths, bare filenames, `path:line[:col]`, and `http(s)://` URLs
 * inside rendered transcript Markdown prose and inline `<code>`, strictly skipping
 * fenced `<pre><code>` code blocks and existing interactive elements.
 */
export function linkifyTranscriptElement(root: HTMLElement): void {
  // Tag existing markdown <a href="http..."> links for consistent external routing.
  for (const a of Array.from(root.querySelectorAll<HTMLAnchorElement>("a[href]"))) {
    if (a.closest("pre, .code-block, [data-ui-control]")) continue;
    const href = a.getAttribute("href") ?? "";
    const file =
      fileUriCandidate(href) ??
      (href.startsWith("/") && isFileLinkCandidate(href) ? href : undefined);
    if (file) {
      a.dataset.fileLink = file;
      a.dataset.fileLinkKind = "exact";
      a.classList.add("file-link", "file-link-exact");
      a.title = file;
      a.href = "#";
      const label = (a.textContent ?? "").trim();
      if (label === href || label === file) {
        a.textContent = formatAbsoluteDisplay(file);
      }
      if (!a.querySelector(".file-link-icon")) {
        const icon = document.createElement("span");
        icon.className = "file-link-icon";
        icon.setAttribute("aria-hidden", "true");
        icon.innerHTML = FILE_ICON_SVG;
        a.prepend(icon);
      }
      if (!a.parentElement?.classList.contains("file-link-group")) {
        const group = document.createElement("span");
        group.className = "file-link-group";
        a.replaceWith(group);
        group.append(a, makeFileLinkCopyButton(file));
      }
    } else if (/^https?:\/\//i.test(href)) {
      a.setAttribute("data-external-url", "true");
      a.classList.add("external-link");
      a.rel = "noopener noreferrer";
    }
  }

  // First pass: inline <code> elements whose entire content is a file link or external URL.
  for (const code of Array.from(root.querySelectorAll<HTMLElement>("code"))) {
    if (code.closest(SKIP_SELECTOR)) continue;
    const trimmed = (code.textContent ?? "").trim();
    if (!trimmed) continue;
    if (/^https?:\/\/\S+$/i.test(trimmed)) {
      const { url, trailing } = trimUrlTrailing(trimmed);
      if (url && !trailing) {
        const clone = code.cloneNode(true);
        code.replaceWith(makeExternalLinkElement(url, clone));
        continue;
      }
    }
    if (isFileLinkCandidate(trimmed)) {
      const clone = code.cloneNode(true);
      code.replaceWith(makeFileLinkElement(trimmed, clone));
    }
  }

  // Second pass: remaining text nodes outside fenced code blocks and existing links.
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
    acceptNode(node) {
      const parent = node.parentElement;
      if (!parent) return NodeFilter.FILTER_REJECT;
      if (parent.closest(SKIP_SELECTOR)) return NodeFilter.FILTER_REJECT;
      return NodeFilter.FILTER_ACCEPT;
    },
  });
  const textNodes: Text[] = [];
  while (walker.nextNode()) {
    textNodes.push(walker.currentNode as Text);
  }
  for (const tn of textNodes) {
    linkifyTextNode(tn);
  }
}
