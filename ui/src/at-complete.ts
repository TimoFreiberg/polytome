import type { SessionCatalogState } from "./bridge-contract";

export type AtCategory = "skill" | "subagent" | "model" | "group" | "file";

export interface AtSuggestion {
  id: string;
  value: string;
  label: string;
  pathDir?: string;
  pathBase?: string;
  description?: string;
  badge: AtCategory;
  score: number;
}

export type ParsedAtToken =
  | {
      mode: "typed";
      category: Exclude<AtCategory, "file">;
      prefix: string;
      query: string;
    }
  | {
      mode: "file_only";
      query: string;
    }
  | {
      mode: "mixed";
      query: string;
    };

const TYPED_PREFIXES: Array<{
  re: RegExp;
  category: Exclude<AtCategory, "file">;
}> = [
  { re: /^(skill|s):(.*)$/i, category: "skill" },
  { re: /^(subagent|a):(.*)$/i, category: "subagent" },
  { re: /^(modelgroup|mg):(.*)$/i, category: "group" },
  { re: /^(model|m):(.*)$/i, category: "model" },
];

const FILE_ONLY_PREFIX_RE = /^(?:\.\.?\/|~\/|\/)/;

function isBoundaryChar(ch: string): boolean {
  return (
    ch === "/" ||
    ch === "-" ||
    ch === "_" ||
    ch === ":" ||
    ch === "." ||
    ch === " "
  );
}

export function parseAtToken(word: string): ParsedAtToken | null {
  if (!word.startsWith("@")) return null;
  const afterAt = word.slice(1);
  for (const spec of TYPED_PREFIXES) {
    const match = spec.re.exec(afterAt);
    if (match) {
      return {
        mode: "typed",
        category: spec.category,
        prefix: "@" + match[1].toLowerCase() + ":",
        query: match[2],
      };
    }
  }
  if (!afterAt || FILE_ONLY_PREFIX_RE.test(afterAt)) {
    return { mode: "file_only", query: afterAt };
  }
  return { mode: "mixed", query: afterAt };
}

export function fuzzyScore(query: string, target: string): number | null {
  const q = query.toLowerCase();
  const t = target.toLowerCase();
  if (!q) return 100;
  if (!t) return null;
  if (t === q) return 1000;
  if (t.startsWith(q)) {
    return 900 - Math.min(80, t.length - q.length);
  }
  const subIdx = t.indexOf(q);
  if (subIdx !== -1) {
    const base = subIdx === 0 || isBoundaryChar(t[subIdx - 1]) ? 800 : 700;
    return (
      base -
      Math.min(80, subIdx) -
      Math.min(20, (t.length - q.length) * 0.2)
    );
  }

  let qi = 0;
  let prevTi = -2;
  let bonus = 0;
  for (let ti = 0; ti < t.length && qi < q.length; ti += 1) {
    if (t[ti] !== q[qi]) continue;
    if (ti === prevTi + 1) {
      bonus += 14;
    } else if (ti === 0 || isBoundaryChar(t[ti - 1])) {
      bonus += 10;
    } else {
      bonus += 4;
    }
    if (prevTi >= 0 && ti > prevTi + 1) {
      bonus -= Math.min(6, ti - prevTi - 1);
    }
    prevTi = ti;
    qi += 1;
  }
  if (qi < q.length) return null;
  return Math.max(1, 500 + bonus - Math.min(100, t.length * 0.5));
}

function scoreModel(
  query: string,
  model: SessionCatalogState["models"][number],
): number | null {
  const locatorScore = fuzzyScore(query, model.locator);
  if (!query) return locatorScore;
  const slashIdx = model.locator.indexOf("/");
  const shortScore =
    slashIdx >= 0 ? fuzzyScore(query, model.locator.slice(slashIdx + 1)) : null;
  const best =
    locatorScore !== null && shortScore !== null
      ? Math.max(locatorScore, shortScore)
      : (locatorScore ?? shortScore);
  if (best !== null) return best;
  const familyScore = model.family ? fuzzyScore(query, model.family) : null;
  const providerScore = model.provider
    ? fuzzyScore(query, model.provider)
    : null;
  if (familyScore === null && providerScore === null) return null;
  return Math.max(familyScore ?? 0, providerScore ?? 0) * 0.6;
}

