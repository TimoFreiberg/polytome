export const markdownLines: Record<string, string> = {
  FencedCode: "cm-md-code-block",
  Blockquote: "cm-md-quote",
  ATXHeading1: "cm-md-h1",
  SetextHeading1: "cm-md-h1",
  ATXHeading2: "cm-md-h2",
  SetextHeading2: "cm-md-h2",
  ATXHeading3: "cm-md-h3",
  ATXHeading4: "cm-md-h4",
  ATXHeading5: "cm-md-h5",
  ATXHeading6: "cm-md-h6",
};

export const markdownMarks: Record<string, string> = {
  StrongEmphasis: "cm-md-strong",
  Emphasis: "cm-md-em",
  Strikethrough: "cm-md-strike",
  InlineCode: "cm-md-inline-code",
  Link: "cm-md-link",
  URL: "cm-md-url",
};

for (const name of [
  "HeaderMark",
  "EmphasisMark",
  "CodeMark",
  "StrikethroughMark",
  "QuoteMark",
  "ListMark",
  "LinkMark",
  "TaskMarker",
]) {
  markdownMarks[name] = "cm-md-mark";
}
