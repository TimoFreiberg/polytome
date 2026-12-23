import { StreamLanguage, type Language } from "@codemirror/language";
import { highlightTree, tagHighlighter, tags } from "@lezer/highlight";

export interface HighlightSpan {
  text: string;
  cls: string;
}

export interface WordDiffSpan {
  text: string;
  changed: boolean;
}

export interface RenderedSpan {
  text: string;
  cls: string;
  diff?: "add" | "del";
}

const MAX_HIGHLIGHT_LINE_CHARS = 2000;
const MAX_HIGHLIGHT_BLOCK_CHARS = 120_000;
const MAX_WORD_DIFF_CHARS = 1000;
const MAX_WORD_DIFF_TOKENS = 400;
const MAX_WORD_DIFF_CHANGE_RATIO = 0.85;

const diffHighlighter = tagHighlighter([
  {
    tag: [
      tags.keyword,
      tags.controlKeyword,
      tags.operatorKeyword,
      tags.definitionKeyword,
      tags.moduleKeyword,
    ],
    class: "tok-keyword",
  },
  {
    tag: [tags.string, tags.special(tags.string), tags.regexp],
    class: "tok-string",
  },
  {
    tag: [tags.comment, tags.lineComment, tags.blockComment, tags.docComment],
    class: "tok-comment",
  },
  {
    tag: [tags.number, tags.integer, tags.float],
    class: "tok-number",
  },
  {
    tag: [tags.bool, tags.null, tags.atom, tags.self],
    class: "tok-literal",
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
    ],
    class: "tok-function",
  },
  {
    tag: [
      tags.operator,
      tags.compareOperator,
      tags.logicOperator,
      tags.arithmeticOperator,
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
    ],
    class: "tok-punctuation",
  },
  {
    tag: [tags.propertyName, tags.attributeName],
    class: "tok-function",
  },
  {
    tag: [tags.heading, tags.heading1, tags.heading2, tags.heading3],
    class: "tok-keyword",
  },
  {
    tag: [tags.link, tags.url],
    class: "tok-string",
  },
  {
    tag: [tags.meta, tags.processingInstruction],
    class: "tok-comment",
  },
]);

const loadedLanguages = new Map<string, Language | null>();
const pendingLanguages = new Map<string, Promise<Language | null>>();

function extensionOf(relPath: string): string {
  const base = relPath.split("/").pop() ?? relPath;
  const dot = base.lastIndexOf(".");
  return dot <= 0 ? "" : base.slice(dot + 1).toLowerCase();
}