export function matchCatalogSuggestions(
  catalog: SessionCatalogState | undefined,
  parsed: ParsedAtToken,
  limit = 12,
): AtSuggestion[] {
  if (!catalog || parsed.mode === "file_only") return [];
  const results: AtSuggestion[] = [];
  const include = (cat: Exclude<AtCategory, "file">) =>
    parsed.mode === "mixed" || parsed.category === cat;
  const prefixFor = (
    cat: Exclude<AtCategory, "file">,
    canonicalPrefix: string,
  ) => (parsed.mode === "typed" ? parsed.prefix : canonicalPrefix);

  if (include("skill")) {
    const prefix = prefixFor("skill", "@skill:");
    for (const s of catalog.skills ?? []) {
      const score = fuzzyScore(parsed.query, s.name);
      if (score === null) continue;
      const value = prefix + s.name;
      results.push({
        id: `skill:${s.name}`,
        value,
        label: value,
        description: s.description || undefined,
        badge: "skill",
        score,
      });
    }
  }

  if (include("subagent")) {
    const prefix = prefixFor("subagent", "@subagent:");
    for (const a of catalog.subagents ?? []) {
      const score = fuzzyScore(parsed.query, a.name);
      if (score === null) continue;
      const value = prefix + a.name;
      results.push({
        id: `subagent:${a.name}`,
        value,
        label: value,
        description: a.description || undefined,
        badge: "subagent",
        score,
      });
    }
  }

  if (include("model")) {
    const prefix = prefixFor("model", "@model:");
    for (const m of catalog.models ?? []) {
      const score = scoreModel(parsed.query, m);
      if (score === null) continue;
      const value = prefix + m.locator;
      const desc =
        m.provider && !m.locator.startsWith(m.provider + "/")
          ? m.provider
          : undefined;
      results.push({
        id: `model:${m.locator}`,
        value,
        label: value,
        description: desc,
        badge: "model",
        score,
      });
    }
  }

  if (include("group")) {
    const prefix = prefixFor("group", "@modelgroup:");
    for (const g of catalog.model_groups ?? []) {
      const score = fuzzyScore(parsed.query, g.name);
      if (score === null) continue;
      const value = prefix + g.name;
      results.push({
        id: `group:${g.name}`,
        value,
        label: value,
        description: g.members?.length ? g.members.join(", ") : undefined,
        badge: "group",
        score,
      });
    }
  }

  results.sort(
    (a, b) =>
      b.score - a.score ||
      a.label.localeCompare(b.label) ||
      a.id.localeCompare(b.id),
  );
  return results.slice(0, limit);
}

export function formatFileSuggestion(
  path: string,
  query: string,
): AtSuggestion {
  const full = "@" + path;
  const slashIdx = full.lastIndexOf("/");
  const pathScore = fuzzyScore(query, path) ?? 0;
  const baseScore =
    slashIdx > 0 ? (fuzzyScore(query, full.slice(slashIdx + 1)) ?? 0) : 0;
  const score = Math.max(pathScore, baseScore, 50);
  return {
    id: `file:${path}`,
    value: full,
    label: full,
    pathDir: slashIdx > 0 ? full.slice(0, slashIdx + 1) : "",
    pathBase: slashIdx > 0 ? full.slice(slashIdx + 1) : full,
    badge: "file",
    score,
  };
}

export function mergeMixedSuggestions(
  fileEntries: Array<{ path: string }>,
  catalogItems: AtSuggestion[],
  query: string,
  limit = 12,
): AtSuggestion[] {
  const byId = new Map<string, AtSuggestion>();
  for (const item of [
    ...fileEntries.map((e) => formatFileSuggestion(e.path, query)),
    ...catalogItems,
  ]) {
    const existing = byId.get(item.id);
    if (!existing || item.score > existing.score) {
      byId.set(item.id, item);
    }
  }
  const combined = Array.from(byId.values());
  combined.sort(
    (a, b) =>
      b.score - a.score ||
      a.label.localeCompare(b.label) ||
      a.id.localeCompare(b.id),
  );
  return combined.slice(0, limit);
}

const SAFE_ENV_SUFFIXES = new Set([
  "example",
  "sample",
  "template",
  "dist",
  "defaults",
]);

const EXACT_SECRET_NAMES = new Set([
  ".env",
  ".envrc",
  ".npmrc",
  ".netrc",
  ".pypirc",
  ".pgpass",
  ".my.cnf",
  ".htpasswd",
  ".dockercfg",
  ".secrets",
  "id_rsa",
  "id_ed25519",
  "id_ecdsa",
  "id_dsa",
  "credentials.json",
  "credentials.yml",
  "credentials.yaml",
  "service-account.json",
  "service_account.json",
  "secrets.json",
  "secrets.yml",
  "secrets.yaml",
  "secrets.toml",
  "secrets.env",
  "master.key",
  "auth.json",
  "token.json",
]);

