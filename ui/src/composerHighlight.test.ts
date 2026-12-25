import { expect, it, vi } from "vitest";
import {
  composerClientWidth,
  composerMarks,
  mountComposerHighlight,
  paintComposer,
} from "./composerHighlight";

function tokens(source: string, cls: string) {
  return composerMarks(source)
    .filter((m) => m.cls.split(" ").includes(cls))
    .map((m) => source.slice(m.from, m.to));
}

it("uses autocomplete aliases and transcript accents without matching email or code", () => {
  const refs = [
    "@skill:pr-review",
    "@s:one",
    "@subagent:review",
    "@a:two",
    "@model:astra-copilot",
    "@m:three",
    "@modelgroup:fast-tier",
    "@mg:four",
    "@src/main.rs",
    "@.env",
    "@../README",
  ];
  const source =
    refs.join(" ") + ", mail@example.com @ @s: ` @m:no `\n\n~~~\n@ignored\n~~~";
  expect(tokens(source, "composer-ref")).toEqual(refs);
  for (const [i, kind] of [
    "skill",
    "subagent",
    "model",
    "modelgroup",
    "file",
  ].entries()) {
    expect(tokens(source, "pt-ref-chip--" + kind)).toEqual(
      refs.slice(i * 2, i === 4 ? undefined : i * 2 + 2),
    );
  }
});

it("uses GFM structure for headings, nested formatting, URLs and punctuation", () => {
  const source =
    "> - __bold _italic___ ~~gone~~ [site](https://a.com) https://b.com\n\n\\*literal*";
  expect(tokens(source, "cm-md-strong")).toEqual(["__bold _italic___"]);
  expect(tokens(source, "cm-md-em")).toEqual(["_italic_"]);
  expect(tokens(source, "cm-md-strike")).toEqual(["~~gone~~"]);
  expect(tokens(source, "cm-md-url")).toEqual([
    "https://a.com",
    "https://b.com",
  ]);
  expect(tokens(source, "cm-md-mark")).toEqual([
    ">",
    "-",
    "__",
    "_",
    "_",
    "__",
    "~~",
    "~~",
    "[",
    "]",
    "(",
    ")",
  ]);
  for (let n = 1; n <= 6; n++) {
    const heading = "#".repeat(n) + " Title";
    expect(tokens(heading, "cm-md-h" + n)).toEqual([heading]);
  }
});

it("keeps split source nodes byte-for-byte intact and treats widgets as opaque", () => {
  const editor = document.createElement("div");
  const layer = document.createElement("div");
  editor.innerHTML =
    '<div>**bo<span>ld</span>** 😄 @a:x</div><span class="chip">@chip</span><div data-composer-code-block>@code</div><span class="chip paste-chip">@paste</span>';
  const before = editor.innerHTML;
  const first = editor.firstChild?.firstChild;
  paintComposer(editor, layer);
  expect(editor.innerHTML).toBe(before);
  expect(editor.firstChild?.firstChild).toBe(first);
  expect(layer.textContent).toBe("**bold** 😄 @a:x");
  expect(layer.querySelectorAll(".composer-ref")).toHaveLength(1);
  expect(
    Array.from(
      layer.querySelectorAll(".cm-md-strong"),
      (n) => n.textContent,
    ).join(""),
  ).toBe("**bold**");
});

it("preserves fractional layout width with and without scrollbars or borders", () => {
  const editor = document.createElement("div");
  const layer = document.createElement("div");
  editor.textContent = "**bold**";

  const mockMetrics = (
    rectWidth: number,
    offsetWidth: number,
    clientWidth: number,
    border = "",
  ) => {
    editor.style.borderLeft = border;
    editor.style.borderRight = border;
    editor.getBoundingClientRect = () =>
      ({ width: rectWidth }) as DOMRect;
    Object.defineProperty(editor, "offsetWidth", {
      configurable: true,
      get: () => offsetWidth,
    });
    Object.defineProperty(editor, "clientWidth", {
      configurable: true,
      get: () => clientWidth,
    });
  };

  // Fractional width without scrollbar (including subpixel edge-snap where
  // rect.width rounds to 318 while offsetWidth/clientWidth are both 317).
  mockMetrics(317.6, 317, 317);
  expect(composerClientWidth(editor)).toBeCloseTo(317.6, 5);

  // Fractional width with a 15px vertical scrollbar.
  mockMetrics(317.4, 317, 302);
  expect(composerClientWidth(editor)).toBeCloseTo(302.4, 5);

  // Fractional width with horizontal borders and scrollbar.
  mockMetrics(319.4, 319, 302, "1px solid transparent");
  expect(composerClientWidth(editor)).toBeCloseTo(302.4, 5);

  // mountComposerHighlight applies the fractional width to the mirror layer.
  mockMetrics(317.4, 317, 317, "0px solid transparent");
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      disconnect() {}
    },
  );
  let stop: (() => void) | undefined;
  try {
    stop = mountComposerHighlight(editor, layer, false);
    expect(layer.style.width).toBe("317.4px");
  } finally {
    stop?.();
    vi.unstubAllGlobals();
  }
});
