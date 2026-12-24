export type KnownPolytokenRefType =
  | "file"
  | "skill"
  | "subagent"
  | "model"
  | "modelgroup";

export interface PromptTextSegment {
  kind: "text";
  text: string;
}

export interface PromptRefSegment {
  kind: "ref";
  refType: string;
  name: string;
  raw: string;
}

export type PromptSegment = PromptTextSegment | PromptRefSegment;

const TAG_OPEN = "<polytoken-ref";
const CLOSE_TAG_RE = /<\/polytoken-ref\s*>/g;
const ATTR_NAME_RE = /^[A-Za-z_:][A-Za-z0-9_.:-]*/;
const XML_ENTITY_RE = /&(amp|quot|apos|lt|gt|#x[0-9a-fA-F]+|#[0-9]+);/g;

const KNOWN_REF_TYPES = new Set<KnownPolytokenRefType>([
  "file",
  "skill",
  "subagent",
  "model",
  "modelgroup",
]);

export function classifyPolytokenRefType(
  refType: string,
): KnownPolytokenRefType | "other" {
  const normalized = refType.trim().toLowerCase();
  return KNOWN_REF_TYPES.has(normalized as KnownPolytokenRefType)
    ? (normalized as KnownPolytokenRefType)
    : "other";
}

export function unescapeXmlEntities(value: string): string {
  if (!value.includes("&")) return value;
  return value.replace(XML_ENTITY_RE, (match, entity: string) => {
    switch (entity) {
      case "amp":
        return "&";
      case "quot":
        return '"';
      case "apos":
        return "'";
      case "lt":
        return "<";
      case "gt":
        return ">";
      default: {
        const isHex = entity.startsWith("#x") || entity.startsWith("#X");
        const code = Number.parseInt(
          isHex ? entity.slice(2) : entity.slice(1),
          isHex ? 16 : 10,
        );
        if (
          !Number.isInteger(code) ||
          code < 0 ||
          code > 0x10ffff ||
          (code >= 0xd800 && code <= 0xdfff)
        ) {
          return match;
        }
        return String.fromCodePoint(code);
      }
    }
  });
}

function isWhitespace(ch: string): boolean {
  return ch === " " || ch === "\t" || ch === "\n" || ch === "\r" || ch === "\f";
}

interface ParsedOpeningTag {
  attrs: Record<string, string>;
  selfClosing: boolean;
  endIndex: number;
}

function parseOpeningTag(text: string, start: number): ParsedOpeningTag | null {
  let i = start + TAG_OPEN.length;
  if (i >= text.length) return null;

  // Must be followed by whitespace, "/", or ">" so `<polytoken-reference>` does not match.
  const boundary = text[i]!;
  if (!isWhitespace(boundary) && boundary !== "/" && boundary !== ">") {
    return null;
  }

  const attrs: Record<string, string> = {};

  while (i < text.length) {
    while (i < text.length && isWhitespace(text[i]!)) i += 1;
    if (i >= text.length) return null;

    if (text[i] === "/" && text[i + 1] === ">") {
      return { attrs, selfClosing: true, endIndex: i + 2 };
    }
    if (text[i] === ">") {
      return { attrs, selfClosing: false, endIndex: i + 1 };
    }

    const nameMatch = ATTR_NAME_RE.exec(text.slice(i));
    if (!nameMatch) return null;
    const attrName = nameMatch[0].toLowerCase();
    i += attrName.length;

    while (i < text.length && isWhitespace(text[i]!)) i += 1;
    if (text[i] !== "=") return null;
    i += 1;

    while (i < text.length && isWhitespace(text[i]!)) i += 1;
    const quote = text[i];
    if (quote !== '"' && quote !== "'") return null;
    i += 1;

    const valStart = i;
    const valEnd = text.indexOf(quote, valStart);
    if (valEnd === -1) return null;

    attrs[attrName] = unescapeXmlEntities(text.slice(valStart, valEnd));
    i = valEnd + 1;

    // Require whitespace or tag terminator after a quoted attribute value.
    if (i < text.length) {
      const nextCh = text[i]!;
      if (!isWhitespace(nextCh) && nextCh !== "/" && nextCh !== ">") {
        return null;
      }
    }
  }

  return null;
}

function pushText(out: PromptSegment[], chunk: string) {
  if (!chunk) return;
  const last = out[out.length - 1];
  if (last && last.kind === "text") {
    last.text += chunk;
  } else {
    out.push({ kind: "text", text: chunk });
  }
}

export function parsePolytokenRefs(text: string): PromptSegment[] {
  if (!text) return [];
  if (!text.includes(TAG_OPEN)) {
    return [{ kind: "text", text }];
  }

  const segments: PromptSegment[] = [];
  let cursor = 0;

  while (cursor < text.length) {
    const start = text.indexOf(TAG_OPEN, cursor);
    if (start === -1) {
      pushText(segments, text.slice(cursor));
      break;
    }

    if (start > cursor) {
      pushText(segments, text.slice(cursor, start));
    }

    const opening = parseOpeningTag(text, start);
    if (!opening) {
      pushText(segments, TAG_OPEN);
      cursor = start + TAG_OPEN.length;
      continue;
    }

    let tagEnd = opening.endIndex;
    if (!opening.selfClosing) {
      CLOSE_TAG_RE.lastIndex = opening.endIndex;
      const closeMatch = CLOSE_TAG_RE.exec(text);
      if (!closeMatch) {
        // Unclosed paired tag: leave intact as plain text and keep scanning after opening prefix.
        pushText(segments, TAG_OPEN);
        cursor = start + TAG_OPEN.length;
        continue;
      }
      tagEnd = closeMatch.index + closeMatch[0].length;
    }

    const rawType = opening.attrs["type"]?.trim();
    const rawName = opening.attrs["name"];
    if (!rawType || !rawName) {
      pushText(segments, text.slice(start, tagEnd));
      cursor = tagEnd;
      continue;
    }

    segments.push({
      kind: "ref",
      refType: rawType.toLowerCase(),
      name: rawName,
      raw: text.slice(start, tagEnd),
    });
    cursor = tagEnd;
  }

  return segments;
}

export function formatPromptPlainText(text: string): string {
  if (!text || !text.includes(TAG_OPEN)) return text;
  const segments = parsePolytokenRefs(text);
  let out = "";
  for (const seg of segments) {
    if (seg.kind === "text") {
      out += seg.text;
    } else if (seg.refType === "file") {
      out += `@${seg.name}`;
    } else {
      out += `@${seg.refType}:${seg.name}`;
    }
  }
  return out;
}

export function splitRefFilePath(path: string): { dir: string; base: string } {
  const normalized = path.replace(/\\/g, "/");
  const trimmed =
    normalized.length > 1 && normalized.endsWith("/")
      ? normalized.slice(0, -1)
      : normalized;
  const idx = trimmed.lastIndexOf("/");
  if (idx === -1) {
    return { dir: "", base: path };
  }
  return {
    dir: path.slice(0, idx + 1),
    base: path.slice(idx + 1),
  };
}
