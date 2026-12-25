import { expect, it } from "vitest";
import { marked } from "marked";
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
  "A | B\n--- | ---\nx | y\n\n",
  "```ts\nconst x = 1;\n```\n",
  "~~~~\n~~~\n~~~~\n",
  '<agent-embed src="file.html" />\n\n',
  "alpha\r\n\r\nbeta\r\n\r\n",
  "- first\n\n- second\n\nend\n\n",
  "a [later] link\n\n[later]: https://example.org\n\nend\n\n",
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
