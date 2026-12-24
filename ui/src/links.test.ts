import { describe, expect, it } from "vitest";
import { trimUrlTrailing } from "./links";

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
