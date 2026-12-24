import { describe, expect, it } from "vitest";
import { linkifyTranscriptElement, trimUrlTrailing } from "./links";

describe("trimUrlTrailing", () => {
  it("preserves balanced parentheses inside URLs while stripping trailing punctuation", () => {
    expect(
      trimUrlTrailing("https://en.wikipedia.org/wiki/Rust_(programming_language)."),
    ).toEqual({
      url: "https://en.wikipedia.org/wiki/Rust_(programming_language)",
      trailing: ".",
    });

    expect(
      trimUrlTrailing("https://example.com/a_(b_(c))!"),
    ).toEqual({
      url: "https://example.com/a_(b_(c))",
      trailing: "!",
    });
  });

  it("strips unmatched trailing closing parentheses and surrounding punctuation", () => {
    expect(
      trimUrlTrailing("https://en.wikipedia.org/wiki/Foo_(bar)),"),
    ).toEqual({
      url: "https://en.wikipedia.org/wiki/Foo_(bar)",
      trailing: "),",
    });

    expect(trimUrlTrailing("https://example.com/path)));")).toEqual({
      url: "https://example.com/path",
      trailing: ")));",
    });

    expect(trimUrlTrailing("https://example.com/path]\"'")).toEqual({
      url: "https://example.com/path",
      trailing: "]\"'",
    });
  });

  it("handles thousands of unmatched trailing parentheses in linear time", () => {
    const trailingParens = ")".repeat(50_000);
    const input = `https://example.com/wiki/Item_(ok)${trailingParens}.`;

    const start = performance.now();
    const result = trimUrlTrailing(input);
    const elapsedMs = performance.now() - start;

    expect(result.url).toBe("https://example.com/wiki/Item_(ok)");
    expect(result.trailing).toBe(`${trailingParens}.`);
    // O(n) on 50k chars takes a few ms; quadratic regex rescanning takes seconds.
    expect(elapsedMs).toBeLessThan(250);
  });
});

describe("linkifyTranscriptElement rich file link copy button", () => {
  it("wraps absolute file links with an adjacent copy button and keeps relative links unwrapped", () => {
    const root = document.createElement("div");
    const scratchPath =
      "/Users/timo/.local/share/polytome/sessions-v1/abc123/scratch/report.md";
    const codePath = "/repo/.workspaces/a/src/lib.rs:42";
    const uriPath = "/Users/timo/.local/share/polytome/sessions-v1/abc123/scratch/notes.txt";
    root.innerHTML = [
      `<p>Scratch file: ${scratchPath}</p>`,
      `<p>Inline code: <code>${codePath}</code></p>`,
      `<p>Markdown link: <a href="file://${uriPath}">notes.txt</a></p>`,
      `<p>Relative link: src/lib.rs and bare notes.md</p>`,
    ].join("");

    linkifyTranscriptElement(root);

    // Plain-text absolute scratch path
    const scratchLink = root.querySelector<HTMLAnchorElement>(
      `a[data-file-link="${scratchPath}"]`,
    );
    expect(scratchLink).not.toBeNull();
    expect(scratchLink!.textContent).toBe("report.md");
    expect(scratchLink!.querySelector("[data-file-link-copy]")).toBeNull();
    const scratchGroup = scratchLink!.parentElement!;
    expect(scratchGroup.classList.contains("file-link-group")).toBe(true);
    const scratchCopy = scratchGroup.querySelector<HTMLButtonElement>(
      `button.file-link-copy[data-file-link-copy="${scratchPath}"]`,
    );
    expect(scratchCopy).not.toBeNull();
    expect(scratchCopy!.getAttribute("aria-label")).toBe("Copy path");
    expect(scratchCopy!.title).toBe("Copy path");

    // Inline code absolute path with :line
    const codeLink = root.querySelector<HTMLAnchorElement>(
      `a[data-file-link="${codePath}"]`,
    );
    expect(codeLink).not.toBeNull();
    expect(codeLink!.textContent).toBe("lib.rs:42");
    expect(codeLink!.parentElement!.classList.contains("file-link-group")).toBe(
      true,
    );
    expect(
      codeLink!.parentElement!.querySelector(
        `button.file-link-copy[data-file-link-copy="${codePath}"]`,
      ),
    ).not.toBeNull();

    // Existing markdown file:// anchor
    const uriLink = root.querySelector<HTMLAnchorElement>(
      `a[data-file-link="${uriPath}"]`,
    );
    expect(uriLink).not.toBeNull();
    expect(uriLink!.parentElement!.classList.contains("file-link-group")).toBe(
      true,
    );
    expect(
      uriLink!.parentElement!.querySelector(
        `button.file-link-copy[data-file-link-copy="${uriPath}"]`,
      ),
    ).not.toBeNull();

    // Relative and bare links stay search links without a copy button
    const relLink = root.querySelector<HTMLAnchorElement>(
      'a[data-file-link="src/lib.rs"]',
    );
    expect(relLink).not.toBeNull();
    expect(relLink!.parentElement!.classList.contains("file-link-group")).toBe(
      false,
    );
    expect(root.querySelectorAll("[data-file-link-copy]")).toHaveLength(3);

    // Idempotent if called again
    linkifyTranscriptElement(root);
    expect(root.querySelectorAll("[data-file-link-copy]")).toHaveLength(3);
  });
});
