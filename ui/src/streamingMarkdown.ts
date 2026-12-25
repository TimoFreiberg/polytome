import { marked, type Links, type Token, type Tokens } from "marked";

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

function unresolvedReference(tokens: Token[]) {
  // A later reference definition may still convert literal brackets to a
  // link. Resolved links and code spans have their own tokens.
  let pending = false;
  marked.walkTokens(tokens, (t) => {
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
    const items: Tokens.ListItem[] = [];
    for (const item of token.items) {
      // Each row has an append-only cursor. Hold the suffix from a possible
      // reference even in earlier rows, without blocking later items. Lex
      // without definitions since the last URL can still be incomplete.
      const last = item === token.items.at(-1);
      if (
        !last &&
        (!item.text.includes("[") ||
          !unresolvedReference(marked.Lexer.lexInline(item.text)))
      ) {
        items.push(item);
        continue;
      }
      const body = item.tokens.at(-1);
      if (
        !body ||
        (body.type !== "text" && body.type !== "paragraph") ||
        item.tokens.length !== (item.task ? 2 : 1)
      ) {
        if (last) break;
        items.push({ ...item, text: "", tokens: [] });
        continue;
      }
      const stable = stableInline(item.text, !last || boundary);
      if (!stable && last) break;
      items.push({
        ...item,
        text: stable,
        tokens: [
          ...item.tokens.slice(0, -1),
          {
            ...body,
            raw: stable,
            text: stable,
            tokens: stable ? marked.Lexer.lexInline(stable) : [],
          },
        ],
      });
    }
    while (items.length && !items.at(-1)!.text) items.pop();
    if (items.length) return { ...token, items };
  }
}

export class StreamingMarkdown {
  private source = "";
  private start = 0;
  private published = 0;
  private complete = false;
  private lastPreview = "";
  private links: Links = Object.create(null);
  private waiting = new Map<string, Set<Token>>();

  private lex(source: string, links = this.links) {
    const lexer = new marked.Lexer();
    Object.assign(lexer.tokens.links, links);
    return lexer.lex(source);
  }

  // Index candidates from container-stripped inline text so multi-line labels
  // inside blockquotes or nested containers match marked's normalized keys.
  // Marked still decides whether a matching definition changes the rendered block.
  private remember(token: Token, links: Links) {
    if (!token.raw.includes("[") || !unresolvedReference([token])) return;
    const sources: string[] = [];
    marked.walkTokens([token], (t) => {
      if (t.type === "table") {
        for (const cell of t.header) sources.push(cell.text);
        for (const row of t.rows) {
          for (const cell of row) sources.push(cell.text);
        }
      } else if (
        t.type === "paragraph" ||
        t.type === "heading" ||
        (t.type === "text" && t.tokens?.length)
      ) {
        sources.push(t.text);
      }
    });
    for (const source of sources) {
      if (!source.includes("[")) continue;
      for (const match of source.matchAll(/\[((?:\\.|[^\[\]\\])+)\]/g)) {
        const label = match[1]
          .trim()
          .replace(/[ \t\r\n]+/g, " ")
          .toLowerCase()
          .toUpperCase()
          .toLowerCase();
        if (!label || links[label]) continue;
        let blocks = this.waiting.get(label);
        if (!blocks) this.waiting.set(label, (blocks = new Set()));
        blocks.add(token);
      }
    }
  }

  private resolve(links: Links) {
    const affected = new Set<Token>();
    for (const label of Object.keys(links)) {
      for (const token of this.waiting.get(label) ?? []) affected.add(token);
      this.waiting.delete(label);
    }
    const revisions = new Map<Token, Token>();
    for (const token of affected) {
      const [next] = this.lex(token.raw, links);
      if (marked.parser([token]) === marked.parser([next])) continue;
      revisions.set(token, next);
      for (const blocks of this.waiting.values()) {
        if (blocks.delete(token)) blocks.add(next);
      }
    }
    return revisions;
  }

  // tokens finish earlier blocks. tail is the latest safe snapshot of
  // the next block, emitted only when it advances. Its cursor lives in
  // rendered DOM coordinates because sanitization can change text length.
  update(source: string, eof: boolean) {
    const reset =
      !source.startsWith(this.source) ||
      (this.complete && source !== this.source);
    if (reset) {
      this.start = this.published = 0;
      this.links = Object.create(null);
      this.waiting.clear();
    }
    this.source = source;
    this.complete = eof;
    // Only complete lines can close a fence or confirm a setext heading.
    // The full lexer can also prove a list has ended once prose follows a
    // blank line, before that new paragraph has a newline of its own.
    const end = eof ? source.length : source.lastIndexOf("\n") + 1;

    const remaining = source.slice(this.start);
    const full = this.lex(remaining);
    const all =
      end === source.length ? full : this.lex(source.slice(this.start, end));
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
    }
    const revisions = this.resolve(all.links);
    const tokens = visible.slice(this.published, limit);
    if (eof) this.waiting.clear();
    else for (const token of tokens) this.remember(token, all.links);
    this.published += tokens.length;
    const candidate = pending[this.published];
    const tail = eof
      ? undefined
      : preview(
          candidate,
          /\s$/.test(remaining) || pending.length > this.published + 1,
        );
    // Drop settled lexer context at independent boundaries only.
    if (limit === visible.length && all.at(-1)?.type === "space") {
      this.links = all.links;
      this.start = end;
      this.published = 0;
    }
    // Avoid sanitizing and linkifying identical output on mid-word deltas.
    const key = !tail
      ? ""
      : tail.type === "list"
        ? JSON.stringify(tail.items.map((item: { text: string }) => item.text))
        : tail.raw;
    const unchanged = !reset && !tokens.length && key === this.lastPreview;
    this.lastPreview = key;
    return { reset, tokens, revisions, tail: unchanged ? undefined : tail };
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