const SECRET_EXTENSIONS = [".pem", ".key", ".p12", ".pfx", ".jks", ".keystore"];

export function isLikelySecretFilePath(rawPath: string): boolean {
  const cleaned = rawPath.replace(/^@/, "").replace(/\\/g, "/").trim();
  if (!cleaned || cleaned.endsWith("/")) return false;
  const slashIdx = cleaned.lastIndexOf("/");
  const base = (slashIdx >= 0 ? cleaned.slice(slashIdx + 1) : cleaned).toLowerCase();
  if (!base) return false;
  if (EXACT_SECRET_NAMES.has(base)) return true;
  if (base.startsWith(".env.")) {
    const suffix = base.slice(".env.".length);
    return !SAFE_ENV_SUFFIXES.has(suffix);
  }
  if (SECRET_EXTENSIONS.some((ext) => base.endsWith(ext))) {
    return true;
  }
  return false;
}

export function hasReferenceToken(text: string, token: string): boolean {
  if (!text || !token) return false;
  const escaped = token.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(?:^|\\s)${escaped}(?=$|\\s)`).test(text);
}

export interface HighlightSpan {
  text: string;
  match: boolean;
}

export function fuzzyMatchSpans(
  query: string,
  target: string,
): HighlightSpan[] {
  if (!target) return [];
  const q = query.toLowerCase();
  if (!q) return [{ text: target, match: false }];
  const t = target.toLowerCase();

  const subIdx = t.indexOf(q);
  if (subIdx !== -1) {
    const out: HighlightSpan[] = [];
    if (subIdx > 0) out.push({ text: target.slice(0, subIdx), match: false });
    out.push({ text: target.slice(subIdx, subIdx + q.length), match: true });
    if (subIdx + q.length < target.length) {
      out.push({ text: target.slice(subIdx + q.length), match: false });
    }
    return out;
  }

  const matched: number[] = [];
  let qi = 0;
  for (let ti = 0; ti < t.length && qi < q.length; ti += 1) {
    if (t[ti] === q[qi]) {
      matched.push(ti);
      qi += 1;
    }
  }
  if (qi < q.length) {
    return [{ text: target, match: false }];
  }

  const out: HighlightSpan[] = [];
  let cursor = 0;
  let mIdx = 0;
  while (mIdx < matched.length) {
    const start = matched[mIdx];
    if (start > cursor) {
      out.push({ text: target.slice(cursor, start), match: false });
    }
    let end = start + 1;
    while (mIdx + 1 < matched.length && matched[mIdx + 1] === end) {
      mIdx += 1;
      end += 1;
    }
    out.push({ text: target.slice(start, end), match: true });
    cursor = end;
    mIdx += 1;
  }
  if (cursor < target.length) {
    out.push({ text: target.slice(cursor), match: false });
  }
  return out;
}

export function sliceHighlightSpans(
  spans: HighlightSpan[],
  splitAt: number,
): [HighlightSpan[], HighlightSpan[]] {
  const before: HighlightSpan[] = [];
  const after: HighlightSpan[] = [];
  let pos = 0;
  for (const span of spans) {
    const end = pos + span.text.length;
    if (end <= splitAt) {
      before.push(span);
    } else if (pos >= splitAt) {
      after.push(span);
    } else {
      const cut = splitAt - pos;
      before.push({ text: span.text.slice(0, cut), match: span.match });
      after.push({ text: span.text.slice(cut), match: span.match });
    }
    pos = end;
  }
  return [before, after];
}

export function substringMatchSpans(
  query: string,
  target: string,
): HighlightSpan[] {
  if (!target) return [];
  const q = query.trim().toLowerCase();
  if (!q) return [{ text: target, match: false }];
  const t = target.toLowerCase();
  const out: HighlightSpan[] = [];
  let cursor = 0;
  while (cursor < target.length) {
    const idx = t.indexOf(q, cursor);
    if (idx === -1) {
      out.push({ text: target.slice(cursor), match: false });
      break;
    }
    if (idx > cursor) {
      out.push({ text: target.slice(cursor, idx), match: false });
    }
    out.push({ text: target.slice(idx, idx + q.length), match: true });
    cursor = idx + q.length;
  }
  return out;
}
