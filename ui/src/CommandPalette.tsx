import { Modal } from "./Modal";
import { fuzzyScore, scoreTokenInLowerString, scoreTitlePhrase } from "./paletteRanking";
import {
  batch,
  createEffect,
  createMemo,
  createSignal,
  For,
  onCleanup,
  onMount,
  Show,
  untrack,
} from "solid-js";
import {
  Command,
  File,
  FileCode2,
  FileImage,
  FileJson,
  FileText,
  History,
  LoaderCircle,
  MessageSquare,
  Search,
  TextSearch,
  X,
} from "lucide-solid";
import type { HistoricalSessionEntry } from "./bridge-contract";
import type {
  ConversationSearchHit,
  FsCatalogEntry,
  FsCatalogResponse,
  SearchConversationsResponse,
} from "./responses";
import { isUnsupportedRemoteError } from "./ImageViewer";
import { formatError } from "./formatError";
import {
  executeCommand,
  isImeEvent,
  listCommands,
  pretty,
  type CommandContext,
} from "./keys";
import {
  formatExactTime,
  formatRelativeTime,
  isSessionWorking,
  parseTimestampMs,
  type Session,
} from "./model";

const graphemeSegmenter =
  typeof Intl !== "undefined" && typeof Intl.Segmenter === "function"
    ? new Intl.Segmenter(undefined, { granularity: "grapheme" })
    : null;

function deleteLastGrapheme(text: string): string {
  if (!text) return "";
  if (graphemeSegmenter) {
    let lastIndex = 0;
    for (const { index } of graphemeSegmenter.segment(text)) {
      lastIndex = index;
    }
    return text.slice(0, lastIndex);
  }
  return Array.from(text).slice(0, -1).join("");
}

export type PaletteSectionId = "sessions" | "actions" | "files" | "text";
export type PaletteTabId = "all" | PaletteSectionId;

export interface PaletteBadge {
  readonly label: string;
  readonly tone?: "neutral" | "gold" | "warn" | "err" | "active";
}

export interface PaletteExtraAction {
  readonly id: string;
  readonly title: string;
  readonly category: string;
  readonly keywords?: string;
  readonly shortcut?: string;
  readonly onSelect: () => void;
}

export interface PaletteItem {
  readonly id: string;
  readonly section: PaletteSectionId;
  readonly title: string;
  readonly subtitle?: string;
  readonly subtitleSuffix?: string;
  readonly badges?: readonly PaletteBadge[];
  readonly timestamp?: string;
  readonly timestampTitle?: string;
  readonly shortcut?: string;
  readonly score: number;
  readonly commandId?: string;
  readonly sessionId?: string;
  readonly filePath?: string;
  readonly workspace?: string;
  readonly turnIndex?: number;
  readonly highlightRanges?: readonly [number, number][];
  readonly onSelect: () => void;
  readonly onPinSelect?: () => void;
}

export interface PaletteSection {
  readonly id: PaletteSectionId;
  readonly title: string;
  readonly items: readonly PaletteItem[];
}

export interface IndexedCatalogFile {
  readonly relPath: string;
  readonly basename: string;
  readonly basenameLower: string;
  readonly dirPath: string;
  readonly pathLower: string;
  readonly workspace: string | null;
  readonly duplicateBasename: boolean;
}

export interface RankedCatalogFile {
  readonly file: IndexedCatalogFile;
  readonly score: number;
  readonly recentRank: number;
}

export interface CommandPaletteProps {
  readonly sessions: readonly Session[];
  readonly currentSessionId?: string;
  readonly hasSession: boolean;
  readonly initialQuery?: string;
  readonly initialTab?: PaletteTabId;
  readonly extraActions?: readonly PaletteExtraAction[];
  readonly fetchHistory?: (query: string) => Promise<HistoricalSessionEntry[]>;
  readonly catalogCacheKey?: string;
  readonly fetchFiles?: () => Promise<FsCatalogResponse>;
  readonly recentFiles?: readonly string[];
  readonly searchConversations?: (
    query: string,
    limit?: number,
    requestStream?: string,
  ) => Promise<SearchConversationsResponse>;
  readonly onSelectSession: (sessionId: string) => void;
  readonly onResumeHistory?: (entry: HistoricalSessionEntry) => void;
  readonly onOpenFile?: (relPath: string, opts?: { pin?: boolean }) => void;
  readonly onSelectSearchHit?: (hit: ConversationSearchHit) => void;
  readonly mount?: HTMLElement;
  readonly restoreFocus?: () => HTMLElement | null | undefined;
  readonly onClose: () => void;
}

export { fuzzyScore } from "./paletteRanking";

const MAX_CATALOG_CACHE_PROJECTS = 12;
const MAX_EMPTY_FILE_RESULTS = 12;
const MAX_SEARCH_FILE_RESULTS = 32;
const MAX_EMPTY_ACTION_RESULTS = 8;
const MAX_DISPLAY_WARNINGS = 50;
const WARNING_OVERFLOW_RE = /^…and (\d+) more$/;

function parseWarningOverflowCount(warning: string): number | null {
  const match = WARNING_OVERFLOW_RE.exec(warning);
  return match ? Number(match[1]) : null;
}
const EMPTY_ACTION_PRIORITY: readonly string[] = [
  "newSession",
  "projectPicker",
  "toggleTerminal",
  "toggleSidebar",
  "openFiles",
  "openReview",
  "restoreArchived",
  "openAppearance",
];
const EMPTY_ACTION_PRIORITY_INDEX = new Map(
  EMPTY_ACTION_PRIORITY.map((id, i) => [id, i]),
);
const catalogCache = new Map<string, readonly IndexedCatalogFile[]>();

function extractWorkspaceName(relPath: string): string | null {
  if (!relPath.startsWith(".workspaces/")) return null;
  const rest = relPath.slice(".workspaces/".length);
  const slash = rest.indexOf("/");
  if (slash <= 0) return null;
  return rest.slice(0, slash);
}

/**
 * Pre-computes lowercase basenames/paths and duplicate basename flags once per catalog load
 * so subsequent keystrokes rank large catalogs in well under 100ms.
 */
export function indexCatalogFiles(
  entries: readonly FsCatalogEntry[],
): readonly IndexedCatalogFile[] {
  const counts = new Map<string, number>();
  const raw = entries.map((entry) => {
    const relPath = entry.rel_path.replace(/^\/+/, "");
    const lastSlash = relPath.lastIndexOf("/");
    const basename = lastSlash >= 0 ? relPath.slice(lastSlash + 1) : relPath;
    const basenameLower = basename.toLowerCase();
    counts.set(basenameLower, (counts.get(basenameLower) ?? 0) + 1);
    return {
      relPath,
      basename,
      basenameLower,
      dirPath: lastSlash >= 0 ? relPath.slice(0, lastSlash) : "",
      pathLower: relPath.toLowerCase(),
      workspace: entry.workspace || extractWorkspaceName(relPath),
    };
  });
  return raw.map((item) => ({
    ...item,
    duplicateBasename: (counts.get(item.basenameLower) ?? 0) > 1,
  }));
}

/**
 * Ranks pre-indexed catalog files against a query with recently opened files prioritized
 * when the query is empty or scores tie.
 */
