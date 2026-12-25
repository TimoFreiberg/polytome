import type { ResolvedTranscriptPath } from "./bridge-contract";
import type { Live } from "./live";

export type MarkdownFsTarget = {
  session_key?: string;
  host_id?: string;
  project_root?: string;
};

export function isAbsolutePath(path: string): boolean {
  return path.startsWith("/");
}

export function dirOf(relPath: string): string {
  const idx = relPath.lastIndexOf("/");
  if (idx < 0) return "";
  if (idx === 0) return "/";
  return relPath.slice(0, idx);
}

export function normalizeRepoPath(
  baseDir: string,
  target: string,
): string | null {
  const parts: string[] = [];
  if (!target.startsWith("/") && baseDir) {
    for (const seg of baseDir.split("/")) if (seg) parts.push(seg);
  }
  const clean = target.startsWith("/") ? target.slice(1) : target;
  for (const seg of clean.split("/")) {
    if (!seg || seg === ".") continue;
    if (seg === "..") {
      if (parts.length === 0) return null;
      parts.pop();
    } else parts.push(seg);
  }
  return parts.length > 0 ? parts.join("/") : null;
}

export function normalizeAbsolutePath(
  baseDir: string,
  target: string,
): string | null {
  const parts: string[] = [];
  if (!target.startsWith("/")) {
    if (!baseDir.startsWith("/")) return null;
    for (const seg of baseDir.split("/")) if (seg) parts.push(seg);
  }
  const clean = target.startsWith("/") ? target.slice(1) : target;
  for (const seg of clean.split("/")) {
    if (!seg || seg === ".") continue;
    if (seg === "..") {
      if (parts.length === 0) return null;
      parts.pop();
    } else {
      parts.push(seg);
    }
  }
  return parts.length > 0 ? `/${parts.join("/")}` : null;
}

export type ParsedLinkTarget = {
  rawPath: string;
  line?: number;
  explicitRelative: boolean;
  explicitRoot: boolean;
};

