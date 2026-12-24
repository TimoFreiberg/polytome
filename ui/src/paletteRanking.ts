interface SearchField {
  readonly text: string;
  readonly weight?: number;
}

const WORD_BOUNDARY = /[\s/._:-]/;

export function scoreTokenInLowerString(
  token: string,
  target: string,
  allowFuzzy: boolean,
): number | null {
  if (!target) return null;
  if (target === token) return 1000;
  if (target.startsWith(token)) {
    return 820 - Math.min(80, target.length - token.length);
  }

  const subIdx = target.indexOf(token);
  if (subIdx >= 0) {
    const atBoundary = subIdx === 0 || WORD_BOUNDARY.test(target[subIdx - 1]!);
    return (atBoundary ? 680 : 520) - Math.min(120, subIdx * 2);
  }

  if (!allowFuzzy) return null;

  // Ordered subsequence match with bonuses for consecutive chars and word starts.
  let pos = 0;
  let score = 200;
  let prevIdx = -2;
  for (let i = 0; i < token.length; i += 1) {
    const ch = token[i]!;
    const idx = target.indexOf(ch, pos);
    if (idx < 0) return null;
    if (idx === prevIdx + 1) {
      score += 28;
    } else if (idx === 0 || WORD_BOUNDARY.test(target[idx - 1]!)) {
      score += 22;
    } else {
      score -= Math.min(12, idx - pos);
    }
    if (i === 0) score -= Math.min(40, idx);
    prevIdx = idx;
    pos = idx + 1;
  }
  return Math.max(10, score);
}

// All sections use the same scale for complete title and filename hits.
// Each token earns up to 1000 points for matching and 1000 for being
// in the title. A contiguous phrase beats separate token hits.
export function scoreTitlePhrase(
  query: string,
  title: string,
  tokenCount: number,
) {
  const phrase = scoreTokenInLowerString(query, title, false);
  return phrase === null ? null : (2000 + phrase) * tokenCount;
}

/**
 * Fast fuzzy scorer for palette items.
 * Returns null when any whitespace-separated token fails to match,
 * or a positive rank where exact/prefix matches outscore fuzzy subsequences.
 */
export function fuzzyScore(
  query: string,
  fields: readonly SearchField[],
  allowFuzzy = true,
): number | null {
  const trimmed = query.trim().toLowerCase();
  if (!trimmed) return 0;

  // The first field is the displayed title. Prefer a complete phrase there
  // over separate token hits, and title hits over metadata alone.
  const title = fields[0]?.text.toLowerCase() ?? "";
  const tokens = trimmed.split(/\s+/);
  const phrase = scoreTitlePhrase(trimmed, title, tokens.length);
  if (phrase !== null) return phrase;

  let total = 0;
  for (const token of tokens) {
    let best = -1;
    for (const [index, field] of fields.entries()) {
      if (!field.text) continue;
      const target = field.text.toLowerCase();
      // Keep abbreviations useful for short names without matching letters
      // scattered across a sentence or a long list of keywords.
      const raw = scoreTokenInLowerString(
        token,
        target,
        allowFuzzy && target.length <= 40 && target.split(/\s+/).length <= 4,
      );
      if (raw !== null) {
        const weighted = Math.round(raw * (field.weight ?? 1));
        best = Math.max(best, weighted + (index === 0 ? 1000 : 0));
      }
    }
    if (best < 0) return null;
    total += best;
  }
  return total;
}
