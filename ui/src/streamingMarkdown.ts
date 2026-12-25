import { marked, type Token } from "marked";

// A paragraph (even several lines of ordinary prose) can still become a
// setext heading. Let the same GFM lexer that renders it resolve inline
// delimiters, table separators and container boundaries before pacing it.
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
    if (t.type === "text" && t.raw.includes("[")) pending = true;
  });
  return pending;
}

export class StreamingMarkdown {
  private source = "";
  private start = 0;
  private through = 0;
  private published = 0;
  private complete = false;

  update(source: string, eof: boolean) {
    const reset =
      !source.startsWith(this.source) ||
      (this.complete && source !== this.source);
    if (reset) this.start = this.published = 0;
    this.source = source;
    this.complete = eof;
    // Never ask the lexer to decide whether an unfinished line interrupts
    // the preceding block. A trailing CR may still be half of CRLF.
    const end = eof ? source.length : source.lastIndexOf("\n") + 1;
    if (!reset && !eof && end === this.through) return { reset, tokens: [] };
    this.through = end;
    const all = marked.lexer(source.slice(this.start, end));
    const visible = all.filter((t) => t.type !== "space" && t.type !== "def");
    let limit = visible.length;
    if (!eof && limit) {
      const last = visible[limit - 1];
      const blank = all.at(-1)?.type === "space";
      if (!closedTail(last, blank)) limit--;
      for (let i = this.published; i < limit; i++) {
        if (unresolvedReference(visible[i])) {
          limit = i;
          break;
        }
      }
    }
    const tokens = visible.slice(this.published, limit);
    this.published += tokens.length;
    // Discard lexer context only at an independent boundary. Reference
    // definitions have document scope and must survive for later blocks.
    if (
      limit === visible.length &&
      !Object.keys(all.links).length &&
      all.at(-1)?.type === "space"
    ) {
      this.start = end;
      this.published = 0;
    }
    return { reset, tokens };
  }
}

export type RenderUnit = () => void;

// Split only *rendered* paragraphs. Keep adjacent elements and punctuation
// together until an actual wrapping space, including file-link controls.
export function paragraphUnits(p: HTMLElement): RenderUnit[] {
  const units: RenderUnit[] = [];
  let group: (string | Node)[] = [];
  function commit() {
    if (!group.length) return;
    const parts = group;
    group = [];
    units.push(() => {
      for (const part of parts) {
        if (typeof part === "string" && p.lastChild instanceof Text)
          p.lastChild.appendData(part);
        else p.append(part);
      }
    });
  }
  for (const node of Array.from(p.childNodes)) {
    if (!(node instanceof Text)) group.push(node);
    else {
      for (const run of node.data.match(/[ \t\r\n]+|[^ \t\r\n]+/g) ?? []) {
        if (/^[ \t\r\n]/.test(run)) commit();
        group.push(run);
      }
    }
  }
  p.replaceChildren();
  commit();
  return units;
}

export function publishFrame(queue: RenderUnit[], flush: boolean) {
  const count = flush ? queue.length : Math.ceil(queue.length * 0.22);
  for (const publish of queue.splice(0, count)) publish();
}