export function parseRelativeLinkHref(href: string): ParsedLinkTarget | null {
  const trimmed = href.trim();
  if (!trimmed || trimmed.startsWith("#") || trimmed.startsWith("//")) {
    return null;
  }
  if (
    /^[a-z][a-z0-9+.-]*:/i.test(trimmed) &&
    !/^[^/\\:]+:\d+(?::\d+)?(?:#.*)?$/.test(trimmed)
  ) {
    return null;
  }
  let pathPart = trimmed;
  let line: number | undefined;
  const hashIdx = pathPart.indexOf("#");
  if (hashIdx >= 0) {
    const lineMatch = pathPart.slice(hashIdx + 1).match(/^L(\d+)(?:-L?\d+)?$/i);
    pathPart = pathPart.slice(0, hashIdx);
    if (lineMatch) {
      const n = Number(lineMatch[1]);
      if (Number.isFinite(n) && n >= 1) line = n;
    }
  }
  const queryIdx = pathPart.indexOf("?");
  if (queryIdx >= 0) pathPart = pathPart.slice(0, queryIdx);
  const colonMatch = pathPart.match(/^(.*?):([1-9]\d*)(?::([1-9]\d*))?$/);
  if (colonMatch) {
    pathPart = colonMatch[1];
    if (line === undefined) {
      const n = Number(colonMatch[2]);
      if (Number.isFinite(n) && n >= 1) line = n;
    }
  }
  try {
    pathPart = decodeURIComponent(pathPart);
  } catch {
    /* keep raw */
  }
  if (!pathPart) return null;
  return {
    rawPath: pathPart,
    line,
    explicitRelative: pathPart.startsWith("./") || pathPart.startsWith("../"),
    explicitRoot: pathPart.startsWith("/"),
  };
}

export type MarkdownTargetResolution = {
  primary: string;
  fallback: string | null;
  primaryIsAbsolute: boolean;
  fallbackIsAbsolute: boolean;
  line?: number;
};

export function resolveMarkdownTarget(
  docPath: string,
  parsed: ParsedLinkTarget,
): MarkdownTargetResolution | null {
  const baseDir = dirOf(docPath);
  if (isAbsolutePath(docPath)) {
    const abs = normalizeAbsolutePath(baseDir, parsed.rawPath);
    if (!abs) return null;
    return {
      primary: abs,
      fallback: null,
      primaryIsAbsolute: true,
      fallbackIsAbsolute: false,
      line: parsed.line,
    };
  }

  if (parsed.explicitRoot) {
    const repoRel = normalizeRepoPath("", parsed.rawPath);
    const abs = normalizeAbsolutePath("/", parsed.rawPath);
    if (!repoRel && !abs) return null;
    if (repoRel) {
      return {
        primary: repoRel,
        fallback: abs,
        primaryIsAbsolute: false,
        fallbackIsAbsolute: !!abs,
        line: parsed.line,
      };
    }
    return {
      primary: abs!,
      fallback: null,
      primaryIsAbsolute: true,
      fallbackIsAbsolute: false,
      line: parsed.line,
    };
  }

  const primary = normalizeRepoPath(baseDir, parsed.rawPath);
  const fallback =
    !parsed.explicitRelative && baseDir
      ? normalizeRepoPath("", parsed.rawPath)
      : null;
  if (!primary && !fallback) return null;
  const chosenPrimary = primary ?? fallback!;
  const chosenFallback =
    primary && fallback && fallback !== primary ? fallback : null;
  return {
    primary: chosenPrimary,
    fallback: chosenFallback,
    primaryIsAbsolute: false,
    fallbackIsAbsolute: false,
    line: parsed.line,
  };
}

export async function resolveAndOpenMarkdownLink(opts: {
  docPath: string;
  rawHref: string;
  client: Pick<Live, "call">;
  target: MarkdownFsTarget;
  openFile: (
    relPath: string,
    opts?: {
      line?: number;
      pin?: boolean;
      resolution?: ResolvedTranscriptPath | null;
    },
  ) => void;
  onNotFound?: (targetPath: string) => void;
}): Promise<boolean> {
  const parsed = parseRelativeLinkHref(opts.rawHref);
  if (!parsed) return false;
  const resolved = resolveMarkdownTarget(opts.docPath, parsed);
  if (!resolved) {
    opts.onNotFound?.(parsed.rawPath);
    return false;
  }

  const tryOpenAbsolute = async (absPath: string): Promise<boolean> => {
    try {
      const res = await opts.client.call({
        type: "resolve_transcript_paths",
        ...opts.target,
        candidates: [absPath],
      });
      const match = res.matches[0];
      if (match?.best) {
        opts.openFile(match.best.rel_path, {
          line: match.best.line ?? resolved.line,
          resolution: match,
        });
        return true;
      }
    } catch {
      // Never fall back to project_root for external absolute targets.
    }
    return false;
  };

  if (resolved.primaryIsAbsolute) {
    if (await tryOpenAbsolute(resolved.primary)) return true;
    opts.onNotFound?.(resolved.primary);
    return false;
  }

  if (resolved.fallbackIsAbsolute && resolved.fallback) {
    try {
      const list = await opts.client.call({
        type: "fs_list",
        ...opts.target,
        rel_path: dirOf(resolved.primary),
      });
      if (list.entries.some((entry) => entry.rel_path === resolved.primary)) {
        opts.openFile(resolved.primary, { line: resolved.line });
        return true;
      }
    } catch {
      // Try absolute filesystem path next.
    }
    if (await tryOpenAbsolute(resolved.fallback)) return true;
    opts.onNotFound?.(resolved.fallback);
    return false;
  }

  if (!resolved.fallback || resolved.primary === resolved.fallback) {
    opts.openFile(resolved.primary, { line: resolved.line });
    return true;
  }
  try {
    const list = await opts.client.call({
      type: "fs_list",
      ...opts.target,
      rel_path: dirOf(resolved.primary),
    });
    if (list.entries.some((entry) => entry.rel_path === resolved.primary)) {
      opts.openFile(resolved.primary, { line: resolved.line });
      return true;
    }
  } catch {
    // Fall back to repo root.
  }
  opts.openFile(resolved.fallback, { line: resolved.line });
  return true;
}
