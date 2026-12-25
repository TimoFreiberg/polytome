import { expect, it } from "vitest";
import { marked, type Token } from "marked";
import { linkifyTranscriptElement } from "./links";
import {
  StreamingMarkdown,
  paragraphUnits,
  publishFrame,
} from "./streamingMarkdown";

it.each([
  "unfinished",
  "👩‍",
  "e\u0301",
  "foo.ts",
  "foo.ts(",
  "/Users/me/a/file.rs:12:",
  "https://example.org/a",
  "`open code",
  "*open em",
  "_open em",
  "**open strong",
  "~~open strike",
  "[label](https://exam",
  '<agent-embed src="incomplete',
  "Heading\n--",
  "A | B\n--- | --",
  "```ts\nunfinished\n\n",
  "~~~\nbody\n~~",
])("keeps the ambiguous suffix off screen for %s", (suffix) => {
  const stream = new StreamingMarkdown();
  const head = "Ready.\n\n";
  expect(stream.update(head, false).tokens.map((t) => t.raw)).toEqual([
    "Ready.",
  ]);
  for (let i = 1; i <= suffix.length; i++) {
    expect(stream.update(head + suffix.slice(0, i), false).tokens).toEqual([]);
  }
  expect(stream.update(head + suffix, true).tokens.length).toBeGreaterThan(0);
});

it.each([
  "hello 👩‍💻 e\u0301 foo.ts( /Users/me/file.rs:12:34 https://example.org/path\n\n",
  "`some code` *alpha beta* _gamma delta_ ~~old text~~ **bold** [label](url)\n\n",
  "Title\n===\n",
  "Title\n---\n",
  "| A | B |\n| --- | --- |\n| x | y |\n\n",
  "```ts\nconst x = 1;\n```\n",
  "~~~~\n~~~\n~~~~\n",
  '<agent-embed src="file.html" />\n\n',
  "alpha\r\n\r\nbeta\r\n\r\n",
  "- first\n\n- second\n\nend\n\n",
])(
  "publishes closed blocks once, with one-shot rendering parity for %s",
  (source) => {
    const stream = new StreamingMarkdown();
    let html = "";
    for (let i = 1; i <= source.length; i++) {
      const { tokens } = stream.update(source.slice(0, i), false);
      html += marked.parser(tokens);
      expect(String(marked.parse(source)).startsWith(html)).toBe(true);
    }
    expect(html).toEqual(marked.parse(source));
    const final = source + "unclosed **tail";
    html += marked.parser(stream.update(final, true).tokens);
    expect(html).toBe(marked.parse(final));
    expect(stream.update(final, true).tokens).toEqual([]);
  },
);

it("resets only on replacement and never flushes uncertain text during pacing", () => {
  const stream = new StreamingMarkdown();
  stream.update("Hello\n\n", false);
  expect(stream.update("Hello\n\nnew", false)).toEqual({
    reset: false,
    tokens: [],
    revisions: new Map(),
  });
  expect(stream.update("Replacement", true).reset).toBe(true);
});

it("paces decorated nodes atomically and appends to the same Text", () => {
  const p = document.createElement("p");
  p.innerHTML =
    'first second 👩‍💻 foo.ts( /Users/me/file.rs:12:34 <strong>alpha beta</strong>! <a href="https://example.org">a link</a> last';
  linkifyTranscriptElement(p);
  const html = p.innerHTML;
  const strong = p.querySelector("strong");
  const queue = paragraphUnits(p);
  publishFrame(queue, false);
  const text = p.firstChild;
  expect(text?.textContent).toBe("first second");
  while (queue.length) {
    const before = p.textContent!;
    publishFrame(queue, false);
    expect(p.firstChild).toBe(text);
    expect(p.textContent!.startsWith(before)).toBe(true);
    if (p.querySelector("strong")) {
      expect(p.querySelector("strong")).toBe(strong);
      expect(p.textContent).toContain("alpha beta!");
    }
    if (p.querySelector(".file-link"))
      expect(p.querySelector(".file-link-copy")).toBeTruthy();
    expect(p.querySelector('[data-file-link="foo.ts"]')).toBeNull();
  }
  expect(p.innerHTML).toBe(html);
});

it.each([
  "unfinished",
  "👩‍",
  "e\u0301",
  "foo.ts",
  "/Users/me/a/file.rs:12:",
  "https://example.org/a",
  "`open code",
  "*open em",
  "_open em",
  "**open strong",
  "~~open strike",
  "[label](https://exam",
  '<agent-embed src="incomplete',
])("streams the prefix before %s without waiting for a newline", (suffix) => {
  const { tail, tokens } = new StreamingMarkdown().update(
    "Live prose " + suffix,
    false,
  );
  expect(tokens).toEqual([]);
  expect(tail?.raw).toBe("Live prose");
});