export function languageKeyForPath(relPath: string): string | null {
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

export function getCachedDiffLanguage(relPath: string): Language | null {
  const key = languageKeyForPath(relPath);
  if (!key) return null;
  return loadedLanguages.get(key) ?? null;
}

export function loadDiffLanguage(relPath: string): Promise<Language | null> {
  const key = languageKeyForPath(relPath);
  if (!key) return Promise.resolve(null);
  if (loadedLanguages.has(key)) {
    return Promise.resolve(loadedLanguages.get(key) ?? null);
  }
  const existing = pendingLanguages.get(key);
  if (existing) return existing;

  const promise = (async (): Promise<Language | null> => {
    try {
      let lang: Language | null = null;
      switch (key) {
        case "rust":
          lang = (await import("@codemirror/lang-rust")).rust().language;
          break;
        case "typescript":
          lang = (await import("@codemirror/lang-javascript")).javascript({
            typescript: true,
          }).language;
          break;
        case "tsx":
          lang = (await import("@codemirror/lang-javascript")).javascript({
            typescript: true,
            jsx: true,
          }).language;
          break;
        case "jsx":
          lang = (await import("@codemirror/lang-javascript")).javascript({
            jsx: true,
          }).language;
          break;
        case "javascript":
          lang = (await import("@codemirror/lang-javascript")).javascript()
            .language;
          break;
        case "json":
          lang = (await import("@codemirror/lang-json")).json().language;
          break;
        case "yaml":
          lang = (await import("@codemirror/lang-yaml")).yaml().language;
          break;
        case "toml":
          lang = StreamLanguage.define(
            (await import("@codemirror/legacy-modes/mode/toml")).toml,
          );
          break;
        case "css":
          lang = (await import("@codemirror/lang-css")).css().language;
          break;
        case "html":
          lang = (await import("@codemirror/lang-html")).html().language;
          break;
        case "python":
          lang = (await import("@codemirror/lang-python")).python().language;
          break;
        case "shell":
          lang = StreamLanguage.define(
            (await import("@codemirror/legacy-modes/mode/shell")).shell,
          );
          break;
        case "markdown": {
          const m = await import("@codemirror/lang-markdown");
          lang = m.markdown({ base: m.markdownLanguage }).language;
          break;
        }
      }
      loadedLanguages.set(key, lang);
      return lang;
    } catch {
      loadedLanguages.set(key, null);
      return null;
    } finally {
      pendingLanguages.delete(key);
    }
  })();

  pendingLanguages.set(key, promise);
  return promise;
}

export function highlightLines(
  lines: string[],
  lang: Language | null,
): HighlightSpan[][] {
  if (!lang || lines.length === 0) {
    return lines.map((text) => (text ? [{ text, cls: "" }] : []));
  }
  let totalChars = 0;
  for (const line of lines) {
    totalChars += line.length + 1;
    if (
      line.length > MAX_HIGHLIGHT_LINE_CHARS ||
      totalChars > MAX_HIGHLIGHT_BLOCK_CHARS
    ) {
      return lines.map((text) => (text ? [{ text, cls: "" }] : []));
    }
  }

  const joined = lines.join("\n");
  const tree = lang.parser.parse(joined);
  const perLine: HighlightSpan[][] = lines.map(() => []);

  // Build line start offsets so we can map [from, to] ranges onto individual lines.
  const lineStarts: number[] = new Array(lines.length);
  let offset = 0;
  for (let i = 0; i < lines.length; i += 1) {
    lineStarts[i] = offset;
    offset += lines[i]!.length + 1;
  }

  const spans: Array<{ from: number; to: number; cls: string }> = [];
  highlightTree(tree, diffHighlighter, (from, to, classes) => {
    if (to > from && classes) {
      spans.push({ from, to, cls: classes });
    }
  });

  let spanIdx = 0;
  for (let i = 0; i < lines.length; i += 1) {
    const lineText = lines[i]!;
    if (!lineText) continue;
    const lineStart = lineStarts[i]!;
    const lineEnd = lineStart + lineText.length;
    const out = perLine[i]!;

    while (spanIdx < spans.length && spans[spanIdx]!.to <= lineStart) {
      spanIdx += 1;
    }

    let cursor = lineStart;
    let j = spanIdx;
    while (j < spans.length && spans[j]!.from < lineEnd) {
      const s = spans[j]!;
      const segFrom = Math.max(cursor, s.from);
      const segTo = Math.min(lineEnd, s.to);
      if (segFrom > cursor) {
        out.push({
          text: joined.slice(cursor, segFrom),
          cls: "",
        });
      }
      if (segTo > segFrom) {
        out.push({
          text: joined.slice(segFrom, segTo),
          cls: s.cls,
        });
        cursor = segTo;
      }
      if (s.to <= lineEnd) {
        j += 1;
      } else {
        break;
      }
    }
    if (cursor < lineEnd) {
      out.push({
        text: joined.slice(cursor, lineEnd),
        cls: "",
      });
    }
  }

  return perLine;
}

function tokenizeWordAlt(text: string): string[] {
  const tokens: string[] = [];
  const re = /\s+|\w+|[^\w\s]/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    tokens.push(m[0]);
  }
  return tokens;
}

function coalesceWordSpans(
  tokens: string[],
  changedFlags: boolean[],
): WordDiffSpan[] {
  const out: WordDiffSpan[] = [];
  for (let i = 0; i < tokens.length; i += 1) {
    const tok = tokens[i]!;
    const changed = changedFlags[i]!;
    const prev = out[out.length - 1];
    if (prev && prev.changed === changed) {
      prev.text += tok;
    } else {
      out.push({ text: tok, changed });
    }
  }
  return out;
}

/**
 * Intra-line word-level diff (`word-alt` token diff).
 * - Capped at 1000 characters per line.
 * - Suppressed when > 85% of the line changed.
 */