export function rankCatalogFiles(
  indexed: readonly IndexedCatalogFile[],
  query: string,
  recentPaths: readonly string[] = [],
  limit?: number,
  allowFuzzy = true,
): readonly RankedCatalogFile[] {
  if (indexed.length === 0) return [];
  const trimmed = query.trim().toLowerCase();
  const maxResults =
    limit ?? (trimmed ? MAX_SEARCH_FILE_RESULTS : MAX_EMPTY_FILE_RESULTS);
  if (maxResults <= 0) return [];

  const recentRankByPath = new Map<string, number>();
  for (let i = 0; i < recentPaths.length; i += 1) {
    const clean = recentPaths[i]!.replace(/^\/+/, "");
    if (clean && !recentRankByPath.has(clean)) {
      recentRankByPath.set(clean, i);
    }
  }

  if (!trimmed) {
    const out: RankedCatalogFile[] = [];
    const seen = new Set<string>();
    if (recentRankByPath.size > 0) {
      const byPath = new Map<string, IndexedCatalogFile>();
      for (const file of indexed) byPath.set(file.relPath, file);
      for (const [relPath, rank] of recentRankByPath) {
        const hit = byPath.get(relPath);
        if (!hit) continue;
        seen.add(relPath);
        out.push({ file: hit, score: 0, recentRank: rank });
        if (out.length >= maxResults) return out;
      }
    }
    for (const file of indexed) {
      if (file.workspace || seen.has(file.relPath)) continue;
      seen.add(file.relPath);
      out.push({ file, score: 0, recentRank: Infinity });
      if (out.length >= maxResults) return out;
    }
    for (const file of indexed) {
      if (!file.workspace || seen.has(file.relPath)) continue;
      out.push({ file, score: 0, recentRank: Infinity });
      if (out.length >= maxResults) return out;
    }
    return out;
  }

  const tokens = trimmed.split(/\s+/).filter(Boolean);
  const matches: RankedCatalogFile[] = [];
  for (let i = 0; i < indexed.length; i += 1) {
    const file = indexed[i]!;
    let total = 0;
    let ok = true;
    for (let t = 0; t < tokens.length; t += 1) {
      const tok = tokens[t]!;
      const baseRaw = scoreTokenInLowerString(tok, file.basenameLower, allowFuzzy);
      const pathRaw = scoreTokenInLowerString(tok, file.pathLower, allowFuzzy);
      const best =
        baseRaw !== null && pathRaw !== null
          ? Math.max(baseRaw, Math.round(pathRaw * 0.85))
          : baseRaw !== null
            ? baseRaw
            : pathRaw !== null
              ? Math.round(pathRaw * 0.85)
              : -1;
      if (best < 0) {
        ok = false;
        break;
      }
      total += best;
    }
    if (!ok) continue;
    matches.push({
      file,
      score: scoreTitlePhrase(trimmed, file.basenameLower, tokens.length) ?? total,
      recentRank: recentRankByPath.get(file.relPath) ?? Infinity,
    });
  }

  matches.sort(
    (a, b) =>
      b.score - a.score ||
      a.recentRank - b.recentRank ||
      Number(!!a.file.workspace) - Number(!!b.file.workspace) ||
      a.file.relPath.length - b.file.relPath.length ||
      (a.file.relPath < b.file.relPath
        ? -1
        : a.file.relPath > b.file.relPath
          ? 1
          : 0),
  );
  return matches.length > maxResults ? matches.slice(0, maxResults) : matches;
}

function sessionBadges(
  session: Session,
  currentSessionId: string | undefined,
): PaletteBadge[] {
  const badges: PaletteBadge[] = [];
  if (session.id === currentSessionId) {
    badges.push({ label: "Current", tone: "active" });
  }
  if (session.disconnected) {
    badges.push({ label: "Disconnected", tone: "err" });
  } else if (session.error) {
    badges.push({ label: "Failed", tone: "err" });
  } else if (session.waiting) {
    badges.push({ label: "Waiting", tone: "gold" });
  } else if (isSessionWorking(session)) {
    badges.push({ label: "Running", tone: "neutral" });
  } else if (session.unread) {
    badges.push({ label: "Unread", tone: "gold" });
  } else if (session.isDraft) {
    badges.push({ label: "Draft", tone: "neutral" });
  }
  const hostId = session.hostId || (session.id.includes(":") ? session.id.split(":")[0] : "local");
  if (hostId !== "local" && session.host) {
    badges.push({ label: session.host, tone: "warn" });
  }
  return badges;
}

interface SnippetPart {
  readonly text: string;
  readonly match: boolean;
}

const IMAGE_FILE_EXT_RE = /\.(png|jpe?g|gif|webp|svg|ico|bmp|avif)$/i;
const JSON_FILE_EXT_RE = /\.(json|jsonc|ya?ml|toml|lock)$/i;
const CODE_FILE_EXT_RE =
  /\.(ts|tsx|js|jsx|mjs|cjs|rs|py|go|java|c|cc|cpp|h|hpp|css|scss|less|html|htm|sh|bash|zsh|sql|rb|swift|kt|vue|svelte|zig|lua)$/i;
const TEXT_FILE_EXT_RE = /\.(md|mdx|txt|rst|adoc|csv|log)$/i;

function computeFuzzyHighlightRanges(
  text: string,
  query: string,
): [number, number][] {
  const trimmed = query.trim().toLowerCase();
  if (!trimmed || !text) return [];
  const lower = text.toLowerCase();
  const tokens = trimmed.split(/\s+/).filter(Boolean);
  const raw: [number, number][] = [];

  for (const token of tokens) {
    const subIdx = lower.indexOf(token);
    if (subIdx >= 0) {
      raw.push([subIdx, subIdx + token.length]);
      continue;
    }
    let pos = 0;
    const chars: [number, number][] = [];
    let matched = true;
    for (let i = 0; i < token.length; i += 1) {
      const idx = lower.indexOf(token[i]!, pos);
      if (idx < 0) {
        matched = false;
        break;
      }
      chars.push([idx, idx + 1]);
      pos = idx + 1;
    }
    if (matched) {
      raw.push(...chars);
    }
  }

  if (raw.length === 0) return [];
  raw.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const merged: [number, number][] = [raw[0]!];
  for (let i = 1; i < raw.length; i += 1) {
    const [start, end] = raw[i]!;
    const prev = merged[merged.length - 1]!;
    if (start <= prev[1]) {
      prev[1] = Math.max(prev[1], end);
    } else {
      merged.push([start, end]);
    }
  }
  return merged;
}

function paletteItemIconKind(item: PaletteItem): string {
  if (item.section === "sessions") {
    return item.id.startsWith("history:") ? "history" : "session";
  }
  if (item.section === "actions") return "action";
  if (item.section === "text") return "text";
  const path = item.filePath ?? item.title;
  if (IMAGE_FILE_EXT_RE.test(path)) return "file-image";
  if (JSON_FILE_EXT_RE.test(path)) return "file-json";
  if (CODE_FILE_EXT_RE.test(path)) return "file-code";
  if (TEXT_FILE_EXT_RE.test(path)) return "file-text";
  return "file";
}

