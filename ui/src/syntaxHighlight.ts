import { HighlightStyle } from "@codemirror/language";
import { tagHighlighter, tags, type Tag } from "@lezer/highlight";

export interface SyntaxRoleRule {
  role: string;
  tags: readonly Tag[];
  colorVar: string;
  tokClass: string;
  fontStyle?: string;
}

export const SYNTAX_ROLE_RULES: readonly SyntaxRoleRule[] = [
  {
    role: "keyword",
    tags: [
      tags.keyword,
      tags.controlKeyword,
      tags.operatorKeyword,
      tags.definitionKeyword,
      tags.moduleKeyword,
      tags.modifier,
    ],
    colorVar: "var(--syn-keyword)",
    tokClass: "tok-keyword",
  },
  {
    role: "string",
    tags: [
      tags.string,
      tags.special(tags.string),
      tags.regexp,
      tags.attributeValue,
      tags.quote,
    ],
    colorVar: "var(--syn-string)",
    tokClass: "tok-string",
  },
  {
    role: "comment",
    tags: [tags.comment, tags.lineComment, tags.blockComment, tags.docComment],
    colorVar: "var(--syn-comment)",
    tokClass: "tok-comment",
    fontStyle: "italic",
  },
  {
    role: "number",
    tags: [tags.number, tags.integer, tags.float],
    colorVar: "var(--syn-number)",
    tokClass: "tok-number",
  },
  {
    role: "literal",
    tags: [tags.bool, tags.null, tags.atom, tags.self],
    colorVar: "var(--syn-literal)",
    tokClass: "tok-literal",
  },
  {
    role: "type",
    tags: [
      tags.typeName,
      tags.className,
      tags.namespace,
      tags.macroName,
      tags.tagName,
    ],
    colorVar: "var(--syn-type)",
    tokClass: "tok-type",
  },
  {
    role: "function",
    tags: [
      tags.function(tags.variableName),
      tags.function(tags.propertyName),
      tags.definition(tags.function(tags.variableName)),
      tags.labelName,
    ],
    colorVar: "var(--syn-function)",
    tokClass: "tok-function",
  },
  {
    role: "property",
    tags: [
      tags.propertyName,
      tags.attributeName,
      tags.definition(tags.variableName),
    ],
    colorVar: "var(--syn-property)",
    tokClass: "tok-property",
  },
  {
    role: "operator",
    tags: [
      tags.operator,
      tags.compareOperator,
      tags.logicOperator,
      tags.arithmeticOperator,
      tags.updateOperator,
    ],
    colorVar: "var(--syn-operator)",
    tokClass: "tok-operator",
  },
  {
    role: "punctuation",
    tags: [
      tags.punctuation,
      tags.separator,
      tags.bracket,
      tags.paren,
      tags.squareBracket,
      tags.brace,
      tags.angleBracket,
    ],
    colorVar: "var(--syn-punctuation)",
    tokClass: "tok-punctuation",
  },
];

export const polytokenHighlightStyle = HighlightStyle.define([
  ...SYNTAX_ROLE_RULES.map((rule) => ({
    tag: [...rule.tags],
    color: rule.colorVar,
    ...(rule.fontStyle ? { fontStyle: rule.fontStyle } : {}),
  })),
  {
    tag: [tags.heading, tags.heading1, tags.heading2, tags.heading3],
    color: "var(--accent)",
    fontWeight: "600",
  },
  { tag: tags.emphasis, fontStyle: "italic" },
  { tag: tags.strong, fontWeight: "600" },
  { tag: [tags.link, tags.url], color: "var(--link)", textDecoration: "underline" },
  { tag: tags.monospace, color: "var(--code-inline)" },
  { tag: tags.inserted, color: "var(--diff-add)" },
  { tag: tags.deleted, color: "var(--diff-del)" },
  { tag: [tags.meta, tags.processingInstruction], color: "var(--mut)" },
  { tag: tags.invalid, color: "var(--error)" },
]);

export const sharedTagHighlighter = tagHighlighter([
  ...SYNTAX_ROLE_RULES.map((rule) => ({
    tag: [...rule.tags],
    class: rule.tokClass,
  })),
  {
    tag: [tags.heading, tags.heading1, tags.heading2, tags.heading3],
    class: "tok-keyword",
  },
  {
    tag: [tags.link, tags.url, tags.inserted],
    class: "tok-string",
  },
  {
    tag: [tags.deleted],
    class: "tok-literal",
  },
  {
    tag: [tags.meta, tags.processingInstruction],
    class: "tok-comment",
  },
]);