export function computeWordDiff(
  oldText: string,
  newText: string,
): { oldSpans: WordDiffSpan[]; newSpans: WordDiffSpan[] } | null {
  if (
    oldText === newText ||
    oldText.length === 0 ||
    newText.length === 0 ||
    oldText.length > MAX_WORD_DIFF_CHARS ||
    newText.length > MAX_WORD_DIFF_CHARS
  ) {
    return null;
  }

  const a = tokenizeWordAlt(oldText);
  const b = tokenizeWordAlt(newText);
  if (a.length > MAX_WORD_DIFF_TOKENS || b.length > MAX_WORD_DIFF_TOKENS) {
    return null;
  }

  // Trim common prefix and suffix to keep DP tiny.
  let prefix = 0;
  const minLen = Math.min(a.length, b.length);
  while (prefix < minLen && a[prefix] === b[prefix]) {
    prefix += 1;
  }
  let suffix = 0;
  while (
    suffix < minLen - prefix &&
    a[a.length - 1 - suffix] === b[b.length - 1 - suffix]
  ) {
    suffix += 1;
  }

  const aMidLen = a.length - prefix - suffix;
  const bMidLen = b.length - prefix - suffix;

  const oldChanged = new Array<boolean>(a.length).fill(false);
  const newChanged = new Array<boolean>(b.length).fill(false);

  if (aMidLen === 0) {
    for (let j = prefix; j < prefix + bMidLen; j += 1) newChanged[j] = true;
  } else if (bMidLen === 0) {
    for (let i = prefix; i < prefix + aMidLen; i += 1) oldChanged[i] = true;
  } else {
    // Standard LCS DP over middle slice (bounded by MAX_WORD_DIFF_TOKENS).
    const cols = bMidLen + 1;
    const dp = new Uint16Array((aMidLen + 1) * cols);
    for (let i = aMidLen - 1; i >= 0; i -= 1) {
      const aTok = a[prefix + i]!;
      const rowOff = i * cols;
      const nextRowOff = (i + 1) * cols;
      for (let j = bMidLen - 1; j >= 0; j -= 1) {
        if (aTok === b[prefix + j]) {
          dp[rowOff + j] = dp[nextRowOff + j + 1]! + 1;
        } else {
          const down = dp[nextRowOff + j]!;
          const right = dp[rowOff + j + 1]!;
          dp[rowOff + j] = down >= right ? down : right;
        }
      }
    }

    let i = 0;
    let j = 0;
    while (i < aMidLen && j < bMidLen) {
      if (a[prefix + i] === b[prefix + j]) {
        i += 1;
        j += 1;
      } else if (dp[(i + 1) * cols + j]! >= dp[i * cols + j + 1]!) {
        oldChanged[prefix + i] = true;
        i += 1;
      } else {
        newChanged[prefix + j] = true;
        j += 1;
      }
    }
    while (i < aMidLen) {
      oldChanged[prefix + i] = true;
      i += 1;
    }
    while (j < bMidLen) {
      newChanged[prefix + j] = true;
      j += 1;
    }
  }

  let changedOldChars = 0;
  let changedNewChars = 0;
  for (let i = 0; i < a.length; i += 1) {
    if (oldChanged[i]) changedOldChars += a[i]!.length;
  }
  for (let j = 0; j < b.length; j += 1) {
    if (newChanged[j]) changedNewChars += b[j]!.length;
  }

  const totalChars = oldText.length + newText.length;
  if (
    totalChars === 0 ||
    (changedOldChars + changedNewChars) / totalChars > MAX_WORD_DIFF_CHANGE_RATIO
  ) {
    return null;
  }

  return {
    oldSpans: coalesceWordSpans(a, oldChanged),
    newSpans: coalesceWordSpans(b, newChanged),
  };
}

export function mergeSyntaxAndWordSpans(
  syntax: HighlightSpan[],
  wordSpans: WordDiffSpan[] | null,
  diffKind: "add" | "del",
): RenderedSpan[] {
  if (!wordSpans || wordSpans.length === 0) {
    return syntax.map((s) => ({ text: s.text, cls: s.cls }));
  }
  if (syntax.length === 0) {
    return wordSpans.map((w) => ({
      text: w.text,
      cls: "",
      diff: w.changed ? diffKind : undefined,
    }));
  }

  const out: RenderedSpan[] = [];
  let si = 0;
  let sOff = 0;
  let wi = 0;
  let wOff = 0;

  while (si < syntax.length && wi < wordSpans.length) {
    const s = syntax[si]!;
    const w = wordSpans[wi]!;
    const sRem = s.text.length - sOff;
    const wRem = w.text.length - wOff;
    const take = Math.min(sRem, wRem);
    if (take > 0) {
      out.push({
        text: s.text.slice(sOff, sOff + take),
        cls: s.cls,
        diff: w.changed ? diffKind : undefined,
      });
    }
    sOff += take;
    wOff += take;
    if (sOff >= s.text.length) {
      si += 1;
      sOff = 0;
    }
    if (wOff >= w.text.length) {
      wi += 1;
      wOff = 0;
    }
  }

  return out;
}

const AUTO_COLLAPSED_BASENAMES = new Set([
  "Cargo.lock",
  "package-lock.json",
  "pnpm-lock.yaml",
  "yarn.lock",
  "flake.lock",
  "go.sum",
]);

export function isAutoCollapsedFile(path: string): boolean {
  const norm = path.replace(/^\/+/, "");
  const base = norm.split("/").pop() ?? norm;
  if (AUTO_COLLAPSED_BASENAMES.has(base)) return true;
  if (base.startsWith("bun.lock")) return true;
  if (/\.gen\.[^/]+$/.test(base)) return true;
  if (/^(?:.*\/)?vendor\/(?:.*\/)?BUCK$/.test(norm)) return true;
  return false;
}