function PaletteItemIcon(p: { item: PaletteItem }) {
  const kind = () => paletteItemIconKind(p.item);
  return (
    <span
      class="palette-item-icon"
      data-palette-icon={kind()}
      aria-hidden="true"
    >
      {(() => {
        switch (kind()) {
          case "history":
            return <History />;
          case "session":
            return <MessageSquare />;
          case "action":
            return <Command />;
          case "text":
            return <TextSearch />;
          case "file-image":
            return <FileImage />;
          case "file-json":
            return <FileJson />;
          case "file-code":
            return <FileCode2 />;
          case "file-text":
            return <FileText />;
          default:
            return <File />;
        }
      })()}
    </span>
  );
}

function buildSnippetParts(
  snippet: string,
  ranges?: readonly [number, number][],
): SnippetPart[] {
  if (!ranges || ranges.length === 0) {
    return snippet.length > 0 ? [{ text: snippet, match: false }] : [];
  }
  const parts: SnippetPart[] = [];
  let cursor = 0;
  for (const [rawStart, rawEnd] of ranges) {
    const start = Math.max(cursor, Math.min(rawStart, snippet.length));
    const end = Math.max(start, Math.min(rawEnd, snippet.length));
    if (start > cursor) {
      parts.push({ text: snippet.slice(cursor, start), match: false });
    }
    if (end > start) {
      parts.push({ text: snippet.slice(start, end), match: true });
    }
    cursor = end;
  }
  if (cursor < snippet.length) {
    parts.push({ text: snippet.slice(cursor), match: false });
  }
  return parts;
}

