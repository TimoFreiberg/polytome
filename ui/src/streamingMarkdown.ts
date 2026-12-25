import { marked, type Token } from "marked";

// A block can be finished, or have a stable inline prefix while still open.
function closedTail(token: Token, blank: boolean): boolean {
  switch (token.type) {
    case "heading":
    case "hr":
      return true;
    case "paragraph":
    case "table":
      return blank;
    case "code": {
      const fence = /^ {0,3}(`{3,}|~{3,})/.exec(token.raw)?.[1];
      if (!fence) return false;
      const close = /\n {0,3}(`{3,}|~{3,})[ \t]*\n*$/.exec(token.raw)?.[1];
      return !!close && close.startsWith(fence);
    }
    case "html":
      return blank && /^ {0,3}<agent-embed\b/i.test(token.raw);
    default:
      // Lists can become loose even across blank lines. Wait for a sibling.
      return false;
  }
}

function unresolvedReference(token: Token) {
  // A later reference definition may still convert literal brackets to a
  // link. Resolved links and code spans have their own tokens.
  let pending = false;
  marked.walkTokens([token], (t) => {
    if (t.type === "text" && !t.tokens?.length && t.raw.includes("["))
      pending = true;
  });
  return pending;
}

// Marked already groups closed inline syntax. Only inspect residual literal
// text for openers. Never split inside an inline token or a non-space run.
function stableInline(text: string, boundary: boolean) {
  const tokens = marked.Lexer.lexInline(text);
  let offset = 0,
    safe = 0;
  for (const token of tokens) {
    if (token.type === "text") {
      const open =
        /`|\[|<(?=[a-z!/?])|\*+(?=\S)|~+(?=\S)|(?<![\p{L}\p{N}])_+(?=\S)/iu.exec(
          token.raw,
        );
      // Marked can read an unfinished strong closer as emphasis with
      // one literal opening star left over ("**bold*").
      const splitRun =
        /[*_~]$/.test(token.raw) &&
        token.raw.at(-1) === text[offset + token.raw.length];
      const literal = token.raw.slice(0, open?.index);
      for (const match of literal.matchAll(/[ \t\n]+/g))
        safe = offset + match.index;
      if (open || splitRun) return text.slice(0, safe).trimEnd();
    } else if (token.type === "html" && /^<agent-embed\b/i.test(token.raw)) {
      return text.slice(0, offset + token.raw.length);
    } else if (token.type === "html" || token.type === "image") {
      return text.slice(0, safe).trimEnd();
    }
    offset += token.raw.length;
    if (
      offset === text.length &&
      ["strong", "em", "del", "codespan", "link"].includes(token.type) &&
      (token.type !== "link" ||
        token.raw.startsWith("[") ||
        token.raw.startsWith("<"))
    )
      safe = offset;
  }
  return (boundary ? text : text.slice(0, safe)).trimEnd();
}

function preview(
  token: Token | undefined,
  boundary: boolean,
): Token | undefined {
  if (
    token?.type === "html" &&
    /^ {0,3}<agent-embed\b(?:[^>"']|"[^"]*"|'[^']*')*>\s*$/i.test(token.raw)
  )
    return token;
  if (token?.type === "paragraph") {
    let text = token.text;
    const [header, separator] = text.split("\n", 2);
    if (header.includes("|") && (!separator || /^[ |:\t-]+$/.test(separator)))
      return;
    const line = text.slice(text.lastIndexOf("\n") + 1);
    // A pipe row can become a table, and a partial marker can still
    // interrupt the previous line. Keep just that line speculative.
    if (
      line.includes("|") ||
      /^ {0,3}(?:[-=#+*>~`]+|\d+[.)]?)\s*$/.test(line)
    ) {
      text = text.slice(0, text.length - line.length).trimEnd();
      boundary = true;
    }
    if (!/\s/.test(text) && token.raw.endsWith("\n")) return;
    const stable = stableInline(text, boundary);
    if (!stable) return;
    return {
      ...token,
      raw: stable,
      text: stable,
      tokens: marked.Lexer.lexInline(stable),
    };
  }
  if (token?.type === "list") {
    const items = token.items.slice();
    const last = items.pop()!;
    const stable = stableInline(last.text, boundary);
    const body = last.tokens.at(-1);
    if (
      stable &&
      body &&
      (body.type === "text" || body.type === "paragraph") &&
      last.tokens.length === (last.task ? 2 : 1)
    ) {
      items.push({
        ...last,
        text: stable,
        tokens: [
          ...last.tokens.slice(0, -1),
          {
            ...body,
            raw: stable,
            text: stable,
            tokens: marked.Lexer.lexInline(stable),
          },
        ],
      });
    }
    if (items.length) return { ...token, items };
  }
}

export class StreamingMarkdown {
  private source = "";
  private start = 0;
  private liveParagraph = false;
  private published = 0;
  private complete = false;
  private lastPreview = "";