it.each([
  ["**two words**", "<strong>two words</strong>"],
  ["_two words_", "<em>two words</em>"],
  ["~~two words~~", "<del>two words</del>"],
  ["`two words`", "<code>two words</code>"],
  ["[two words](url)", '<a href="url">two words</a>'],
  ['<agent-embed src="demo.html" />', '<agent-embed src="demo.html" />'],
])("releases closed %s atomically", (source, html) => {
  const stream = new StreamingMarkdown();
  let painted = "";
  for (let n = 0; n <= source.length; n++) {
    const { tail } = stream.update("Ready " + source.slice(0, n), false);
    if (tail) painted = marked.parser([tail]);
    expect(painted).toBe(
      n < source.length ? "<p>Ready</p>\n" : "<p>Ready " + html + "</p>\n",
    );
  }
});

it.each([
  "- See [ref] for details\n- Next item \n\n[ref]: /docs",
  "- [ref] details\n- Next item \n\n[ref]: /docs",
  "- [ref] details\n  - nested\n- Next item \n\n[ref]: /docs",
  "- [ref] details\n  - nested\n- Next item ",
  "- arr[0] details\n- Next item ",
  "> See [foo\n> bar].\n\nNext paragraph.\n\n[foo bar]: /docs",
  "> See [Straße\n> Berlin].\n\nNext paragraph.\n\n[Straße Berlin]: /docs",
  "Use arr[0] here.\n\nSecond paragraph...",
  "First column | Second\n--- | ---\na | b\n\n",
  "Title line\n===",
  "a [later] link\n\n[later]: https://example.org\n\nend\n\n",
  "[one] and [two]\n\n[one]: /1\n\n[two]: /2\n\nSee [one]",
])("matches a fresh parse after character deltas for %s", (source) => {
  const stream = new StreamingMarkdown();
  const blocks: Token[] = [];
  for (let i = 1; i <= source.length + 1; i++) {
    const { tokens, revisions } = stream.update(
      source.slice(0, i),
      i > source.length,
    );
    for (const [before, after] of revisions) {
      const index = blocks.indexOf(before);
      expect(index).toBeGreaterThanOrEqual(0);
      blocks[index] = after;
    }
    blocks.push(...tokens);
  }
  expect(marked.parser(blocks)).toBe(marked.parse(source));
});

it("streams past literal brackets and revisits only matching blocks", () => {
  const stream = new StreamingMarkdown();
  const first = "Use arr[0] here.\n\n";
  expect(stream.update(first, false).tokens).toHaveLength(1);
  expect(stream.update(first + "Second paragraph ", false).tail?.raw).toBe(
    "Second paragraph",
  );
  const source = first + "Second paragraph [Ref].\n\n";
  const [second] = stream.update(source, false).tokens;
  const { revisions } = stream.update(source + "[ref]: /docs\n\n", false);
  expect([...revisions.keys()]).toEqual([second]);
  expect(marked.parser([...revisions.values()])).toContain(
    '<a href="/docs">Ref</a>',
  );
});

it.each([
  "A | B ",
  "A | B\n--- | --",
  "-",
  "=",
  "#",
  ">",
  "```ts\nlet a = 1; ",
])("keeps ambiguous block %s unpublished", (source) => {
  expect(new StreamingMarkdown().update(source, false).tail).toBeUndefined();
});

it("keeps a possible list reference off its cursor while the next row grows", () => {
  const stream = new StreamingMarkdown();
  const first = "- See [ref] for details\n- Next item ";
  expect(marked.parser([stream.update(first, false).tail!])).toBe(
    "<ul>\n<li>See</li>\n<li>Next item</li>\n</ul>\n",
  );
  const source = first + "\n\n[ref]: /docs";
  expect(marked.parser(stream.update(source, true).tokens)).toBe(
    marked.parse(source),
  );
});

