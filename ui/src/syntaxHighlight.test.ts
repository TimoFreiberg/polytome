import { describe, expect, it } from "vitest";
import { tags } from "@lezer/highlight";
import {
  SYNTAX_ROLE_RULES,
  polytokenHighlightStyle,
  sharedTagHighlighter,
} from "./syntaxHighlight";

describe("syntaxHighlight", () => {
  it("maps property/attribute, modifier, and attributeValue tags consistently across editor and tag highlighter", () => {
    expect(sharedTagHighlighter.style([tags.propertyName])).toBe("tok-property");
    expect(sharedTagHighlighter.style([tags.attributeName])).toBe("tok-property");
    expect(sharedTagHighlighter.style([tags.modifier])).toBe("tok-keyword");
    expect(sharedTagHighlighter.style([tags.attributeValue])).toBe("tok-string");

    const propRule = SYNTAX_ROLE_RULES.find((r) => r.role === "property");
    expect(propRule?.colorVar).toBe("var(--syn-property)");
    expect(propRule?.tokClass).toBe("tok-property");

    expect(polytokenHighlightStyle.style([tags.propertyName])).toBeTruthy();
    expect(polytokenHighlightStyle.style([tags.attributeName])).toBeTruthy();
    expect(polytokenHighlightStyle.style([tags.modifier])).toBeTruthy();
    expect(polytokenHighlightStyle.style([tags.attributeValue])).toBeTruthy();
  });
});