  // tokens finish earlier blocks. tail is the latest safe snapshot of
  // the next block, emitted only when it advances. Its cursor lives in
  // rendered DOM coordinates because sanitization can change text length.
  update(source: string, eof: boolean) {
    const reset =
      !source.startsWith(this.source) ||
      (this.complete && source !== this.source);
    if (reset) {
      this.start = this.published = 0;
      this.liveParagraph = false;
    }
    this.source = source;
    this.complete = eof;
    // Only complete lines can close a fence or confirm a setext heading.
    // The full lexer can also prove a list has ended once prose follows a
    // blank line, before that new paragraph has a newline of its own.
    const end = eof ? source.length : source.lastIndexOf("\n") + 1;

    const remaining = source.slice(this.start);
    const full = marked.lexer(remaining);
    const all =
      end === source.length
        ? full
        : marked.lexer(source.slice(this.start, end));
    const visible = all.filter((t) => t.type !== "space" && t.type !== "def");
    const pending = full.filter((t) => t.type !== "space" && t.type !== "def");
    let limit = visible.length;
    if (!eof && limit) {
      const last = visible[limit - 1];
      const blank = all.at(-1)?.type === "space";
      const afterList =
        last.type === "list" &&
        pending.length > limit &&
        pending[limit].type === "paragraph" &&
        /\S\s/.test(pending[limit].raw);
      const beforeList =
        last.type === "paragraph" &&
        pending[limit]?.type === "list" &&
        /\S\s+\S/.test(pending[limit].raw);
      if (!closedTail(last, blank) && !afterList && !beforeList) limit--;
      for (let i = this.published; i < limit; i++) {
        if (unresolvedReference(visible[i])) {
          limit = i;
          break;
        }
      }
    }
    const tokens = visible.slice(this.published, limit);
    if (tokens.length && this.liveParagraph) {
      // Late setext syntax cannot change the geometry of published prose.
      const first = tokens[0];
      if (first.type === "heading") tokens[0] = { ...first, type: "paragraph" };
      if (first.type === "table") {
        // A pipe that arrived after prose was visible cannot retroactively
        // put those words in a table cell. Keep the source readable inline.
        const text = first.raw.trimEnd();
        tokens[0] = {
          type: "paragraph",
          raw: first.raw,
          text,
          tokens: marked.Lexer.lexInline(text),
        };
      }
    }
    this.published += tokens.length;
    const candidate = pending[this.published];
    const tail = eof
      ? undefined
      : preview(
          candidate,
          /\s$/.test(remaining) || pending.length > this.published + 1,
        );
    // Drop settled lexer context at independent boundaries only.
    if (
      limit === visible.length &&
      !Object.keys(all.links).length &&
      all.at(-1)?.type === "space"
    ) {
      this.start = end;
      this.published = 0;
    }
    if (tokens.length) this.liveParagraph = false;
    if (tail?.type === "paragraph") this.liveParagraph = true;
    // Avoid sanitizing and linkifying identical output on mid-word deltas.
    const key = !tail
      ? ""
      : tail.type === "list"
        ? JSON.stringify(tail.items.map((item: { text: string }) => item.text))
        : tail.raw;
    const unchanged = !reset && !tokens.length && key === this.lastPreview;
    this.lastPreview = key;
    return { reset, tokens, tail: unchanged ? undefined : tail };
  }
}

export type RenderUnit = () => void;

// Split only *rendered* paragraphs. Keep adjacent elements and punctuation
// together until an actual wrapping space, including file-link controls.
export interface InlineCursor {
  target: HTMLElement;
  through: number;
}

export function paragraphUnits(
  p: HTMLElement,
  cursor?: InlineCursor,
  fade = false,
): RenderUnit[] {
  const target = cursor?.target ?? p;
  let skip = cursor?.through ?? 0;
  const units: RenderUnit[] = [];
  let group: (string | Node)[] = [];
  function commit() {
    if (!group.length) return;
    const parts = group;
    group = [];
    units.push(() => {
      const wrapper = fade ? document.createElement("span") : target;
      for (const part of parts) {
        if (typeof part === "string" && wrapper.lastChild instanceof Text)
          wrapper.lastChild.appendData(part);
        else wrapper.append(part);
      }
      if (fade) {
        wrapper.className = "md-stream-chunk";
        target.append(wrapper);
      }
    });
  }
  for (const node of Array.from(p.childNodes)) {
    // Count each atomic element once. The cursor includes queued work so
    // overlapping source updates cannot enqueue the same word twice.
    const size = node instanceof Text ? node.length : 1;
    if (skip >= size) {
      skip -= size;
      continue;
    }
    if (cursor) cursor.through += size - skip;
    if (!(node instanceof Text)) group.push(node);
    else {
      for (const run of node.data
        .slice(skip)
        .match(/[ \t\r\n]+|[^ \t\r\n]+/g) ?? []) {
        if (/^[ \t\r\n]/.test(run)) commit();
        group.push(run);
      }
    }
    skip = 0;
  }
  if (!cursor) p.replaceChildren();
  commit();
  return units;
}

export function publishFrame(queue: RenderUnit[], flush: boolean) {
  const count = flush ? queue.length : Math.ceil(queue.length * 0.22);
  for (const publish of queue.splice(0, count)) publish();
}