export function CommandPalette(props: CommandPaletteProps) {
  const initialQuery = untrack(() => props.initialQuery?.trim() ?? "");
  const initialTab = untrack(() => props.initialTab ?? "all");
  const [query, setQuery] = createSignal(initialQuery);
  const [activeTab, setActiveTab] = createSignal<PaletteTabId>(initialTab);
  const [activeItemId, setActiveItemId] = createSignal<string | null>(null);
  const [historyRows, setHistoryRows] = createSignal<HistoricalSessionEntry[]>(
    [],
  );
  const [historyError, setHistoryError] = createSignal<string | null>(null);

  const initialCachedFiles = props.catalogCacheKey
    ? (catalogCache.get(props.catalogCacheKey) ?? [])
    : [];
  const [indexedFiles, setIndexedFiles] =
    createSignal<readonly IndexedCatalogFile[]>(initialCachedFiles);
  const [filesError, setFilesError] = createSignal<string | null>(null);
  const [textHits, setTextHits] = createSignal<readonly ConversationSearchHit[]>(
    [],
  );
  const [textSearching, setTextSearching] = createSignal(false);
  const [textWarnings, setTextWarnings] = createSignal<readonly string[]>([]);
  const [textError, setTextError] = createSignal<string | null>(null);
  const [warningsExpanded, setWarningsExpanded] = createSignal(false);

  let skipRestore = false;
  function closeAfterSelection() {
    skipRestore = true;
    props.onClose();
  }
  let dialogEl: HTMLDivElement | undefined;
  let inputEl: HTMLInputElement | undefined;
  let listEl: HTMLDivElement | undefined;
  let diagnosticsEl: HTMLDivElement | undefined;
  let warningWrapEl: HTMLDivElement | undefined;
  let warningsToggleEl: HTMLButtonElement | undefined;
  let warningsListEl: HTMLDivElement | undefined;
  let tabsEl: HTMLDivElement | undefined;
  let historySeq = 0;
  let filesSeq = 0;
  let textSeq = 0;
  const searchStreamId =
    typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
      ? `palette:${crypto.randomUUID()}`
      : `palette:${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
  let historyTimer: number | undefined;
  let textTimer: number | undefined;
  let scrollRaf: number | undefined;
  let warningRevealRaf: number | undefined;
  let lastPointerX: number | null = null;
  let lastPointerY: number | null = null;
  let keyboardNavigating = false;

  const fetchFilesCatalog = () => {
    const fetcher = props.fetchFiles;
    if (!fetcher) return;
    const seq = ++filesSeq;
    const cacheKey = props.catalogCacheKey;
    setFilesError(null);
    void fetcher()
      .then((res) => {
        if (seq !== filesSeq) return;
        const indexed = indexCatalogFiles(res?.entries ?? []);
        if (cacheKey) {
          if (catalogCache.has(cacheKey)) catalogCache.delete(cacheKey);
          catalogCache.set(cacheKey, indexed);
          if (catalogCache.size > MAX_CATALOG_CACHE_PROJECTS) {
            const oldest = catalogCache.keys().next().value;
            if (oldest !== undefined) catalogCache.delete(oldest);
          }
        }
        setIndexedFiles(indexed);
        setFilesError(null);
      })
      .catch((err: unknown) => {
        if (seq !== filesSeq) return;
        if (isUnsupportedRemoteError(err)) {
          setIndexedFiles([]);
          setFilesError(null);
          return;
        }
        setFilesError(formatError(err));
      });
  };

  const fetchHistoryFor = (q: string) => {
    const fetcher = props.fetchHistory;
    if (!fetcher) return;
    const seq = ++historySeq;
    setHistoryError(null);
    void fetcher(q)
      .then((rows) => {
        if (seq !== historySeq || query() !== q) return;
        setHistoryRows(rows);
        setHistoryError(null);
      })
      .catch((err: unknown) => {
        if (seq !== historySeq || query() !== q) return;
        setHistoryRows([]);
        setHistoryError(formatError(err));
      });
  };

  const fetchTextSearchFor = (q: string) => {
    const searcher = props.searchConversations;
    const trimmed = q.trim();
    if (!searcher || trimmed.length < 2) {
      textSeq += 1;
      batch(() => {
        setTextSearching(false);
        if (textHits().length > 0) setTextHits([]);
        if (textWarnings().length > 0) setTextWarnings([]);
        if (textError() !== null) setTextError(null);
      });
      return;
    }
    const seq = ++textSeq;
    setTextSearching(true);
    if (textError() !== null) setTextError(null);
    void searcher(trimmed, 20, searchStreamId)
      .then((res) => {
        if (seq !== textSeq) return;
        const nextHits = Array.isArray(res?.hits) ? res.hits : [];
        const nextWarnings = Array.isArray(res?.warnings) ? res.warnings : [];
        batch(() => {
          setTextSearching(false);
          if (nextHits.length > 0 || textHits().length > 0) {
            setTextHits(nextHits);
          }
          if (nextWarnings.length > 0 || textWarnings().length > 0) {
            setTextWarnings(nextWarnings);
          }
          if (textError() !== null) setTextError(null);
        });
      })
      .catch((err: unknown) => {
        if (seq !== textSeq) return;
        batch(() => {
          setTextSearching(false);
          if (textHits().length > 0) setTextHits([]);
          if (textWarnings().length > 0) setTextWarnings([]);
          setTextError(formatError(err));
        });
      });
  };

  const handlePointerMove = (e: MouseEvent) => {
    const samePos = lastPointerX === e.clientX && lastPointerY === e.clientY;
    if (samePos) return;
    const hadPrevious = lastPointerX !== null && lastPointerY !== null;
    lastPointerX = e.clientX;
    lastPointerY = e.clientY;
    if (keyboardNavigating && !hadPrevious) {
      return;
    }
    keyboardNavigating = false;
    const target = e.target as Element | null;
    const optionEl = target?.closest?.<HTMLElement>("[data-palette-item]");
    if (!optionEl || !dialogEl?.contains(optionEl)) return;
    const itemId = optionEl.getAttribute("data-palette-item");
    if (!itemId || !indexById().has(itemId)) return;
    setActiveItemId(itemId);
    if (document.activeElement?.closest('[role="option"]')) {
      inputEl?.focus();
    }
  };

  onMount(() => {
    lastPointerX = null;
    lastPointerY = null;
    keyboardNavigating = false;
    window.addEventListener("mousemove", handlePointerMove, { passive: true });
    if (initialQuery && inputEl) {
      inputEl.setSelectionRange(initialQuery.length, initialQuery.length);
    }
    fetchHistoryFor(initialQuery);
    fetchFilesCatalog();
    if (initialQuery.length >= 2) {
      fetchTextSearchFor(initialQuery);
    }
  });

  onCleanup(() => {
    window.removeEventListener("mousemove", handlePointerMove);
    if (historyTimer !== undefined) window.clearTimeout(historyTimer);
    if (textTimer !== undefined) window.clearTimeout(textTimer);
    if (scrollRaf !== undefined) window.cancelAnimationFrame(scrollRaf);
    if (warningRevealRaf !== undefined) {
      window.cancelAnimationFrame(warningRevealRaf);
    }
    historySeq += 1;
    filesSeq += 1;
    textSeq += 1;
  });

  const handleInput = (value: string) => {
    batch(() => {
      setActiveItemId(null);
      setQuery(value);
    });
    if (props.fetchHistory) {
      historySeq += 1;
      setHistoryError(null);
      if (historyTimer !== undefined) window.clearTimeout(historyTimer);
      historyTimer = window.setTimeout(() => fetchHistoryFor(value), 90);
    }
    if (props.searchConversations) {
      if (textTimer !== undefined) window.clearTimeout(textTimer);
      textSeq += 1;
      if (value.trim().length < 2) {
        setTextSearching(false);
        fetchTextSearchFor("");
      } else {
        setTextSearching(true);
        textTimer = window.setTimeout(() => fetchTextSearchFor(value), 120);
      }
    }
  };

  const isTextStale = () => textSearching() && textHits().length > 0;

  type LocalSectionId = "sessions" | "files" | "actions";

  function localSections(
    q: string,
    allowFuzzy: boolean,
    onlySection?: LocalSectionId,
  ): PaletteSection[] {
    const out: PaletteSection[] = [];

    // 1. Sessions (live + historical)
    if (!onlySection || onlySection === "sessions") {
    const liveOrdered = [...props.sessions].sort(
      (a, b) =>
        Number(!!b.waiting) - Number(!!a.waiting) ||
        (a.warmUntil || Infinity) - (b.warmUntil || Infinity),
    );
    const liveIds = new Set(liveOrdered.map((s) => s.id));

    const sessionItems: PaletteItem[] = [];
    for (const s of liveOrdered) {
      const score = fuzzyScore(q, [
        { text: s.title, weight: 1.0 },
        { text: s.project, weight: 0.85 },
        { text: s.host, weight: 0.65 },
        { text: s.sessionId ?? s.id, weight: 0.6 },
      ], allowFuzzy);
      if (score === null) continue;
      sessionItems.push({
        id: `session:${s.id}`,
        section: "sessions",
        title: s.title,
        subtitle: s.project,
        badges: sessionBadges(s, props.currentSessionId),
        score,
        sessionId: s.id,
        highlightRanges: q.trim()
          ? computeFuzzyHighlightRanges(s.title, q)
          : undefined,
        onSelect: () => {
          props.onSelectSession(s.id);
        },
      });
    }

    if (props.onResumeHistory) {
      const historical = historyRows().filter(
        (entry) =>
          !entry.is_live && !liveIds.has(`${entry.host_id}:${entry.session_id}`),
      );
      const maxHistory = q.trim() ? 12 : 6;
      const historyItems: PaletteItem[] = [];
      for (const entry of historical) {
        if (!q.trim() && historyItems.length >= maxHistory) break;
        const score = fuzzyScore(q, [
          { text: entry.title, weight: 0.95 },
          { text: entry.project_name, weight: 0.8 },
          { text: entry.session_id, weight: 0.55 },
        ], allowFuzzy);
        if (score === null) continue;
        const lastActiveMs = parseTimestampMs(entry.last_active_at);
        const relTime = lastActiveMs
          ? formatRelativeTime(lastActiveMs, Date.now())
          : "";
        historyItems.push({
          id: `history:${entry.host_id}:${entry.session_id}`,
          section: "sessions",
          title: entry.title,
          subtitle: entry.project_name,
          badges: [{ label: "Stopped", tone: "neutral" }],
          timestamp: relTime || undefined,
          timestampTitle: lastActiveMs
            ? formatExactTime(lastActiveMs)
            : undefined,
          score,
          sessionId: `${entry.host_id}:${entry.session_id}`,
          highlightRanges: q.trim()
            ? computeFuzzyHighlightRanges(entry.title, q)
            : undefined,
          onSelect: () => {
            props.onResumeHistory?.(entry);
          },
        });
      }
      if (q.trim()) historyItems.sort((a, b) => b.score - a.score);
      sessionItems.push(...historyItems.slice(0, maxHistory));
    }

    if (q.trim()) {
      sessionItems.sort((a, b) => b.score - a.score);
    }
    if (sessionItems.length > 0) {
      out.push({ id: "sessions", title: "Sessions", items: sessionItems });
    }
    }

    // 2. Files (backed by C1 FsCatalog, recently opened first, workspace disambiguated)
    if (
      (!onlySection || onlySection === "files") &&
      props.onOpenFile &&
      indexedFiles().length > 0
    ) {
      const rankedFiles = rankCatalogFiles(
        indexedFiles(),
        q,
        props.recentFiles ?? [],
        undefined,
        allowFuzzy,
      );
      if (rankedFiles.length > 0) {
        const fileItems: PaletteItem[] = rankedFiles.map(
          ({ file, score, recentRank }) => {
            const badges: PaletteBadge[] = [];
            if (recentRank < Infinity) {
              badges.push({ label: "Recent", tone: "active" });
            }
            if (file.workspace) {
              badges.push({
                label: `.workspaces/${file.workspace}`,
                tone: "warn",
              });
            }
            let subtitle: string | undefined;
            if (file.workspace) {
              const wsPrefix = `.workspaces/${file.workspace}`;
              if (file.dirPath.startsWith(`${wsPrefix}/`)) {
                subtitle = file.dirPath.slice(wsPrefix.length + 1);
              } else if (file.dirPath && file.dirPath !== wsPrefix) {
                subtitle = file.dirPath;
              }
            } else {
              subtitle =
                file.dirPath ||
                (file.duplicateBasename ? "repo root" : undefined);
            }
            return {
              id: `file:${file.relPath}`,
              section: "files",
              title: file.basename,
              subtitle,
              badges: badges.length > 0 ? badges : undefined,
              score,
              filePath: file.relPath,
              workspace: file.workspace ?? undefined,
              highlightRanges: q.trim()
                ? computeFuzzyHighlightRanges(file.basename, q)
                : undefined,
              onSelect: () => {
                closeAfterSelection();
                props.onOpenFile?.(file.relPath, { pin: false });
              },
              onPinSelect: () => {
                closeAfterSelection();
                props.onOpenFile?.(file.relPath, { pin: true });
              },
            };
          },
        );
        out.push({ id: "files", title: "Files", items: fileItems });
      }
    }

    // 3. Actions (fed directly from A2 command registry + optional shell extras)
    if (!onlySection || onlySection === "actions") {
    const execCtx: CommandContext = {
      hasSession: props.hasSession,
      inEditable: false,
      modalOpen: false,
    };
    const actionItems: PaletteItem[] = [];
    for (const cmd of listCommands(execCtx)) {
      if (cmd.id === "search") continue;
      if (!cmd.handler) continue;
      const shortcut = cmd.keys[0] ? pretty(cmd.keys[0]) : undefined;
      const score = fuzzyScore(q, [
        { text: cmd.title, weight: 1.0 },
        { text: cmd.keywords ?? "", weight: 0.9 },
        { text: cmd.category, weight: 0.7 },
        { text: cmd.id, weight: 0.65 },
      ], allowFuzzy);
      if (score === null) continue;
      actionItems.push({
        id: `action:${cmd.id}`,
        section: "actions",
        title: cmd.title,
        subtitle: cmd.category,
        shortcut,
        score,
        commandId: cmd.id,
        highlightRanges: q.trim()
          ? computeFuzzyHighlightRanges(cmd.title, q)
          : undefined,
        onSelect: () => {
          closeAfterSelection();
          executeCommand(cmd.id, execCtx);
        },
      });
    }

    for (const extra of props.extraActions ?? []) {
      const score = fuzzyScore(q, [
        { text: extra.title, weight: 1.0 },
        { text: extra.keywords ?? "", weight: 0.9 },
        { text: extra.category, weight: 0.7 },
        { text: extra.id, weight: 0.65 },
      ], allowFuzzy);
      if (score === null) continue;
      actionItems.push({
        id: `action:${extra.id}`,
        section: "actions",
        title: extra.title,
        subtitle: extra.category,
        shortcut: extra.shortcut,
        score,
        commandId: extra.id,
        highlightRanges: q.trim()
          ? computeFuzzyHighlightRanges(extra.title, q)
          : undefined,
        onSelect: () => {
          closeAfterSelection();
          extra.onSelect();
        },
      });
    }

    if (q.trim()) {
      actionItems.sort((a, b) => b.score - a.score);
    } else if (actionItems.length > MAX_EMPTY_ACTION_RESULTS) {
      actionItems.sort((a, b) => {
        const pa =
          a.commandId !== undefined
            ? (EMPTY_ACTION_PRIORITY_INDEX.get(a.commandId) ?? Infinity)
            : Infinity;
        const pb =
          b.commandId !== undefined
            ? (EMPTY_ACTION_PRIORITY_INDEX.get(b.commandId) ?? Infinity)
            : Infinity;
        return pa - pb;
      });
      actionItems.length = MAX_EMPTY_ACTION_RESULTS;
    }
    if (actionItems.length > 0) {
      out.push({ id: "actions", title: "Actions", items: actionItems });
    }
    }

    if (q.trim()) {
      out.sort((a, b) => b.items[0]!.score - a.items[0]!.score);
    }
    return out;
  }

  const availableTabs = createMemo<
    readonly { readonly id: PaletteTabId; readonly label: string }[]
  >(() => {
    const tabs: { id: PaletteTabId; label: string }[] = [
      { id: "all", label: "All" },
      { id: "sessions", label: "Sessions" },
      { id: "text", label: "Text" },
    ];
    if (props.fetchFiles) {
      tabs.push({ id: "files", label: "Files" });
    }
    tabs.push({ id: "actions", label: "Actions" });
    return tabs;
  });

  const effectiveTab = createMemo<PaletteTabId>(() => {
    const tab = activeTab();
    if (tab === "files" && !props.fetchFiles) return "all";
    return tab;
  });

  const localSectionsMemo = createMemo<readonly PaletteSection[]>(() => {
    const tab = effectiveTab();
    if (tab === "text") return [];
    const q = query();
    const onlySection: LocalSectionId | undefined =
      tab === "all" ? undefined : tab;
    // In "All", fall back to subsequences only if every local section missed.
    // In a single category tab, decide fallback using only that category so
    // hidden direct hits in other categories cannot suppress fuzzy matches.
    const direct = localSections(q, false, onlySection);
    return direct.length || !q.trim()
      ? direct
      : localSections(q, true, onlySection);
  });

  // 4. Text (local SQLite FTS5 cross-session conversation search), memoized separately
  // so incoming FTS5 hits never rebuild local section arrays or DOM rows.
  const textSectionMemo = createMemo<PaletteSection | null>(() => {
    const q = query();
    const hits = textHits();
    if (!props.onSelectSearchHit || q.trim().length < 2 || hits.length === 0) {
      return null;
    }
    const textItems: PaletteItem[] = hits.map((hit, idx) => ({
      id: `text:${hit.session_key}:${hit.turn_index}:${hit.prompt_id ?? ""}:${idx}`,
      section: "text",
      title: hit.snippet,
      subtitle: hit.title,
      subtitleSuffix: ` · Turn ${hit.turn_index + 1}`,
      badges: [
        {
          label: hit.role === "user" ? "You" : "Assistant",
          tone: hit.role === "user" ? "active" : "neutral",
        },
      ],
      score: 0,
      sessionId: hit.session_key,
      turnIndex: hit.turn_index,
      highlightRanges: hit.highlight_ranges,
      onSelect: () => {
        closeAfterSelection();
        props.onSelectSearchHit?.(hit);
      },
    }));
    return { id: "text", title: "Text", items: textItems };
  });

  const sections = createMemo<readonly PaletteSection[]>(() => {
    const tab = effectiveTab();
    if (tab === "text") {
      const text = textSectionMemo();
      return text ? [text] : [];
    }
    if (tab === "all") {
      const local = localSectionsMemo();
      const text = textSectionMemo();
      return text ? [...local, text] : local;
    }
    return localSectionsMemo();
  });

  const warningSummary = createMemo<{
    readonly total: number;
    readonly items: readonly string[];
  }>(() => {
    const all = textWarnings();
    if (all.length === 0) return { total: 0, items: [] };
    if (all.length === 1) return { total: 1, items: all };
    const lastOverflow = parseWarningOverflowCount(all[all.length - 1]!);
    if (all.length <= MAX_DISPLAY_WARNINGS) {
      const total =
        lastOverflow !== null ? all.length - 1 + lastOverflow : all.length;
      return { total, items: all };
    }
    if (all.length === MAX_DISPLAY_WARNINGS + 1 && lastOverflow !== null) {
      return { total: MAX_DISPLAY_WARNINGS + lastOverflow, items: all };
    }
    const extra =
      lastOverflow !== null
        ? all.length - 1 - MAX_DISPLAY_WARNINGS + lastOverflow
        : all.length - MAX_DISPLAY_WARNINGS;
    return {
      total: MAX_DISPLAY_WARNINGS + extra,
      items: [
        ...all.slice(0, MAX_DISPLAY_WARNINGS),
        `…and ${extra} more`,
      ],
    };
  });

  const getActiveTabEl = (tabId: PaletteTabId = effectiveTab()) =>
    tabsEl?.querySelector<HTMLButtonElement>(`[data-palette-tab="${tabId}"]`) ??
    null;

  const selectTab = (tab: PaletteTabId, opts?: { focusTab?: boolean }) => {
    const focusTab = opts?.focusTab ?? false;
    if (effectiveTab() !== tab) {
      batch(() => {
        setActiveTab(tab);
        setActiveItemId(null);
      });
      if (listEl) listEl.scrollTop = 0;
    }
    if (focusTab) {
      const tabEl = getActiveTabEl(tab);
      tabEl?.focus();
      tabEl?.scrollIntoView?.({ block: "nearest", inline: "nearest" });
    } else {
      inputEl?.focus();
    }
  };

  const emptyMessage = () => {
    switch (effectiveTab()) {
      case "sessions":
        return "No matching sessions";
      case "files":
        return "No matching files";
      case "actions":
        return "No matching actions";
      case "text":
        return query().trim().length < 2
          ? "Type at least 2 characters to search conversation text"
          : "No matching conversation text";
      case "all":
        return props.fetchFiles
          ? "No matching sessions, files, or actions"
          : "No matching sessions or actions";
    }
  };

  const isSectionStale = (section: PaletteSection) =>
    section.id === "text" && isTextStale();

  const selectableSections = createMemo<readonly PaletteSection[]>(() =>
    sections().filter((section) => !isSectionStale(section)),
  );

  const flatItems = createMemo<readonly PaletteItem[]>(() =>
    selectableSections().flatMap((section) => section.items),
  );

  const indexById = createMemo(() => {
    const map = new Map<string, number>();
    flatItems().forEach((item, idx) => map.set(item.id, idx));
    return map;
  });

  const activeIndex = createMemo(() => {
    const items = flatItems();
    if (items.length === 0) return -1;
    const id = activeItemId();
    if (id !== null) {
      const idx = indexById().get(id);
      if (idx !== undefined) return idx;
    }
    return 0;
  });

  const scrollActiveIntoView = (idx: number) => {
    if (!listEl) return;
    if (idx === 0) {
      listEl.scrollTop = 0;
    }
    const item = flatItems()[idx];
    if (!item) return;
    const el = listEl.querySelector<HTMLElement>(
      `[data-palette-item="${CSS.escape(item.id)}"]`,
    );
    el?.scrollIntoView({ block: "nearest" });
  };

  const scheduleScrollActiveIntoView = (idx: number) => {
    if (scrollRaf !== undefined) window.cancelAnimationFrame(scrollRaf);
    if (warningRevealRaf !== undefined) {
      window.cancelAnimationFrame(warningRevealRaf);
    }
    scrollRaf = window.requestAnimationFrame(() => {
      scrollRaf = undefined;
      scrollActiveIntoView(idx);
    });
  };

  createEffect(() => {
    query();
    effectiveTab();
    const items = flatItems();
    const idx = untrack(activeIndex);
    if (items.length === 0 || idx < 0) {
      if (listEl) listEl.scrollTop = 0;
      return;
    }
    scheduleScrollActiveIntoView(Math.min(idx, items.length - 1));
  });

  const moveSelection = (delta: number) => {
    keyboardNavigating = true;
    inputEl?.focus();
    const items = flatItems();
    const total = items.length;
    if (total === 0) return;
    const current = activeIndex();
    const next = ((current < 0 ? 0 : current) + delta + total) % total;
    const nextItem = items[next];
    if (!nextItem) return;
    setActiveItemId(nextItem.id);
    scrollActiveIntoView(next);
  };

  const activeItem = () => {
    const idx = activeIndex();
    return idx >= 0 ? flatItems()[idx] : undefined;
  };

  const toggleWarningsExpanded = () => {
    const next = !warningsExpanded();
    setWarningsExpanded(next);
    if (warningRevealRaf !== undefined) {
      window.cancelAnimationFrame(warningRevealRaf);
      warningRevealRaf = undefined;
    }
    if (next) {
      warningRevealRaf = window.requestAnimationFrame(() => {
        warningRevealRaf = undefined;
        if (!diagnosticsEl) return;
        const diagRect = diagnosticsEl.getBoundingClientRect();
        if (warningWrapEl) {
          const wrapRect = warningWrapEl.getBoundingClientRect();
          diagnosticsEl.scrollTop = Math.max(
            0,
            diagnosticsEl.scrollTop + (wrapRect.top - diagRect.top),
          );
        }
        if (warningsListEl) {
          const listRect = warningsListEl.getBoundingClientRect();
          const minVisibleTop = diagRect.bottom - 36;
          if (listRect.top > minVisibleTop) {
            diagnosticsEl.scrollTop = Math.max(
              0,
              diagnosticsEl.scrollTop + (listRect.top - diagRect.top),
            );
          }
        }
      });
    }
  };

  const handleKeyDown = (e: KeyboardEvent) => {
    if (e.defaultPrevented || isImeEvent(e)) return;
    const targetEl = e.target as HTMLElement | null;
    const inDiagnostics = Boolean(
      targetEl?.closest?.("[data-palette-diagnostics]"),
    );
    const inTabs = Boolean(targetEl?.closest?.("[data-palette-tabs]"));
    const isPlainTab =
      e.key === "Tab" && !e.ctrlKey && !e.metaKey && !e.altKey;
    const hasWarningsToggle = Boolean(
      warningsToggleEl && warningsToggleEl.isConnected,
    );
    if (inDiagnostics && targetEl?.closest?.("[data-palette-warnings-list]")) {
      const scroller = warningsListEl;
      if (scroller && scroller.scrollHeight > scroller.clientHeight) {
        const maxTop = scroller.scrollHeight - scroller.clientHeight;
        const step = 28;
        const page = Math.max(40, scroller.clientHeight - 16);
        if (e.key === "ArrowDown") {
          e.preventDefault();
          e.stopPropagation();
          scroller.scrollTop = Math.min(maxTop, scroller.scrollTop + step);
          return;
        }
        if (e.key === "ArrowUp") {
          e.preventDefault();
          e.stopPropagation();
          scroller.scrollTop = Math.max(0, scroller.scrollTop - step);
          return;
        }
        if (e.key === "PageDown") {
          e.preventDefault();
          e.stopPropagation();
          scroller.scrollTop = Math.min(maxTop, scroller.scrollTop + page);
          return;
        }
        if (e.key === "PageUp") {
          e.preventDefault();
          e.stopPropagation();
          scroller.scrollTop = Math.max(0, scroller.scrollTop - page);
          return;
        }
        if (e.key === "Home") {
          e.preventDefault();
          e.stopPropagation();
          scroller.scrollTop = 0;
          return;
        }
        if (e.key === "End") {
          e.preventDefault();
          e.stopPropagation();
          scroller.scrollTop = maxTop;
          return;
        }
      }
    }
    if (inDiagnostics && isPlainTab && e.shiftKey && targetEl === warningsToggleEl) {
      const secs = selectableSections();
      const lastFirst = secs[secs.length - 1]?.items[0];
      if (lastFirst) {
        setActiveItemId(lastFirst.id);
        const idx = indexById().get(lastFirst.id);
        if (idx !== undefined) scrollActiveIntoView(idx);
      }
    }
    if (inTabs) {
      if (
        e.key === "ArrowLeft" ||
        e.key === "ArrowRight" ||
        e.key === "Home" ||
        e.key === "End"
      ) {
        e.preventDefault();
        e.stopPropagation();
        const tabs = availableTabs();
        if (tabs.length === 0) return;
        const curIdx = Math.max(
          0,
          tabs.findIndex((t) => t.id === effectiveTab()),
        );
        const nextIdx =
          e.key === "Home"
            ? 0
            : e.key === "End"
              ? tabs.length - 1
              : (curIdx + (e.key === "ArrowRight" ? 1 : -1) + tabs.length) %
                tabs.length;
        selectTab(tabs[nextIdx]!.id, { focusTab: true });
        return;
      }
      if (isPlainTab) {
        e.preventDefault();
        e.stopPropagation();
        keyboardNavigating = true;
        if (!e.shiftKey) {
          inputEl?.focus();
          const first = selectableSections()[0]?.items[0];
          if (first) {
            setActiveItemId(first.id);
            const idx = indexById().get(first.id);
            if (idx !== undefined) scrollActiveIntoView(idx);
          }
          return;
        }
        if (hasWarningsToggle) {
          const diagTarget =
            warningsExpanded() && warningsListEl?.isConnected
              ? warningsListEl
              : warningsToggleEl!;
          diagTarget.focus();
          diagTarget.scrollIntoView?.({ block: "nearest" });
          return;
        }
        inputEl?.focus();
        const secs = selectableSections();
        const lastFirst = secs[secs.length - 1]?.items[0];
        if (lastFirst) {
          setActiveItemId(lastFirst.id);
          const idx = indexById().get(lastFirst.id);
          if (idx !== undefined) scrollActiveIntoView(idx);
        }
        return;
      }
      if (
        !e.ctrlKey &&
        !e.metaKey &&
        !e.altKey &&
        (e.key === "Backspace" || (e.key.length === 1 && e.key !== " "))
      ) {
        e.preventDefault();
        e.stopPropagation();
        const nextQuery =
          e.key === "Backspace" ? deleteLastGrapheme(query()) : query() + e.key;
        handleInput(nextQuery);
        inputEl?.focus();
        inputEl?.setSelectionRange(nextQuery.length, nextQuery.length);
        return;
      }
    }
    if (!inDiagnostics && !inTabs && isPlainTab) {
      e.preventDefault();
      e.stopPropagation();
      keyboardNavigating = true;
      const secs = selectableSections();
      const cur = activeItem();
      const curSecIdx = cur ? secs.findIndex((s) => s.id === cur.section) : 0;
      const resolvedSecIdx = curSecIdx < 0 ? 0 : curSecIdx;
      const activeTabEl = getActiveTabEl();
      if (!e.shiftKey) {
        if (secs.length > 1 && resolvedSecIdx < secs.length - 1) {
          inputEl?.focus();
          const nextFirst = secs[resolvedSecIdx + 1]?.items[0];
          if (nextFirst) {
            setActiveItemId(nextFirst.id);
            const nextFlatIdx = indexById().get(nextFirst.id);
            if (nextFlatIdx !== undefined) scrollActiveIntoView(nextFlatIdx);
          }
          return;
        }
        if (hasWarningsToggle) {
          warningsToggleEl!.focus();
          warningsToggleEl!.scrollIntoView?.({ block: "nearest" });
          return;
        }
        if (activeTabEl) {
          activeTabEl.focus();
          activeTabEl.scrollIntoView?.({ block: "nearest", inline: "nearest" });
          return;
        }
      } else {
        if (secs.length > 1 && resolvedSecIdx > 0) {
          inputEl?.focus();
          const prevFirst = secs[resolvedSecIdx - 1]?.items[0];
          if (prevFirst) {
            setActiveItemId(prevFirst.id);
            const prevFlatIdx = indexById().get(prevFirst.id);
            if (prevFlatIdx !== undefined) scrollActiveIntoView(prevFlatIdx);
          }
          return;
        }
        if (activeTabEl) {
          activeTabEl.focus();
          activeTabEl.scrollIntoView?.({ block: "nearest", inline: "nearest" });
          return;
        }
        if (hasWarningsToggle) {
          const diagTarget =
            warningsExpanded() && warningsListEl?.isConnected
              ? warningsListEl
              : warningsToggleEl!;
          diagTarget.focus();
          diagTarget.scrollIntoView?.({ block: "nearest" });
          return;
        }
      }
      inputEl?.focus();
      return;
    }
    if (
      !inDiagnostics &&
      (e.key === "ArrowDown" ||
        (e.ctrlKey && !e.metaKey && !e.altKey && !e.shiftKey && e.key === "n"))
    ) {
      e.preventDefault();
      e.stopPropagation();
      moveSelection(1);
      return;
    }
    if (
      !inDiagnostics &&
      (e.key === "ArrowUp" ||
        (e.ctrlKey && !e.metaKey && !e.altKey && !e.shiftKey && e.key === "p"))
    ) {
      e.preventDefault();
      e.stopPropagation();
      moveSelection(-1);
      return;
    }
    if (e.key === "Enter" && !e.ctrlKey && !e.altKey) {
      const isInputOrOption =
        e.target === inputEl || Boolean(targetEl?.closest?.('[role="option"]'));
      if (!isInputOrOption) return;
      if (e.repeat) {
        e.preventDefault();
        e.stopPropagation();
        return;
      }
      const target = activeItem();
      if (!target) return;
      if (e.metaKey) {
        if (!target.onPinSelect) return;
        e.preventDefault();
        e.stopPropagation();
        target.onPinSelect();
        return;
      }
      e.preventDefault();
      e.stopPropagation();
      target.onSelect();
    }
  };

  return (
    <Modal
      mount={props.mount}
      backdropClass="overlay palette-overlay"
      dialogClass="modal palette"
      ariaLabel="Command palette"
      onClose={props.onClose}
      initialFocus={() => inputEl}
      restoreFocus={props.restoreFocus}
      skipRestore={() => skipRestore}
      dialogRef={(el) => {
        dialogEl = el;
        el.setAttribute("data-command-palette", "");
      }}
      onKeyDown={handleKeyDown}
      onDialogMouseDown={(e) => {
          const target = e.target as HTMLElement | null;
          if (
            target === inputEl ||
            target?.closest(
              '[data-palette-close], button[aria-label="Close"], [data-palette-diagnostics], [data-palette-warnings-toggle], [data-palette-warnings-list]',
            )
          ) {
            return;
          }
          e.preventDefault();
          inputEl?.focus();
        }}
    >
        <div class="palette-head">
          <span class="sr-only">Search sessions</span>
          <Search class="palette-search-icon" aria-hidden="true" />
          <input
            ref={inputEl}
            class="palette-input"
            data-modal-primary
            data-palette-input
            type="text"
            role="combobox"
            aria-autocomplete="list"
            aria-haspopup="listbox"
            aria-expanded="true"
            aria-controls="palette-listbox"
            aria-activedescendant={
              activeItem() ? `palette-opt-${activeItem()!.id}` : undefined
            }
            aria-label="Search"
            placeholder={
              props.fetchFiles
                ? "Search sessions, files & actions…"
                : "Search sessions & actions…"
            }
            value={query()}
            onInput={(e) => handleInput(e.currentTarget.value)}
          />
          <Show when={textSearching()}>
            <span
              class="palette-head-spinner"
              role="status"
              aria-live="polite"
              data-palette-searching
            >
              <LoaderCircle class="spin" aria-hidden="true" />
              <span class="sr-only">Searching…</span>
            </span>
          </Show>
          <button
            type="button"
            tabIndex={-1}
            class="palette-close"
            title="Close"
            aria-label="Close"
            onClick={() => props.onClose()}
          >
            <X />
          </button>
        </div>

        <Show
          when={
            historyError() ||
            filesError() ||
            textError() ||
            textWarnings().length > 0
          }
        >
          <div
            ref={diagnosticsEl}
            class="palette-diagnostics"
            data-palette-diagnostics
          >
            <Show when={historyError()}>
              {(err) => (
                <div
                  class="palette-history-error"
                  role="status"
                  data-palette-history-error
                >
                  History unavailable: {err()}
                </div>
              )}
            </Show>

            <Show when={filesError()}>
              {(err) => (
                <div
                  class="palette-files-error"
                  role="status"
                  data-palette-files-error
                >
                  Files unavailable: {err()}
                </div>
              )}
            </Show>

            <Show when={textError() || textWarnings().length > 0}>
              <div
                ref={warningWrapEl}
                class="palette-search-warning"
                role="status"
                data-palette-search-warning
              >
                <Show when={textError()}>
                  {(err) => (
                    <div class="palette-warning-error">
                      Search unavailable: {err()}
                    </div>
                  )}
                </Show>
                <Show when={warningSummary().total > 0}>
                  <div class="palette-warning-summary">
                    <span class="palette-warning-summary-text truncate">
                      {warningSummary().total === 1
                        ? `Search index warning: ${warningSummary().items[0]}`
                        : `${warningSummary().total} search indexing warnings`}
                    </span>
                    <button
                      ref={warningsToggleEl}
                      type="button"
                      class="palette-warning-toggle"
                      data-palette-warnings-toggle
                      aria-expanded={warningsExpanded()}
                      onClick={() => toggleWarningsExpanded()}
                    >
                      {warningsExpanded() ? "Hide" : "Show details"}
                    </button>
                  </div>
                  <Show when={warningsExpanded()}>
                    <div
                      ref={warningsListEl}
                      class="palette-warning-list scroll"
                      data-palette-warnings-list
                      tabIndex={0}
                      role="region"
                      aria-label="Search indexing warnings"
                    >
                      <For each={warningSummary().items}>
                        {(warn) => (
                          <div class="palette-warning-item">
                            {parseWarningOverflowCount(warn) !== null
                              ? warn
                              : `Search index warning: ${warn}`}
                          </div>
                        )}
                      </For>
                    </div>
                  </Show>
                </Show>
              </div>
            </Show>
          </div>
        </Show>

        <div
          ref={listEl}
          id="palette-listbox"
          class="palette-body"
          role="listbox"
          aria-label="Command palette results"
        >
          <Show
            when={sections().length > 0}
            fallback={
              <Show
                when={
                  !(
                    textSearching() &&
                    (effectiveTab() === "all" || effectiveTab() === "text")
                  )
                }
                fallback={<p class="palette-empty muted">Searching…</p>}
              >
                <p class="palette-empty muted">{emptyMessage()}</p>
              </Show>
            }
          >
            <For each={sections()}>
              {(section) => (
                <div
                  class="palette-section"
                  classList={{
                    "palette-section-stale":
                      section.id === "text" && isTextStale(),
                  }}
                  data-palette-section={section.id}
                  data-palette-stale={
                    section.id === "text" && isTextStale() ? "true" : undefined
                  }
                >
                  <div class="palette-section-head" role="presentation">
                    {section.title}
                  </div>
                  <For each={section.items}>
                    {(item) => {
                      const stale = () => isSectionStale(section);
                      const idx = () => indexById().get(item.id) ?? -1;
                      const selected = () =>
                        !stale() && idx() >= 0 && idx() === activeIndex();
                      return (
                        <button
                          type="button"
                          tabIndex={-1}
                          id={`palette-opt-${item.id}`}
                          class="result palette-item"
                          role="option"
                          aria-selected={selected()}
                          aria-disabled={stale() ? "true" : undefined}
                          data-kbd-focus={selected() ? "true" : undefined}
                          data-palette-item={item.id}
                          data-palette-kind={item.section}
                          data-command-id={item.commandId}
                          data-session-id={item.sessionId}
                          data-file-path={item.filePath}
                          data-file-workspace={item.workspace}
                          data-search-turn-index={item.turnIndex}
                          classList={{ chosen: selected() }}
                          onFocus={() => {
                            if (!stale()) setActiveItemId(item.id);
                          }}
                          onClick={(e) => {
                            if (stale()) return;
                            if (e.metaKey && item.onPinSelect) {
                              item.onPinSelect();
                            } else {
                              item.onSelect();
                            }
                          }}
                        >
                          <PaletteItemIcon item={item} />
                          <span class="palette-item-main">
                            <span class="palette-item-title truncate">
                              <For
                                each={buildSnippetParts(
                                  item.title,
                                  item.highlightRanges,
                                )}
                              >
                                {(part) =>
                                  part.match ? (
                                    <mark class="palette-match">
                                      {part.text}
                                    </mark>
                                  ) : (
                                    part.text
                                  )
                                }
                              </For>
                            </span>
                            <Show when={item.subtitle}>
                              <span
                                class="palette-item-sub"
                                classList={{ truncate: !item.subtitleSuffix }}
                              >
                                <Show
                                  when={item.subtitleSuffix}
                                  fallback={item.subtitle}
                                >
                                  <span class="palette-item-sub-name">
                                    {item.subtitle}
                                  </span>
                                  <span class="palette-item-sub-turn">
                                    {item.subtitleSuffix}
                                  </span>
                                </Show>
                              </span>
                            </Show>
                          </span>
                          <span class="palette-item-meta">
                            <For each={item.badges ?? []}>
                              {(badge) => (
                                <span
                                  class="palette-badge"
                                  data-tone={badge.tone ?? "neutral"}
                                >
                                  {badge.label}
                                </span>
                              )}
                            </For>
                            <Show when={item.timestamp}>
                              <span
                                class="palette-time"
                                data-palette-time
                                title={item.timestampTitle}
                              >
                                {item.timestamp}
                              </span>
                            </Show>
                            <Show when={item.shortcut}>
                              <kbd class="palette-kbd">{item.shortcut}</kbd>
                            </Show>
                          </span>
                        </button>
                      );
                    }}
                  </For>
                </div>
              )}
            </For>
          </Show>
        </div>

        <div
          ref={tabsEl}
          class="palette-tabs"
          role="tablist"
          aria-label="Search categories"
          data-palette-tabs
        >
          <For each={availableTabs()}>
            {(tab) => {
              const selected = () => effectiveTab() === tab.id;
              return (
                <button
                  type="button"
                  tabIndex={selected() ? 0 : -1}
                  role="tab"
                  aria-selected={selected()}
                  aria-controls="palette-listbox"
                  class="palette-tab"
                  classList={{ active: selected() }}
                  data-palette-tab={tab.id}
                  onClick={() => selectTab(tab.id)}
                >
                  {tab.label}
                </button>
              );
            }}
          </For>
        </div>

        <div class="palette-foot">
          <span>
            <kbd>↑</kbd>
            <kbd>↓</kbd> navigate
          </span>
          <span>
            <kbd>↵</kbd> open
          </span>
          <Show when={indexedFiles().length > 0}>
            <span>
              <kbd>⌘↵</kbd> pin file
            </span>
          </Show>
          <span>
            <kbd>⎋</kbd> close
          </span>
        </div>
    </Modal>
  );
}
