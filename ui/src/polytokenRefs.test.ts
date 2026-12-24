import { describe, expect, it } from "vitest";
import {
  classifyPolytokenRefType,
  formatPromptPlainText,
  parsePolytokenRefs,
  splitRefFilePath,
  unescapeXmlEntities,
} from "./polytokenRefs";

describe("parsePolytokenRefs", () => {
  it("returns empty array for empty string and single text segment for plain prompts", () => {
    expect(parsePolytokenRefs("")).toEqual([]);
    expect(parsePolytokenRefs("Fix the scroll bug in Transcript.tsx")).toEqual([
      { kind: "text", text: "Fix the scroll bug in Transcript.tsx" },
    ]);
  });

  it("parses self-closing tags with surrounding text", () => {
    const input =
      'Review <polytoken-ref type="file" name="ui/src/Transcript.tsx" /> carefully.';
    expect(parsePolytokenRefs(input)).toEqual([
      { kind: "text", text: "Review " },
      {
        kind: "ref",
        refType: "file",
        name: "ui/src/Transcript.tsx",
        raw: '<polytoken-ref type="file" name="ui/src/Transcript.tsx" />',
      },
      { kind: "text", text: " carefully." },
    ]);
  });

  it("parses paired <polytoken-ref ...>...</polytoken-ref> tags", () => {
    const input =
      'Use <polytoken-ref type="skill" name="prose">prose skill</polytoken-ref> and <polytoken-ref type="subagent" name="research"></polytoken-ref >.';
    expect(parsePolytokenRefs(input)).toEqual([
      { kind: "text", text: "Use " },
      {
        kind: "ref",
        refType: "skill",
        name: "prose",
        raw: '<polytoken-ref type="skill" name="prose">prose skill</polytoken-ref>',
      },
      { kind: "text", text: " and " },
      {
        kind: "ref",
        refType: "subagent",
        name: "research",
        raw: '<polytoken-ref type="subagent" name="research"></polytoken-ref >',
      },
      { kind: "text", text: "." },
    ]);
  });

  it("supports arbitrary attribute order, single quotes, extra attributes, and newlines", () => {
    const input = `<polytoken-ref
      extra="ignored"
      name='gpt-5.4'
      type='model'
      locator="openai/gpt-5.4"
    />`;
    expect(parsePolytokenRefs(input)).toEqual([
      {
        kind: "ref",
        refType: "model",
        name: "gpt-5.4",
        raw: input,
      },
    ]);
  });

  it("parses multiple refs in one prompt including all known and unknown types", () => {
    const input = [
      'Check <polytoken-ref type="file" name="src/main.rs"/>',
      'with <polytoken-ref type="skill" name="quality-gate" />',
      'using <polytoken-ref type="subagent" name="reviewer" />',
      'on <polytoken-ref type="model" name="claude-sonnet" />',
      'in <polytoken-ref type="modelgroup" name="council" />',
      'plus <polytoken-ref type="dataset" name="eval-v2" />.',
    ].join(" ");

    const segments = parsePolytokenRefs(input);
    const refs = segments.filter((s) => s.kind === "ref");
    expect(refs.map((r) => [r.refType, r.name])).toEqual([
      ["file", "src/main.rs"],
      ["skill", "quality-gate"],
      ["subagent", "reviewer"],
      ["model", "claude-sonnet"],
      ["modelgroup", "council"],
      ["dataset", "eval-v2"],
    ]);
    expect(classifyPolytokenRefType("file")).toBe("file");
    expect(classifyPolytokenRefType("MODELGROUP")).toBe("modelgroup");
    expect(classifyPolytokenRefType("dataset")).toBe("other");
  });

  it("unescapes XML named and numeric entities in attribute values in a single pass", () => {
    const input =
      '<polytoken-ref type="file" name="docs/a &amp; b &quot;v1&quot; &apos;ok&apos; &lt;1&gt; &#39;&#x2F;&amp;lt;.md" />';
    expect(parsePolytokenRefs(input)).toEqual([
      {
        kind: "ref",
        refType: "file",
        name: `docs/a & b "v1" 'ok' <1> '/&lt;.md`,
        raw: input,
      },
    ]);
    expect(unescapeXmlEntities("&#999999999;")).toBe("&#999999999;");
  });

  it("handles > inside quoted attribute values", () => {
    const input = '<polytoken-ref type="skill" name="a>b" />';
    expect(parsePolytokenRefs(input)).toEqual([
      {
        kind: "ref",
        refType: "skill",
        name: "a>b",
        raw: input,
      },
    ]);
  });

  it("leaves malformed tags intact as plain text while still parsing later valid tags", () => {
    const cases = [
      '<polytoken-ref name="missing-type" />',
      '<polytoken-ref type="file" />',
      '<polytoken-ref type="" name="empty-type" />',
      '<polytoken-ref type="file" name="" />',
      '<polytoken-ref type="file" name="unclosed',
      '<polytoken-ref type="file" name="unclosed-pair">body without end',
      '<polytoken-ref type=file name="unquoted" />',
      '<polytoken-reference type="file" name="wrong-tag" />',
    ];

    for (const bad of cases) {
      expect(parsePolytokenRefs(bad)).toEqual([{ kind: "text", text: bad }]);
    }

    const mixed =
      'Bad <polytoken-ref type="file" name="oops"> then good <polytoken-ref type="skill" name="prose" />!';
    expect(parsePolytokenRefs(mixed)).toEqual([
      {
        kind: "text",
        text: 'Bad <polytoken-ref type="file" name="oops"> then good ',
      },
      {
        kind: "ref",
        refType: "skill",
        name: "prose",
        raw: '<polytoken-ref type="skill" name="prose" />',
      },
      { kind: "text", text: "!" },
    ]);
  });
});

describe("formatPromptPlainText", () => {
  it("converts file refs to @path and typed refs to @type:name", () => {
    const input =
      'Check <polytoken-ref type="file" name="ui/src/Transcript.tsx" /> with <polytoken-ref type="skill" name="prose" /> and <polytoken-ref type="model" name="gpt-5.4" />.';
    expect(formatPromptPlainText(input)).toBe(
      "Check @ui/src/Transcript.tsx with @skill:prose and @model:gpt-5.4.",
    );
  });

  it("returns plain prompts unchanged and preserves malformed tags", () => {
    expect(formatPromptPlainText("Plain prompt")).toBe("Plain prompt");
    expect(
      formatPromptPlainText('Broken <polytoken-ref type="file" /> stays'),
    ).toBe('Broken <polytoken-ref type="file" /> stays');
  });
});

describe("splitRefFilePath", () => {
  it("splits directory and basename cleanly", () => {
    expect(splitRefFilePath("ui/src/Transcript.tsx")).toEqual({
      dir: "ui/src/",
      base: "Transcript.tsx",
    });
    expect(splitRefFilePath("README.md")).toEqual({
      dir: "",
      base: "README.md",
    });
    expect(splitRefFilePath("ui/src/")).toEqual({
      dir: "ui/",
      base: "src/",
    });
  });
});