it.each([
  ["- [ref] details\n- Next item ", "\n\n[ref]: /docs"],
  ["- [ref] details\n- Next item ", ""],
  ["- [ref] details\n  - nested\n- Next item ", "\n\n[ref]: /docs"],
  ["- [ref] details\n  - nested\n- Next item ", ""],
  ["- arr[0] details\n- Next item ", ""],
])(
  "previews later list rows when an earlier row has an empty safe prefix (%s + %s)",
  (first, rest) => {
    const stream = new StreamingMarkdown();
    const previewHtml = marked.parser([stream.update(first, false).tail!]);
    expect(previewHtml).toBe("<ul>\n<li></li>\n<li>Next item</li>\n</ul>\n");
    const source = first + rest;
    const finalHtml = marked.parser(stream.update(source, true).tokens);
    expect(finalHtml).toBe(marked.parse(source));

    // Verify incremental DOM cursors fill an empty placeholder row cleanly
    // (including nested lists and resolved references) at EOF.
    const previewRoot = document.createElement("div");
    previewRoot.innerHTML = previewHtml;
    const ul = previewRoot.firstElementChild as HTMLElement;
    const rows = Array.from(ul.children).map((li) => ({
      target: li as HTMLElement,
      through: li.textContent?.length ?? 0,
    }));
    const finalRoot = document.createElement("div");
    finalRoot.innerHTML = finalHtml;
    const finalItems = Array.from(finalRoot.firstElementChild!.children);
    const queue = finalItems.flatMap((child, index) =>
      paragraphUnits(child as HTMLElement, rows[index], false),
    );
    publishFrame(queue, true);
    expect(previewRoot.innerHTML).toBe(finalHtml);
  },
);

it("suppresses list preview when all rows have empty safe prefixes", () => {
  const stream = new StreamingMarkdown();
  expect(stream.update("- [ref] details", false).tail).toBeUndefined();
  expect(stream.update("- [ref] details\n  - nested", false).tail).toBeUndefined();
  expect(stream.update("- [ref] details\n- [other] ", false).tail).toBeUndefined();
});

it.each([
  [
    "> See [foo\n> bar].\n\nNext paragraph.\n\n",
    "[foo bar]: /docs",
    '<a href="/docs">foo\nbar</a>',
  ],
  [
    "> See [Straße\n> Berlin].\n\nNext paragraph.\n\n",
    "[Straße Berlin]: /docs",
    '<a href="/docs">Straße\nBerlin</a>',
  ],
])(
  "revises a published blockquote with a multi-line reference label at EOF (%s)",
  (first, def, expectedLink) => {
    const stream = new StreamingMarkdown();
    const initial = stream.update(first, false);
    expect(initial.tokens).toHaveLength(2);
    const blocks = [...initial.tokens];
    const source = first + def;
    const final = stream.update(source, true);
    expect([...final.revisions.keys()]).toEqual([initial.tokens[0]]);
    for (const [before, after] of final.revisions) {
      blocks[blocks.indexOf(before)] = after;
    }
    blocks.push(...final.tokens);
    expect(marked.parser(blocks)).toBe(marked.parse(source));
    expect(marked.parser([blocks[0]])).toContain(expectedLink);
  },
);

it("streams completed and current list items before returning to prose", () => {
  const stream = new StreamingMarkdown();
  const source = "- first words\n- second **bold words";
  const first = stream.update(source, false).tail!;
  expect(marked.parser([first])).toBe(
    "<ul>\n<li>first words</li>\n<li>second</li>\n</ul>\n",
  );
  const next = source + "** and more ";
  expect(marked.parser([stream.update(next, false).tail!])).toContain(
    "<strong>bold words</strong> and more",
  );
  const settled = stream.update(next + "\n\nAnother paragraph grows", false);
  expect(settled.tokens[0].type).toBe("list");
  expect(settled.tail?.raw).toBe("Another paragraph");
});

it("commits a table without a leading pipe when the header is buffered", () => {
  const stream = new StreamingMarkdown();
  expect(stream.update("A | B\n", false).tail).toBeUndefined();
  expect(
    stream.update("A | B\n--- | ---\nx | y\n\n", false).tokens[0].type,
  ).toBe("table");
});

it("queues overlapping render snapshots once even before the next frame", () => {
  const target = document.createElement("p");
  const cursor = { target, through: 0 };
  const queue = [
    "One two",
    "One two <strong>three four</strong>",
    "One two <strong>three four</strong> more",
  ].flatMap((html) => {
    const next = document.createElement("p");
    next.innerHTML = html;
    return paragraphUnits(next, cursor, true);
  });
  publishFrame(queue, false);
  const first = target.firstChild;
  expect(target.textContent).toBe("One");
  publishFrame(queue, true);
  expect(target.firstChild).toBe(first);
  expect(target.textContent).toBe("One two three four more");
  expect(target.querySelectorAll("strong")).toHaveLength(1);
});
